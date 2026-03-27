#!/usr/bin/env node
import * as fs from 'fs';
import * as path from 'path';

type JsonRpcId = string | number | null;

type JsonRpcRequest = {
    jsonrpc?: string,
    id?: JsonRpcId,
    method?: string,
    params?: unknown,
};

type JsonRpcResponse = {
    jsonrpc: '2.0',
    id: JsonRpcId,
    result?: unknown,
    error?: {
        code: number,
        message: string,
        data?: unknown,
    },
};

type BridgeReviewSnapshotInfo = {
    formatVersion: number,
    bridgePath: string,
    projectPath: string,
    generatedAt: string,
    fileCount: number,
    threadCount: number,
    openThreadCount?: number,
    resolvedThreadCount: number,
    unavailableReason?: string,
};

type BridgeMetadata = {
    version: number,
    generatedAt: string,
    serverName: string,
    serverUrl: string,
    projectId: string,
    projectName: string,
    exportRoot: string,
    manifestPath: string,
    bridgeRoot: string,
    mirrorSyncMode: string,
    mirrorSyncStatus: unknown,
    bridgeRequestPath: string,
    bridgeResponsePath: string,
    reviewSnapshot?: BridgeReviewSnapshotInfo,
};

type ReviewExportMessage = {
    messageId: string,
    userId: string,
    authorName: string,
    content: string,
    createdAt?: string,
    editedAt?: string,
};

type ReviewExportAnchor = {
    located: boolean,
    offset: number,
    length: number,
    startLine?: number,
    startColumn?: number,
    endLine?: number,
    endColumn?: number,
    quotedText: string,
    beforeContext: string,
    afterContext: string,
    originalOffset: number,
    originalQuotedText: string,
};

type ReviewExportThread = {
    threadId: string,
    docId: string,
    remotePath?: string,
    resolved: boolean,
    resolvedAt?: string,
    resolvedByUserId?: string,
    resolvedByName?: string,
    createdAt?: string,
    updatedAt?: string,
    anchor: ReviewExportAnchor,
    messages: ReviewExportMessage[],
};

type ReviewExportFile = {
    docId: string,
    remotePath?: string,
    localPath?: string,
    threadCount: number,
    openThreadCount: number,
    resolvedThreadCount: number,
    openThreads: ReviewExportThread[],
    resolvedThreads: ReviewExportThread[],
};

type ReviewExportSnapshot = {
    formatVersion: number,
    exportedAt: string,
    serverName: string,
    projectId: string,
    projectName: string,
    exportRoot?: string,
    unsupportedReason?: string,
    fileCount: number,
    threadCount: number,
    openThreadCount: number,
    resolvedThreadCount: number,
    files: ReviewExportFile[],
};

type BridgeResponse = {
    id: string,
    ok: boolean,
    message: string,
    snapshot?: unknown,
    reviewSnapshot?: BridgeReviewSnapshotInfo,
};

type ReviewState = 'all' | 'open' | 'resolved';

type MirrorSyncPanelTarget = {
    kind: 'update' | 'create' | 'rename' | 'delete',
    remotePath: string,
    blockId?: string,
    fromRemotePath?: string,
    toRemotePath?: string,
};

const SERVER_NAME = 'overleaf-workshop-bridge';
const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
const HEADER_DELIMITER = Buffer.from('\r\n\r\n');
const DOUBLE_NEWLINE_DELIMITER = Buffer.from('\n\n');

type TransportMode = 'header' | 'line';

