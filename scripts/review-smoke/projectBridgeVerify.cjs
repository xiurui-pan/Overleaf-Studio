const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const repoRoot = path.resolve(__dirname, '..', '..');
const projectId = process.env.OVERLEAF_PROJECT_ID;
const projectUrl = `https://www.overleaf.com/project/${projectId}`;
const cookieHeaderFromEnv = process.env.OVERLEAF_COOKIE_HEADER;
const browserSession = process.env.OVERLEAF_BROWSER_SESSION || 'overleaf';
const reviewHostPort = Number(process.env.REVIEW_HOST_PORT || '43189');
const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const scratchParent = process.env.REVIEW_SCRATCH_PARENT || (
    process.env.SystemDrive ? `${process.env.SystemDrive}\\` : os.tmpdir()
);
const extensionAliasRoot = process.env.REVIEW_EXTENSION_ALIAS_ROOT || path.join(scratchParent, 'ow-review-bridge', 'extension-src');
const pwcliRunCodePath = process.env.PWCLI_RUN_CODE_PATH || path.join(
    codexHome,
    'skills',
    'overleaf-browser-collab',
    'scripts',
    'pwcli-run-code.ps1',
);
const vscodeExecutablePath = process.env.VSCODE_EXECUTABLE_PATH || path.join(
    process.env.LOCALAPPDATA || '',
    'Programs',
    'Microsoft VS Code',
    'Code.exe',
);

function assertCondition(condition, message) {
    if (!condition) {
        throw new Error(message);
    }
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForJsonFile(filePath, description, predicate, timeoutMs = 45000) {
    const startedAt = Date.now();
    let lastValue;
    while (Date.now() - startedAt < timeoutMs) {
        if (fs.existsSync(filePath)) {
            try {
                lastValue = JSON.parse(fs.readFileSync(filePath, 'utf8'));
                if (predicate(lastValue)) {
                    return lastValue;
                }
            } catch (_error) {
                // Keep polling while the bridge rewrites the JSON file.
            }
        }
        await sleep(1000);
    }

    throw new Error(`Timed out waiting for ${description}\nLast value: ${JSON.stringify(lastValue)}`);
}

function runPowerShellFile(scriptPath, args, options = {}) {
    const result = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args],
        {
            cwd: repoRoot,
            encoding: 'utf8',
            maxBuffer: 20 * 1024 * 1024,
            ...options,
        },
    );

    if (result.error) {
        throw result.error;
    }

    const combined = `${result.stdout || ''}${result.stderr || ''}`;
    if (result.status !== 0) {
        throw new Error(`Command failed (${scriptPath} ${args.join(' ')}):\n${combined}`);
    }

    return combined;
}

function runBrowserCode(source) {
    const normalized = source.replace(/\r?\n\s*/g, ' ').trim();
    const result = spawnSync(
        'npx',
        ['--yes', '--package', '@playwright/cli', 'playwright-cli', '--session', browserSession, 'run-code', normalized],
        {
            cwd: repoRoot,
            encoding: 'utf8',
            maxBuffer: 20 * 1024 * 1024,
        },
    );
    if (result.error) {
        throw result.error;
    }
    const combined = `${result.stdout || ''}${result.stderr || ''}`;
    if (result.status !== 0) {
        throw new Error(`Command failed (run-code):\n${combined}`);
    }
    return combined;
}

function parseRunCodeResult(output) {
    const match = output.match(/### Result\r?\n([\s\S]*?)(?:\r?\n### |\s*$)/);
    assertCondition(match, `Failed to parse Playwright result from output:\n${output}`);
    return JSON.parse(match[1].trim());
}

function browserGetCookieHeader() {
    const output = runBrowserCode(
        `async function(page) {
            const header = (await page.context().cookies())
                .filter((cookie) => cookie.domain.includes('overleaf.com'))
                .map((cookie) => cookie.name + '=' + cookie.value)
                .join('; ');
            return {
                cookieHeader: header,
                title: await page.title(),
                url: page.url(),
            };
        }`,
    );
    return parseRunCodeResult(output);
}

function browserFileState(fileName) {
    return parseRunCodeResult(runBrowserCode(
        `async function(page) {
            await page.goto(${JSON.stringify(projectUrl)});
            await page.waitForLoadState('domcontentloaded');
            await page.waitForTimeout(1500);
            const fileTreeTab = page.getByText('File tree', { exact: true }).first();
            if (await fileTreeTab.count()) {
                await fileTreeTab.click({ timeout: 30000 });
                await page.waitForTimeout(500);
            }
            const fileMatches = page.getByText(${JSON.stringify(fileName)}, { exact: true });
            let fileVisible = false;
            for (let index = 0; index < await fileMatches.count(); index += 1) {
                const candidate = fileMatches.nth(index);
                if (await candidate.isVisible()) {
                    await candidate.click({ timeout: 30000 });
                    await page.waitForTimeout(1200);
                    fileVisible = true;
                    break;
                }
            }
            return {
                fileVisible,
                bodyText: await page.evaluate(() => document.body.innerText),
            };
        }`,
    ));
}

async function waitForBrowserFileState(fileName, predicate, description, timeoutMs = 60000) {
    const startedAt = Date.now();
    let lastState;
    while (Date.now() - startedAt < timeoutMs) {
        lastState = browserFileState(fileName);
        if (predicate(lastState)) {
            return lastState;
        }
        await sleep(1500);
    }
    throw new Error(`Timed out waiting for ${description}\nLast state: ${JSON.stringify(lastState)}`);
}

function requestJson(pathname, payload) {
    return new Promise((resolve, reject) => {
        const request = http.request(
            {
                agent: false,
                hostname: '127.0.0.1',
                port: reviewHostPort,
                method: 'POST',
                path: pathname,
                headers: {
                    'Content-Type': 'application/json',
                },
            },
            (response) => {
                const chunks = [];
                response.on('data', (chunk) => chunks.push(chunk));
                response.on('end', () => {
                    const raw = Buffer.concat(chunks).toString('utf8');
                    const body = raw ? JSON.parse(raw) : {};
                    if (response.statusCode !== 200 || body.ok === false) {
                        reject(new Error(body.error || raw || `Request failed with status ${response.statusCode}`));
                        return;
                    }
                    resolve(body.data);
                });
            },
        );

        request.on('error', reject);
        request.write(JSON.stringify(payload));
        request.end();
    });
}

async function invokeHost(action, payload = {}) {
    return requestJson('/invoke', { action, payload });
}

async function waitForHostReady(timeoutMs = 120000) {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
        try {
            const ready = await new Promise((resolve, reject) => {
                const request = http.request(
                    {
                        agent: false,
                        hostname: '127.0.0.1',
                        port: reviewHostPort,
                        method: 'GET',
                        path: '/health',
                    },
                    (response) => {
                        const chunks = [];
                        response.on('data', (chunk) => chunks.push(chunk));
                        response.on('end', () => {
                            const raw = Buffer.concat(chunks).toString('utf8');
                            const body = raw ? JSON.parse(raw) : {};
                            resolve(response.statusCode === 200 && body.ok === true);
                        });
                    },
                );
                request.on('error', reject);
                request.end();
            });

            if (ready) {
                return;
            }
        } catch (_error) {
            // Keep polling while the host starts.
        }

        await sleep(1000);
    }

    throw new Error('Timed out waiting for the VS Code bridge host to start');
}

function parseMcpStructuredContent(result) {
    if (result && result.structuredContent) {
        return result.structuredContent;
    }
    const text = result?.content?.find((item) => item.type === 'text')?.text;
    return text ? JSON.parse(text) : undefined;
}

function isRetryableBridgeError(message) {
    const normalized = String(message || '').toLowerCase();
    return [
        'client network socket disconnected before secure tls connection was established',
        'econnreset',
        'etimedout',
        'socket hang up',
        'joinleaveepoch mismatch',
    ].some((fragment) => normalized.includes(fragment));
}

async function sendBridgeRequest({
    bridgeRequestPath,
    bridgeResponsePath,
    action,
    payload = {},
    description,
    retryCount = 1,
    retryDelayMs = 1500,
}) {
    let lastResponse;
    let lastError;
    for (let attempt = 1; attempt <= retryCount; attempt += 1) {
        const requestId = `${action}-${Date.now()}-${attempt}`;
        fs.writeFileSync(
            bridgeRequestPath,
            JSON.stringify({
                id: requestId,
                action,
                ...payload,
            }, null, 2),
            'utf8',
        );
        lastResponse = await waitForJsonFile(
            bridgeResponsePath,
            description || `${action} response`,
            (value) => value && value.id === requestId,
        );
        if (lastResponse.ok === true) {
            return lastResponse;
        }

        lastError = new Error(lastResponse.message || `${action} failed`);
        if (attempt < retryCount && isRetryableBridgeError(lastResponse.message)) {
            await sleep(retryDelayMs);
            continue;
        }
        throw lastError;
    }

    throw lastError || new Error(`${action} failed: ${JSON.stringify(lastResponse)}`);
}