function delay(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseArgs(argv: string[]) {
    const args = [...argv];
    let bridgePath: string | undefined;
    while (args.length > 0) {
        const next = args.shift();
        if (next === '--bridge') {
            bridgePath = args.shift();
        }
    }
    return {bridgePath};
}

function readJsonFile<T>(filePath: string): T {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
}

function tryReadJsonFile<T>(filePath: string): T | undefined {
    try {
        return readJsonFile<T>(filePath);
    } catch {
        return undefined;
    }
}

function loadPackageVersion() {
    try {
        const packageJsonPath = path.resolve(__dirname, '..', '..', 'package.json');
        return readJsonFile<{version?: string}>(packageJsonPath).version || '0.0.0';
    } catch {
        return '0.0.0';
    }
}

function encodeTextResult(value: unknown) {
    return JSON.stringify(value, null, 2);
}

function makeToolResult(value: unknown) {
    return {
        content: [{
            type: 'text',
            text: encodeTextResult(value),
        }],
        structuredContent: value,
    };
}

function buildReviewStateSnapshot(snapshot: ReviewExportSnapshot, state: ReviewState, remotePath?: string) {
    const files = snapshot.files
        .filter((file) => !remotePath || file.remotePath === remotePath)
        .map((file) => {
            const openThreads = state === 'resolved' ? [] : file.openThreads;
            const resolvedThreads = state === 'open' ? [] : file.resolvedThreads;
            return {
                ...file,
                threadCount: openThreads.length + resolvedThreads.length,
                openThreadCount: openThreads.length,
                resolvedThreadCount: resolvedThreads.length,
                openThreads,
                resolvedThreads,
            };
        })
        .filter((file) => file.threadCount > 0 || !remotePath);

    return {
        ...snapshot,
        fileCount: files.length,
        threadCount: files.reduce((count, file) => count + file.threadCount, 0),
        openThreadCount: files.reduce((count, file) => count + file.openThreadCount, 0),
        resolvedThreadCount: files.reduce((count, file) => count + file.resolvedThreadCount, 0),
        files,
    };
}

class OverleafBridgeMcpServer {
    private readonly packageVersion = loadPackageVersion();
    private requestCounter = 0;
    private metadataPath?: string;
    private transportMode: TransportMode = 'header';

    constructor(private readonly options: {bridgePath?: string}) {
        this.metadataPath = this.resolveMetadataPath(options.bridgePath);
    }

    setTransportMode(mode: TransportMode) {
        this.transportMode = mode;
    }

    getTransportMode() {
        return this.transportMode;
    }

    private resolveMetadataPath(explicitPath?: string) {
        const candidates: string[] = [];
        if (explicitPath) {
            candidates.push(explicitPath);
        }
        if (process.env.OVERLEAF_WORKSHOP_BRIDGE_METADATA) {
            candidates.push(process.env.OVERLEAF_WORKSHOP_BRIDGE_METADATA);
        }

        const cwd = process.cwd();
        let current = cwd;
        while (true) {
            candidates.push(path.join(current, '.overleaf-workshop-bridge.json'));
            candidates.push(path.join(current, 'bridge.json'));
            const parent = path.dirname(current);
            if (parent === current) {
                break;
            }
            current = parent;
        }

        for (const candidate of candidates) {
            if (!candidate) {
                continue;
            }
            const resolved = path.resolve(candidate);
            if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
                return resolved;
            }
        }
        return explicitPath ? path.resolve(explicitPath) : undefined;
    }

    private requireMetadataPath() {
        if (!this.metadataPath) {
            throw new Error('Could not locate .overleaf-workshop-bridge.json or bridge.json. Pass --bridge or run the server inside the exported project mirror.');
        }
        return this.metadataPath;
    }

    private readBridgeMetadata() {
        return readJsonFile<BridgeMetadata>(this.requireMetadataPath());
    }

    private readReviewSnapshotFrom(metadata: BridgeMetadata) {
        const reviewPath = metadata.reviewSnapshot?.projectPath || metadata.reviewSnapshot?.bridgePath;
        if (!reviewPath) {
            throw new Error('Bridge metadata does not contain review snapshot paths. Use the extension to export reviews first.');
        }
        return readJsonFile<ReviewExportSnapshot>(reviewPath);
    }

    private async callBridge(action: string, payload: Record<string, unknown> = {}) {
        const metadata = this.readBridgeMetadata();
        const requestId = `mcp-${Date.now()}-${++this.requestCounter}`;
        const request = {
            id: requestId,
            action,
            ...payload,
        };
        fs.writeFileSync(metadata.bridgeRequestPath, JSON.stringify(request, null, 2), 'utf8');
        const startedAt = Date.now();
        let lastResponse: BridgeResponse | undefined;
        while (Date.now() - startedAt < 30000) {
            await delay(200);
            lastResponse = tryReadJsonFile<BridgeResponse>(metadata.bridgeResponsePath);
            if (lastResponse?.id !== requestId) {
                continue;
            }
            if (!lastResponse.ok) {
                throw new Error(lastResponse.message || `Bridge action ${action} failed.`);
            }
            return lastResponse;
        }
        throw new Error(`Timed out waiting for bridge response to ${action}. Last response: ${encodeTextResult(lastResponse)}`);
    }

    private async ensureReviewSnapshot(forceRefresh: boolean = false) {
        const metadata = this.readBridgeMetadata();
        const reviewPath = metadata.reviewSnapshot?.projectPath || metadata.reviewSnapshot?.bridgePath;
        if (!forceRefresh && reviewPath && fs.existsSync(reviewPath)) {
            return this.readReviewSnapshotFrom(metadata);
        }
        await this.callBridge('exportReviews', {forceRefresh});
        return this.readReviewSnapshotFrom(this.readBridgeMetadata());
    }

    private buildResources(metadata: BridgeMetadata) {
        return [
            {
                uri: 'overleaf-workshop://project/metadata',
                name: 'Overleaf Project Metadata',
                description: `Bridge metadata for ${metadata.projectName}`,
                mimeType: 'application/json',
            },
            {
                uri: 'overleaf-workshop://project/reviews',
                name: 'Overleaf Review Snapshot',
                description: 'All review threads grouped per file with open/resolved separation',
                mimeType: 'application/json',
            },
            {
                uri: 'overleaf-workshop://project/reviews/open',
                name: 'Open Review Threads',
                description: 'Only unresolved review threads grouped per file',
                mimeType: 'application/json',
            },
            {
                uri: 'overleaf-workshop://project/reviews/resolved',
                name: 'Resolved Review Threads',
                description: 'Only resolved review threads grouped per file',
                mimeType: 'application/json',
            },
        ];
    }

    private buildTools() {
        return [
            {
                name: 'get_reviews',
                description: 'Read the exported Overleaf review snapshot, optionally filtering by state or file.',
                inputSchema: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                        state: {
                            type: 'string',
                            enum: ['all', 'open', 'resolved'],
                            description: 'Which review state to return. Defaults to all.',
                        },
                        remotePath: {
                            type: 'string',
                            description: 'Optional Overleaf path such as /CV.tex.',
                        },
                        forceRefresh: {
                            type: 'boolean',
                            description: 'When true, ask the extension to regenerate the review snapshot before reading it.',
                        },
                    },
                },
            },
            {
                name: 'refresh_status',
                description: 'Ask the extension to refresh the current mirror sync status snapshot.',
                inputSchema: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {},
                },
            },
            {
                name: 'export_reviews',
                description: 'Ask the extension to regenerate the review snapshot JSON files.',
                inputSchema: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                        forceRefresh: {
                            type: 'boolean',
                            description: 'Force a review reload before writing the JSON snapshot.',
                        },
                    },
                },
            },
            {
                name: 'set_approval',
                description: 'Approve or unapprove reviewed mirror-sync targets by remote path or explicit target objects.',
                inputSchema: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['approved'],
                    properties: {
                        approved: {type: 'boolean'},
                        remotePaths: {
                            type: 'array',
                            items: {type: 'string'},
                        },
                        targets: {
                            type: 'array',
                            items: {
                                type: 'object',
                                additionalProperties: false,
                                required: ['kind', 'remotePath'],
                                properties: {
                                    kind: {type: 'string', enum: ['update', 'create', 'rename', 'delete']},
                                    remotePath: {type: 'string'},
                                    blockId: {type: 'string'},
                                    fromRemotePath: {type: 'string'},
                                    toRemotePath: {type: 'string'},
                                },
                            },
                        },
                    },
                },
            },
            {
                name: 'sync_approved',
                description: 'Trigger reviewed sync for the currently approved targets or for explicit remote paths/targets.',
                inputSchema: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                        remotePaths: {
                            type: 'array',
                            items: {type: 'string'},
                        },
                        targets: {
                            type: 'array',
                            items: {
                                type: 'object',
                                additionalProperties: false,
                                required: ['kind', 'remotePath'],
                                properties: {
                                    kind: {type: 'string', enum: ['update', 'create', 'rename', 'delete']},
                                    remotePath: {type: 'string'},
                                    blockId: {type: 'string'},
                                    fromRemotePath: {type: 'string'},
                                    toRemotePath: {type: 'string'},
                                },
                            },
                        },
                    },
                },
            },
            {
                name: 'keep_local',
                description: 'Resolve a mirror issue by keeping the local mirror version.',
                inputSchema: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['remotePath'],
                    properties: {
                        remotePath: {type: 'string'},
                    },
                },
            },
            {
                name: 'keep_remote',
                description: 'Resolve a mirror issue by restoring the Overleaf version into the local mirror.',
                inputSchema: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['remotePath'],
                    properties: {
                        remotePath: {type: 'string'},
                    },
                },
            },
        ];
    }

    private async handleResourceRead(uri: string) {
        const metadata = this.readBridgeMetadata();
        if (uri === 'overleaf-workshop://project/metadata') {
            return {
                contents: [{
                    uri,
                    mimeType: 'application/json',
                    text: encodeTextResult(metadata),
                }],
            };
        }

        const reviews = await this.ensureReviewSnapshot(false);
        if (uri === 'overleaf-workshop://project/reviews') {
            return {
                contents: [{
                    uri,
                    mimeType: 'application/json',
                    text: encodeTextResult(reviews),
                }],
            };
        }
        if (uri === 'overleaf-workshop://project/reviews/open') {
            return {
                contents: [{
                    uri,
                    mimeType: 'application/json',
                    text: encodeTextResult(buildReviewStateSnapshot(reviews, 'open')),
                }],
            };
        }
        if (uri === 'overleaf-workshop://project/reviews/resolved') {
            return {
                contents: [{
                    uri,
                    mimeType: 'application/json',
                    text: encodeTextResult(buildReviewStateSnapshot(reviews, 'resolved')),
                }],
            };
        }

        throw new Error(`Unknown resource URI: ${uri}`);
    }

    private async handleToolCall(name: string, rawArguments: unknown) {
        const args = (rawArguments || {}) as Record<string, unknown>;
        switch (name) {
            case 'get_reviews': {
                const state = (args.state as ReviewState | undefined) || 'all';
                const remotePath = typeof args.remotePath === 'string' ? args.remotePath : undefined;
                const forceRefresh = Boolean(args.forceRefresh);
                const snapshot = buildReviewStateSnapshot(await this.ensureReviewSnapshot(forceRefresh), state, remotePath);
                return makeToolResult(snapshot);
            }
            case 'refresh_status': {
                const response = await this.callBridge('refreshStatus');
                return makeToolResult({
                    message: response.message,
                    snapshot: response.snapshot,
                    metadata: this.readBridgeMetadata(),
                });
            }
            case 'export_reviews': {
                const response = await this.callBridge('exportReviews', {
                    forceRefresh: Boolean(args.forceRefresh),
                });
                return makeToolResult({
                    message: response.message,
                    reviewSnapshot: response.reviewSnapshot,
                    reviews: await this.ensureReviewSnapshot(false),
                });
            }
            case 'set_approval': {
                const approved = Boolean(args.approved);
                const remotePaths = Array.isArray(args.remotePaths) ? args.remotePaths as string[] : undefined;
                const targets = Array.isArray(args.targets) ? args.targets as MirrorSyncPanelTarget[] : undefined;
                const response = await this.callBridge('setApproval', {approved, remotePaths, targets});
                return makeToolResult(response);
            }
            case 'sync_approved': {
                const remotePaths = Array.isArray(args.remotePaths) ? args.remotePaths as string[] : undefined;
                const targets = Array.isArray(args.targets) ? args.targets as MirrorSyncPanelTarget[] : undefined;
                const response = await this.callBridge('syncApproved', {remotePaths, targets});
                return makeToolResult(response);
            }
            case 'keep_local': {
                if (typeof args.remotePath !== 'string') {
                    throw new Error('remotePath is required.');
                }
                const response = await this.callBridge('keepLocal', {remotePath: args.remotePath});
                return makeToolResult(response);
            }
            case 'keep_remote': {
                if (typeof args.remotePath !== 'string') {
                    throw new Error('remotePath is required.');
                }
                const response = await this.callBridge('keepRemote', {remotePath: args.remotePath});
                return makeToolResult(response);
            }
            default:
                throw new Error(`Unknown tool: ${name}`);
        }
    }

    private sendResponse(response: JsonRpcResponse) {
        const body = JSON.stringify(response);
        if (this.transportMode === 'line') {
            process.stdout.write(`${body}\n`);
            return;
        }

        const encoded = Buffer.from(body, 'utf8');
        const header = Buffer.from(`Content-Length: ${encoded.byteLength}\r\n\r\n`, 'utf8');
        process.stdout.write(Buffer.concat([header, encoded]));
    }

    private sendResult(id: JsonRpcId, result: unknown) {
        this.sendResponse({
            jsonrpc: '2.0',
            id,
            result,
        });
    }

    private sendError(id: JsonRpcId, code: number, message: string, data?: unknown) {
        this.sendResponse({
            jsonrpc: '2.0',
            id,
            error: {
                code,
                message,
                data,
            },
        });
    }

    async handleMessage(message: JsonRpcRequest) {
        const method = message.method;
        const id = message.id ?? null;
        if (!method) {
            if (id !== null) {
                this.sendError(id, -32600, 'Invalid JSON-RPC request.');
            }
            return;
        }

        try {
            switch (method) {
                case 'initialize': {
                    const params = message.params as {protocolVersion?: string} | undefined;
                    this.sendResult(id, {
                        protocolVersion: params?.protocolVersion || DEFAULT_PROTOCOL_VERSION,
                        capabilities: {
                            resources: {},
                            tools: {},
                        },
                        serverInfo: {
                            name: SERVER_NAME,
                            version: this.packageVersion,
                        },
                    });
                    return;
                }
                case 'notifications/initialized':
                    return;
                case 'ping':
                    this.sendResult(id, {});
                    return;
                case 'resources/list': {
                    const metadata = this.readBridgeMetadata();
                    this.sendResult(id, {resources: this.buildResources(metadata)});
                    return;
                }
                case 'resources/templates/list':
                    this.sendResult(id, {resourceTemplates: []});
                    return;
                case 'resources/read': {
                    const params = message.params as {uri?: string} | undefined;
                    if (!params?.uri) {
                        throw new Error('Resource URI is required.');
                    }
                    this.sendResult(id, await this.handleResourceRead(params.uri));
                    return;
                }
                case 'tools/list':
                    this.sendResult(id, {tools: this.buildTools()});
                    return;
                case 'tools/call': {
                    const params = message.params as {name?: string, arguments?: unknown} | undefined;
                    if (!params?.name) {
                        throw new Error('Tool name is required.');
                    }
                    this.sendResult(id, await this.handleToolCall(params.name, params.arguments));
                    return;
                }
                default:
                    this.sendError(id, -32601, `Method not found: ${method}`);
                    return;
            }
        } catch (error) {
            this.sendError(
                id,
                -32000,
                error instanceof Error ? error.message : String(error),
            );
        }
    }
}