function encodeMcpMessage(message) {
    const body = Buffer.from(JSON.stringify(message), 'utf8');
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'utf8');
    return Buffer.concat([header, body]);
}

function createMcpFrameParser(onMessage) {
    let buffer = Buffer.alloc(0);
    return (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length > 0) {
            let delimiterIndex = buffer.indexOf('\r\n\r\n');
            let delimiterLength = 4;
            if (delimiterIndex < 0) {
                delimiterIndex = buffer.indexOf('\n\n');
                delimiterLength = 2;
            }
            if (delimiterIndex < 0) {
                return;
            }

            const headerText = buffer.subarray(0, delimiterIndex).toString('utf8');
            const contentLengthMatch = headerText.match(/Content-Length:\s*(\d+)/i);
            if (!contentLengthMatch) {
                throw new Error(`MCP frame missing Content-Length header: ${headerText}`);
            }
            const contentLength = Number(contentLengthMatch[1]);
            const bodyStart = delimiterIndex + delimiterLength;
            const bodyEnd = bodyStart + contentLength;
            if (buffer.length < bodyEnd) {
                return;
            }

            const body = buffer.subarray(bodyStart, bodyEnd).toString('utf8');
            buffer = buffer.subarray(bodyEnd);
            onMessage(JSON.parse(body));
        }
    };
}

function startMcpClient(bridgeMetadataPath) {
    const serverPath = path.join(repoRoot, 'out', 'mcp', 'overleafBridgeMcp.js');
    const child = spawn(process.execPath, [serverPath, '--bridge', bridgeMetadataPath], {
        cwd: repoRoot,
        stdio: ['pipe', 'pipe', 'inherit'],
    });

    let nextId = 0;
    const pending = new Map();
    const handleChunk = createMcpFrameParser((message) => {
        if (message.id === undefined || message.id === null) {
            return;
        }
        const request = pending.get(message.id);
        if (!request) {
            return;
        }
        pending.delete(message.id);
        if (message.error) {
            request.reject(new Error(message.error.message || JSON.stringify(message.error)));
            return;
        }
        request.resolve(message.result);
    });
    child.stdout.on('data', handleChunk);

    child.on('exit', (code, signal) => {
        for (const request of pending.values()) {
            request.reject(new Error(`MCP server exited before replying (code=${code}, signal=${signal})`));
        }
        pending.clear();
    });

    const call = (method, params = undefined) => new Promise((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, { resolve, reject });
        child.stdin.write(encodeMcpMessage({
            jsonrpc: '2.0',
            id,
            method,
            params,
        }));
    });

    const notify = (method, params = undefined) => {
        child.stdin.write(encodeMcpMessage({
            jsonrpc: '2.0',
            method,
            params,
        }));
    };

    return {
        async initialize() {
            const result = await call('initialize', {
                protocolVersion: '2024-11-05',
                clientInfo: {
                    name: 'project-bridge-verify',
                    version: '1.0.0',
                },
                capabilities: {},
            });
            notify('notifications/initialized', {});
            return result;
        },
        call,
        async close() {
            lines.close();
            child.stdin.end();
            if (!child.killed) {
                child.kill();
            }
        },
    };
}

function ensureExtensionAlias() {
    fs.mkdirSync(path.dirname(extensionAliasRoot), { recursive: true });
    if (fs.existsSync(extensionAliasRoot)) {
        return;
    }
    fs.symlinkSync(repoRoot, extensionAliasRoot, 'junction');
}

async function main() {
    assertCondition(projectId, 'OVERLEAF_PROJECT_ID is required');

    ensureExtensionAlias();
    const browserIdentity = cookieHeaderFromEnv ?
        { cookieHeader: cookieHeaderFromEnv, source: 'env' } :
        browserGetCookieHeader();
    assertCondition(browserIdentity.cookieHeader.includes('overleaf_session2='), 'Expected an Overleaf session cookie');

    const hostProcess = spawn(
        process.execPath,
        [path.join(__dirname, 'startHost.cjs')],
        {
            cwd: repoRoot,
            env: {
                ...process.env,
                OVERLEAF_PROJECT_ID: projectId,
                OVERLEAF_COOKIE_HEADER: browserIdentity.cookieHeader,
                REVIEW_HOST_PORT: String(reviewHostPort),
                REVIEW_EXTENSION_ROOT: extensionAliasRoot,
                VSCODE_EXECUTABLE_PATH: vscodeExecutablePath,
            },
            stdio: 'inherit',
        },
    );

    let bridgeTempRemotePath;
    let mcpClient;
    const cleanup = async () => {
        try {
            if (mcpClient) {
                await mcpClient.close().catch(() => undefined);
            }
            if (bridgeTempRemotePath) {
                await invokeHost('deleteRemoteTextFile', { remotePath: bridgeTempRemotePath }).catch(() => undefined);
            }
            await invokeHost('shutdown');
        } catch (_error) {
            // The host may already be gone.
        }

        if (!hostProcess.killed) {
            hostProcess.kill();
        }
    };

    try {
        await waitForHostReady();

        const docsResult = await invokeHost('listDocs');
        const projectSnapshotA = await invokeHost('copyProjectSnapshotPath');
        const exportRoot = projectSnapshotA.clipboard;
        assertCondition(exportRoot && fs.existsSync(exportRoot), 'Project export folder was not created');
        assertCondition(fs.statSync(exportRoot).isDirectory(), 'Project export path is not a directory');

        const sampleDocs = docsResult.docs.slice(0, Math.min(docsResult.docs.length, 3));
        for (const doc of sampleDocs) {
            const exportedPath = path.join(exportRoot, doc.path.replace(/^\//, '').replace(/\//g, path.sep));
            assertCondition(
                fs.existsSync(exportedPath),
                `Project export does not include ${doc.path}`,
            );
        }

        const sentinel = '[codex-project-snapshot-overwrite-check]';
        const cvPath = path.join(exportRoot, 'CV.tex');
        assertCondition(fs.existsSync(cvPath), 'Exported project is missing CV.tex');
        fs.writeFileSync(cvPath, sentinel, 'utf8');

        const projectSnapshotB = await invokeHost('copyProjectSnapshotPath');
        assertCondition(projectSnapshotB.clipboard === exportRoot, 'Project export path changed across repeated exports');
        const refreshedContent = fs.readFileSync(cvPath, 'utf8');
        assertCondition(!refreshedContent.includes(sentinel), 'Project export did not overwrite the previous file');
        assertCondition(refreshedContent.includes('\\documentclass'), 'Overwritten project export content is invalid');

        const copiedBridgeMetadata = await invokeHost('copyBridgeMetadataPath');
        const bridgeMetadata = await invokeHost('readBridgeMetadata');
        assertCondition(copiedBridgeMetadata.clipboard && fs.existsSync(copiedBridgeMetadata.clipboard), 'Bridge metadata path was not copied or written');
        assertCondition(
            copiedBridgeMetadata.clipboard === bridgeMetadata.exportMetadataPath,
            'Copied bridge metadata path does not match the exported metadata file',
        );
        assertCondition(fs.existsSync(bridgeMetadata.bridgeMetadataPath), 'Shared bridge.json was not written');
        assertCondition(bridgeMetadata.exportMetadata.exportRoot === exportRoot, 'Export metadata did not point at the stable export root');
        assertCondition(bridgeMetadata.bridgeMetadata.exportRoot === exportRoot, 'Shared bridge metadata did not point at the stable export root');
        assertCondition(bridgeMetadata.exportMetadata.projectId === projectId, 'Bridge metadata project id mismatch');
        assertCondition(
            bridgeMetadata.exportMetadata.manifestPath.endsWith('.overleaf-workshop-sync.json'),
            'Bridge metadata manifest path is missing the sync manifest',
        );
        assertCondition(
            bridgeMetadata.exportMetadata.mirrorSyncStatus && typeof bridgeMetadata.exportMetadata.mirrorSyncStatus.state === 'string',
            'Bridge metadata is missing mirror sync status details',
        );
        assertCondition(
            bridgeMetadata.exportMetadata.snapshotDirectories &&
            fs.existsSync(path.dirname(bridgeMetadata.bridgeMetadataPath)),
            'Bridge metadata snapshot directories were not recorded',
        );
        assertCondition(
            typeof bridgeMetadata.exportMetadata.bridgeRequestPath === 'string' &&
            typeof bridgeMetadata.exportMetadata.bridgeResponsePath === 'string',
            'Bridge metadata is missing the bridge request/response paths',
        );
        assertCondition(
            bridgeMetadata.exportMetadata.binaryPolicy &&
            bridgeMetadata.exportMetadata.binaryPolicy.renameExistingBinary === true &&
            bridgeMetadata.exportMetadata.binaryPolicy.createBinary === true &&
            bridgeMetadata.exportMetadata.binaryPolicy.overwriteBinary === true &&
            bridgeMetadata.exportMetadata.binaryPolicy.autoSyncBinary === false,
            'Bridge metadata is missing the binary sync policy',
        );
        assertCondition(
            bridgeMetadata.exportMetadata.reviewSnapshot &&
            typeof bridgeMetadata.exportMetadata.reviewSnapshot.bridgePath === 'string' &&
            typeof bridgeMetadata.exportMetadata.reviewSnapshot.projectPath === 'string',
            'Bridge metadata is missing the review snapshot paths',
        );
        assertCondition(
            fs.existsSync(bridgeMetadata.exportMetadata.reviewSnapshot.bridgePath) &&
            fs.existsSync(bridgeMetadata.exportMetadata.reviewSnapshot.projectPath),
            'Review snapshot JSON was not written to the bridge/export locations',
        );

        const initialReviewSnapshot = JSON.parse(
            fs.readFileSync(bridgeMetadata.exportMetadata.reviewSnapshot.projectPath, 'utf8'),
        );
        assertCondition(initialReviewSnapshot.projectId === projectId, 'Review snapshot project id mismatch');
        assertCondition(initialReviewSnapshot.formatVersion === 2, 'Review snapshot format version mismatch');
        assertCondition(
            Array.isArray(initialReviewSnapshot.files) && initialReviewSnapshot.files.length > 0,
            'Review snapshot did not include any files',
        );
        assertCondition(
            initialReviewSnapshot.files.every((file) => Array.isArray(file.openThreads) && Array.isArray(file.resolvedThreads)),
            'Review snapshot did not separate open/resolved threads per file',
        );
        const baselineReviewThread = initialReviewSnapshot.files
            .flatMap((file) => [...(file.openThreads || []), ...(file.resolvedThreads || [])])
            .find((thread) => (thread.messages || []).some((message) => message.content === '邮箱需要改'));
        assertCondition(baselineReviewThread, 'Review snapshot did not include the baseline thread');
        assertCondition(
            baselineReviewThread.remotePath === '/CV.tex',
            'Review snapshot baseline thread path mismatch',
        );
        assertCondition(
            (baselineReviewThread.messages || []).some((message) => message.authorName === 'Xiurui Pan'),
            'Review snapshot baseline author mismatch',
        );
        assertCondition(
            baselineReviewThread.anchor &&
            typeof baselineReviewThread.anchor.offset === 'number' &&
            typeof baselineReviewThread.anchor.startLine === 'number' &&
            typeof baselineReviewThread.anchor.startColumn === 'number',
            'Review snapshot baseline anchor is incomplete',
        );

        const refreshRequestId = `bridge-refresh-${Date.now()}`;
        fs.writeFileSync(
            bridgeMetadata.exportMetadata.bridgeRequestPath,
            JSON.stringify({ id: refreshRequestId, action: 'refreshStatus' }, null, 2),
            'utf8',
        );
        const refreshResponse = await waitForJsonFile(
            bridgeMetadata.exportMetadata.bridgeResponsePath,
            'bridge refreshStatus response',
            (value) => value && value.id === refreshRequestId && value.ok === true && value.snapshot,
        );
        assertCondition(refreshResponse.snapshot.status, 'Bridge refreshStatus response did not include a mirror sync snapshot');

        const exportReviewsRequestId = `bridge-export-reviews-${Date.now()}`;
        fs.writeFileSync(
            bridgeMetadata.exportMetadata.bridgeRequestPath,
            JSON.stringify({ id: exportReviewsRequestId, action: 'exportReviews', forceRefresh: true }, null, 2),
            'utf8',
        );
        const exportReviewsResponse = await waitForJsonFile(
            bridgeMetadata.exportMetadata.bridgeResponsePath,
            'bridge exportReviews response',
            (value) => value && value.id === exportReviewsRequestId,
        );
        assertCondition(exportReviewsResponse.ok === true, `Bridge exportReviews request failed: ${exportReviewsResponse.message}`);
        assertCondition(
            exportReviewsResponse.reviewSnapshot &&
            fs.existsSync(exportReviewsResponse.reviewSnapshot.projectPath),
            'Bridge exportReviews response did not expose the review snapshot path',
        );
        const refreshedReviewSnapshot = JSON.parse(
            fs.readFileSync(exportReviewsResponse.reviewSnapshot.projectPath, 'utf8'),
        );
        assertCondition(
            refreshedReviewSnapshot.threadCount >= 1 &&
            refreshedReviewSnapshot.files.some((file) => file.remotePath === '/CV.tex') &&
            refreshedReviewSnapshot.files.every((file) => Array.isArray(file.openThreads) && Array.isArray(file.resolvedThreads)),
            'Bridge exportReviews snapshot content is incomplete',
        );

        mcpClient = startMcpClient(bridgeMetadata.exportMetadataPath);
        const initializeResult = await mcpClient.initialize();
        assertCondition(
            initializeResult && initializeResult.serverInfo && initializeResult.serverInfo.name === 'overleaf-workshop-bridge',
            'MCP initialize did not return the expected server info',
        );
        const mcpResources = await mcpClient.call('resources/list');
        const resourceUris = (mcpResources.resources || []).map((resource) => resource.uri);
        assertCondition(
            resourceUris.includes('overleaf-workshop://project/metadata') &&
            resourceUris.includes('overleaf-workshop://project/reviews') &&
            resourceUris.includes('overleaf-workshop://project/reviews/open') &&
            resourceUris.includes('overleaf-workshop://project/reviews/resolved'),
            'MCP resources/list did not expose the expected bridge resources',
        );

        const openReviewResource = await mcpClient.call('resources/read', {
            uri: 'overleaf-workshop://project/reviews/open',
        });
        const openReviewSnapshot = JSON.parse(openReviewResource.contents[0].text);
        assertCondition(
            openReviewSnapshot.openThreadCount >= 1 &&
            openReviewSnapshot.files.every((file) => Array.isArray(file.openThreads) && file.resolvedThreads.length === 0),
            'MCP open review resource did not isolate unresolved threads',
        );

        const resolvedReviewResource = await mcpClient.call('resources/read', {
            uri: 'overleaf-workshop://project/reviews/resolved',
        });
        const resolvedReviewSnapshot = JSON.parse(resolvedReviewResource.contents[0].text);
        assertCondition(
            resolvedReviewSnapshot.resolvedThreadCount >= 1 &&
            resolvedReviewSnapshot.files.every((file) => Array.isArray(file.resolvedThreads) && file.openThreads.length === 0),
            'MCP resolved review resource did not isolate resolved threads',
        );

        const mcpTools = await mcpClient.call('tools/list');
        const toolNames = (mcpTools.tools || []).map((tool) => tool.name);
        assertCondition(
            toolNames.includes('get_reviews') &&
            toolNames.includes('refresh_status') &&
            toolNames.includes('export_reviews'),
            'MCP tools/list did not expose the expected bridge tools',
        );

        const getReviewsTool = parseMcpStructuredContent(await mcpClient.call('tools/call', {
            name: 'get_reviews',
            arguments: {
                state: 'open',
                remotePath: '/CV.tex',
            },
        }));
        assertCondition(
            getReviewsTool.openThreadCount >= 1 &&
            getReviewsTool.files.every((file) => file.remotePath === '/CV.tex' && file.resolvedThreads.length === 0),
            'MCP get_reviews did not return the filtered open-review snapshot',
        );

        const exportReviewsTool = parseMcpStructuredContent(await mcpClient.call('tools/call', {
            name: 'export_reviews',
            arguments: {
                forceRefresh: true,
            },
        }));
        assertCondition(
            exportReviewsTool.reviewSnapshot &&
            fs.existsSync(exportReviewsTool.reviewSnapshot.projectPath),
            'MCP export_reviews did not return the regenerated review snapshot path',
        );

        const bridgeStamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
        const bridgeTempFileName = `codex-bridge-${bridgeStamp}.tex`;
        bridgeTempRemotePath = `/${bridgeTempFileName}`;
        fs.writeFileSync(path.join(exportRoot, bridgeTempFileName), [
            '\\documentclass{article}',
            '\\begin{document}',
            `% [codex-bridge ${bridgeStamp}] sync-approved`,
            '\\end{document}',
            '',
        ].join('\n'), 'utf8');
        const approveResponse = await sendBridgeRequest({
            bridgeRequestPath: bridgeMetadata.exportMetadata.bridgeRequestPath,
            bridgeResponsePath: bridgeMetadata.exportMetadata.bridgeResponsePath,
            action: 'setApproval',
            payload: {
                approved: true,
                remotePaths: [bridgeTempRemotePath],
            },
            description: 'bridge setApproval response',
        });
        assertCondition(approveResponse.ok === true, `Bridge setApproval request failed: ${approveResponse.message}`);
        assertCondition(
            Array.isArray(approveResponse.snapshot?.approvedTargets) &&
            approveResponse.snapshot.approvedTargets.some((target) => target.remotePath === bridgeTempRemotePath),
            'Bridge setApproval response did not expose the approved mirror target',
        );
        const syncResponse = await sendBridgeRequest({
            bridgeRequestPath: bridgeMetadata.exportMetadata.bridgeRequestPath,
            bridgeResponsePath: bridgeMetadata.exportMetadata.bridgeResponsePath,
            action: 'syncApproved',
            description: 'bridge syncApproved response',
            retryCount: 3,
        });
        assertCondition(syncResponse.ok === true, `Bridge syncApproved request failed: ${syncResponse.message}`);
        const syncedBridgeFile = await invokeHost('readRemoteTextFile', { remotePath: bridgeTempRemotePath });
        assertCondition(
            typeof syncedBridgeFile.content === 'string' && syncedBridgeFile.content.includes(`[codex-bridge ${bridgeStamp}] sync-approved`),
            'Bridge syncApproved request did not update Overleaf',
        );
        const bridgeBrowserState = await waitForBrowserFileState(
            bridgeTempFileName,
            (state) => state.fileVisible && state.bodyText.includes(`[codex-bridge ${bridgeStamp}] sync-approved`),
            'bridge syncApproved browser state',
        );
        assertCondition(
            bridgeBrowserState.fileVisible && bridgeBrowserState.bodyText.includes(`[codex-bridge ${bridgeStamp}] sync-approved`),
            'Bridge syncApproved request did not show up in the browser editor',
        );

        const projectBridge = await invokeHost('bridgeSnapshot', { kind: 'project' });
        assertCondition(projectBridge.snapshotUri && fs.existsSync(projectBridge.snapshotUri), 'Project Codex snapshot was not created');
        const bridgeContent = fs.readFileSync(projectBridge.snapshotUri, 'utf8');
        assertCondition(bridgeContent.includes('# Overleaf read-only project snapshot'), 'Project Codex snapshot header is missing');
        assertCondition(
            projectBridge.commands.includes('overleaf-workshop.collaboration.copyProjectSnapshotPath'),
            'Project snapshot copy command is not registered',
        );
        assertCondition(
            projectBridge.commands.includes('overleaf-workshop.collaboration.addProjectSnapshotToCodex'),
            'Project snapshot Codex command is not registered',
        );

        const report = {
            projectId,
            docCount: docsResult.docs.length,
            exportRoot,
            codexSnapshotPath: projectBridge.snapshotUri,
            bridgeMetadataPath: bridgeMetadata.exportMetadataPath,
            bridgeRootMetadataPath: bridgeMetadata.bridgeMetadataPath,
            bridgeRequestPath: bridgeMetadata.exportMetadata.bridgeRequestPath,
            bridgeResponsePath: bridgeMetadata.exportMetadata.bridgeResponsePath,
            reviewSnapshotPath: bridgeMetadata.exportMetadata.reviewSnapshot.projectPath,
            sharedReviewSnapshotPath: bridgeMetadata.exportMetadata.reviewSnapshot.bridgePath,
            sampleDocs: sampleDocs.map((doc) => doc.path),
            status: 'passed',
        };

        const outputDir = path.join(repoRoot, 'output', 'review-smoke');
        fs.mkdirSync(outputDir, { recursive: true });
        fs.writeFileSync(path.join(outputDir, 'project-bridge-report.json'), JSON.stringify(report, null, 2), 'utf8');
        console.log('[project-bridge] verification passed');
    } finally {
        await cleanup();
    }
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