function findHeaderDelimiter(buffer: Buffer) {
    const standardIndex = buffer.indexOf(HEADER_DELIMITER);
    if (standardIndex >= 0) {
        return {
            index: standardIndex,
            length: HEADER_DELIMITER.length,
        };
    }

    const fallbackIndex = buffer.indexOf(DOUBLE_NEWLINE_DELIMITER);
    if (fallbackIndex >= 0) {
        return {
            index: fallbackIndex,
            length: DOUBLE_NEWLINE_DELIMITER.length,
        };
    }

    return undefined;
}

function parseHeaderContentLength(headerText: string) {
    const contentLengthHeader = headerText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.toLowerCase().startsWith('content-length:'));
    if (!contentLengthHeader) {
        return undefined;
    }
    const value = Number(contentLengthHeader.split(':').slice(1).join(':').trim());
    return Number.isFinite(value) && value >= 0 ? value : undefined;
}

function writeProtocolError(message: string, transportMode: TransportMode) {
    const response: JsonRpcResponse = {
        jsonrpc: '2.0',
        id: null,
        error: {
            code: -32700,
            message,
        },
    };
    const body = JSON.stringify(response);
    if (transportMode === 'line') {
        process.stdout.write(`${body}\n`);
        return;
    }
    const encoded = Buffer.from(body, 'utf8');
    const header = Buffer.from(`Content-Length: ${encoded.byteLength}\r\n\r\n`, 'utf8');
    process.stdout.write(Buffer.concat([header, encoded]));
}

function detectTransportMode(buffer: Buffer): TransportMode | undefined {
    const trimmed = buffer.toString('utf8').trimStart();
    if (!trimmed) {
        return undefined;
    }
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        return 'line';
    }
    if (/^content-length\s*:/i.test(trimmed)) {
        return 'header';
    }
    return undefined;
}

function consumeLineJsonMessages(
    buffer: Buffer,
    onMessage: (message: JsonRpcRequest) => void,
    onError: (message: string) => void,
) {
    let remaining = buffer;
    while (remaining.length > 0) {
        const newlineIndex = remaining.indexOf('\n');
        if (newlineIndex < 0) {
            break;
        }

        const line = remaining.subarray(0, newlineIndex).toString('utf8').trim();
        remaining = remaining.subarray(newlineIndex + 1);
        if (!line) {
            continue;
        }

        try {
            onMessage(JSON.parse(line) as JsonRpcRequest);
        } catch (error) {
            onError(error instanceof Error ? error.message : String(error));
        }
    }

    return remaining;
}

async function main() {
    const server = new OverleafBridgeMcpServer(parseArgs(process.argv.slice(2)));
    let buffer = Buffer.alloc(0);

    process.stdin.on('data', (chunk: Buffer | string) => {
        const nextChunk = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
        buffer = Buffer.concat([buffer, nextChunk]);

        const transportMode = detectTransportMode(buffer);
        if (transportMode) {
            server.setTransportMode(transportMode);
        }

        if (server.getTransportMode() === 'line') {
            buffer = consumeLineJsonMessages(
                buffer,
                (message) => {
                    void server.handleMessage(message);
                },
                (message) => {
                    writeProtocolError(message, 'line');
                },
            );
            return;
        }

        while (buffer.length > 0) {
            const delimiter = findHeaderDelimiter(buffer);
            if (!delimiter) {
                return;
            }

            const headerText = buffer.subarray(0, delimiter.index).toString('utf8');
            const contentLength = parseHeaderContentLength(headerText);
            if (contentLength === undefined) {
                writeProtocolError('Missing Content-Length header.', 'header');
                buffer = Buffer.alloc(0);
                return;
            }

            const messageStart = delimiter.index + delimiter.length;
            const messageEnd = messageStart + contentLength;
            if (buffer.length < messageEnd) {
                return;
            }

            const payloadText = buffer.subarray(messageStart, messageEnd).toString('utf8');
            buffer = buffer.subarray(messageEnd);

            try {
                const message = JSON.parse(payloadText) as JsonRpcRequest;
                void server.handleMessage(message);
            } catch (error) {
                writeProtocolError(error instanceof Error ? error.message : String(error), 'header');
            }
        }
    });
}

void main();
