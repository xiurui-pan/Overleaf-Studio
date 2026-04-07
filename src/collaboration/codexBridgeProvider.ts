import * as crypto from 'crypto';
import * as DiffMatchPatch from 'diff-match-patch';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { OUTPUT_FOLDER_NAME, ROOT_NAME } from '../consts';
import { parseUri, VirtualFileSystem } from '../core/remoteFileSystemProvider';
import {
    MirrorSyncActivityEntry,
    MirrorSyncIssueGroupSnapshot,
    MirrorSyncIssueSnapshot,
    MirrorSyncPanelFileSnapshot,
    MirrorSyncPanelProvider,
    MirrorSyncPanelSnapshot,
    MirrorSyncPanelTarget,
} from './mirrorSyncPanelProvider';
import {
    MirrorSyncCodeLensEntry,
    MirrorSyncCodeLensProvider,
} from './mirrorSyncCodeLensProvider';
import { ReviewExportSnapshot, ReviewPanelProvider } from './reviewPanelProvider';
import { buildQuotedContext, findApproximateQuotedLocation, rebaseQuotedLocationThroughDiff } from './reviewQuotedLocation';

type ActiveTarget = {
    editor: vscode.TextEditor,
    remotePath: string,
};

type SnapshotTarget = {
    remotePath: string,
    editor?: vscode.TextEditor,
};

type SnapshotResult = {
    snapshotUri: vscode.Uri,
    target: SnapshotTarget,
};

type SnapshotKind = 'file' | 'selection' | 'project';

type ProjectSnapshotEntry = {
    remotePath: string,
    content?: string,
    language: string,
    skippedReason?: string,
};

type RemoteProjectFile = {
    remotePath: string,
    content: Uint8Array,
    entityType: 'doc' | 'file',
    modifiedAt?: number,
};

type SyncManifestEntry = {
    remotePath: string,
    entityType: 'doc' | 'file',
    text: boolean,
    hash: string,
    modifiedAt?: number,
};

type SyncManifest = {
    version: 1,
    serverName: string,
    projectId: string,
    projectName: string,
    updatedAt: string,
    files: SyncManifestEntry[],
};

type LocalMirrorFile = {
    remotePath: string,
    content: Uint8Array,
    isText: boolean,
    modifiedAt?: number,
};

type SyncIssue = {
    remotePath: string,
    reason: string,
};

type SyncTextBlock = {
    id: string,
    remotePath: string,
    start: number,
    end: number,
    oldText: string,
    newText: string,
    lineStart: number,
    lineEnd: number,
    oldLineCount: number,
    newLineStart: number,
    newLineEnd: number,
    newLineCount: number,
    preview: string,
};

type ProjectSyncUpdate = LocalMirrorFile & {
    entityType: 'doc' | 'file',
    hash: string,
    baseContent: Uint8Array,
    blocks?: SyncTextBlock[],
};

type ProjectSyncCreate = LocalMirrorFile & {
    entityType: 'doc' | 'file',
    hash: string,
};

type ProjectSyncRename = {
    fromRemotePath: string,
    toRemotePath: string,
    entityType: 'doc' | 'file',
    hash: string,
};

type SyncQuickPickTarget =
    | {
        kind: 'update',
        remotePath: string,
        blockId?: string,
    }
    | {
        kind: 'create',
        remotePath: string,
    }
    | {
        kind: 'rename',
        remotePath: string,
        previousRemotePath: string,
    }
    | {
        kind: 'delete',
        remotePath: string,
    };

type SyncQuickPickItem = vscode.QuickPickItem & {
    target?: SyncQuickPickTarget,
};

type ProjectSyncPlan = {
    updates: ProjectSyncUpdate[],
    creates: ProjectSyncCreate[],
    renames: ProjectSyncRename[],
    deletes: SyncManifestEntry[],
    alreadyCurrent: SyncManifestEntry[],
    conflicts: SyncIssue[],
    unsupported: SyncIssue[],
    stale: SyncIssue[],
    unchangedCount: number,
};

type PreparedProjectSyncPlan = {
    exportRoot: vscode.Uri,
    manifest: SyncManifest,
    plan: ProjectSyncPlan,
};

type SyncSelectionPromptOptions = {
    title: string,
    placeHolder: string,
    confirmLabel: string,
    confirmMessage: string,
    progressTitle: string,
    emptySelectionMessage: string,
    noEffectSelectionMessage: string,
    pickAllByDefault: boolean,
};

type SyncSelectionPromptResult = {
    selectedPlan: ProjectSyncPlan,
    selectedTargets: SyncQuickPickTarget[],
    totalSelectableChanges: number,
};

type SyncMirrorTargetsOptions = {
    confirm?: boolean,
    showMessage?: boolean,
};

type SyncPreviewDocument = {
    beforeUri: vscode.Uri,
    afterUri: vscode.Uri,
    beforeContent: string,
    afterContent: string,
    title: string,
    key: string,
};

type MirrorSyncMode = 'legacy' | 'auto';

type MirrorSyncState = 'legacy' | 'initializing' | 'syncing' | 'ready' | 'review' | 'error';

type PrepareProjectSyncOptions = {
    interactive: boolean,
    progressTitle?: string,
};

type AutoSyncPushPlan = {
    autoPlan: ProjectSyncPlan,
    blockedPlan: Pick<ProjectSyncPlan, 'creates' | 'renames' | 'deletes' | 'conflicts' | 'unsupported' | 'stale'>,
};

type RemoteMirrorWrite = {
    remotePath: string,
    content: Uint8Array,
    entityType: 'doc' | 'file',
};

type RemoteMirrorRefreshPlan = {
    writes: RemoteMirrorWrite[],
    renames: ProjectSyncRename[],
    deletes: string[],
    manifest: SyncManifest,
    conflicts: SyncIssue[],
};

type BridgeMetadata = {
    version: 1,
    generatedAt: string,
    serverName: string,
    serverUrl: string,
    projectId: string,
    projectName: string,
    exportRoot: string,
    manifestPath: string,
    bridgeRoot: string,
    mirrorSyncMode: MirrorSyncMode,
    mirrorSyncStatus: MirrorSyncStatusSnapshot,
    bridgeRequestPath: string,
    bridgeResponsePath: string,
    binaryPolicy: {
        renameExistingBinary: boolean,
        createBinary: boolean,
        overwriteBinary: boolean,
        autoSyncBinary: boolean,
    },
    snapshotDirectories: {
        files: string,
        selections: string,
        project: string,
    },
    reviewSnapshot: BridgeReviewSnapshot,
};

function parseTimestampNumber(value?: string | number) {
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : undefined;
    }
    if (typeof value !== 'string' || value.length === 0) {
        return undefined;
    }
    const timestamp = Date.parse(value);
    return Number.isNaN(timestamp) ? undefined : timestamp;
}

type BridgeReviewSnapshot = {
    formatVersion: 1,
    bridgePath: string,
    projectPath: string,
    generatedAt: string,
    fileCount: number,
    threadCount: number,
    openThreadCount: number,
    resolvedThreadCount: number,
    unavailableReason?: string,
};

type ReviewAnchorSnapshot = {
    remotePath: string,
    offset: number,
    length: number,
    quotedText: string,
    beforeContext: string,
    afterContext: string,
};

type BridgeRequest =
    | {
        id: string,
        action: 'refreshStatus',
    }
    | {
        id: string,
        action: 'syncApproved',
        targets?: MirrorSyncPanelTarget[],
        remotePaths?: string[],
    }
    | {
        id: string,
        action: 'keepLocal',
        remotePath: string,
    }
    | {
        id: string,
        action: 'keepRemote',
        remotePath: string,
    }
    | {
        id: string,
        action: 'setApproval',
        approved: boolean,
        targets?: MirrorSyncPanelTarget[],
        remotePaths?: string[],
    }
    | {
        id: string,
        action: 'exportReviews',
        forceRefresh?: boolean,
    };

type BridgeResponse = {
    id: string,
    ok: boolean,
    message: string,
    snapshot?: MirrorSyncPanelSnapshot,
    reviewSnapshot?: BridgeReviewSnapshot,
};

type EnsureProjectMirrorOptions = {
    interactive: boolean,
    progressTitle?: string,
    createdMessage?: string,
};

type EnsureProjectMirrorResult = {
    rootUri: vscode.Uri,
    manifest: SyncManifest,
    created: boolean,
};

type MirrorSyncStatusSnapshot = {
    mode: MirrorSyncMode,
    state: MirrorSyncState,
    detail?: string,
    hasProjectMirror: boolean,
    pendingReviewCount: number,
    text: string,
    tooltip: string,
};

function stripCodiconText(value: string) {
    return value.replace(/\$\([^)]+\)\s*/g, '').trim();
}

export class CodexBridgeProvider {
    private readonly textExtensions = new Set([
        '.bbx', '.bib', '.bst', '.cbx', '.cfg', '.cls', '.ctx', '.csv', '.def',
        '.json', '.ltx', '.lua', '.md', '.markdown', '.pgf', '.py', '.sh', '.sty',
        '.svg', '.tex', '.tikz', '.toml', '.tsv', '.txt', '.xml', '.yaml', '.yml',
    ]);
    private readonly syncManifestFileName = '.overleaf-workshop-sync.json';
    private readonly bridgeMetadataFileName = '.overleaf-workshop-bridge.json';
    private readonly reviewSnapshotFileName = '.overleaf-workshop-reviews.json';
    private readonly syncPreviewScheme = `${ROOT_NAME}-sync-preview`;
    private readonly syncPreviewContent = new Map<string, string>();
    private readonly syncPreviewEmitter = new vscode.EventEmitter<vscode.Uri>();
    private readonly runtimeDisposables: vscode.Disposable[] = [];
    private readonly mirrorStatusBar: vscode.StatusBarItem;
    private readonly mirrorOutputChannel: vscode.OutputChannel;
    private readonly mirrorSyncPanel: MirrorSyncPanelProvider;
    private readonly mirrorSyncCodeLensProvider: MirrorSyncCodeLensProvider;
    private activeSyncPreviewKey?: string;
    private cachedProjectExportRoot?: vscode.Uri;
    private autoSyncMode?: MirrorSyncMode;
    private autoSyncDisposables: vscode.Disposable[] = [];
    private mirrorSyncRefreshTask?: Promise<void>;
    private suppressMirrorSyncConfigEvents = 0;
    private localAutoSyncTask?: NodeJS.Timeout;
    private localMirrorPollTask?: NodeJS.Timeout;
    private localMirrorFingerprint?: string;
    private remoteAutoSyncTask?: NodeJS.Timeout;
    private autoSyncQueueRunning = false;
    private pendingAutoPush = false;
    private pendingRemotePull = false;
    private readonly recentLocalDeletionTimestamps = new Map<string, number>();
    private readonly recentRemoteMutationTimestamps = new Map<string, number>();
    private readonly recentRemoteDeletionTimestamps = new Map<string, number>();
    private mutedLocalMirrorUntil = 0;
    private mutedRemoteUntil = 0;
    private lastAutoSyncWarning?: string;
    private autoSyncActivityVersion = 0;
    private deferredLocalAutoPushTask?: NodeJS.Timeout;
    private deferredLocalAutoPushPending = false;
    private mirrorStatusState: MirrorSyncState = 'legacy';
    private mirrorStatusDetail?: string;
    private mirrorHasProjectMirror = false;
    private pendingReviewCount = 0;
    private mirrorActivitySerial = 0;
    private readonly mirrorActivity: MirrorSyncActivityEntry[] = [];
    private latestMirrorSyncPlan?: PreparedProjectSyncPlan;
    private readonly forcedLocalPaths = new Set<string>();
    private bridgeRequestWatcher?: fs.FSWatcher;
    private bridgeRequestPollTask?: NodeJS.Timeout;
    private lastProcessedBridgeRequestId?: string;
    private bridgeRequestInFlight = false;

    private logAutoSyncDebug(_message: string) {}

    private markAutoSyncActivity() {
        this.autoSyncActivityVersion += 1;
    }

    constructor(
        private readonly vfs: VirtualFileSystem,
        private readonly context: vscode.ExtensionContext,
        private readonly reviewPanel?: ReviewPanelProvider,
    ) {
        this.mirrorStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, -3);
        this.mirrorOutputChannel = vscode.window.createOutputChannel(vscode.l10n.t('Overleaf Mirror Sync'));
        this.mirrorSyncPanel = new MirrorSyncPanelProvider(this);
        this.mirrorSyncCodeLensProvider = new MirrorSyncCodeLensProvider(this);
        this.updateMirrorStatusBar();
        this.runtimeDisposables.push(
            this.mirrorSyncPanel.onDidChangeApproval(() => this.mirrorSyncCodeLensProvider.refresh()),
            vscode.languages.registerCodeLensProvider({scheme: 'file'}, this.mirrorSyncCodeLensProvider),
            vscode.workspace.onDidChangeConfiguration((event) => {
                if (event.affectsConfiguration(`${ROOT_NAME}.mirrorSync.mode`) && this.suppressMirrorSyncConfigEvents === 0) {
                    void this.queueMirrorSyncModeRefresh(false);
                }
            }),
            vscode.workspace.onDidSaveTextDocument((document) => {
                if (document.uri.scheme === 'file') {
                    this.scheduleMirrorSyncPanelRefresh();
                }
                if (!this.isAutoSyncEnabled()) {
                    return;
                }
                void (async () => {
                    if (document.uri.scheme === ROOT_NAME) {
                        this.scheduleAutoPush(120);
                        return;
                    }
                    if (document.uri.scheme !== 'file') {
                        return;
                    }
                    if (await this.isProjectMirrorDocument(document.uri)) {
                        this.scheduleAutoPush(120);
                    }
                })();
            }),
        );
        void this.ensureBridgeRequestWatcher();
        void this.queueMirrorSyncModeRefresh(false);
    }

    dispose() {
        this.clearAutoSyncRuntime();
        this.localAutoSyncTask && clearTimeout(this.localAutoSyncTask);
        this.localMirrorPollTask && clearInterval(this.localMirrorPollTask);
        this.remoteAutoSyncTask && clearTimeout(this.remoteAutoSyncTask);
        this.deferredLocalAutoPushTask && clearTimeout(this.deferredLocalAutoPushTask);
        this.bridgeRequestPollTask && clearInterval(this.bridgeRequestPollTask);
        this.bridgeRequestWatcher?.close();
        this.syncPreviewEmitter.dispose();
        this.mirrorSyncCodeLensProvider.dispose();
        this.mirrorSyncPanel.dispose();
        this.mirrorOutputChannel.dispose();
        this.mirrorStatusBar.dispose();
        while (this.runtimeDisposables.length > 0) {
            this.runtimeDisposables.pop()?.dispose();
        }
    }

    private sanitizeSegment(value: string) {
        const sanitized = value
            .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
            .replace(/[. ]+$/g, '')
            .trim();
        return sanitized || 'untitled';
    }

    private async ensureCodexReady() {
        const codexExtension = vscode.extensions.getExtension('openai.chatgpt');
        if (!codexExtension) {
            const openExtensions = vscode.l10n.t('Open Extensions');
            const selection = await vscode.window.showErrorMessage(
                vscode.l10n.t('Codex for VS Code is not installed.'),
                openExtensions,
            );
            if (selection === openExtensions) {
                await vscode.commands.executeCommand('workbench.extensions.search', 'openai.chatgpt');
            }
            return false;
        }

        if (!codexExtension.isActive) {
            await codexExtension.activate();
        }

        return true;
    }

    private getActiveTarget(requireSelection: boolean): ActiveTarget | undefined {
        const editor = vscode.window.activeTextEditor;
        if (!editor || editor.document.uri.scheme !== ROOT_NAME) {
            vscode.window.showErrorMessage(
                vscode.l10n.t('Open an Overleaf file first.'),
            );
            return undefined;
        }

        if (requireSelection && editor.selection.isEmpty) {
            vscode.window.showErrorMessage(
                vscode.l10n.t('Select some Overleaf text first.'),
            );
            return undefined;
        }

        const {pathParts} = parseUri(editor.document.uri);
        return {
            editor,
            remotePath: `/${pathParts.join('/')}`,
        };
    }

    private getFenceLanguageFromId(languageId: string | undefined, remotePath: string) {
        switch (languageId) {
            case 'latex':
            case 'tex':
            case 'bibtex':
            case 'markdown':
            case 'json':
            case 'yaml':
            case 'plaintext':
                return languageId === 'plaintext' ? 'text' : languageId;
        }

        const extension = path.posix.extname(remotePath).slice(1).toLowerCase();
        return extension || 'text';
    }

    private getFenceLanguage(document: vscode.TextDocument, remotePath: string) {
        return this.getFenceLanguageFromId(document.languageId, remotePath);
    }

    private async getBridgeProjectRoot() {
        const root = vscode.Uri.joinPath(
            this.context.globalStorageUri,
            'codex-bridge',
            this.sanitizeSegment(this.vfs.serverName),
            this.sanitizeSegment(`${this.vfs.projectName}-${this.vfs.projectId}`),
        );
        await vscode.workspace.fs.createDirectory(root);
        return root;
    }

    private async getProjectExportRoot() {
        if (this.cachedProjectExportRoot) {
            return this.cachedProjectExportRoot;
        }
        const root = await this.getBridgeProjectRoot();
        this.cachedProjectExportRoot = vscode.Uri.joinPath(root, 'project-export');
        return this.cachedProjectExportRoot;
    }

    private async isProjectMirrorDocument(uri: vscode.Uri) {
        if (uri.scheme !== 'file') {
            return false;
        }
        const exportRoot = await this.getProjectExportRoot();
        const rootPath = path.resolve(exportRoot.fsPath);
        const candidatePath = path.resolve(uri.fsPath);
        return candidatePath === rootPath || candidatePath.startsWith(`${rootPath}${path.sep}`);
    }

    private async getBridgeRequestUri() {
        const bridgeRoot = await this.getBridgeProjectRoot();
        return vscode.Uri.joinPath(bridgeRoot, 'bridge-request.json');
    }

    private async getBridgeResponseUri() {
        const bridgeRoot = await this.getBridgeProjectRoot();
        return vscode.Uri.joinPath(bridgeRoot, 'bridge-response.json');
    }

    private async ensureBridgeRequestWatcher() {
        const requestUri = await this.getBridgeRequestUri();
        const responseUri = await this.getBridgeResponseUri();
        await vscode.workspace.fs.writeFile(responseUri, new TextEncoder().encode('{}'));
        if (!this.bridgeRequestWatcher) {
            this.bridgeRequestWatcher = fs.watch(path.dirname(requestUri.fsPath), (_eventType, fileName) => {
                if (fileName && path.basename(fileName.toString()) !== path.basename(requestUri.fsPath)) {
                    return;
                }
                void this.processBridgeRequestFile();
            });
        }
        if (!this.bridgeRequestPollTask) {
            this.bridgeRequestPollTask = setInterval(() => {
                void this.processBridgeRequestFile();
            }, 1200);
        }
        await this.processBridgeRequestFile();
    }

    private async writeBridgeResponse(response: BridgeResponse) {
        const responseUri = await this.getBridgeResponseUri();
        await vscode.workspace.fs.writeFile(
            responseUri,
            new TextEncoder().encode(JSON.stringify({
                ...response,
                respondedAt: new Date().toISOString(),
            }, null, 2)),
        );
    }

    private collectTargetsForRemotePath(plan: ProjectSyncPlan, remotePath: string) {
        const targets: MirrorSyncPanelTarget[] = [];
        const update = plan.updates.find((item) => item.remotePath === remotePath);
        if (update) {
            const blocks = update.isText ? this.buildTextSyncBlocks(update) : [];
            if (blocks.length > 0) {
                targets.push(...blocks.map((block) => ({
                    kind: 'update' as const,
                    remotePath,
                    blockId: block.id,
                })));
            } else {
                targets.push({
                    kind: 'update',
                    remotePath,
                });
            }
        }
        if (plan.creates.some((item) => item.remotePath === remotePath)) {
            targets.push({
                kind: 'create',
                remotePath,
            });
        }
        if (plan.renames.some((item) => item.toRemotePath === remotePath)) {
            const rename = plan.renames.find((item) => item.toRemotePath === remotePath)!;
            targets.push({
                kind: 'rename',
                remotePath: rename.toRemotePath,
                previousRemotePath: rename.fromRemotePath,
            });
        }
        if (plan.deletes.some((item) => item.remotePath === remotePath)) {
            targets.push({
                kind: 'delete',
                remotePath,
            });
        }
        return targets;
    }

    private async resolveBridgeTargets(
        request: Pick<Extract<BridgeRequest, {action: 'syncApproved'}>, 'targets' | 'remotePaths'>,
    ) {
        const prepared = await this.prepareProjectSyncPlan({interactive: false});
        if (!prepared) {
            return [];
        }

        if (request.targets && request.targets.length > 0) {
            return request.targets;
        }

        const remotePaths = request.remotePaths?.length ? request.remotePaths : prepared.plan.updates
            .map((item) => item.remotePath)
            .concat(prepared.plan.creates.map((item) => item.remotePath))
            .concat(prepared.plan.renames.map((item) => item.toRemotePath))
            .concat(prepared.plan.deletes.map((item) => item.remotePath));
        return remotePaths.flatMap((remotePath) => this.collectTargetsForRemotePath(prepared.plan, remotePath));
    }

    private async resolveBridgeSyncTargets(request: Extract<BridgeRequest, {action: 'syncApproved'}>) {
        if (request.targets?.length || request.remotePaths?.length) {
            return this.resolveBridgeTargets(request);
        }
        return this.mirrorSyncPanel.getApprovedTargets();
    }

    private async resolveBridgeApprovalTargets(request: Extract<BridgeRequest, {action: 'setApproval'}>) {
        return this.resolveBridgeTargets(request);
    }

    private async processBridgeRequestFile() {
        if (this.bridgeRequestInFlight) {
            return;
        }

        this.bridgeRequestInFlight = true;
        try {
            const requestUri = await this.getBridgeRequestUri();
            let rawRequest: Uint8Array;
            try {
                rawRequest = await vscode.workspace.fs.readFile(requestUri);
            } catch {
                return;
            }

            const parsed = JSON.parse(this.decodeText(rawRequest)) as BridgeRequest | undefined;
            if (!parsed?.id || parsed.id === this.lastProcessedBridgeRequestId) {
                return;
            }
            this.lastProcessedBridgeRequestId = parsed.id;

            let response: BridgeResponse = {
                id: parsed.id,
                ok: false,
                message: vscode.l10n.t('Unsupported bridge request.'),
                snapshot: await this.loadMirrorSyncPanelSnapshot().catch(() => undefined),
            };
            try {
                switch (parsed.action) {
                    case 'refreshStatus': {
                        await this.mirrorSyncPanel.refresh();
                        response = {
                            id: parsed.id,
                            ok: true,
                            message: vscode.l10n.t('Mirror status refreshed.'),
                            snapshot: await this.loadMirrorSyncPanelSnapshot(),
                        };
                        break;
                    }
                    case 'syncApproved': {
                        const targets = await this.resolveBridgeSyncTargets(parsed);
                        if (targets.length === 0) {
                            response = {
                                id: parsed.id,
                                ok: false,
                                message: vscode.l10n.t('No reviewed mirror targets matched the bridge request.'),
                                snapshot: await this.loadMirrorSyncPanelSnapshot(),
                            };
                            break;
                        }

                        const synced = await this.syncMirrorSyncTargets(targets, {
                            confirm: false,
                            showMessage: false,
                        });
                        response = {
                            id: parsed.id,
                            ok: synced,
                            message: synced ? vscode.l10n.t('Requested mirror targets synced.') : vscode.l10n.t('The requested mirror targets did not change Overleaf.'),
                            snapshot: await this.loadMirrorSyncPanelSnapshot(),
                        };
                        break;
                    }
                    case 'keepLocal': {
                        const kept = await this.keepLocalMirrorIssue({
                            kind: 'conflict',
                            remotePath: parsed.remotePath,
                            reason: vscode.l10n.t('Bridge request'),
                        }, {confirm: false, showMessage: false});
                        response = {
                            id: parsed.id,
                            ok: kept,
                            message: kept ? vscode.l10n.t('Kept the local mirror version.') : vscode.l10n.t('The local mirror version could not be applied.'),
                            snapshot: await this.loadMirrorSyncPanelSnapshot(),
                        };
                        break;
                    }
                    case 'keepRemote': {
                        const kept = await this.keepRemoteMirrorIssue({
                            kind: 'conflict',
                            remotePath: parsed.remotePath,
                            reason: vscode.l10n.t('Bridge request'),
                        }, {confirm: false, showMessage: false});
                        response = {
                            id: parsed.id,
                            ok: kept,
                            message: kept ? vscode.l10n.t('Kept the Overleaf version.') : vscode.l10n.t('The Overleaf version could not be restored.'),
                            snapshot: await this.loadMirrorSyncPanelSnapshot(),
                        };
                        break;
                    }
                    case 'setApproval': {
                        const targets = await this.resolveBridgeApprovalTargets(parsed);
                        if (targets.length === 0) {
                            response = {
                                id: parsed.id,
                                ok: false,
                                message: vscode.l10n.t('No mirror targets matched the approval request.'),
                                snapshot: await this.loadMirrorSyncPanelSnapshot(),
                            };
                            break;
                        }

                        await this.mirrorSyncPanel.setApprovedTargets(targets, parsed.approved);
                        response = {
                            id: parsed.id,
                            ok: true,
                            message: parsed.approved ?
                                vscode.l10n.t('Requested mirror targets approved.') :
                                vscode.l10n.t('Requested mirror targets unapproved.'),
                            snapshot: await this.loadMirrorSyncPanelSnapshot(),
                        };
                        break;
                    }
                    case 'exportReviews': {
                        const ensured = await this.ensureProjectMirrorReady({interactive: false});
                        if (!ensured) {
                            response = {
                                id: parsed.id,
                                ok: false,
                                message: vscode.l10n.t('The local project mirror is unavailable.'),
                                snapshot: await this.loadMirrorSyncPanelSnapshot().catch(() => undefined),
                            };
                            break;
                        }

                        const reviewSnapshot = await this.writeReviewSnapshotArtifacts(ensured.rootUri, parsed.forceRefresh);
                        response = {
                            id: parsed.id,
                            ok: true,
                            message: vscode.l10n.t('Review snapshot exported.'),
                            snapshot: await this.loadMirrorSyncPanelSnapshot(),
                            reviewSnapshot,
                        };
                        break;
                    }
                }
            } catch (error) {
                response = {
                    id: parsed.id,
                    ok: false,
                    message: error instanceof Error ? error.message : String(error),
                    snapshot: await this.loadMirrorSyncPanelSnapshot().catch(() => undefined),
                };
            }

            await this.writeBridgeResponse(response);
        } finally {
            this.bridgeRequestInFlight = false;
        }
    }

    private getBridgeManifestUri(exportRoot: vscode.Uri) {
        return vscode.Uri.joinPath(exportRoot, this.bridgeMetadataFileName);
    }

    private getProjectReviewSnapshotUri(exportRoot: vscode.Uri) {
        return vscode.Uri.joinPath(exportRoot, this.reviewSnapshotFileName);
    }

    private getBridgeReviewSnapshotUri(bridgeRoot: vscode.Uri) {
        return vscode.Uri.joinPath(bridgeRoot, 'reviews.json');
    }

    private buildFallbackReviewSnapshot(exportRoot: vscode.Uri, reason: string): ReviewExportSnapshot {
        return {
            formatVersion: 2,
            exportedAt: new Date().toISOString(),
            serverName: this.vfs.serverName,
            projectId: this.vfs.projectId,
            projectName: this.vfs.projectName,
            exportRoot: exportRoot.fsPath,
            unsupportedReason: reason,
            fileCount: 0,
            threadCount: 0,
            openThreadCount: 0,
            resolvedThreadCount: 0,
            files: [],
        };
    }

    private async writeReviewSnapshotArtifacts(exportRoot: vscode.Uri, forceRefresh: boolean = false): Promise<BridgeReviewSnapshot> {
        const bridgeRoot = await this.getBridgeProjectRoot();
        const bridgeUri = this.getBridgeReviewSnapshotUri(bridgeRoot);
        const projectUri = this.getProjectReviewSnapshotUri(exportRoot);
        let snapshot: ReviewExportSnapshot;
        try {
            snapshot = this.reviewPanel ?
                await this.reviewPanel.exportReviewSnapshot({exportRoot, forceRefresh}) :
                this.buildFallbackReviewSnapshot(exportRoot, vscode.l10n.t('Review export is unavailable because the review panel is not attached.'));
        } catch (error) {
            snapshot = this.buildFallbackReviewSnapshot(
                exportRoot,
                error instanceof Error ? error.message : String(error),
            );
        }

        const encoded = new TextEncoder().encode(JSON.stringify(snapshot, null, 2));
        await vscode.workspace.fs.writeFile(bridgeUri, encoded);
        await vscode.workspace.fs.writeFile(projectUri, encoded);
        return {
            formatVersion: 1,
            bridgePath: bridgeUri.fsPath,
            projectPath: projectUri.fsPath,
            generatedAt: snapshot.exportedAt,
            fileCount: snapshot.fileCount,
            threadCount: snapshot.threadCount,
            openThreadCount: snapshot.openThreadCount,
            resolvedThreadCount: snapshot.resolvedThreadCount,
            unavailableReason: snapshot.unsupportedReason,
        };
    }

    private async buildBridgeMetadata(
        exportRoot: vscode.Uri,
        manifest: SyncManifest,
        reviewSnapshot: BridgeReviewSnapshot,
    ): Promise<BridgeMetadata> {
        const bridgeRoot = await this.getBridgeProjectRoot();
        const status = this.getMirrorSyncStatusSnapshot();
        return {
            version: 1,
            generatedAt: new Date().toISOString(),
            serverName: this.vfs.serverName,
            serverUrl: `https://${this.vfs.serverName}/`,
            projectId: this.vfs.projectId,
            projectName: this.vfs.projectName,
            exportRoot: exportRoot.fsPath,
            manifestPath: this.getSyncManifestUri(exportRoot).fsPath,
            bridgeRoot: bridgeRoot.fsPath,
            mirrorSyncMode: this.getMirrorSyncMode(),
            mirrorSyncStatus: status,
            bridgeRequestPath: vscode.Uri.joinPath(bridgeRoot, 'bridge-request.json').fsPath,
            bridgeResponsePath: vscode.Uri.joinPath(bridgeRoot, 'bridge-response.json').fsPath,
            binaryPolicy: {
                renameExistingBinary: true,
                createBinary: true,
                overwriteBinary: true,
                autoSyncBinary: true,
            },
            snapshotDirectories: {
                files: vscode.Uri.joinPath(bridgeRoot, 'files').fsPath,
                selections: vscode.Uri.joinPath(bridgeRoot, 'selections').fsPath,
                project: vscode.Uri.joinPath(bridgeRoot, 'project-snapshot').fsPath,
            },
            reviewSnapshot,
        };
    }

    private async writeBridgeMetadata(exportRoot: vscode.Uri, manifest: SyncManifest) {
        const reviewSnapshot = await this.writeReviewSnapshotArtifacts(exportRoot);
        const metadata = await this.buildBridgeMetadata(exportRoot, manifest, reviewSnapshot);
        const encoded = new TextEncoder().encode(JSON.stringify(metadata, null, 2));
        const bridgeRoot = await this.getBridgeProjectRoot();
        await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(bridgeRoot, 'bridge.json'), encoded);
        await vscode.workspace.fs.writeFile(this.getBridgeManifestUri(exportRoot), encoded);
    }

    async readBridgeMetadata() {
        const ensured = await this.ensureProjectMirrorReady({
            interactive: false,
        });
        if (!ensured) {
            return undefined;
        }
        await this.writeBridgeMetadata(ensured.rootUri, ensured.manifest);
        const exportMetadata = JSON.parse(
            new TextDecoder().decode(await vscode.workspace.fs.readFile(this.getBridgeManifestUri(ensured.rootUri))),
        ) as BridgeMetadata;
        const bridgeRoot = await this.getBridgeProjectRoot();
        const bridgeMetadata = JSON.parse(
            new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(bridgeRoot, 'bridge.json'))),
        ) as BridgeMetadata;
        return {
            exportMetadata,
            bridgeMetadata,
            exportMetadataPath: this.getBridgeManifestUri(ensured.rootUri).fsPath,
            bridgeMetadataPath: vscode.Uri.joinPath(bridgeRoot, 'bridge.json').fsPath,
        };
    }

    private getMirrorSyncMode(): MirrorSyncMode {
        const configured = vscode.workspace.getConfiguration(ROOT_NAME).get<string>('mirrorSync.mode');
        return configured === 'auto' ? 'auto' : 'legacy';
    }

    private shouldAutoInitializeMirror() {
        return vscode.workspace.getConfiguration(ROOT_NAME).get<boolean>('mirrorSync.autoInitialize', true);
    }

    private isAutoSyncEnabled() {
        return this.getMirrorSyncMode() === 'auto';
    }

    private updateMirrorStatusBar() {
        const mode = this.getMirrorSyncMode();
        let text = '';
        let detail = this.mirrorStatusDetail;
        let command = `${ROOT_NAME}.collaboration.configureMirrorSyncMode`;
        let backgroundColor: vscode.ThemeColor | undefined;

        switch (this.mirrorStatusState) {
            case 'initializing':
                text = '$(sync~spin) Mirror Init';
                detail = detail || vscode.l10n.t('Preparing the local project mirror.');
                command = `${ROOT_NAME}.collaboration.copyProjectSnapshotPath`;
                break;
            case 'syncing':
                text = '$(sync~spin) Mirror Auto';
                detail = detail || vscode.l10n.t('Applying safe mirror changes automatically.');
                command = `${ROOT_NAME}.collaboration.refreshProjectMirrorFromOverleaf`;
                break;
            case 'ready':
                text = '$(sync) Mirror Auto';
                detail = detail || vscode.l10n.t('Auto Sync is ready.');
                command = `${ROOT_NAME}.collaboration.refreshProjectMirrorFromOverleaf`;
                break;
            case 'review':
                text = this.pendingReviewCount > 0 ?
                    vscode.l10n.t('$(warning) Mirror Review {count}', {count: this.pendingReviewCount}) :
                    '$(warning) Mirror Review';
                detail = detail || vscode.l10n.t('Some mirror changes still need manual review.');
                command = `${ROOT_NAME}.collaboration.reviewProjectMirrorSync`;
                backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
                break;
            case 'error':
                text = '$(error) Mirror Paused';
                detail = detail || vscode.l10n.t('Auto Sync is paused after an error.');
                command = `${ROOT_NAME}.collaboration.configureMirrorSyncMode`;
                backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
                break;
            case 'legacy':
            default:
                text = mode === 'auto' ? '$(history) Mirror Auto' : '$(history) Mirror Review';
                detail = detail || (
                    mode === 'auto' ?
                        vscode.l10n.t('Auto Sync is configured but not active yet.') :
                        vscode.l10n.t('Reviewed sync mode. Changes only go to Overleaf after approval.')
                );
                command = `${ROOT_NAME}.collaboration.configureMirrorSyncMode`;
                break;
        }

        const tooltipLines = [
            `${vscode.l10n.t('Mirror Sync')}: ${mode === 'auto' ? vscode.l10n.t('Auto Sync') : vscode.l10n.t('Legacy review sync')}`,
            this.mirrorHasProjectMirror ?
                vscode.l10n.t('Mirror folder is ready for this project.') :
                vscode.l10n.t('Mirror folder has not been initialized yet.'),
            detail,
        ].filter(Boolean);

        if (this.mirrorStatusState === 'review') {
            tooltipLines.push(vscode.l10n.t('Click to open Review Sync.'));
        } else if (this.mirrorStatusState === 'ready' || this.mirrorStatusState === 'syncing') {
            tooltipLines.push(vscode.l10n.t('Click to refresh the local mirror from Overleaf.'));
        } else {
            tooltipLines.push(vscode.l10n.t('Click to change the mirror sync mode.'));
        }

        this.mirrorStatusBar.text = text;
        this.mirrorStatusBar.tooltip = tooltipLines.join('\n');
        this.mirrorStatusBar.command = command;
        this.mirrorStatusBar.backgroundColor = backgroundColor;
        this.mirrorStatusBar.show();
    }

    private setMirrorStatus(state: MirrorSyncState, detail?: string) {
        const changed = this.mirrorStatusState !== state || this.mirrorStatusDetail !== detail;
        this.mirrorStatusState = state;
        this.mirrorStatusDetail = detail;
        this.updateMirrorStatusBar();
        if (changed && detail) {
            const level: MirrorSyncActivityEntry['level'] = state === 'error' ? 'error' : state === 'review' ? 'warn' : 'info';
            this.recordMirrorActivity(level, `${stripCodiconText(this.mirrorStatusBar.text)} - ${detail}`);
        } else if (changed) {
            this.recordMirrorActivity('info', stripCodiconText(this.mirrorStatusBar.text));
        }
    }

    private setMirrorReadyStatus(detail?: string) {
        this.pendingReviewCount = 0;
        this.setMirrorStatus(this.isAutoSyncEnabled() ? 'ready' : 'legacy', detail);
    }

    private markPendingReview(detail: string, count: number) {
        this.pendingReviewCount = Math.max(count, 1);
        this.setMirrorStatus('review', detail);
    }

    private getPendingReviewCount(plan: Pick<ProjectSyncPlan, 'creates' | 'renames' | 'deletes' | 'conflicts' | 'unsupported' | 'stale'>) {
        return plan.creates.length +
            plan.renames.length +
            plan.deletes.length +
            plan.conflicts.length +
            plan.unsupported.length +
            plan.stale.length;
    }

    private settleMirrorStatusAfterQueue() {
        if (!this.isAutoSyncEnabled()) {
            this.setMirrorStatus('legacy');
            return;
        }
        if (this.mirrorStatusState === 'error') {
            this.updateMirrorStatusBar();
            return;
        }
        if (this.pendingReviewCount > 0) {
            this.setMirrorStatus('review', this.mirrorStatusDetail);
            return;
        }
        if (this.mirrorStatusState === 'ready') {
            this.updateMirrorStatusBar();
            return;
        }
        this.setMirrorStatus('ready');
    }

    private hasOnlyStaleMirrorIssues(plan: {
        updates?: {length: number},
        creates: {length: number},
        renames: {length: number},
        deletes: {length: number},
        conflicts: {length: number},
        unsupported: {length: number},
        stale: {length: number},
    }) {
        return (plan.updates?.length ?? 0) === 0 &&
            plan.creates.length === 0 &&
            plan.renames.length === 0 &&
            plan.deletes.length === 0 &&
            plan.conflicts.length === 0 &&
            plan.unsupported.length === 0 &&
            plan.stale.length > 0;
    }

    getMirrorSyncStatusSnapshot(): MirrorSyncStatusSnapshot {
        this.updateMirrorStatusBar();
        return {
            mode: this.getMirrorSyncMode(),
            state: this.mirrorStatusState,
            detail: this.mirrorStatusDetail,
            hasProjectMirror: this.mirrorHasProjectMirror,
            pendingReviewCount: this.pendingReviewCount,
            text: this.mirrorStatusBar.text,
            tooltip: typeof this.mirrorStatusBar.tooltip === 'string' ? this.mirrorStatusBar.tooltip : '',
        };
    }

    private scheduleMirrorSyncPanelRefresh() {
        this.latestMirrorSyncPlan = undefined;
        this.mirrorSyncCodeLensProvider.refresh();
        void this.mirrorSyncPanel.refresh();
    }

    private recordMirrorActivity(level: MirrorSyncActivityEntry['level'], message: string) {
        const entry: MirrorSyncActivityEntry = {
            id: this.mirrorActivitySerial += 1,
            timestamp: new Date().toLocaleTimeString(),
            level,
            message,
        };
        this.mirrorActivity.unshift(entry);
        if (this.mirrorActivity.length > 20) {
            this.mirrorActivity.length = 20;
        }
        this.mirrorOutputChannel.appendLine(`[${entry.timestamp}] [${level}] ${message}`);
        this.scheduleMirrorSyncPanelRefresh();
    }

    getMirrorSyncActivitySnapshot() {
        return [...this.mirrorActivity];
    }

    showMirrorSyncOutput() {
        this.mirrorOutputChannel.show(true);
    }

    private clearAutoSyncRuntime() {
        this.localAutoSyncTask && clearTimeout(this.localAutoSyncTask);
        this.localMirrorPollTask && clearInterval(this.localMirrorPollTask);
        this.remoteAutoSyncTask && clearTimeout(this.remoteAutoSyncTask);
        this.deferredLocalAutoPushTask && clearTimeout(this.deferredLocalAutoPushTask);
        this.localAutoSyncTask = undefined;
        this.localMirrorPollTask = undefined;
        this.localMirrorFingerprint = undefined;
        this.remoteAutoSyncTask = undefined;
        this.deferredLocalAutoPushTask = undefined;
        this.deferredLocalAutoPushPending = false;
        this.pendingAutoPush = false;
        this.pendingRemotePull = false;
        while (this.autoSyncDisposables.length > 0) {
            this.autoSyncDisposables.pop()?.dispose();
        }
    }

    private muteLocalMirrorEvents(durationMs: number = 1500) {
        this.mutedLocalMirrorUntil = Math.max(this.mutedLocalMirrorUntil, Date.now() + durationMs);
    }

    private muteRemoteEvents(durationMs: number = 2000) {
        this.mutedRemoteUntil = Math.max(this.mutedRemoteUntil, Date.now() + durationMs);
    }

    private areLocalMirrorEventsMuted() {
        return Date.now() < this.mutedLocalMirrorUntil;
    }

    private areRemoteEventsMuted() {
        return Date.now() < this.mutedRemoteUntil;
    }

    private rememberAutoSyncWarning(message?: string) {
        if (!message) {
            this.lastAutoSyncWarning = undefined;
            return false;
        }
        if (this.lastAutoSyncWarning === message) {
            return false;
        }
        this.lastAutoSyncWarning = message;
        return true;
    }

    private scheduleDeferredAutoPushAfterMute() {
        if (!this.isAutoSyncEnabled()) {
            return;
        }
        this.deferredLocalAutoPushPending = true;
        this.markAutoSyncActivity();
        const delayMs = Math.max(0, this.mutedLocalMirrorUntil - Date.now()) + 150;
        this.deferredLocalAutoPushTask && clearTimeout(this.deferredLocalAutoPushTask);
        this.deferredLocalAutoPushTask = setTimeout(() => {
            this.deferredLocalAutoPushTask = undefined;
            if (!this.deferredLocalAutoPushPending || !this.isAutoSyncEnabled()) {
                return;
            }
            this.deferredLocalAutoPushPending = false;
            this.scheduleAutoPush(0);
        }, delayMs);
    }

    private showAutoSyncReviewReminder(message: string, pendingCount: number = 1) {
        this.markPendingReview(message, pendingCount);
        if (!this.rememberAutoSyncWarning(message)) {
            return;
        }

        const reviewAction = vscode.l10n.t('Review Sync');
        const issuesAction = vscode.l10n.t('Open Issues');
        const logAction = vscode.l10n.t('Show Log');
        void vscode.window.showWarningMessage(message, reviewAction, issuesAction, logAction).then((selection) => {
            if (selection === reviewAction) {
                return vscode.commands.executeCommand(`${ROOT_NAME}.collaboration.reviewProjectMirrorSync`);
            }
            if (selection === issuesAction) {
                return vscode.commands.executeCommand(`${ROOT_NAME}.collaboration.reviewMirrorIssues`);
            }
            if (selection === logAction) {
                return vscode.commands.executeCommand(`${ROOT_NAME}.collaboration.showMirrorSyncLog`);
            }
            return undefined;
        });
    }

    private reportAutoSyncError(error: unknown, context: string) {
        const message = error instanceof Error ? error.message : String(error);
        this.logAutoSyncDebug(`${context} failed: ${message}`);
        const warning = vscode.l10n.t('Auto Sync paused after an error during {context}: {message}', {
            context,
            message,
        });
        this.pendingReviewCount = 0;
        this.setMirrorStatus('error', warning);
        if (this.rememberAutoSyncWarning(warning)) {
            vscode.window.showWarningMessage(warning);
        }
    }

    private getSyncManifestMessage(plan: Pick<ProjectSyncPlan, 'conflicts' | 'unsupported' | 'stale'>) {
        const issueParts = [
            plan.conflicts.length ? vscode.l10n.t('conflicts: {items}', {
                items: this.formatIssuePreview(plan.conflicts),
            }) : '',
            plan.unsupported.length ? vscode.l10n.t('unsupported: {items}', {
                items: this.formatIssuePreview(plan.unsupported),
            }) : '',
            plan.stale.length ? vscode.l10n.t('stale mirror: {items}', {
                items: this.formatIssuePreview(plan.stale),
            }) : '',
        ].filter(Boolean);
        return issueParts.length > 0 ? issueParts.join(', ') : undefined;
    }

    private getAutoSyncBlockedMessage(plan: Pick<ProjectSyncPlan, 'creates' | 'renames' | 'deletes' | 'conflicts' | 'unsupported' | 'stale'>) {
        const blockedParts = [
            plan.creates.length ? vscode.l10n.t('new file(s): {items}', {
                items: plan.creates.slice(0, 3).map((item) => path.posix.basename(item.remotePath)).join(', '),
            }) : '',
            plan.renames.length ? vscode.l10n.t('rename/move(s): {items}', {
                items: plan.renames.slice(0, 3).map((item) => path.posix.basename(item.toRemotePath)).join(', '),
            }) : '',
            plan.deletes.length ? vscode.l10n.t('delete(s): {items}', {
                items: plan.deletes.slice(0, 3).map((item) => path.posix.basename(item.remotePath)).join(', '),
            }) : '',
            this.getSyncManifestMessage(plan),
        ].filter(Boolean);
        return blockedParts.length > 0 ? blockedParts.join(', ') : undefined;
    }

    private async getReviewProtectedDeletes(deletions: SyncManifestEntry[]) {
        if (deletions.length === 0) {
            return [];
        }

        const reviewData = await this.vfs.getAllDocumentReviews().catch(() => undefined);
        if (!reviewData) {
            return [];
        }

        const protectedPaths = new Set<string>();
        for (const deletion of deletions) {
            try {
                const resolved = await this.vfs._resolveUri(this.remotePathToUri(deletion.remotePath));
                const docId = resolved.fileType === 'doc' ? resolved.fileEntity?._id : undefined;
                if (!docId) {
                    continue;
                }
                if ((reviewData.ranges[docId]?.comments?.length || 0) > 0) {
                    protectedPaths.add(deletion.remotePath);
                }
            } catch {
                // Ignore missing entities; the normal plan reconciliation will handle them on the next cycle.
            }
        }

        return deletions.filter((deletion) => protectedPaths.has(deletion.remotePath));
    }

    private async getUnsafeReviewAnchorUpdates(
        updates: ProjectSyncUpdate[],
        reviewData?: Awaited<ReturnType<VirtualFileSystem['getAllDocumentReviews']>>,
    ) {
        if (updates.length === 0) {
            return {
                safeUpdates: updates,
                issues: [] as SyncIssue[],
            };
        }

        const safeUpdates: ProjectSyncUpdate[] = [];
        const issues: SyncIssue[] = [];
        for (const update of updates) {
            if (update.entityType !== 'doc' || !update.isText) {
                safeUpdates.push(update);
                continue;
            }

            if (!reviewData) {
                safeUpdates.push(update);
                continue;
            }

            let docId: string | undefined;
            try {
                const resolved = await this.vfs._resolveUri(this.remotePathToUri(update.remotePath));
                docId = resolved.fileType === 'doc' ? resolved.fileEntity?._id : undefined;
            } catch {
                docId = undefined;
            }

            const comments = docId ? (reviewData.ranges[docId]?.comments || []) : [];
            if (comments.length === 0) {
                safeUpdates.push(update);
                continue;
            }

            const baseText = this.decodeText(update.baseContent);
            const localText = this.decodeText(update.content);
            const unsafeAnchor = comments.find((comment) => {
                const initialContext = buildQuotedContext(baseText, comment.op.p, comment.op.c.length);
                const baseLocation = findApproximateQuotedLocation(baseText, comment.op.c, comment.op.p, initialContext);
                if (!baseLocation) {
                    return false;
                }

                const anchor: ReviewAnchorSnapshot = {
                    remotePath: update.remotePath,
                    offset: baseLocation.offset,
                    length: baseLocation.length,
                    quotedText: baseText.slice(baseLocation.offset, baseLocation.offset + baseLocation.length),
                    beforeContext: buildQuotedContext(baseText, baseLocation.offset, baseLocation.length).beforeContext || '',
                    afterContext: buildQuotedContext(baseText, baseLocation.offset, baseLocation.length).afterContext || '',
                };
                const rebased = rebaseQuotedLocationThroughDiff(baseText, localText, anchor.offset, anchor.length);
                if (!rebased) {
                    return true;
                }
                if (!anchor.quotedText || anchor.length === 0) {
                    const contextualPoint = findApproximateQuotedLocation(
                        localText,
                        '',
                        rebased.offset,
                        {
                            beforeContext: anchor.beforeContext,
                            afterContext: anchor.afterContext,
                        },
                    );
                    if (!contextualPoint) {
                        return true;
                    }
                    return Math.abs(contextualPoint.offset - rebased.offset) > 32;
                }
                if (rebased.length <= 0) {
                    return true;
                }

                const rebasedText = localText.slice(rebased.offset, rebased.offset + rebased.length);
                if (!rebasedText) {
                    return true;
                }
                if (rebasedText === anchor.quotedText) {
                    return false;
                }

                const rebasedContext = buildQuotedContext(localText, rebased.offset, rebased.length);
                const confirmed = findApproximateQuotedLocation(
                    localText,
                    rebasedText,
                    rebased.offset,
                    rebasedContext,
                );
                if (confirmed) {
                    return false;
                }

                const contextualFallback = findApproximateQuotedLocation(
                    localText,
                    anchor.quotedText,
                    rebased.offset,
                    {
                        beforeContext: anchor.beforeContext,
                        afterContext: anchor.afterContext,
                    },
                );
                return !contextualFallback;
            });

            if (unsafeAnchor) {
                issues.push({
                    remotePath: update.remotePath,
                    reason: vscode.l10n.t('A review highlight near "{preview}" still needs manual review before Auto Sync can move it safely.', {
                        preview: unsafeAnchor.op.c.replace(/\s+/g, ' ').trim().slice(0, 36) || this.remotePathToRelativePath(update.remotePath),
                    }),
                });
                continue;
            }

            safeUpdates.push(update);
        }

        return {safeUpdates, issues};
    }

    private async buildAutoSyncPushPlan(plan: ProjectSyncPlan): Promise<AutoSyncPushPlan> {
        const reviewData = await this.vfs.getAllDocumentReviews().catch(() => undefined);
        const reviewProtectedDeletes = await this.getReviewProtectedDeletes(plan.deletes);
        const {safeUpdates, issues: anchorIssues} = await this.getUnsafeReviewAnchorUpdates(plan.updates, reviewData);
        const blockedDeletePaths = new Set(reviewProtectedDeletes.map((deletion) => deletion.remotePath));

        return {
            autoPlan: {
                ...plan,
                updates: safeUpdates,
                creates: plan.creates,
                deletes: plan.deletes.filter((deletion) => !blockedDeletePaths.has(deletion.remotePath)),
            },
            blockedPlan: {
                creates: [],
                renames: [],
                deletes: reviewProtectedDeletes,
                conflicts: plan.conflicts,
                unsupported: [...plan.unsupported, ...anchorIssues],
                stale: plan.stale,
            },
        };
    }

    private queueMirrorSyncModeRefresh(showMessage: boolean) {
        const previousTask = this.mirrorSyncRefreshTask ?? Promise.resolve();
        const nextTask = previousTask
            .catch(() => undefined)
            .then(async () => {
                this.logAutoSyncDebug(`refresh queued (showMessage=${showMessage})`);
                await this.refreshMirrorSyncMode(showMessage);
                this.logAutoSyncDebug('refresh completed');
            });
        this.mirrorSyncRefreshTask = nextTask
            .finally(() => {
                if (this.mirrorSyncRefreshTask === nextTask) {
                    this.mirrorSyncRefreshTask = undefined;
                }
            });
        return this.mirrorSyncRefreshTask;
    }

    private async refreshMirrorSyncMode(showMessage: boolean) {
        const nextMode = this.getMirrorSyncMode();
        this.logAutoSyncDebug(`refresh start -> ${nextMode}`);
        if (this.autoSyncMode === nextMode && (nextMode === 'legacy' || this.autoSyncDisposables.length > 0)) {
            this.logAutoSyncDebug('refresh skipped because runtime already matches config');
            return;
        }

        this.clearAutoSyncRuntime();
        this.autoSyncMode = nextMode;
        this.rememberAutoSyncWarning(undefined);
        this.pendingReviewCount = 0;

        if (nextMode === 'legacy') {
            this.setMirrorStatus('legacy');
            if (showMessage) {
                vscode.window.showInformationMessage(
                    vscode.l10n.t('Mirror sync mode set to Legacy review mode.'),
                );
            }
            return;
        }

        try {
            this.logAutoSyncDebug('enabling auto sync runtime');
            this.setMirrorStatus('initializing', vscode.l10n.t('Preparing the local project mirror for Auto Sync.'));
            await this.enableAutoSync();
            this.logAutoSyncDebug('auto sync runtime enabled');
            this.setMirrorReadyStatus(vscode.l10n.t('Auto Sync is watching the local project mirror.'));
            if (showMessage) {
                vscode.window.showInformationMessage(
                    vscode.l10n.t('Mirror sync mode set to Auto Sync. The exported project mirror now syncs automatically when it is safe.'),
                );
            }
        } catch (error) {
            this.autoSyncMode = 'legacy';
            const message = error instanceof Error ? error.message : String(error);
            this.setMirrorStatus('error', vscode.l10n.t('Failed to enable Overleaf auto sync: {message}', {message}));
            vscode.window.showErrorMessage(
                vscode.l10n.t('Failed to enable Overleaf auto sync: {message}', {message}),
            );
        }
    }

    async setMirrorSyncMode(mode: MirrorSyncMode, showMessage: boolean = false) {
        this.logAutoSyncDebug(`setMirrorSyncMode(${mode}) start`);
        if (this.getMirrorSyncMode() !== mode) {
            this.suppressMirrorSyncConfigEvents += 1;
            try {
                await vscode.workspace.getConfiguration(ROOT_NAME).update(
                    'mirrorSync.mode',
                    mode,
                    vscode.ConfigurationTarget.Global,
                );
            } finally {
                this.suppressMirrorSyncConfigEvents = Math.max(0, this.suppressMirrorSyncConfigEvents - 1);
            }
        }

        await this.queueMirrorSyncModeRefresh(showMessage);
        this.logAutoSyncDebug(`setMirrorSyncMode(${mode}) complete`);
        return this.getMirrorSyncMode();
    }

    private async enableAutoSync() {
        this.logAutoSyncDebug('enableAutoSync: ensuring mirror root');
        const ensured = await this.ensureProjectMirrorReady({
            interactive: false,
        });
        if (!ensured) {
            throw new Error(vscode.l10n.t('The local project mirror is unavailable.'));
        }
        const exportRoot = ensured.rootUri;
        this.logAutoSyncDebug(`enableAutoSync: watching ${exportRoot.fsPath}`);
        const scheduleLocalPush = (uri?: vscode.Uri, eventKind: 'change' | 'create' | 'delete' = 'change') => {
            const remotePath = this.getRemotePathFromMirrorUri(exportRoot, uri);
            const candidatePath = uri ? path.basename(uri.fsPath || uri.path) : '';
            if ((candidatePath && this.isIgnoredMirrorMetadataPath(candidatePath)) || (remotePath && this.isIgnoredMirrorMetadataRemotePath(remotePath))) {
                return;
            }
            if (remotePath && eventKind === 'delete') {
                this.recordLocalMirrorDeletion(remotePath);
            }
            if (this.areLocalMirrorEventsMuted()) {
                this.scheduleDeferredAutoPushAfterMute();
                return;
            }
            this.scheduleAutoPush();
        };
        const localFileWatcher = vscode.workspace.createFileSystemWatcher(
            new vscode.RelativePattern(exportRoot, '**'),
        );
        const remoteWatcher = vscode.workspace.createFileSystemWatcher(
            new vscode.RelativePattern(this.vfs.origin, '**'),
        );
        const scheduleRemoteRefresh = (uri: vscode.Uri, eventKind: 'change' | 'create' | 'delete' = 'change') => {
            const remotePath = this.getRemotePathFromAutoSyncUri(uri);
            if (eventKind === 'delete') {
                this.recordRemoteDeletion(remotePath);
            } else {
                this.recordRemoteMutation(remotePath);
            }
            if (this.areRemoteEventsMuted() || this.isIgnoredRemoteAutoSyncUri(uri)) {
                return;
            }
            this.scheduleRemotePull();
        };
        this.autoSyncDisposables.push(
            localFileWatcher,
            localFileWatcher.onDidChange((uri) => scheduleLocalPush(uri, 'change')),
            localFileWatcher.onDidCreate((uri) => scheduleLocalPush(uri, 'create')),
            localFileWatcher.onDidDelete((uri) => scheduleLocalPush(uri, 'delete')),
            remoteWatcher,
            remoteWatcher.onDidChange((uri) => scheduleRemoteRefresh(uri, 'change')),
            remoteWatcher.onDidCreate((uri) => scheduleRemoteRefresh(uri, 'create')),
            remoteWatcher.onDidDelete((uri) => scheduleRemoteRefresh(uri, 'delete')),
        );

        // Reconcile remote changes first, then any local mirror edits that happened while the extension was closed.
        this.pendingRemotePull = true;
        this.pendingAutoPush = true;
        this.logAutoSyncDebug('enableAutoSync: processing initial queue');
        await this.processAutoSyncQueue();
        this.logAutoSyncDebug('enableAutoSync: initial queue finished');
    }

    private isIgnoredRemoteAutoSyncUri(uri: vscode.Uri) {
        return !this.getRemotePathFromAutoSyncUri(uri);
    }

    async waitForAutoSyncIdle(timeoutMs: number = 30000) {
        const startedAt = Date.now();
        let stableSince: number | undefined;
        let lastActivityVersion = this.autoSyncActivityVersion;
        while (Date.now() - startedAt < timeoutMs) {
            if (this.mirrorSyncRefreshTask) {
                stableSince = undefined;
                await Promise.race([
                    this.mirrorSyncRefreshTask,
                    new Promise((resolve) => setTimeout(resolve, 100)),
                ]);
                continue;
            }
            const busy = this.autoSyncQueueRunning ||
                this.pendingAutoPush ||
                this.pendingRemotePull ||
                Boolean(this.localAutoSyncTask) ||
                Boolean(this.remoteAutoSyncTask);
            if (!busy && this.autoSyncActivityVersion === lastActivityVersion) {
                stableSince = stableSince ?? Date.now();
                if (Date.now() - stableSince >= 500) {
                    return true;
                }
            } else {
                stableSince = undefined;
                lastActivityVersion = this.autoSyncActivityVersion;
            }
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error(vscode.l10n.t('Timed out waiting for the mirror auto sync queue to become idle.'));
    }

    private scheduleAutoPush(delayMs: number = 250) {
        if (!this.isAutoSyncEnabled()) {
            return;
        }
        this.markAutoSyncActivity();
        this.pendingAutoPush = true;
        this.localAutoSyncTask && clearTimeout(this.localAutoSyncTask);
        this.localAutoSyncTask = setTimeout(() => {
            this.localAutoSyncTask = undefined;
            this.markAutoSyncActivity();
            void this.processAutoSyncQueue().catch((error) => {
                this.reportAutoSyncError(error, 'local push scheduling');
            });
        }, delayMs);
    }

    private scheduleRemotePull(delayMs: number = 300) {
        if (!this.isAutoSyncEnabled()) {
            return;
        }
        this.markAutoSyncActivity();
        this.pendingRemotePull = true;
        this.remoteAutoSyncTask && clearTimeout(this.remoteAutoSyncTask);
        this.remoteAutoSyncTask = setTimeout(() => {
            this.remoteAutoSyncTask = undefined;
            this.markAutoSyncActivity();
            void this.processAutoSyncQueue().catch((error) => {
                this.reportAutoSyncError(error, 'remote refresh scheduling');
            });
        }, delayMs);
    }

    private async processAutoSyncQueue() {
        if (this.autoSyncQueueRunning || !this.isAutoSyncEnabled()) {
            return;
        }

        this.logAutoSyncDebug(`process queue start (remote=${this.pendingRemotePull}, push=${this.pendingAutoPush})`);
        this.markAutoSyncActivity();
        this.autoSyncQueueRunning = true;
        this.setMirrorStatus('syncing');
        try {
            while (this.isAutoSyncEnabled() && (this.pendingRemotePull || this.pendingAutoPush)) {
                if (this.pendingRemotePull) {
                    this.pendingRemotePull = false;
                    this.markAutoSyncActivity();
                    this.logAutoSyncDebug('process queue: pulling remote changes');
                    await this.pullMirrorFromOverleaf();
                    continue;
                }
                if (this.pendingAutoPush) {
                    this.pendingAutoPush = false;
                    this.markAutoSyncActivity();
                    this.logAutoSyncDebug('process queue: pushing local changes');
                    await this.pushMirrorToOverleaf();
                    continue;
                }
            }
        } catch (error) {
            this.reportAutoSyncError(error, 'the auto sync queue');
        } finally {
            this.autoSyncQueueRunning = false;
            this.markAutoSyncActivity();
            this.logAutoSyncDebug('process queue end');
            this.settleMirrorStatusAfterQueue();
        }
    }

    private getSyncManifestUri(exportRoot: vscode.Uri) {
        return vscode.Uri.joinPath(exportRoot, this.syncManifestFileName);
    }

    private isIgnoredMirrorMetadataPath(fileName: string) {
        const normalized = fileName.replace(/\\/g, '/').replace(/^\/+/, '');
        const baseName = path.posix.basename(normalized);
        return baseName === this.syncManifestFileName ||
            baseName === this.bridgeMetadataFileName ||
            baseName === this.reviewSnapshotFileName;
    }

    private isIgnoredMirrorMetadataRemotePath(remotePath: string) {
        return this.isIgnoredMirrorMetadataPath(this.remotePathToRelativePath(remotePath));
    }

    private sanitizeSyncManifest(manifest: SyncManifest) {
        return {
            ...manifest,
            files: manifest.files
                .filter((entry) => !this.isIgnoredMirrorMetadataRemotePath(entry.remotePath))
                .map((entry) => ({
                    ...entry,
                    modifiedAt: typeof entry.modifiedAt === 'number' && Number.isFinite(entry.modifiedAt) ?
                        entry.modifiedAt :
                        undefined,
                })),
        } satisfies SyncManifest;
    }

    private remotePathToUri(remotePath: string) {
        return this.vfs.pathToUri(...remotePath.split('/').filter(Boolean));
    }

    private remotePathToRelativePath(remotePath?: string) {
        return (remotePath || '').replace(/^\//, '').split('/').join(path.sep);
    }

    private relativePathToRemotePath(relativePath: string) {
        return `/${relativePath.split(path.sep).join('/')}`;
    }

    private isBinarySyncEntity(entityType: 'doc' | 'file', text: boolean) {
        return entityType === 'file' && !text;
    }

    private getManifestUpdatedAt(manifest: SyncManifest) {
        return parseTimestampNumber(manifest.updatedAt) || 0;
    }

    private getBinaryComparisonTimestamp(value: number | undefined, fallback: number) {
        return Number.isFinite(value) ? (value as number) : fallback;
    }

    private shouldPreferLocalBinaryVersion(
        localTimestamp: number | undefined,
        remoteTimestamp: number | undefined,
        fallbackTimestamp: number,
        preferLocalOnTie: boolean = true,
    ) {
        const resolvedLocal = this.getBinaryComparisonTimestamp(localTimestamp, fallbackTimestamp);
        const resolvedRemote = this.getBinaryComparisonTimestamp(remoteTimestamp, fallbackTimestamp);
        if (resolvedLocal === resolvedRemote) {
            return preferLocalOnTie;
        }
        return resolvedLocal > resolvedRemote;
    }

    private getRemotePathFromMirrorUri(exportRoot: vscode.Uri, uri?: vscode.Uri) {
        if (!uri || uri.scheme !== 'file') {
            return undefined;
        }

        const relativePath = path.relative(exportRoot.fsPath, uri.fsPath);
        if (!relativePath || relativePath.startsWith('..')) {
            return undefined;
        }

        if (this.isIgnoredMirrorMetadataPath(relativePath)) {
            return undefined;
        }

        return this.relativePathToRemotePath(relativePath);
    }

    private getRemotePathFromAutoSyncUri(uri?: vscode.Uri) {
        if (!uri || uri.scheme !== ROOT_NAME) {
            return undefined;
        }
        const originPath = this.vfs.origin.path.endsWith('/') ? this.vfs.origin.path : `${this.vfs.origin.path}/`;
        const relativePath = uri.path.startsWith(originPath) ? uri.path.slice(originPath.length) : uri.path.replace(/^\//, '');
        if (!relativePath || relativePath === OUTPUT_FOLDER_NAME || relativePath.startsWith(`${OUTPUT_FOLDER_NAME}/`)) {
            return undefined;
        }
        return `/${relativePath.replace(/\\/g, '/')}`;
    }

    private recordLocalMirrorDeletion(remotePath?: string) {
        if (!remotePath) {
            return;
        }
        this.recentLocalDeletionTimestamps.set(remotePath, Date.now());
    }

    private recordRemoteMutation(remotePath?: string) {
        if (!remotePath) {
            return;
        }
        const now = Date.now();
        this.recentRemoteMutationTimestamps.set(remotePath, now);
        this.recentRemoteDeletionTimestamps.delete(remotePath);
    }

    private recordRemoteDeletion(remotePath?: string) {
        if (!remotePath) {
            return;
        }
        this.recentRemoteDeletionTimestamps.set(remotePath, Date.now());
        this.recentRemoteMutationTimestamps.delete(remotePath);
    }

    private normalizeMirrorSyncTarget(
        value: MirrorSyncPanelTarget | MirrorSyncPanelFileSnapshot | {snapshot?: MirrorSyncPanelTarget | MirrorSyncPanelFileSnapshot} | undefined,
    ) {
        const candidate = (() => {
            if (!value) {
                return undefined;
            }
            const direct = value as MirrorSyncPanelTarget;
            if (typeof direct.kind === 'string' && typeof direct.remotePath === 'string') {
                return direct;
            }

            const snapshot = (value as {snapshot?: MirrorSyncPanelTarget | MirrorSyncPanelFileSnapshot}).snapshot;
            const nestedTarget = snapshot as MirrorSyncPanelTarget | undefined;
            if (nestedTarget && typeof nestedTarget.kind === 'string' && typeof nestedTarget.remotePath === 'string') {
                return nestedTarget;
            }

            const fileSnapshot = (snapshot || value) as MirrorSyncPanelFileSnapshot;
            return fileSnapshot.targets?.[0]?.target;
        })();

        return candidate && typeof candidate.remotePath === 'string' ? candidate : undefined;
    }

    private normalizeMirrorSyncIssue(
        value: MirrorSyncIssueSnapshot | {snapshot?: MirrorSyncIssueSnapshot} | undefined,
    ) {
        const candidate = ((value as {snapshot?: MirrorSyncIssueSnapshot} | undefined)?.snapshot || value) as MirrorSyncIssueSnapshot | undefined;
        return candidate && typeof candidate.remotePath === 'string' && typeof candidate.reason === 'string' ? candidate : undefined;
    }

    private normalizeDocContent(content: Uint8Array) {
        return new TextEncoder().encode(this.decodeText(content).replace(/\r\n/g, '\n'));
    }

    private getComparableContent(content: Uint8Array, entityType: 'doc' | 'file') {
        return entityType === 'doc' ? this.normalizeDocContent(content) : content;
    }

    private hashContent(content: Uint8Array, entityType: 'doc' | 'file') {
        return crypto.createHash('sha256').update(Buffer.from(this.getComparableContent(content, entityType))).digest('hex');
    }

    private isTextDocCandidate(remotePath: string, content: Uint8Array) {
        return this.isLikelyText(remotePath, content);
    }

    private isDefinitelyTextSyncPath(remotePath: string, entityType?: 'doc' | 'file') {
        if (entityType === 'doc') {
            return true;
        }
        return this.textExtensions.has(path.posix.extname(remotePath).toLowerCase());
    }

    private getDirtyOverleafDocuments() {
        return vscode.workspace.textDocuments.filter((document) => document.isDirty && document.uri.scheme === ROOT_NAME);
    }

    provideTextDocumentContent(uri: vscode.Uri) {
        return this.syncPreviewContent.get(uri.toString()) || '';
    }

    private updateSyncPreviewDocument(uri: vscode.Uri, content: string) {
        this.syncPreviewContent.set(uri.toString(), content);
        this.syncPreviewEmitter.fire(uri);
    }

    private async writeSnapshot(kind: SnapshotKind, remotePath: string, fileName: string, content: string) {
        const projectRoot = await this.getBridgeProjectRoot();
        const remoteSegments = remotePath.split('/').filter(Boolean).map((segment) => this.sanitizeSegment(segment));
        const parentUri = vscode.Uri.joinPath(
            projectRoot,
            kind === 'project' ? 'project-snapshot' : kind === 'selection' ? 'selections' : 'files',
            ...remoteSegments.slice(0, -1),
        );
        await vscode.workspace.fs.createDirectory(parentUri);
        const snapshotUri = vscode.Uri.joinPath(parentUri, fileName);
        await vscode.workspace.fs.writeFile(snapshotUri, new TextEncoder().encode(content));
        return snapshotUri;
    }

    private getErrorDetails(error: unknown) {
        const candidate = error as {name?: string, message?: string, code?: string} | undefined;
        return [
            candidate?.name,
            candidate?.code,
            candidate?.message,
            error instanceof Error ? error.message : '',
            String(error || ''),
        ].filter((part, index, parts) => Boolean(part) && parts.indexOf(part) === index).join(' ');
    }

    private isJoinLeaveEpochMismatch(error: unknown) {
        const message = this.getErrorDetails(error);
        return message.includes('joinLeaveEpoch mismatch');
    }

    private isTransientMirrorReadError(error: unknown) {
        const message = this.getErrorDetails(error);
        return message.includes('joinLeaveEpoch mismatch') ||
            message.includes('FileSystemError') ||
            message.includes('EntryNotFound') ||
            message.includes('Connection lost') ||
            message.includes('Unavailable');
    }

    private isTransientMirrorWriteError(error: unknown) {
        const message = this.getErrorDetails(error);
        return this.isTransientMirrorReadError(error) ||
            message.includes('Timeout') ||
            message.includes('Version') ||
            message.includes('stale');
    }

    private async retryMirrorOperation<T>(context: string, callback: () => Promise<T>) {
        let recovered = false;
        for (let attempt = 0; attempt < 3; attempt += 1) {
            try {
                const result = await callback();
                if (recovered) {
                    this.recordMirrorActivity('info', vscode.l10n.t('Recovered after a transient sync error while {context}.', {context}));
                }
                return result;
            } catch (error) {
                if (!this.isTransientMirrorWriteError(error) || attempt >= 2) {
                    throw error;
                }
                recovered = true;
                await new Promise((resolve) => setTimeout(resolve, 250 + (attempt * 200)));
                await this.vfs.init().catch(() => undefined);
            }
        }

        throw new Error(vscode.l10n.t('Failed while {context}.', {context}));
    }

    private async readRemoteFile(remotePath: string) {
        const uri = this.remotePathToUri(remotePath);
        for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
                return await this.vfs.openFile(uri);
            } catch (error) {
                if (!this.isTransientMirrorReadError(error) || attempt >= 1) {
                    throw error;
                }

                // Overleaf can briefly reject reads while the project socket settles after reconnects.
                await new Promise((resolve) => setTimeout(resolve, 200 + (attempt * 150)));
                await this.vfs.init().catch(() => undefined);
            }
        }

        throw new Error(vscode.l10n.t('Failed to read Overleaf file after retrying.'));
    }

    private async readProjectFiles() {
        let lastError: unknown;
        for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
                await this.vfs.init();
                const entries = this.vfs.walk((entity) => entity._type === 'doc' || entity._type === 'file')
                    .filter((entry) => !this.isIgnoredMirrorMetadataRemotePath(entry.path))
                    .sort((left, right) => left.path.localeCompare(right.path));
                const files: RemoteProjectFile[] = [];

                for (const entry of entries) {
                    const remotePath = entry.path;
                    const content = await this.readRemoteFile(remotePath);
                    const fileEntity = entry.entity as { _type?: 'doc' | 'file', created?: string } | undefined;
                    const createdAt = parseTimestampNumber(fileEntity?.created);
                    const observedAt = this.recentRemoteMutationTimestamps.get(remotePath);
                    files.push({
                        remotePath,
                        content,
                        entityType: entry.entity._type as 'doc' | 'file',
                        modifiedAt: observedAt !== undefined && createdAt !== undefined ?
                            Math.max(observedAt, createdAt) :
                            observedAt ?? createdAt,
                    });
                }

                return files;
            } catch (error) {
                lastError = error;
                if (!this.isTransientMirrorReadError(error) || attempt >= 1) {
                    throw error;
                }

                await new Promise((resolve) => setTimeout(resolve, 250 + (attempt * 150)));
            }
        }

        throw lastError;
    }

    private async writeSyncManifest(exportRoot: vscode.Uri, fileEntries: RemoteProjectFile[]) {
        const manifest: SyncManifest = {
            version: 1,
            serverName: this.vfs.serverName,
            projectId: this.vfs.projectId,
            projectName: this.vfs.projectName,
            updatedAt: new Date().toISOString(),
            files: fileEntries
                .filter((entry) => !this.isIgnoredMirrorMetadataRemotePath(entry.remotePath))
                .map((entry) => ({
                    remotePath: entry.remotePath,
                    entityType: entry.entityType,
                    text: this.isTextDocCandidate(entry.remotePath, entry.content),
                    hash: this.hashContent(entry.content, entry.entityType),
                    modifiedAt: entry.modifiedAt,
                }))
                .sort((left, right) => left.remotePath.localeCompare(right.remotePath)),
        };

        const manifestUri = this.getSyncManifestUri(exportRoot);
        await vscode.workspace.fs.writeFile(
            manifestUri,
            new TextEncoder().encode(JSON.stringify(manifest, null, 2)),
        );
    }

    private async readSyncManifest(exportRoot: vscode.Uri) {
        try {
            const raw = await vscode.workspace.fs.readFile(this.getSyncManifestUri(exportRoot));
            const parsed = JSON.parse(this.decodeText(raw)) as SyncManifest;
            if (parsed.version !== 1 || !Array.isArray(parsed.files)) {
                return undefined;
            }
            const sanitized = this.sanitizeSyncManifest(parsed);
            if (sanitized.files.length !== parsed.files.length) {
                await vscode.workspace.fs.writeFile(
                    this.getSyncManifestUri(exportRoot),
                    new TextEncoder().encode(JSON.stringify(sanitized, null, 2)),
                );
            }
            return sanitized;
        } catch {
            return undefined;
        }
    }

    private isCurrentProjectManifest(manifest?: SyncManifest): manifest is SyncManifest {
        return Boolean(
            manifest &&
            manifest.serverName === this.vfs.serverName &&
            manifest.projectId === this.vfs.projectId,
        );
    }

    private isMirrorMetadataUri(uri: vscode.Uri) {
        return this.isIgnoredMirrorMetadataPath(path.basename(uri.fsPath));
    }

    private async ensureProjectMirrorReady(options: EnsureProjectMirrorOptions): Promise<EnsureProjectMirrorResult | undefined> {
        const exportRoot = await this.getProjectExportRoot();
        const manifest = await this.readSyncManifest(exportRoot);
        if (this.isCurrentProjectManifest(manifest)) {
            this.mirrorHasProjectMirror = true;
            await this.writeBridgeMetadata(exportRoot, manifest);
            this.updateMirrorStatusBar();
            return {
                rootUri: exportRoot,
                manifest,
                created: false,
            };
        }

        if (!this.shouldAutoInitializeMirror()) {
            if (options.interactive) {
                vscode.window.showErrorMessage(
                    vscode.l10n.t('Export Project once to create the mirror, or enable automatic mirror initialization in settings.'),
                );
            }
            this.mirrorHasProjectMirror = false;
            this.updateMirrorStatusBar();
            return undefined;
        }

        const previousState = this.mirrorStatusState;
        const previousDetail = this.mirrorStatusDetail;
        this.setMirrorStatus('initializing', options.progressTitle || vscode.l10n.t('Preparing the local project mirror.'));
        try {
            const exported = options.progressTitle ? await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: options.progressTitle,
            }, async () => this.exportProjectFiles()) : await this.exportProjectFiles();
            const nextManifest = await this.readSyncManifest(exported.rootUri);
            if (!this.isCurrentProjectManifest(nextManifest)) {
                throw new Error(vscode.l10n.t('The local project mirror was created, but the sync manifest is missing or stale.'));
            }
            this.mirrorHasProjectMirror = true;
            await this.writeBridgeMetadata(exported.rootUri, nextManifest);
            if (options.interactive && options.createdMessage) {
                vscode.window.showInformationMessage(options.createdMessage);
            }
            this.setMirrorStatus(this.isAutoSyncEnabled() ? 'ready' : previousState, previousDetail);
            return {
                rootUri: exported.rootUri,
                manifest: nextManifest,
                created: true,
            };
        } catch (error) {
            this.mirrorHasProjectMirror = false;
            this.setMirrorStatus(this.isAutoSyncEnabled() ? 'error' : previousState, previousDetail);
            throw error;
        }
    }

    private async listLocalMirrorFiles(exportRoot: vscode.Uri) {
        const files: LocalMirrorFile[] = [];
        const queue: vscode.Uri[] = [exportRoot];

        while (queue.length > 0) {
            const nextUri = queue.shift()!;
            const entries = await vscode.workspace.fs.readDirectory(nextUri);
            for (const [name, fileType] of entries) {
                const childUri = vscode.Uri.joinPath(nextUri, name);
                if (fileType === vscode.FileType.Directory) {
                    queue.push(childUri);
                    continue;
                }
                if (fileType !== vscode.FileType.File) {
                    continue;
                }

                const relativePath = path.relative(exportRoot.fsPath, childUri.fsPath);
                if (this.isIgnoredMirrorMetadataPath(relativePath)) {
                    continue;
                }

                const content = await vscode.workspace.fs.readFile(childUri);
                const stat = await vscode.workspace.fs.stat(childUri);
                files.push({
                    remotePath: this.relativePathToRemotePath(relativePath),
                    content,
                    isText: this.isDefinitelyTextSyncPath(this.relativePathToRemotePath(relativePath)) || this.isTextDocCandidate(relativePath, content),
                    modifiedAt: stat.mtime,
                });
            }
        }

        return files.sort((left, right) => left.remotePath.localeCompare(right.remotePath));
    }

    private async listLocalMirrorDirectories(exportRoot: vscode.Uri) {
        const directories = new Set<string>();
        const queue: vscode.Uri[] = [exportRoot];

        while (queue.length > 0) {
            const nextUri = queue.shift()!;
            const entries = await vscode.workspace.fs.readDirectory(nextUri);
            for (const [name, fileType] of entries) {
                if (fileType !== vscode.FileType.Directory) {
                    continue;
                }

                const childUri = vscode.Uri.joinPath(nextUri, name);
                queue.push(childUri);
                const relativePath = path.relative(exportRoot.fsPath, childUri.fsPath);
                if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
                    continue;
                }
                directories.add(this.relativePathToRemotePath(relativePath));
            }
        }

        return Array.from(directories).sort((left, right) => left.localeCompare(right));
    }

    private async listRemoteProjectDirectories() {
        await this.vfs.init();
        return this.vfs.walk((entity) => entity._type === 'folder')
            .map((entry) => entry.path.replace(/\/$/, '') || '/')
            .filter((remotePath) => remotePath !== '/' && !remotePath.startsWith(`/${OUTPUT_FOLDER_NAME}`))
            .sort((left, right) => left.localeCompare(right));
    }

    private buildFileSnapshot(target: ActiveTarget) {
        const language = this.getFenceLanguage(target.editor.document, target.remotePath);
        const remoteName = path.posix.basename(target.remotePath);
        const content = target.editor.document.getText();
        return {
            fileName: `${this.sanitizeSegment(remoteName)}.overleaf-readonly.md`,
            content: [
                '# Overleaf read-only snapshot',
                '',
                `- Project: ${this.vfs.projectName}`,
                `- Remote file: \`${target.remotePath}\``,
                `- Captured at: ${new Date().toLocaleString()}`,
                '- Sync: This snapshot is for Codex context only and does not write back to Overleaf.',
                '',
                '## File contents',
                '',
                `\`\`\`${language}`,
                content,
                '```',
                '',
            ].join('\n'),
        };
    }

    private buildSelectionSnapshot(target: ActiveTarget) {
        const language = this.getFenceLanguage(target.editor.document, target.remotePath);
        const remoteName = path.posix.basename(target.remotePath);
        const selection = target.editor.selection;
        const startLine = selection.start.line + 1;
        const endLine = selection.end.line + 1;
        const selectedText = target.editor.document.getText(selection);
        const lines = target.editor.document.getText().split(/\r?\n/);
        const contextStartLine = Math.max(1, startLine - 3);
        const contextEndLine = Math.min(lines.length, endLine + 3);
        const surroundingContext = lines.slice(contextStartLine - 1, contextEndLine).join('\n');

        return {
            fileName: `${this.sanitizeSegment(remoteName)}.selection.overleaf-readonly.md`,
            content: [
                '# Overleaf read-only selection snapshot',
                '',
                `- Project: ${this.vfs.projectName}`,
                `- Remote file: \`${target.remotePath}\``,
                `- Selected lines: ${startLine}-${endLine}`,
                `- Captured at: ${new Date().toLocaleString()}`,
                '- Sync: This snapshot is for Codex context only and does not write back to Overleaf.',
                '',
                '## Selected text',
                '',
                `\`\`\`${language}`,
                selectedText,
                '```',
                '',
                `## Surrounding context (${contextStartLine}-${contextEndLine})`,
                '',
                `\`\`\`${language}`,
                surroundingContext,
                '```',
                '',
            ].join('\n'),
        };
    }

    private isLikelyText(remotePath: string, content: Uint8Array) {
        const extension = path.posix.extname(remotePath).toLowerCase();
        if (this.textExtensions.has(extension)) {
            return true;
        }

        const sample = content.subarray(0, Math.min(content.length, 4096));
        let suspiciousBytes = 0;
        for (const byte of sample) {
            if (byte === 0) {
                return false;
            }
            if (byte === 9 || byte === 10 || byte === 13) {
                continue;
            }
            if ((byte >= 1 && byte <= 8) || (byte >= 11 && byte <= 12) || (byte >= 14 && byte <= 31) || byte === 127) {
                suspiciousBytes += 1;
            }
        }

        return suspiciousBytes / Math.max(sample.length, 1) < 0.02;
    }

    private decodeText(content: Uint8Array) {
        return new TextDecoder('utf-8').decode(content);
    }

    private async getProjectSnapshotEntries() {
        await this.vfs.init();

        const candidates = this.vfs.walk((entity) => entity._type === 'doc' || entity._type === 'file')
            .sort((left, right) => left.path.localeCompare(right.path));
        const entries: ProjectSnapshotEntry[] = [];

        for (const entry of candidates) {
            const remotePath = entry.path;
            const content = await vscode.workspace.fs.readFile(this.vfs.pathToUri(remotePath));
            const language = this.getFenceLanguageFromId(undefined, remotePath);
            if (!this.isLikelyText(remotePath, content)) {
                entries.push({
                    remotePath,
                    language,
                    skippedReason: 'Skipped binary or non-text content.',
                });
                continue;
            }

            entries.push({
                remotePath,
                language,
                content: this.decodeText(content),
            });
        }

        return entries;
    }

    private async buildProjectSnapshot() {
        const fileEntries = await this.readProjectFiles();
        const entries = fileEntries.map((entry) => {
            const language = this.getFenceLanguageFromId(undefined, entry.remotePath);
            if (!this.isLikelyText(entry.remotePath, entry.content)) {
                return {
                    remotePath: entry.remotePath,
                    language,
                    skippedReason: 'Skipped binary or non-text content.',
                } satisfies ProjectSnapshotEntry;
            }

            return {
                remotePath: entry.remotePath,
                language,
                content: this.decodeText(entry.content),
            } satisfies ProjectSnapshotEntry;
        });
        const includedEntries = entries.filter((entry) => entry.content !== undefined);
        const skippedEntries = entries.filter((entry) => entry.content === undefined);

        const sections = [
            '# Overleaf read-only project snapshot',
            '',
            `- Project: ${this.vfs.projectName}`,
            `- Captured at: ${new Date().toLocaleString()}`,
            `- Included text files: ${includedEntries.length}`,
            `- Skipped files: ${skippedEntries.length}`,
            '- Sync: This snapshot is for Codex context only and does not write back to Overleaf.',
            '',
            '## Included files',
            '',
            ...(includedEntries.length > 0 ?
                includedEntries.map((entry) => `- \`${entry.remotePath}\``) :
                ['- None']),
        ];

        if (skippedEntries.length > 0) {
            sections.push(
                '',
                '## Skipped files',
                '',
                ...skippedEntries.map((entry) => `- \`${entry.remotePath}\`: ${entry.skippedReason}`),
            );
        }

        for (const entry of includedEntries) {
            sections.push(
                '',
                `## File: \`${entry.remotePath}\``,
                '',
                `\`\`\`${entry.language}`,
                entry.content || '',
                '```',
            );
        }

        return {
            fileName: 'project.overleaf-readonly.md',
            content: sections.join('\n'),
        };
    }

    private async exportProjectFiles() {
        const exportRoot = await this.getProjectExportRoot();
        this.logAutoSyncDebug(`exportProjectFiles -> ${exportRoot.fsPath}`);
        this.muteLocalMirrorEvents();
        try {
            await vscode.workspace.fs.delete(exportRoot, {recursive: true, useTrash: false});
        } catch {
            // Ignore the first export when the folder does not exist yet.
        }
        await vscode.workspace.fs.createDirectory(exportRoot);

        const remoteDirectories = await this.listRemoteProjectDirectories();
        for (const remoteDirectory of remoteDirectories) {
            const segments = remoteDirectory.split('/').filter(Boolean);
            if (segments.length === 0) {
                continue;
            }
            await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(exportRoot, ...segments));
        }

        const fileEntries = await this.readProjectFiles();
        for (const entry of fileEntries) {
            const remoteSegments = entry.remotePath.split('/').filter(Boolean);
            const parentUri = remoteSegments.length > 1 ?
                vscode.Uri.joinPath(exportRoot, ...remoteSegments.slice(0, -1)) :
                exportRoot;
            await vscode.workspace.fs.createDirectory(parentUri);
            const targetUri = vscode.Uri.joinPath(exportRoot, ...remoteSegments);
            await vscode.workspace.fs.writeFile(targetUri, entry.content);
        }

        await this.writeSyncManifest(exportRoot, fileEntries);
        const manifest = await this.readSyncManifest(exportRoot);
        if (!manifest) {
            throw new Error(vscode.l10n.t('The local project mirror manifest could not be written.'));
        }
        await this.writeBridgeMetadata(exportRoot, manifest);

        return {
            rootUri: exportRoot,
            fileCount: fileEntries.length,
        };
    }

    private async ensureRemoteDirectory(remotePath: string) {
        const segments = remotePath.split('/').filter(Boolean).slice(0, -1);
        let currentPath = '';
        for (const segment of segments) {
            currentPath += `/${segment}`;
            const uri = this.remotePathToUri(currentPath);
            try {
                await vscode.workspace.fs.stat(uri);
            } catch {
                await vscode.workspace.fs.createDirectory(uri);
            }
        }
    }

    private async createTextDocument(remotePath: string, content: Uint8Array) {
        this.logAutoSyncDebug(`createTextDocument start ${remotePath}`);
        const normalizedContent = this.normalizeDocContent(content);
        const uri = this.remotePathToUri(remotePath);
        await this.ensureRemoteDirectory(remotePath);
        this.logAutoSyncDebug(`createTextDocument ensured directory ${remotePath}`);
        await this.retryMirrorOperation(vscode.l10n.t('creating {fileName}', {
            fileName: this.remotePathToRelativePath(remotePath),
        }), async () => {
            await this.vfs.writeFile(uri, new Uint8Array(), true, false);
        });
        this.logAutoSyncDebug(`createTextDocument created empty doc ${remotePath}`);
        if (normalizedContent.length > 0) {
            await this.readRemoteFile(remotePath);
            this.logAutoSyncDebug(`createTextDocument reloaded doc ${remotePath}`);
            await this.retryMirrorOperation(vscode.l10n.t('writing {fileName}', {
                fileName: this.remotePathToRelativePath(remotePath),
            }), async () => {
                await this.vfs.writeFile(uri, normalizedContent, false, true);
            });
            this.logAutoSyncDebug(`createTextDocument wrote content ${remotePath}`);
        }
    }

    private async createUploadedFile(remotePath: string, content: Uint8Array) {
        const uri = this.remotePathToUri(remotePath);
        await this.ensureRemoteDirectory(remotePath);
        await this.vfs.writeFile(uri, content, true, false);
    }

    private async replaceUploadedFile(remotePath: string, content: Uint8Array) {
        const uri = this.remotePathToUri(remotePath);
        await this.ensureRemoteDirectory(remotePath);
        try {
            await vscode.workspace.fs.delete(uri, {recursive: false, useTrash: false});
        } catch {
            // The remote file may already be gone; a fresh upload is still fine.
        }
        await this.vfs.writeFile(uri, content, true, false);
    }

    private async writeMirrorFile(exportRoot: vscode.Uri, remotePath: string, content: Uint8Array) {
        const remoteSegments = remotePath.split('/').filter(Boolean);
        const parentUri = remoteSegments.length > 1 ?
            vscode.Uri.joinPath(exportRoot, ...remoteSegments.slice(0, -1)) :
            exportRoot;
        await vscode.workspace.fs.createDirectory(parentUri);
        await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(exportRoot, ...remoteSegments), content);
    }

    private async deleteMirrorFile(exportRoot: vscode.Uri, remotePath: string) {
        const remoteSegments = remotePath.split('/').filter(Boolean);
        await vscode.workspace.fs.delete(vscode.Uri.joinPath(exportRoot, ...remoteSegments), {recursive: false, useTrash: false});
    }

    private async ensureLocalDirectory(exportRoot: vscode.Uri, remotePath: string) {
        const segments = remotePath.split('/').filter(Boolean).slice(0, -1);
        if (segments.length === 0) {
            return;
        }
        await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(exportRoot, ...segments));
    }

    private async deleteEmptyLocalParentDirectories(exportRoot: vscode.Uri, remotePath: string) {
        const segments = remotePath.split('/').filter(Boolean).slice(0, -1);
        while (segments.length > 0) {
            const directoryUri = vscode.Uri.joinPath(exportRoot, ...segments);
            let entries: [string, vscode.FileType][];
            try {
                entries = await vscode.workspace.fs.readDirectory(directoryUri);
            } catch {
                break;
            }
            if (entries.length > 0) {
                break;
            }
            try {
                await vscode.workspace.fs.delete(directoryUri, {recursive: false, useTrash: false});
            } catch {
                // Ignore races when the directory was already pruned.
            }
            segments.pop();
        }
    }

    private async deleteEmptyRemoteParentDirectories(remotePath: string) {
        const segments = remotePath.split('/').filter(Boolean).slice(0, -1);
        while (segments.length > 0) {
            const currentPath = `/${segments.join('/')}`;
            const uri = this.remotePathToUri(currentPath);
            let entries: [string, vscode.FileType][];
            try {
                entries = await vscode.workspace.fs.readDirectory(uri);
            } catch {
                break;
            }
            if (entries.length > 0) {
                break;
            }
            await this.retryMirrorOperation(vscode.l10n.t('removing remote folder {folderName}', {
                folderName: this.remotePathToRelativePath(currentPath),
            }), async () => {
                await vscode.workspace.fs.delete(uri, {recursive: false, useTrash: false});
            }).catch(() => undefined);
            segments.pop();
        }
    }

    private async syncRemoteDirectoryStructure(exportRoot: vscode.Uri) {
        const localDirectories = new Set(await this.listLocalMirrorDirectories(exportRoot));
        const remoteDirectories = new Set(await this.listRemoteProjectDirectories());
        const missingRemoteDirectories = Array.from(localDirectories)
            .filter((remotePath) => !remoteDirectories.has(remotePath))
            .sort((left, right) => left.split('/').length - right.split('/').length);
        for (const remotePath of missingRemoteDirectories) {
            await this.retryMirrorOperation(vscode.l10n.t('creating remote folder {folderName}', {
                folderName: this.remotePathToRelativePath(remotePath),
            }), async () => {
                await vscode.workspace.fs.createDirectory(this.remotePathToUri(remotePath));
            });
            this.recordMirrorActivity('info', vscode.l10n.t('Synced folder: {folderName}', {
                folderName: this.remotePathToRelativePath(remotePath),
            }));
        }

        const extraRemoteDirectories = Array.from(remoteDirectories)
            .filter((remotePath) => !localDirectories.has(remotePath))
            .sort((left, right) => right.split('/').length - left.split('/').length);
        for (const remotePath of extraRemoteDirectories) {
            const uri = this.remotePathToUri(remotePath);
            let entries: [string, vscode.FileType][];
            try {
                entries = await vscode.workspace.fs.readDirectory(uri);
            } catch {
                continue;
            }
            if (entries.length > 0) {
                continue;
            }
            await this.retryMirrorOperation(vscode.l10n.t('removing remote folder {folderName}', {
                folderName: this.remotePathToRelativePath(remotePath),
            }), async () => {
                await vscode.workspace.fs.delete(uri, {recursive: false, useTrash: false});
            }).catch(() => undefined);
        }
    }

    private async syncLocalDirectoryStructure(exportRoot: vscode.Uri) {
        const localDirectories = new Set(await this.listLocalMirrorDirectories(exportRoot));
        const remoteDirectories = new Set(await this.listRemoteProjectDirectories());
        const missingLocalDirectories = Array.from(remoteDirectories)
            .filter((remotePath) => !localDirectories.has(remotePath))
            .sort((left, right) => left.split('/').length - right.split('/').length);
        for (const remotePath of missingLocalDirectories) {
            const segments = remotePath.split('/').filter(Boolean);
            await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(exportRoot, ...segments));
        }

        const extraLocalDirectories = Array.from(localDirectories)
            .filter((remotePath) => !remoteDirectories.has(remotePath))
            .sort((left, right) => right.split('/').length - left.split('/').length);
        for (const remotePath of extraLocalDirectories) {
            const segments = remotePath.split('/').filter(Boolean);
            const directoryUri = vscode.Uri.joinPath(exportRoot, ...segments);
            let entries: [string, vscode.FileType][];
            try {
                entries = await vscode.workspace.fs.readDirectory(directoryUri);
            } catch {
                continue;
            }
            if (entries.length > 0) {
                continue;
            }
            try {
                await vscode.workspace.fs.delete(directoryUri, {recursive: false, useTrash: false});
            } catch {
                // Ignore races when the directory was already pruned.
            }
        }
    }

    private detectRemoteMirrorRenames(
        writes: RemoteMirrorWrite[],
        deletedEntries: SyncManifestEntry[],
        localByPath: Map<string, LocalMirrorFile>,
    ) {
        const writesByHash = new Map<string, RemoteMirrorWrite[]>();
        for (const write of writes) {
            const hash = this.hashContent(write.content, write.entityType);
            const bucket = writesByHash.get(hash) || [];
            bucket.push(write);
            writesByHash.set(hash, bucket);
        }

        const matchedWritePaths = new Set<string>();
        const matchedDeletePaths = new Set<string>();
        const renames: ProjectSyncRename[] = [];

        for (const deletion of deletedEntries) {
            if (!localByPath.has(deletion.remotePath)) {
                continue;
            }

            const candidates = writesByHash.get(deletion.hash);
            if (!candidates?.length) {
                continue;
            }

            const candidateIndex = candidates.findIndex((candidate) => (
                !matchedWritePaths.has(candidate.remotePath) &&
                candidate.remotePath !== deletion.remotePath &&
                candidate.entityType === deletion.entityType &&
                !localByPath.has(candidate.remotePath)
            ));
            if (candidateIndex < 0) {
                continue;
            }

            const [candidate] = candidates.splice(candidateIndex, 1);
            matchedWritePaths.add(candidate.remotePath);
            matchedDeletePaths.add(deletion.remotePath);
            renames.push({
                fromRemotePath: deletion.remotePath,
                toRemotePath: candidate.remotePath,
                entityType: deletion.entityType,
                hash: deletion.hash,
            });
        }

        return {
            renames: renames.sort((left, right) => left.toRemotePath.localeCompare(right.toRemotePath)),
            writes: writes.filter((write) => !matchedWritePaths.has(write.remotePath)),
            deletedEntries: deletedEntries.filter((entry) => !matchedDeletePaths.has(entry.remotePath)),
        };
    }

    private async buildRemoteMirrorRefreshPlan(
        exportRoot: vscode.Uri,
        manifest: SyncManifest,
        reconcileLocalOnlyChanges: boolean = false,
    ) {
        const remoteFiles = await this.readProjectFiles();
        const localFiles = await this.listLocalMirrorFiles(exportRoot);
        const remoteByPath = new Map(remoteFiles.map((entry) => [entry.remotePath, entry]));
        const localByPath = new Map(localFiles.map((entry) => [entry.remotePath, entry]));
        const nextManifestEntries = new Map(manifest.files.map((entry) => [entry.remotePath, entry]));
        const writes: RemoteMirrorWrite[] = [];
        const deletedEntries: SyncManifestEntry[] = [];
        const conflicts: SyncIssue[] = [];
        const manifestUpdatedAt = this.getManifestUpdatedAt(manifest);

        for (const remoteFile of remoteFiles) {
            const manifestEntry = nextManifestEntries.get(remoteFile.remotePath);
            const localFile = localByPath.get(remoteFile.remotePath);
            const remoteEntry = this.buildManifestEntryFromRemoteFile(remoteFile);

            if (!manifestEntry) {
                if (!localFile) {
                    writes.push({
                        remotePath: remoteFile.remotePath,
                        content: remoteFile.content,
                        entityType: remoteFile.entityType,
                    });
                    nextManifestEntries.set(remoteFile.remotePath, remoteEntry);
                    continue;
                }

                const localHash = this.hashContent(localFile.content, remoteFile.entityType);
                if (localHash === remoteEntry.hash) {
                    nextManifestEntries.set(remoteFile.remotePath, remoteEntry);
                    continue;
                }

                 if (this.isBinaryLocalFile(remoteFile.entityType, localFile) && this.isBinaryRemoteFile(remoteFile)) {
                    const keepRemoteVersion = !this.shouldPreferLocalBinaryVersion(
                        localFile.modifiedAt,
                        remoteEntry.modifiedAt,
                        manifestUpdatedAt,
                        false,
                    );
                    if (keepRemoteVersion) {
                        writes.push({
                            remotePath: remoteFile.remotePath,
                            content: remoteFile.content,
                            entityType: remoteFile.entityType,
                        });
                        nextManifestEntries.set(remoteFile.remotePath, remoteEntry);
                    }
                    continue;
                }

                conflicts.push({
                    remotePath: remoteFile.remotePath,
                    reason: vscode.l10n.t('A new Overleaf file conflicts with a different local mirror file.'),
                });
                continue;
            }

            if (manifestEntry.entityType === remoteEntry.entityType && manifestEntry.hash === remoteEntry.hash) {
                if (reconcileLocalOnlyChanges) {
                    if (!localFile) {
                        writes.push({
                            remotePath: remoteFile.remotePath,
                            content: remoteFile.content,
                            entityType: remoteFile.entityType,
                        });
                    } else {
                        const localHash = this.hashContent(localFile.content, manifestEntry.entityType);
                        if (localHash !== remoteEntry.hash) {
                            writes.push({
                                remotePath: remoteFile.remotePath,
                                content: remoteFile.content,
                                entityType: remoteFile.entityType,
                            });
                        }
                    }
                }
                continue;
            }

            if (!localFile) {
                if (this.isBinaryManifestEntry(manifestEntry) && this.isBinaryRemoteFile(remoteFile)) {
                    writes.push({
                        remotePath: remoteFile.remotePath,
                        content: remoteFile.content,
                        entityType: remoteFile.entityType,
                    });
                    nextManifestEntries.set(remoteFile.remotePath, remoteEntry);
                    continue;
                }
                conflicts.push({
                    remotePath: remoteFile.remotePath,
                    reason: vscode.l10n.t('Overleaf changed this file, but the local mirror deleted it.'),
                });
                continue;
            }

            const localHash = this.hashContent(localFile.content, manifestEntry.entityType);
            if (manifestEntry.entityType === remoteEntry.entityType && localHash === remoteEntry.hash) {
                nextManifestEntries.set(remoteFile.remotePath, remoteEntry);
                continue;
            }

            if (manifestEntry.entityType === remoteEntry.entityType && localHash === manifestEntry.hash) {
                writes.push({
                    remotePath: remoteFile.remotePath,
                    content: remoteFile.content,
                    entityType: remoteFile.entityType,
                });
                nextManifestEntries.set(remoteFile.remotePath, remoteEntry);
                continue;
            }

            if (
                this.isBinaryManifestEntry(manifestEntry) &&
                this.isBinaryLocalFile(manifestEntry.entityType, localFile) &&
                this.isBinaryRemoteFile(remoteFile)
            ) {
                const keepRemoteVersion = !this.shouldPreferLocalBinaryVersion(
                    localFile.modifiedAt,
                    remoteEntry.modifiedAt,
                    manifestEntry.modifiedAt ?? manifestUpdatedAt,
                    false,
                );
                if (keepRemoteVersion) {
                    writes.push({
                        remotePath: remoteFile.remotePath,
                        content: remoteFile.content,
                        entityType: remoteFile.entityType,
                    });
                    nextManifestEntries.set(remoteFile.remotePath, remoteEntry);
                }
                continue;
            }

            conflicts.push({
                remotePath: remoteFile.remotePath,
                reason: vscode.l10n.t('Both Overleaf and the local mirror changed this file since the last sync.'),
            });
        }

        for (const manifestEntry of manifest.files) {
            if (remoteByPath.has(manifestEntry.remotePath)) {
                continue;
            }

            const localFile = localByPath.get(manifestEntry.remotePath);
            if (!localFile) {
                nextManifestEntries.delete(manifestEntry.remotePath);
                continue;
            }

            const localHash = this.hashContent(localFile.content, manifestEntry.entityType);
            if (localHash === manifestEntry.hash || reconcileLocalOnlyChanges) {
                deletedEntries.push(manifestEntry);
                nextManifestEntries.delete(manifestEntry.remotePath);
                continue;
            }

            if (this.isBinaryLocalFile(manifestEntry.entityType, localFile)) {
                const remoteDeletedAt = this.recentRemoteDeletionTimestamps.get(manifestEntry.remotePath);
                const keepRemoteDelete = !this.shouldPreferLocalBinaryVersion(
                    localFile.modifiedAt,
                    remoteDeletedAt,
                    manifestEntry.modifiedAt ?? manifestUpdatedAt,
                    false,
                );
                if (keepRemoteDelete) {
                    deletedEntries.push(manifestEntry);
                    nextManifestEntries.delete(manifestEntry.remotePath);
                }
                continue;
            }

            conflicts.push({
                remotePath: manifestEntry.remotePath,
                reason: vscode.l10n.t('Overleaf deleted this file, but the local mirror changed it since the last sync.'),
            });
        }

        const renamed = this.detectRemoteMirrorRenames(writes, deletedEntries, localByPath);

        return {
            writes: renamed.writes,
            renames: renamed.renames,
            deletes: renamed.deletedEntries.map((entry) => entry.remotePath),
            conflicts,
            manifest: {
                ...manifest,
                projectName: this.vfs.projectName,
                updatedAt: new Date().toISOString(),
                files: Array.from(nextManifestEntries.values())
                    .sort((left, right) => left.remotePath.localeCompare(right.remotePath)),
            },
        } satisfies RemoteMirrorRefreshPlan;
    }

    private async applyRemoteMirrorRefreshPlan(exportRoot: vscode.Uri, plan: RemoteMirrorRefreshPlan) {
        this.muteLocalMirrorEvents();
        for (const rename of plan.renames) {
            await this.ensureLocalDirectory(exportRoot, rename.toRemotePath);
            const fromSegments = rename.fromRemotePath.split('/').filter(Boolean);
            const toSegments = rename.toRemotePath.split('/').filter(Boolean);
            await vscode.workspace.fs.rename(
                vscode.Uri.joinPath(exportRoot, ...fromSegments),
                vscode.Uri.joinPath(exportRoot, ...toSegments),
                {overwrite: false},
            );
            await this.deleteEmptyLocalParentDirectories(exportRoot, rename.fromRemotePath);
            this.recordMirrorActivity('info', vscode.l10n.t('Refreshed rename/move from Overleaf: {from} -> {to}', {
                from: this.remotePathToRelativePath(rename.fromRemotePath),
                to: this.remotePathToRelativePath(rename.toRemotePath),
            }));
        }
        for (const write of plan.writes) {
            await this.writeMirrorFile(exportRoot, write.remotePath, write.content);
            this.recordMirrorActivity('info', vscode.l10n.t('Refreshed file from Overleaf: {fileName}', {
                fileName: this.remotePathToRelativePath(write.remotePath),
            }));
        }
        for (const remotePath of plan.deletes) {
            await this.deleteMirrorFile(exportRoot, remotePath);
            await this.deleteEmptyLocalParentDirectories(exportRoot, remotePath);
            this.recordMirrorActivity('warn', vscode.l10n.t('Removed local mirror file after Overleaf delete: {fileName}', {
                fileName: this.remotePathToRelativePath(remotePath),
            }));
        }
        await this.syncLocalDirectoryStructure(exportRoot);
        await vscode.workspace.fs.writeFile(
            this.getSyncManifestUri(exportRoot),
            new TextEncoder().encode(JSON.stringify(plan.manifest, null, 2)),
        );
        await this.writeBridgeMetadata(exportRoot, plan.manifest);
        for (const remotePath of [
            ...plan.writes.map((item) => item.remotePath),
            ...plan.deletes,
            ...plan.renames.flatMap((item) => [item.fromRemotePath, item.toRemotePath]),
        ]) {
            this.recentLocalDeletionTimestamps.delete(remotePath);
            this.recentRemoteDeletionTimestamps.delete(remotePath);
            this.recentRemoteMutationTimestamps.delete(remotePath);
        }
    }

    private async pullMirrorFromOverleaf() {
        this.logAutoSyncDebug('pullMirrorFromOverleaf start');
        const prepared = await this.prepareProjectSyncPlan({
            interactive: false,
        });
        if (!prepared) {
            this.logAutoSyncDebug('pullMirrorFromOverleaf skipped (no prepared plan)');
            return;
        }

        const remotePlan = await this.buildRemoteMirrorRefreshPlan(prepared.exportRoot, prepared.manifest);
        this.logAutoSyncDebug(`pullMirrorFromOverleaf plan writes=${remotePlan.writes.length} renames=${remotePlan.renames.length} deletes=${remotePlan.deletes.length} conflicts=${remotePlan.conflicts.length}`);
        if (remotePlan.writes.length === 0 && remotePlan.renames.length === 0 && remotePlan.deletes.length === 0) {
            if (remotePlan.conflicts.length > 0) {
                const warning = vscode.l10n.t(
                    'Auto Sync could not apply some Overleaf changes to the local mirror: {issues}',
                    {issues: remotePlan.conflicts.map((item) => path.posix.basename(item.remotePath)).slice(0, 3).join(', ')},
                );
                this.showAutoSyncReviewReminder(warning, remotePlan.conflicts.length);
            }
            return;
        }

        await this.applyRemoteMirrorRefreshPlan(prepared.exportRoot, remotePlan);
        this.logAutoSyncDebug('pullMirrorFromOverleaf applied remote refresh');
        if (remotePlan.conflicts.length > 0) {
            const warning = vscode.l10n.t(
                'Auto Sync refreshed the local mirror, but some Overleaf changes still need manual review: {issues}',
                {issues: remotePlan.conflicts.map((item) => path.posix.basename(item.remotePath)).slice(0, 3).join(', ')},
            );
            this.showAutoSyncReviewReminder(warning, remotePlan.conflicts.length);
        } else {
            this.rememberAutoSyncWarning(undefined);
            this.setMirrorReadyStatus(vscode.l10n.t('Auto Sync refreshed {count} mirror change(s) from Overleaf.', {
                count: remotePlan.writes.length + remotePlan.renames.length + remotePlan.deletes.length,
            }));
        }
    }

    private async refreshProjectMirrorFromOverleaf() {
        const ensured = await this.ensureProjectMirrorReady({
            interactive: true,
            progressTitle: vscode.l10n.t('Preparing project mirror...'),
            createdMessage: vscode.l10n.t('Initialized the local project mirror for this Overleaf project.'),
        });
        if (!ensured) {
            return;
        }
        const exportRoot = ensured.rootUri;
        const manifest = ensured.manifest;
        if (this.isAutoSyncEnabled()) {
            this.setMirrorStatus('syncing', vscode.l10n.t('Refreshing the local mirror from Overleaf.'));
        }

        const remotePlan = await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: vscode.l10n.t('Refreshing project mirror from Overleaf...'),
        }, async () => this.buildRemoteMirrorRefreshPlan(exportRoot, manifest, true));

        if (remotePlan.writes.length === 0 && remotePlan.renames.length === 0 && remotePlan.deletes.length === 0) {
            if (remotePlan.conflicts.length > 0) {
                vscode.window.showWarningMessage(
                    vscode.l10n.t(
                        'The local mirror could not safely refresh some Overleaf changes: {issues}',
                        {issues: remotePlan.conflicts.map((item) => path.posix.basename(item.remotePath)).slice(0, 3).join(', ')},
                    ),
                );
                if (this.isAutoSyncEnabled()) {
                    this.markPendingReview(
                        vscode.l10n.t(
                            'The local mirror could not safely refresh some Overleaf changes: {issues}',
                            {issues: remotePlan.conflicts.map((item) => path.posix.basename(item.remotePath)).slice(0, 3).join(', ')},
                        ),
                        remotePlan.conflicts.length,
                    );
                }
                return;
            }

            vscode.window.showInformationMessage(
                vscode.l10n.t('The local project mirror is already up to date.'),
            );
            if (this.isAutoSyncEnabled()) {
                this.setMirrorReadyStatus(vscode.l10n.t('Auto Sync is ready.'));
            }
            return;
        }

        await this.applyRemoteMirrorRefreshPlan(exportRoot, remotePlan);
        const refreshedItems = remotePlan.writes.length + remotePlan.renames.length + remotePlan.deletes.length;
        if (remotePlan.conflicts.length > 0) {
            vscode.window.showWarningMessage(
                vscode.l10n.t(
                    'Refreshed {count} mirror change(s) from Overleaf, but some files still need manual review: {issues}',
                    {
                        count: refreshedItems,
                        issues: remotePlan.conflicts.map((item) => path.posix.basename(item.remotePath)).slice(0, 3).join(', '),
                    },
                ),
            );
            if (this.isAutoSyncEnabled()) {
                this.markPendingReview(
                    vscode.l10n.t(
                        'Refreshed {count} mirror change(s) from Overleaf, but some files still need manual review: {issues}',
                        {
                            count: refreshedItems,
                            issues: remotePlan.conflicts.map((item) => path.posix.basename(item.remotePath)).slice(0, 3).join(', '),
                        },
                    ),
                    remotePlan.conflicts.length,
                );
            }
            return;
        }

        vscode.window.showInformationMessage(
            vscode.l10n.t('Refreshed {count} mirror change(s) from Overleaf.', {count: refreshedItems}),
        );
        if (this.isAutoSyncEnabled()) {
            this.setMirrorReadyStatus(vscode.l10n.t('Auto Sync is ready.'));
        }
    }

    private previewLines(text: string, maxLines: number, fromEnd: boolean = false) {
        const lines = text.replace(/\r\n/g, '\n').split('\n');
        if (lines.length > 0 && lines[lines.length - 1] === '') {
            lines.pop();
        }

        const selected = fromEnd ? lines.slice(-maxLines) : lines.slice(0, maxLines);
        const truncated = lines.length > maxLines;
        return {
            lines: selected.map((line) => this.formatPreviewLine(line)),
            truncated,
        };
    }

    private formatPreviewLine(line: string) {
        const visibleLine = line === '' ? '(blank)' : line.replace(/\t/g, '    ');
        return visibleLine.length > 120 ? `${visibleLine.slice(0, 117)}...` : visibleLine;
    }

    private countChangedLines(text: string) {
        if (text.length === 0) {
            return 0;
        }

        const lines = text.replace(/\r\n/g, '\n').split('\n');
        if (lines.length > 0 && lines[lines.length - 1] === '') {
            lines.pop();
        }

        return Math.max(lines.length, 1);
    }

    private lineNumberAt(text: string, offset: number) {
        return text.slice(0, Math.max(0, offset)).split('\n').length;
    }

    private formatUnifiedDiffRange(lineStart: number, lineCount: number) {
        return `${Math.max(1, lineStart)},${lineCount}`;
    }

    private buildSyncBlockHeader(block: Pick<SyncTextBlock, 'lineStart' | 'oldLineCount' | 'newLineStart' | 'newLineCount'>) {
        return `@@ -${this.formatUnifiedDiffRange(block.lineStart, block.oldLineCount)} +${this.formatUnifiedDiffRange(block.newLineStart, block.newLineCount)} @@`;
    }

    private buildSyncBlockPreview(baseText: string, block: Omit<SyncTextBlock, 'id' | 'remotePath' | 'preview'>) {
        const before = this.previewLines(baseText.slice(0, block.start), 2, true);
        const removed = this.previewLines(block.oldText, 4, false);
        const added = this.previewLines(block.newText, 4, false);
        const after = this.previewLines(baseText.slice(block.end), 2, false);
        const parts = [
            this.buildSyncBlockHeader(block),
            ...before.lines.map((line) => `  ${line}`),
            ...(removed.lines.length > 0 ? removed.lines.map((line) => `- ${line}`) : []),
            ...(removed.truncated ? ['- ...'] : []),
            ...(added.lines.length > 0 ? added.lines.map((line) => `+ ${line}`) : []),
            ...(added.truncated ? ['+ ...'] : []),
            ...after.lines.map((line) => `  ${line}`),
        ];
        return parts.join('\n');
    }

    private buildTextSyncBlocks(update: ProjectSyncUpdate) {
        if (update.blocks) {
            return update.blocks;
        }

        const dmp = new DiffMatchPatch() as any as {
            diff_main: (text1: string, text2: string, checklines?: boolean) => Array<[number, string]>,
            diff_cleanupSemantic: (diffs: Array<[number, string]>) => void,
            diff_linesToChars_: (text1: string, text2: string) => {chars1: string, chars2: string, lineArray: string[]},
            diff_charsToLines_: (diffs: Array<[number, string]>, lineArray: string[]) => void,
        };
        const baseText = this.decodeText(update.baseContent);
        const localText = this.decodeText(update.content);
        const lineMode = dmp.diff_linesToChars_(baseText, localText);
        const diffs = dmp.diff_main(lineMode.chars1, lineMode.chars2, false) as Array<[number, string]>;
        dmp.diff_charsToLines_(diffs, lineMode.lineArray);

        const blocks: SyncTextBlock[] = [];
        let baseCursor = 0;
        let localCursor = 0;
        let blockIndex = 0;

        for (let index = 0; index < diffs.length;) {
            const [operation, text] = diffs[index];
            if (operation === 0) {
                baseCursor += text.length;
                localCursor += text.length;
                index += 1;
                continue;
            }

            const start = baseCursor;
            const newStart = localCursor;
            let oldText = '';
            let newText = '';
            while (index < diffs.length && diffs[index][0] !== 0) {
                const [currentOperation, currentText] = diffs[index];
                if (currentOperation !== 1) {
                    oldText += currentText;
                    baseCursor += currentText.length;
                }
                if (currentOperation !== -1) {
                    newText += currentText;
                    localCursor += currentText.length;
                }
                index += 1;
            }

            const end = baseCursor;
            const lineStart = this.lineNumberAt(baseText, start);
            const oldLineCount = this.countChangedLines(oldText);
            const newLineStart = this.lineNumberAt(localText, newStart);
            const newLineCount = this.countChangedLines(newText);
            const lineEnd = oldLineCount > 0 ? lineStart + oldLineCount - 1 : lineStart;
            const newLineEnd = newLineCount > 0 ? newLineStart + newLineCount - 1 : newLineStart;
            const blockWithoutPreview = {
                id: `${update.remotePath}#${blockIndex}`,
                remotePath: update.remotePath,
                start,
                end,
                oldText,
                newText,
                lineStart,
                lineEnd,
                oldLineCount,
                newLineStart,
                newLineEnd,
                newLineCount,
            } satisfies Omit<SyncTextBlock, 'preview'>;
            blocks.push({
                ...blockWithoutPreview,
                preview: this.buildSyncBlockPreview(baseText, blockWithoutPreview),
            });
            blockIndex += 1;
        }

        update.blocks = blocks;
        return blocks;
    }

    private applySelectedTextBlocks(baseText: string, blocks: SyncTextBlock[], selectedBlockIds: Set<string>) {
        let cursor = 0;
        let merged = '';
        for (const block of blocks) {
            merged += baseText.slice(cursor, block.start);
            merged += selectedBlockIds.has(block.id) ? block.newText : baseText.slice(block.start, block.end);
            cursor = block.end;
        }
        merged += baseText.slice(cursor);
        return merged;
    }

    private buildCreatePreview(content: Uint8Array) {
        const preview = this.previewLines(this.decodeText(content), 8, false);
        return [
            '@@ new file @@',
            ...preview.lines.map((line) => `+ ${line}`),
            ...(preview.truncated ? ['+ ...'] : []),
        ].join('\n');
    }

    private formatByteSize(bytes: number) {
        if (bytes < 1024) {
            return vscode.l10n.t('{count} B', {count: bytes});
        }
        if (bytes < 1024 * 1024) {
            return vscode.l10n.t('{count} KB', {count: (bytes / 1024).toFixed(1)});
        }
        return vscode.l10n.t('{count} MB', {count: (bytes / (1024 * 1024)).toFixed(1)});
    }

    private describeBinarySyncContent(content: Uint8Array, entityType: 'doc' | 'file') {
        return vscode.l10n.t('{size}, sha256 {hash}', {
            size: this.formatByteSize(content.byteLength),
            hash: this.hashContent(content, entityType).slice(0, 12),
        });
    }

    private buildWholeFileUpdateLabel(update: ProjectSyncUpdate) {
        if (update.entityType === 'file') {
            return vscode.l10n.t('Replace uploaded file');
        }
        return vscode.l10n.t('Replace file');
    }

    private buildWholeFileUpdateDetail(update: ProjectSyncUpdate) {
        if (update.isText) {
            return [
                this.buildQuickPickPreviewSummary(this.decodeText(update.baseContent), '-', '(empty file)'),
                this.buildQuickPickPreviewSummary(this.decodeText(update.content), '+', '(empty file)'),
                vscode.l10n.t('Live preview opens beside the picker.'),
            ].join('\n');
        }

        return [
            vscode.l10n.t('Current: {summary}', {
                summary: this.describeBinarySyncContent(update.baseContent, update.entityType),
            }),
            vscode.l10n.t('Local mirror: {summary}', {
                summary: this.describeBinarySyncContent(update.content, update.entityType),
            }),
            vscode.l10n.t('Live preview opens beside the picker.'),
        ].join('\n');
    }

    private buildWholeFileUpdatePreview(update: ProjectSyncUpdate) {
        if (update.isText) {
            return [
                '@@ replace file @@',
                this.buildQuickPickPreviewSummary(this.decodeText(update.baseContent), '-', '(empty file)'),
                this.buildQuickPickPreviewSummary(this.decodeText(update.content), '+', '(empty file)'),
            ].join('\n');
        }

        return [
            '@@ replace uploaded file @@',
            `- ${this.describeBinarySyncContent(update.baseContent, update.entityType)}`,
            `+ ${this.describeBinarySyncContent(update.content, update.entityType)}`,
        ].join('\n');
    }

    private buildCreateTargetDetail(create: ProjectSyncCreate) {
        if (create.isText) {
            return [
                this.buildQuickPickPreviewSummary(this.decodeText(create.content), '+', '(empty file)'),
                vscode.l10n.t('Live preview opens beside the picker.'),
            ].join('\n');
        }

        return [
            vscode.l10n.t('New upload: {summary}', {
                summary: this.describeBinarySyncContent(create.content, create.entityType),
            }),
            vscode.l10n.t('Live preview opens beside the picker.'),
        ].join('\n');
    }

    private buildCreateTargetPreview(create: ProjectSyncCreate) {
        if (create.isText) {
            return this.buildCreatePreview(create.content);
        }

        return [
            '@@ new uploaded file @@',
            `+ ${this.describeBinarySyncContent(create.content, create.entityType)}`,
        ].join('\n');
    }

    private countSelectableTargets(plan: ProjectSyncPlan) {
        return plan.updates.reduce((count, update) => {
            const blockCount = update.isText ? this.buildTextSyncBlocks(update).length : 0;
            return count + Math.max(blockCount, 1);
        }, 0) + plan.creates.length + plan.renames.length + plan.deletes.length;
    }

    private buildDeletePreview(remotePath: string) {
        return [
            '@@ delete file @@',
            `- ${remotePath}`,
        ].join('\n');
    }

    private buildRenamePreview(fromRemotePath: string, toRemotePath: string) {
        return [
            '@@ rename/move @@',
            `- ${fromRemotePath}`,
            `+ ${toRemotePath}`,
        ].join('\n');
    }

    private buildQuickPickPreviewSummary(text: string, prefix: string, emptyLabel: string) {
        const preview = this.previewLines(text, 2, false);
        if (preview.lines.length === 0) {
            return `${prefix} ${emptyLabel}`;
        }
        const meaningfulLines = preview.lines.filter((line) => line !== '(blank)');
        const selectedLines = (meaningfulLines.length > 0 ? meaningfulLines : preview.lines).slice(0, 2);
        const suffix = preview.truncated ? '\n  ...' : '';
        return [
            ...selectedLines.map((line, index) => `${index === 0 ? prefix : ' '} ${line}`),
            ...(suffix ? [suffix] : []),
        ].join('\n');
    }

    private buildSyncBlockQuickPickDetail(block: SyncTextBlock) {
        return [
            this.buildSyncBlockHeader(block),
            this.buildQuickPickPreviewSummary(block.oldText, '-', '(no removed text)'),
            this.buildQuickPickPreviewSummary(block.newText, '+', '(no added text)'),
            vscode.l10n.t('Live preview opens beside the picker.'),
        ].join('\n');
    }

    private buildSyncBlockLabel(block: SyncTextBlock) {
        if (block.oldLineCount === 0) {
            return vscode.l10n.t('Insert at line {line}', {line: block.newLineStart});
        }
        if (block.newLineCount === 0) {
            return block.lineStart === block.lineEnd ?
                vscode.l10n.t('Delete line {line}', {line: block.lineStart}) :
                vscode.l10n.t('Delete lines {start}-{end}', {start: block.lineStart, end: block.lineEnd});
        }

        return block.lineStart === block.lineEnd ?
            vscode.l10n.t('Update line {line}', {line: block.lineStart}) :
            vscode.l10n.t('Update lines {start}-{end}', {start: block.lineStart, end: block.lineEnd});
    }

    private buildSelectiveSyncQuickPickItems(plan: ProjectSyncPlan, pickAllByDefault: boolean) {
        const items: SyncQuickPickItem[] = [];

        for (const update of plan.updates) {
            items.push({
                label: this.remotePathToRelativePath(update.remotePath),
                kind: vscode.QuickPickItemKind.Separator,
            });

            const blocks = update.isText ? this.buildTextSyncBlocks(update) : [];
            if (blocks.length > 0) {
                for (const block of blocks) {
                    items.push({
                        label: this.buildSyncBlockLabel(block),
                        description: update.remotePath,
                        detail: this.buildSyncBlockQuickPickDetail(block),
                        picked: pickAllByDefault,
                        alwaysShow: true,
                        target: {
                            kind: 'update',
                            remotePath: update.remotePath,
                            blockId: block.id,
                        },
                    });
                }
                continue;
            }

            items.push({
                label: this.buildWholeFileUpdateLabel(update),
                description: update.remotePath,
                detail: this.buildWholeFileUpdateDetail(update),
                picked: pickAllByDefault,
                alwaysShow: true,
                target: {
                    kind: 'update',
                    remotePath: update.remotePath,
                },
            });
        }

        if (plan.creates.length > 0) {
            items.push({
                label: vscode.l10n.t('New files'),
                kind: vscode.QuickPickItemKind.Separator,
            });
            for (const create of plan.creates) {
                items.push({
                    label: create.entityType === 'file' ?
                        vscode.l10n.t('Create upload {fileName}', {
                            fileName: this.remotePathToRelativePath(create.remotePath),
                        }) :
                        vscode.l10n.t('Create {fileName}', {
                            fileName: this.remotePathToRelativePath(create.remotePath),
                        }),
                    description: create.remotePath,
                    detail: this.buildCreateTargetDetail(create),
                    picked: pickAllByDefault,
                    alwaysShow: true,
                    target: {
                        kind: 'create',
                        remotePath: create.remotePath,
                    },
                });
            }
        }

        if (plan.renames.length > 0) {
            items.push({
                label: vscode.l10n.t('Renames and moves'),
                kind: vscode.QuickPickItemKind.Separator,
            });
            for (const rename of plan.renames) {
                items.push({
                    label: vscode.l10n.t('Move {fileName}', {
                        fileName: this.remotePathToRelativePath(rename.toRemotePath),
                    }),
                    description: `${rename.fromRemotePath} -> ${rename.toRemotePath}`,
                    detail: [
                        this.buildRenamePreview(rename.fromRemotePath, rename.toRemotePath),
                        vscode.l10n.t('Live preview opens beside the picker.'),
                    ].join('\n'),
                    picked: pickAllByDefault,
                    alwaysShow: true,
                    target: {
                        kind: 'rename',
                        remotePath: rename.toRemotePath,
                        previousRemotePath: rename.fromRemotePath,
                    },
                });
            }
        }

        if (plan.deletes.length > 0) {
            items.push({
                label: vscode.l10n.t('Deletes'),
                kind: vscode.QuickPickItemKind.Separator,
            });
            for (const deletion of plan.deletes) {
                items.push({
                    label: vscode.l10n.t('Delete {fileName}', {
                        fileName: this.remotePathToRelativePath(deletion.remotePath),
                    }),
                    description: deletion.remotePath,
                    detail: [
                        this.buildDeletePreview(deletion.remotePath),
                        vscode.l10n.t('Live preview opens beside the picker.'),
                    ].join('\n'),
                    picked: pickAllByDefault,
                    alwaysShow: true,
                    target: {
                        kind: 'delete',
                        remotePath: deletion.remotePath,
                    },
                });
            }
        }

        return items;
    }

    private getSyncPreviewUri(side: 'before' | 'after', remotePath: string) {
        const extension = path.posix.extname(remotePath) || '.txt';
        const baseName = path.posix.basename(remotePath, extension) || 'preview';
        return vscode.Uri.from({
            scheme: this.syncPreviewScheme,
            path: `/${side}-${this.sanitizeSegment(baseName)}${extension}`,
        });
    }

    private buildPreviewExcerpt(text: string, lineStart: number, lineEnd: number, contextLines: number = 8) {
        const normalized = text.replace(/\r\n/g, '\n');
        const lines = normalized.split('\n');
        const hasTrailingNewline = normalized.endsWith('\n');
        if (hasTrailingNewline) {
            lines.pop();
        }

        if (lines.length === 0) {
            return '';
        }

        const safeStart = Math.max(1, lineStart);
        const safeEnd = Math.max(safeStart, lineEnd);
        const sliceStart = Math.max(0, safeStart - 1 - contextLines);
        const sliceEnd = Math.min(lines.length, safeEnd + contextLines);
        const excerpt = lines.slice(sliceStart, sliceEnd).join('\n');

        return hasTrailingNewline || sliceEnd < lines.length ? `${excerpt}\n` : excerpt;
    }

    private buildSyncPreviewTitle(label: string, remotePath: string) {
        return vscode.l10n.t('{label} - {fileName}', {
            label,
            fileName: this.remotePathToRelativePath(remotePath),
        });
    }

    private buildSyncPreviewDocument(plan: ProjectSyncPlan, target: SyncQuickPickTarget) {
        if (target.kind === 'update') {
            const update = plan.updates.find((item) => item.remotePath === target.remotePath);
            if (!update) {
                return undefined;
            }

            if (!target.blockId) {
                const beforeContent = update.isText ?
                    this.decodeText(update.baseContent) :
                    [
                        vscode.l10n.t('Overleaf uploaded file'),
                        vscode.l10n.t('Path: {fileName}', {fileName: update.remotePath}),
                        vscode.l10n.t('Current: {summary}', {
                            summary: this.describeBinarySyncContent(update.baseContent, update.entityType),
                        }),
                    ].join('\n');
                const afterContent = update.isText ?
                    this.decodeText(update.content) :
                    [
                        vscode.l10n.t('Local mirror upload'),
                        vscode.l10n.t('Path: {fileName}', {fileName: update.remotePath}),
                        vscode.l10n.t('Replacement: {summary}', {
                            summary: this.describeBinarySyncContent(update.content, update.entityType),
                        }),
                    ].join('\n');
                return {
                    beforeUri: this.getSyncPreviewUri('before', update.remotePath),
                    afterUri: this.getSyncPreviewUri('after', update.remotePath),
                    beforeContent,
                    afterContent,
                    title: this.buildSyncPreviewTitle(this.buildWholeFileUpdateLabel(update), update.remotePath),
                    key: `update:${update.remotePath}:full`,
                } satisfies SyncPreviewDocument;
            }

            const block = this.buildTextSyncBlocks(update).find((item) => item.id === target.blockId);
            if (!block) {
                return undefined;
            }

            const baseText = this.decodeText(update.baseContent);
            const blocks = this.buildTextSyncBlocks(update);
            const mergedText = this.applySelectedTextBlocks(baseText, blocks, new Set([block.id]));
            return {
                beforeUri: this.getSyncPreviewUri('before', update.remotePath),
                afterUri: this.getSyncPreviewUri('after', update.remotePath),
                beforeContent: this.buildPreviewExcerpt(baseText, block.lineStart, block.lineEnd),
                afterContent: this.buildPreviewExcerpt(mergedText, block.newLineStart, block.newLineEnd),
                title: this.buildSyncPreviewTitle(this.buildSyncBlockLabel(block), update.remotePath),
                key: `update:${block.id}`,
            } satisfies SyncPreviewDocument;
        }

        if (target.kind === 'create') {
            const create = plan.creates.find((item) => item.remotePath === target.remotePath);
            if (!create) {
                return undefined;
            }

            return {
                beforeUri: this.getSyncPreviewUri('before', create.remotePath),
                afterUri: this.getSyncPreviewUri('after', create.remotePath),
                beforeContent: '',
                afterContent: create.isText ?
                    this.decodeText(create.content) :
                    [
                        vscode.l10n.t('Local mirror upload'),
                        vscode.l10n.t('Path: {fileName}', {fileName: create.remotePath}),
                        vscode.l10n.t('New file: {summary}', {
                            summary: this.describeBinarySyncContent(create.content, create.entityType),
                        }),
                    ].join('\n'),
                title: this.buildSyncPreviewTitle(
                    create.entityType === 'file' ? vscode.l10n.t('Create upload') : vscode.l10n.t('Create file'),
                    create.remotePath,
                ),
                key: `create:${create.remotePath}`,
            } satisfies SyncPreviewDocument;
        }

        if (target.kind === 'rename') {
            const rename = plan.renames.find((item) => item.toRemotePath === target.remotePath && item.fromRemotePath === target.previousRemotePath);
            if (!rename) {
                return undefined;
            }

            return {
                beforeUri: this.getSyncPreviewUri('before', rename.fromRemotePath),
                afterUri: this.getSyncPreviewUri('after', rename.toRemotePath),
                beforeContent: `${vscode.l10n.t('Move this Overleaf path:')}\n${rename.fromRemotePath}\n`,
                afterContent: `${vscode.l10n.t('To this mirror path:')}\n${rename.toRemotePath}\n`,
                title: this.buildSyncPreviewTitle(vscode.l10n.t('Rename or move'), rename.toRemotePath),
                key: `rename:${rename.fromRemotePath}:${rename.toRemotePath}`,
            } satisfies SyncPreviewDocument;
        }

        const deletion = plan.deletes.find((item) => item.remotePath === target.remotePath);
        if (!deletion) {
            return undefined;
        }

        return {
            beforeUri: this.getSyncPreviewUri('before', deletion.remotePath),
            afterUri: this.getSyncPreviewUri('after', deletion.remotePath),
            beforeContent: `${vscode.l10n.t('Delete this file from Overleaf:')}\n${deletion.remotePath}\n`,
            afterContent: '',
            title: this.buildSyncPreviewTitle(vscode.l10n.t('Delete file'), deletion.remotePath),
            key: `delete:${deletion.remotePath}`,
        } satisfies SyncPreviewDocument;
    }

    private async showSyncPreviewDocument(plan: ProjectSyncPlan, target?: SyncQuickPickTarget) {
        if (!target) {
            return;
        }

        const preview = this.buildSyncPreviewDocument(plan, target);
        if (!preview) {
            return;
        }

        this.updateSyncPreviewDocument(preview.beforeUri, preview.beforeContent);
        this.updateSyncPreviewDocument(preview.afterUri, preview.afterContent);

        if (this.activeSyncPreviewKey === preview.key) {
            return;
        }

        this.activeSyncPreviewKey = preview.key;
        await vscode.commands.executeCommand(
            'vscode.diff',
            preview.beforeUri,
            preview.afterUri,
            preview.title,
            {
                preview: true,
                preserveFocus: true,
                viewColumn: vscode.ViewColumn.Beside,
            },
        );
    }

    async previewProjectMirrorSelections() {
        const prepared = await this.prepareProjectSyncPlan();
        if (!prepared) {
            return undefined;
        }

        const items = this.buildSelectiveSyncQuickPickItems(prepared.plan, true)
            .filter((item) => item.target)
            .map((item) => ({
                label: item.label,
                description: item.description,
                detail: item.detail,
                target: item.target,
            }));

        return {
            summary: this.buildSyncSummary(prepared.plan),
            items,
        };
    }

    private buildMirrorSyncPanelFiles(plan: ProjectSyncPlan): MirrorSyncPanelFileSnapshot[] {
        const files: MirrorSyncPanelFileSnapshot[] = [];

        for (const update of plan.updates) {
            const blocks = update.isText ? this.buildTextSyncBlocks(update) : [];
            const targets = blocks.length > 0 ?
                blocks.map((block) => ({
                    target: {
                        kind: 'update' as const,
                        remotePath: update.remotePath,
                        blockId: block.id,
                    },
                    label: this.buildSyncBlockLabel(block),
                    description: this.buildQuickPickPreviewSummary(block.newText || block.oldText, block.newText ? '+' : '-', '(blank)'),
                    detail: this.buildSyncBlockHeader(block),
                    preview: block.preview,
                })) :
                [{
                    target: {
                        kind: 'update' as const,
                        remotePath: update.remotePath,
                    },
                    label: this.buildWholeFileUpdateLabel(update),
                    description: update.isText ?
                        this.buildQuickPickPreviewSummary(this.decodeText(update.content), '+', '(empty file)') :
                        this.describeBinarySyncContent(update.content, update.entityType),
                    detail: update.entityType === 'file' ?
                        vscode.l10n.t('Full uploaded-file replacement') :
                        vscode.l10n.t('Full-file replacement'),
                    preview: this.buildWholeFileUpdatePreview(update),
                }];
            if (targets.length > 0) {
                files.push({
                    remotePath: update.remotePath,
                    label: this.remotePathToRelativePath(update.remotePath),
                    targets,
                });
            }
        }

        for (const create of plan.creates) {
            files.push({
                remotePath: create.remotePath,
                label: this.remotePathToRelativePath(create.remotePath),
                targets: [{
                    target: {
                        kind: 'create',
                        remotePath: create.remotePath,
                    },
                    label: create.entityType === 'file' ? vscode.l10n.t('Create upload') : vscode.l10n.t('Create file'),
                    description: create.isText ?
                        this.buildQuickPickPreviewSummary(this.decodeText(create.content), '+', '(empty file)') :
                        this.describeBinarySyncContent(create.content, create.entityType),
                    detail: create.remotePath,
                    preview: this.buildCreateTargetPreview(create),
                }],
            });
        }

        for (const rename of plan.renames) {
            files.push({
                remotePath: rename.toRemotePath,
                label: this.remotePathToRelativePath(rename.toRemotePath),
                targets: [{
                    target: {
                        kind: 'rename',
                        remotePath: rename.toRemotePath,
                        previousRemotePath: rename.fromRemotePath,
                    },
                    label: vscode.l10n.t('Move from {fileName}', {
                        fileName: this.remotePathToRelativePath(rename.fromRemotePath),
                    }),
                    description: this.remotePathToRelativePath(rename.toRemotePath),
                    preview: this.buildRenamePreview(rename.fromRemotePath, rename.toRemotePath),
                }],
            });
        }

        for (const deletion of plan.deletes) {
            files.push({
                remotePath: deletion.remotePath,
                label: this.remotePathToRelativePath(deletion.remotePath),
                targets: [{
                    target: {
                        kind: 'delete',
                        remotePath: deletion.remotePath,
                    },
                    label: vscode.l10n.t('Delete file'),
                    description: deletion.remotePath,
                    preview: this.buildDeletePreview(deletion.remotePath),
                }],
            });
        }

        return files.sort((left, right) => left.remotePath.localeCompare(right.remotePath));
    }

    async loadMirrorSyncPanelSnapshot(): Promise<MirrorSyncPanelSnapshot | undefined> {
        const status = this.getMirrorSyncStatusSnapshot();
        const prepared = await this.prepareProjectSyncPlan({interactive: false});
        this.latestMirrorSyncPlan = prepared;
        if (!prepared) {
            return {
                status,
                summary: status.detail,
                exportRoot: undefined,
                bridgeManifestPath: undefined,
                totalChanges: 0,
                files: [],
                issueGroups: [],
                activity: this.getMirrorSyncActivitySnapshot(),
                approvedTargets: this.mirrorSyncPanel.getApprovedTargets(),
            } satisfies MirrorSyncPanelSnapshot;
        }

        const files = this.buildMirrorSyncPanelFiles(prepared.plan);
        const issueGroups: MirrorSyncIssueGroupSnapshot[] = [
            {
                id: 'conflicts',
                label: vscode.l10n.t('Conflicts'),
                items: prepared.plan.conflicts.map((item) => ({
                    kind: 'conflict' as const,
                    ...item,
                })),
            },
            {
                id: 'unsupported',
                label: vscode.l10n.t('Unsupported'),
                items: prepared.plan.unsupported.map((item) => ({
                    kind: 'unsupported' as const,
                    ...item,
                })),
            },
            {
                id: 'stale',
                label: vscode.l10n.t('Stale Mirror'),
                items: prepared.plan.stale.map((item) => ({
                    kind: 'stale' as const,
                    ...item,
                })),
            },
        ];

        return {
            status,
            summary: this.buildSyncSummary(prepared.plan),
            exportRoot: prepared.exportRoot.fsPath,
            bridgeManifestPath: this.getBridgeManifestUri(prepared.exportRoot).fsPath,
            totalChanges: files.reduce((count, file) => count + file.targets.length, 0),
            files,
            issueGroups,
            activity: this.getMirrorSyncActivitySnapshot(),
            approvedTargets: this.mirrorSyncPanel.getApprovedTargets(),
        } satisfies MirrorSyncPanelSnapshot;
    }

    isMirrorSyncTargetApproved(target: MirrorSyncPanelTarget) {
        return this.mirrorSyncPanel.isTargetApproved(target);
    }

    private getRemotePathForMirrorDocument(exportRoot: vscode.Uri, documentUri: vscode.Uri) {
        const relativePath = path.relative(exportRoot.fsPath, documentUri.fsPath);
        if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
            return undefined;
        }
        if (this.isIgnoredMirrorMetadataPath(path.basename(relativePath))) {
            return undefined;
        }
        return `/${relativePath.split(path.sep).join('/')}`;
    }

    async loadMirrorSyncCodeLensSnapshot(document: vscode.TextDocument): Promise<MirrorSyncCodeLensEntry[] | undefined> {
        if (document.uri.scheme !== 'file') {
            return undefined;
        }

        const prepared = this.latestMirrorSyncPlan || await this.prepareProjectSyncPlan({interactive: false});
        if (!prepared) {
            return undefined;
        }
        this.latestMirrorSyncPlan = prepared;

        const remotePath = this.getRemotePathForMirrorDocument(prepared.exportRoot, document.uri);
        if (!remotePath) {
            return undefined;
        }

        const lineCount = Math.max(1, document.lineCount);
        const entries: MirrorSyncCodeLensEntry[] = [];
        const update = prepared.plan.updates.find((item) => item.remotePath === remotePath);
        if (update && update.isText) {
            for (const block of this.buildTextSyncBlocks(update)) {
                const startLine = Math.min(lineCount - 1, Math.max(0, block.newLineStart - 1));
                const endLine = Math.min(
                    lineCount - 1,
                    Math.max(startLine, (block.newLineCount > 0 ? block.newLineEnd : block.newLineStart) - 1),
                );
                entries.push({
                    target: {
                        kind: 'update',
                        remotePath,
                        blockId: block.id,
                    },
                    range: new vscode.Range(
                        startLine,
                        0,
                        endLine,
                        document.lineAt(endLine).range.end.character,
                    ),
                });
            }
        }

        if (prepared.plan.creates.some((item) => item.remotePath === remotePath)) {
            entries.push({
                target: {
                    kind: 'create',
                    remotePath,
                },
                range: new vscode.Range(0, 0, 0, 0),
            });
        }

        const rename = prepared.plan.renames.find((item) => item.toRemotePath === remotePath);
        if (rename) {
            entries.push({
                target: {
                    kind: 'rename',
                    remotePath: rename.toRemotePath,
                    previousRemotePath: rename.fromRemotePath,
                },
                range: new vscode.Range(0, 0, 0, 0),
            });
        }

        return entries.length > 0 ? entries : undefined;
    }

    private async openMirrorFileForTarget(prepared: PreparedProjectSyncPlan, target: MirrorSyncPanelTarget) {
        if (target.kind === 'delete') {
            return;
        }

        const relativePath = this.remotePathToRelativePath(target.remotePath);
        const localUri = vscode.Uri.joinPath(prepared.exportRoot, ...relativePath.split(path.sep).filter(Boolean));
        if (target.kind === 'create' || target.kind === 'rename') {
            try {
                const document = await vscode.workspace.openTextDocument(localUri);
                const editor = await vscode.window.showTextDocument(document, {preview: false});
                const start = new vscode.Position(0, 0);
                editor.selection = new vscode.Selection(start, start);
                editor.revealRange(new vscode.Range(start, start), vscode.TextEditorRevealType.InCenter);
            } catch {
                // Binary resources can still be previewed from the diff panel even if VS Code refuses to open them as text.
            }
            return;
        }

        const update = prepared.plan.updates.find((item) => item.remotePath === target.remotePath);
        if (!update) {
            return;
        }

        try {
            const document = await vscode.workspace.openTextDocument(localUri);
            const editor = await vscode.window.showTextDocument(document, {preview: false});
            if (!target.blockId) {
                const start = new vscode.Position(0, 0);
                editor.selection = new vscode.Selection(start, start);
                editor.revealRange(new vscode.Range(start, start), vscode.TextEditorRevealType.InCenter);
                return;
            }

            const block = this.buildTextSyncBlocks(update).find((item) => item.id === target.blockId);
            if (!block) {
                return;
            }

            const start = new vscode.Position(Math.max(0, block.newLineStart - 1), 0);
            const end = new vscode.Position(Math.max(0, block.newLineEnd - 1), document.lineAt(Math.max(0, block.newLineEnd - 1)).range.end.character);
            editor.selection = new vscode.Selection(start, end);
            editor.revealRange(new vscode.Range(start, end), vscode.TextEditorRevealType.InCenter);
        } catch {
            // Binary resources can still be previewed from the diff panel even if VS Code refuses to open them as text.
        }
    }

    async openMirrorSyncTarget(target: MirrorSyncPanelTarget | MirrorSyncPanelFileSnapshot | {snapshot?: MirrorSyncPanelTarget | MirrorSyncPanelFileSnapshot}) {
        const normalizedTarget = this.normalizeMirrorSyncTarget(target);
        if (!normalizedTarget) {
            vscode.window.showWarningMessage(vscode.l10n.t('The selected mirror change could not be resolved.'));
            return;
        }

        const prepared = this.latestMirrorSyncPlan || await this.prepareProjectSyncPlan({interactive: false});
        if (!prepared) {
            return;
        }
        this.latestMirrorSyncPlan = prepared;
        await this.openMirrorFileForTarget(prepared, normalizedTarget);
        await this.showSyncPreviewDocument(prepared.plan, normalizedTarget as SyncQuickPickTarget);
    }

    private async showMirrorIssuePreview(prepared: PreparedProjectSyncPlan, issue: MirrorSyncIssueSnapshot) {
        const relativePath = this.remotePathToRelativePath(issue.remotePath);
        const localUri = vscode.Uri.joinPath(prepared.exportRoot, ...relativePath.split(path.sep).filter(Boolean));
        let localContent: Uint8Array | undefined;
        let remoteContent: Uint8Array | undefined;

        try {
            localContent = await vscode.workspace.fs.readFile(localUri);
        } catch {
            localContent = undefined;
        }
        try {
            remoteContent = await this.readRemoteFile(issue.remotePath);
        } catch {
            remoteContent = undefined;
        }

        if (localContent) {
            const document = await vscode.workspace.openTextDocument(localUri);
            await vscode.window.showTextDocument(document, {preview: false});
        }

        const beforeUri = this.getSyncPreviewUri('before', issue.remotePath);
        const afterUri = this.getSyncPreviewUri('after', issue.remotePath);
        const remoteIsText = remoteContent ? this.isLikelyText(issue.remotePath, remoteContent) : false;
        const localIsText = localContent ? this.isLikelyText(issue.remotePath, localContent) : false;
        const beforeContent = remoteContent ?
            (remoteIsText ? this.decodeText(remoteContent) : vscode.l10n.t('Binary content in Overleaf:\n{fileName}\n', {
                fileName: issue.remotePath,
            })) :
            vscode.l10n.t('Missing in Overleaf:\n{fileName}\n', {
                fileName: issue.remotePath,
            });
        const afterContent = localContent ?
            (localIsText ? this.decodeText(localContent) : vscode.l10n.t('Binary content in the local mirror:\n{fileName}\n', {
                fileName: issue.remotePath,
            })) :
            vscode.l10n.t('Missing in the local mirror:\n{fileName}\n', {
                fileName: issue.remotePath,
            });
        this.updateSyncPreviewDocument(beforeUri, beforeContent);
        this.updateSyncPreviewDocument(afterUri, afterContent);
        await vscode.commands.executeCommand(
            'vscode.diff',
            beforeUri,
            afterUri,
            this.buildSyncPreviewTitle(vscode.l10n.t('Mirror issue'), issue.remotePath),
            {
                preview: true,
                preserveFocus: false,
                viewColumn: vscode.ViewColumn.Beside,
            },
        );
    }

    async openMirrorSyncIssue(issue: MirrorSyncIssueSnapshot | {snapshot?: MirrorSyncIssueSnapshot}) {
        const normalizedIssue = this.normalizeMirrorSyncIssue(issue);
        if (!normalizedIssue) {
            vscode.window.showWarningMessage(vscode.l10n.t('The selected mirror issue could not be resolved.'));
            return;
        }

        const prepared = this.latestMirrorSyncPlan || await this.prepareProjectSyncPlan({interactive: false});
        if (!prepared) {
            return;
        }
        this.latestMirrorSyncPlan = prepared;
        await this.showMirrorIssuePreview(prepared, normalizedIssue);
    }

    private buildSelectedProjectSyncPlan(plan: ProjectSyncPlan, selectedTargets: SyncQuickPickTarget[]) {
        const selectedUpdateBlocks = new Map<string, Set<string>>();
        const selectedCreates = new Set<string>();
        const selectedRenames = new Set<string>();
        const selectedDeletes = new Set<string>();

        for (const target of selectedTargets) {
            if (target.kind === 'update') {
                const selected = selectedUpdateBlocks.get(target.remotePath) || new Set<string>();
                selected.add(target.blockId || '__full__');
                selectedUpdateBlocks.set(target.remotePath, selected);
                continue;
            }
            if (target.kind === 'create') {
                selectedCreates.add(target.remotePath);
                continue;
            }
            if (target.kind === 'rename') {
                selectedRenames.add(`${target.previousRemotePath}=>${target.remotePath}`);
                continue;
            }
            selectedDeletes.add(target.remotePath);
        }

        const selectedPlan: ProjectSyncPlan = {
            updates: [],
            creates: plan.creates.filter((create) => selectedCreates.has(create.remotePath)),
            renames: plan.renames.filter((rename) => selectedRenames.has(`${rename.fromRemotePath}=>${rename.toRemotePath}`)),
            deletes: plan.deletes.filter((deletion) => selectedDeletes.has(deletion.remotePath)),
            alreadyCurrent: plan.alreadyCurrent,
            conflicts: plan.conflicts,
            unsupported: plan.unsupported,
            stale: plan.stale,
            unchangedCount: plan.unchangedCount,
        };

        for (const update of plan.updates) {
            const selectedBlockIds = selectedUpdateBlocks.get(update.remotePath);
            if (!selectedBlockIds || selectedBlockIds.size === 0) {
                continue;
            }

            if (selectedBlockIds.has('__full__') || !update.isText) {
                selectedPlan.updates.push(update);
                continue;
            }

            const blocks = this.buildTextSyncBlocks(update);
            const mergedText = this.applySelectedTextBlocks(
                this.decodeText(update.baseContent),
                blocks,
                selectedBlockIds,
            );
            const mergedContent = update.entityType === 'doc' ?
                this.normalizeDocContent(new TextEncoder().encode(mergedText)) :
                new TextEncoder().encode(mergedText);
            const mergedHash = this.hashContent(mergedContent, update.entityType);
            const baseHash = this.hashContent(update.baseContent, update.entityType);
            if (mergedHash === baseHash) {
                continue;
            }

            selectedPlan.updates.push({
                ...update,
                content: mergedContent,
                hash: mergedHash,
            });
        }

        return selectedPlan;
    }

    private async prepareProjectSyncPlan(options: PrepareProjectSyncOptions = { interactive: true, progressTitle: vscode.l10n.t('Planning mirror sync...') }) {
        this.logAutoSyncDebug(`prepareProjectSyncPlan start (interactive=${options.interactive})`);
        const dirtyDocuments = this.getDirtyOverleafDocuments();
        if (dirtyDocuments.length > 0) {
            if (options.interactive) {
                const examples = dirtyDocuments.slice(0, 3).map((document) => path.posix.basename(document.uri.path)).join(', ');
                vscode.window.showErrorMessage(
                    vscode.l10n.t('Save or revert open Overleaf editors before syncing the mirror: {examples}', {examples}),
                );
            }
            return undefined;
        }

        const ensured = await this.ensureProjectMirrorReady({
            interactive: options.interactive,
            progressTitle: options.interactive ? vscode.l10n.t('Preparing project mirror...') : undefined,
            createdMessage: options.interactive ?
                vscode.l10n.t('Initialized the local project mirror. You can review and sync without exporting first next time as well.') :
                undefined,
        });
        if (!ensured) {
            return undefined;
        }
        const exportRoot = ensured.rootUri;
        const currentManifest = ensured.manifest;

        const plan = options.progressTitle ?
            await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: options.progressTitle,
            }, async () => this.buildProjectSyncPlan(exportRoot, currentManifest)) :
            await this.buildProjectSyncPlan(exportRoot, currentManifest);

        this.logAutoSyncDebug(`prepareProjectSyncPlan done (updates=${plan.updates.length}, creates=${plan.creates.length}, renames=${plan.renames.length}, deletes=${plan.deletes.length}, stale=${plan.stale.length}, conflicts=${plan.conflicts.length})`);
        return {exportRoot, manifest: currentManifest, plan} satisfies PreparedProjectSyncPlan;
    }

    private async pushMirrorToOverleaf() {
        this.logAutoSyncDebug('pushMirrorToOverleaf start');
        const prepared = await this.prepareProjectSyncPlan({
            interactive: false,
        });
        if (!prepared) {
            this.logAutoSyncDebug('pushMirrorToOverleaf skipped (no prepared plan)');
            return;
        }

        const {exportRoot, manifest, plan} = prepared;
        const {autoPlan, blockedPlan} = await this.buildAutoSyncPushPlan(plan);
        const actionableCount = autoPlan.updates.length + autoPlan.creates.length + autoPlan.renames.length + autoPlan.deletes.length;
        const blockedMessage = this.getAutoSyncBlockedMessage(blockedPlan);
        this.logAutoSyncDebug(`pushMirrorToOverleaf plan actionable=${actionableCount} blocked=${blockedMessage || 'none'}`);
        if (actionableCount === 0) {
            if (this.hasOnlyStaleMirrorIssues(blockedPlan)) {
                this.logAutoSyncDebug('pushMirrorToOverleaf: stale-only block, scheduling remote refresh instead of review warning');
                this.pendingRemotePull = true;
                this.rememberAutoSyncWarning(undefined);
                this.setMirrorStatus('syncing', vscode.l10n.t('Refreshing stale mirror changes from Overleaf.'));
                return;
            }
            if (blockedMessage) {
                // New files and other non-safe edits can trigger several duplicate fs.watch events in a burst.
                this.muteLocalMirrorEvents();
                const warning = vscode.l10n.t(
                    'Auto Sync applied every safe mirror change it could. Review + Sync is still required for: {issues}',
                    {issues: blockedMessage},
                );
                this.showAutoSyncReviewReminder(warning, this.getPendingReviewCount(blockedPlan));
            } else {
                this.rememberAutoSyncWarning(undefined);
                this.setMirrorReadyStatus(vscode.l10n.t('Auto Sync is ready.'));
            }
            return;
        }

        this.muteLocalMirrorEvents();
        this.muteRemoteEvents();
        await this.applyProjectSyncPlan(exportRoot, manifest, autoPlan);
        this.pendingRemotePull = false;
        this.remoteAutoSyncTask && clearTimeout(this.remoteAutoSyncTask);
        this.remoteAutoSyncTask = undefined;
        this.logAutoSyncDebug('pushMirrorToOverleaf applied plan');

        if (blockedMessage) {
            this.muteLocalMirrorEvents();
            const warning = vscode.l10n.t('Auto Sync applied the safe mirror changes, but some remaining changes still need Review + Sync: {issues}', {
                issues: blockedMessage,
            });
            this.showAutoSyncReviewReminder(warning, this.getPendingReviewCount(blockedPlan));
        } else {
            this.rememberAutoSyncWarning(undefined);
            this.setMirrorReadyStatus(vscode.l10n.t('Auto Sync applied {count} mirror change(s).', {
                count: actionableCount,
            }));
        }
    }

    private showNoActionableSyncPlan(plan: ProjectSyncPlan) {
        const summary = this.buildSyncSummary(plan);
        const severity = plan.conflicts.length || plan.unsupported.length || plan.stale.length ? 'warn' : 'info';
        const message = severity === 'warn'
            ? vscode.l10n.t('No syncable mirror changes.\n{summary}', {summary})
            : vscode.l10n.t('The mirror is already in sync.');
        if (severity === 'warn') {
            vscode.window.showWarningMessage(message);
        } else {
            vscode.window.showInformationMessage(message);
        }
    }

    private shouldPreferLocal(remotePath: string) {
        return this.forcedLocalPaths.has(remotePath);
    }

    private buildManifestEntryFromRemoteFile(remoteFile: RemoteProjectFile): SyncManifestEntry {
        return {
            remotePath: remoteFile.remotePath,
            entityType: remoteFile.entityType,
            text: this.isTextDocCandidate(remoteFile.remotePath, remoteFile.content),
            hash: this.hashContent(remoteFile.content, remoteFile.entityType),
            modifiedAt: remoteFile.modifiedAt,
        };
    }

    private isBinaryManifestEntry(entry?: SyncManifestEntry) {
        return Boolean(entry && this.isBinarySyncEntity(entry.entityType, entry.text));
    }

    private isBinaryRemoteFile(remoteFile?: RemoteProjectFile) {
        return Boolean(
            remoteFile &&
            this.isBinarySyncEntity(remoteFile.entityType, this.isTextDocCandidate(remoteFile.remotePath, remoteFile.content)),
        );
    }

    private isBinaryLocalFile(entityType: 'doc' | 'file', localFile?: LocalMirrorFile) {
        return Boolean(localFile && this.isBinarySyncEntity(entityType, localFile.isText));
    }

    private async buildProjectSyncPlan(exportRoot: vscode.Uri, manifest: SyncManifest) {
        const remoteFiles = await this.readProjectFiles();
        const localFiles = await this.listLocalMirrorFiles(exportRoot);
        const remoteByPath = new Map(remoteFiles.map((entry) => [entry.remotePath, entry]));
        const localByPath = new Map(localFiles.map((entry) => [entry.remotePath, entry]));
        const manifestByPath = new Map(manifest.files.map((entry) => [entry.remotePath, entry]));
        const manifestUpdatedAt = this.getManifestUpdatedAt(manifest);

        const plan: ProjectSyncPlan = {
            updates: [],
            creates: [],
            renames: [],
            deletes: [],
            alreadyCurrent: [],
            conflicts: [],
            unsupported: [],
            stale: [],
            unchangedCount: 0,
        };

        for (const manifestEntry of manifest.files) {
            const localFile = localByPath.get(manifestEntry.remotePath);
            const remoteFile = remoteByPath.get(manifestEntry.remotePath);
            const preferLocal = this.shouldPreferLocal(manifestEntry.remotePath);

            if (!localFile) {
                if (!remoteFile) {
                    continue;
                }

                const remoteEntry = this.buildManifestEntryFromRemoteFile(remoteFile);
                const remoteHash = remoteEntry.hash;
                if (preferLocal) {
                    plan.deletes.push(manifestEntry);
                    continue;
                }
                if (remoteFile.entityType !== manifestEntry.entityType || remoteHash !== manifestEntry.hash) {
                    if (this.isBinaryManifestEntry(manifestEntry) && this.isBinaryRemoteFile(remoteFile)) {
                        const localDeletedAt = this.recentLocalDeletionTimestamps.get(manifestEntry.remotePath);
                        const keepLocalDelete = this.shouldPreferLocalBinaryVersion(
                            localDeletedAt,
                            remoteEntry.modifiedAt,
                            manifestEntry.modifiedAt ?? manifestUpdatedAt,
                            false,
                        );
                        if (keepLocalDelete) {
                            plan.deletes.push(manifestEntry);
                        }
                        continue;
                    }
                    plan.conflicts.push({
                        remotePath: manifestEntry.remotePath,
                        reason: vscode.l10n.t('Deleted locally, but the Overleaf copy changed since export.'),
                    });
                    continue;
                }

                plan.deletes.push(manifestEntry);
                continue;
            }

            const localHash = this.hashContent(localFile.content, manifestEntry.entityType);
            if (localHash === manifestEntry.hash) {
                plan.unchangedCount += 1;
                if (!remoteFile) {
                    if (preferLocal && (manifestEntry.entityType !== 'doc' || localFile.isText)) {
                        plan.creates.push({
                            ...localFile,
                            entityType: manifestEntry.entityType,
                            hash: this.hashContent(localFile.content, manifestEntry.entityType),
                            content: this.getComparableContent(localFile.content, manifestEntry.entityType),
                        });
                        continue;
                    }
                    if (this.isBinaryLocalFile(manifestEntry.entityType, localFile)) {
                        continue;
                    }
                    plan.stale.push({
                        remotePath: manifestEntry.remotePath,
                        reason: vscode.l10n.t('Unchanged locally, but the Overleaf copy is missing.'),
                    });
                } else {
                    const remoteEntry = this.buildManifestEntryFromRemoteFile(remoteFile);
                    const remoteHash = remoteEntry.hash;
                    if (
                        preferLocal &&
                        remoteFile.entityType === manifestEntry.entityType &&
                        remoteHash !== manifestEntry.hash &&
                        (manifestEntry.entityType !== 'doc' || localFile.isText)
                    ) {
                        plan.updates.push({
                            ...localFile,
                            entityType: manifestEntry.entityType,
                            hash: this.hashContent(localFile.content, manifestEntry.entityType),
                            baseContent: this.getComparableContent(remoteFile.content, manifestEntry.entityType),
                            content: this.getComparableContent(localFile.content, manifestEntry.entityType),
                            });
                        continue;
                    }
                    if (
                        remoteFile.entityType === manifestEntry.entityType &&
                        remoteHash !== manifestEntry.hash &&
                        this.isBinaryManifestEntry(manifestEntry) &&
                        this.isBinaryRemoteFile(remoteFile)
                    ) {
                        continue;
                    }
                    if (remoteFile.entityType !== manifestEntry.entityType || remoteHash !== manifestEntry.hash) {
                        plan.stale.push({
                            remotePath: manifestEntry.remotePath,
                            reason: vscode.l10n.t('Unchanged locally, but the Overleaf copy changed since export.'),
                        });
                    }
                }
                continue;
            }

            if (!remoteFile) {
                if (preferLocal && (manifestEntry.entityType !== 'doc' || localFile.isText)) {
                    plan.creates.push({
                        ...localFile,
                        entityType: manifestEntry.entityType,
                        hash: this.hashContent(localFile.content, manifestEntry.entityType),
                        content: this.getComparableContent(localFile.content, manifestEntry.entityType),
                    });
                    continue;
                }
                if (this.isBinaryLocalFile(manifestEntry.entityType, localFile)) {
                    const remoteDeletedAt = this.recentRemoteDeletionTimestamps.get(manifestEntry.remotePath);
                    const keepLocalVersion = this.shouldPreferLocalBinaryVersion(
                        localFile.modifiedAt,
                        remoteDeletedAt,
                        manifestEntry.modifiedAt ?? manifestUpdatedAt,
                    );
                    if (keepLocalVersion) {
                        plan.creates.push({
                            ...localFile,
                            entityType: manifestEntry.entityType,
                            hash: this.hashContent(localFile.content, manifestEntry.entityType),
                            content: this.getComparableContent(localFile.content, manifestEntry.entityType),
                        });
                    }
                    continue;
                }
                plan.conflicts.push({
                    remotePath: manifestEntry.remotePath,
                    reason: vscode.l10n.t('Changed locally, but the Overleaf copy is missing.'),
                });
                continue;
            }

            const remoteEntry = this.buildManifestEntryFromRemoteFile(remoteFile);
            const remoteHash = remoteEntry.hash;
            if (remoteFile.entityType === manifestEntry.entityType && remoteHash === localHash) {
                plan.alreadyCurrent.push({
                    remotePath: manifestEntry.remotePath,
                    entityType: remoteFile.entityType,
                    text: this.isTextDocCandidate(manifestEntry.remotePath, remoteFile.content),
                    hash: localHash,
                    modifiedAt: remoteEntry.modifiedAt ?? localFile.modifiedAt,
                });
                continue;
            }

            if (
                preferLocal &&
                manifestEntry.entityType === remoteFile.entityType &&
                (manifestEntry.entityType !== 'doc' || localFile.isText)
            ) {
                plan.updates.push({
                    ...localFile,
                    entityType: manifestEntry.entityType,
                    hash: this.hashContent(localFile.content, manifestEntry.entityType),
                    baseContent: this.getComparableContent(remoteFile.content, manifestEntry.entityType),
                    content: this.getComparableContent(localFile.content, manifestEntry.entityType),
                });
                continue;
            }

            if (remoteFile.entityType !== manifestEntry.entityType || remoteHash !== manifestEntry.hash) {
                if (
                    this.isBinaryManifestEntry(manifestEntry) &&
                    this.isBinaryLocalFile(manifestEntry.entityType, localFile) &&
                    this.isBinaryRemoteFile(remoteFile)
                ) {
                    const keepLocalVersion = this.shouldPreferLocalBinaryVersion(
                        localFile.modifiedAt,
                        remoteEntry.modifiedAt,
                        manifestEntry.modifiedAt ?? manifestUpdatedAt,
                    );
                    if (keepLocalVersion) {
                        plan.updates.push({
                            ...localFile,
                            entityType: manifestEntry.entityType,
                            hash: localHash,
                            baseContent: this.getComparableContent(remoteFile.content, manifestEntry.entityType),
                            content: this.getComparableContent(localFile.content, manifestEntry.entityType),
                        });
                    }
                    continue;
                }
                plan.conflicts.push({
                    remotePath: manifestEntry.remotePath,
                    reason: vscode.l10n.t('Both the mirror and Overleaf changed since export.'),
                });
                continue;
            }

            if (manifestEntry.entityType === 'doc' && !localFile.isText && !this.isDefinitelyTextSyncPath(manifestEntry.remotePath, manifestEntry.entityType)) {
                plan.unsupported.push({
                    remotePath: manifestEntry.remotePath,
                    reason: vscode.l10n.t('Binary content cannot be synced as an Overleaf text document.'),
                });
                continue;
            }

            plan.updates.push({
                ...localFile,
                entityType: manifestEntry.entityType,
                hash: localHash,
                baseContent: this.getComparableContent(remoteFile.content, manifestEntry.entityType),
                content: this.getComparableContent(localFile.content, manifestEntry.entityType),
            });
        }

        for (const localFile of localFiles) {
            if (manifestByPath.has(localFile.remotePath)) {
                continue;
            }

            const remoteFile = remoteByPath.get(localFile.remotePath);
            if (remoteFile) {
                const remoteEntry = this.buildManifestEntryFromRemoteFile(remoteFile);
                const remoteHash = remoteEntry.hash;
                const localHash = this.hashContent(localFile.content, remoteFile.entityType);
                if (localHash === remoteHash) {
                    plan.alreadyCurrent.push({
                        remotePath: localFile.remotePath,
                        entityType: remoteFile.entityType,
                        text: this.isTextDocCandidate(localFile.remotePath, remoteFile.content),
                        hash: localHash,
                        modifiedAt: remoteEntry.modifiedAt ?? localFile.modifiedAt,
                    });
                    continue;
                }

                if (this.shouldPreferLocal(localFile.remotePath) && (remoteFile.entityType !== 'doc' || localFile.isText)) {
                    plan.updates.push({
                        ...localFile,
                        entityType: remoteFile.entityType,
                        hash: this.hashContent(localFile.content, remoteFile.entityType),
                        baseContent: this.getComparableContent(remoteFile.content, remoteFile.entityType),
                        content: this.getComparableContent(localFile.content, remoteFile.entityType),
                    });
                    continue;
                }

                if (this.isBinaryLocalFile(remoteFile.entityType, localFile) && this.isBinaryRemoteFile(remoteFile)) {
                    const keepLocalVersion = this.shouldPreferLocalBinaryVersion(
                        localFile.modifiedAt,
                        remoteEntry.modifiedAt,
                        manifestUpdatedAt,
                    );
                    if (keepLocalVersion) {
                        plan.updates.push({
                            ...localFile,
                            entityType: remoteFile.entityType,
                            hash: this.hashContent(localFile.content, remoteFile.entityType),
                            baseContent: this.getComparableContent(remoteFile.content, remoteFile.entityType),
                            content: this.getComparableContent(localFile.content, remoteFile.entityType),
                        });
                    }
                    continue;
                }

                plan.conflicts.push({
                    remotePath: localFile.remotePath,
                    reason: vscode.l10n.t('The mirror has a new file, but Overleaf already has a different file at that path.'),
                });
                continue;
            }

            const createEntityType = localFile.isText ? 'doc' : 'file';
            plan.creates.push({
                ...localFile,
                entityType: createEntityType,
                hash: this.hashContent(localFile.content, createEntityType),
                content: this.getComparableContent(localFile.content, createEntityType),
            });
        }

        const renamed = this.detectProjectSyncRenames(plan.creates, plan.deletes);
        plan.creates = renamed.creates;
        plan.renames = renamed.renames;
        plan.deletes = renamed.deletes;

        return plan;
    }

    private formatIssuePreview(items: SyncIssue[], maxItems: number = 3) {
        return items
            .slice(0, maxItems)
            .map((item) => path.posix.basename(item.remotePath))
            .join(', ');
    }

    private buildSyncSummary(plan: ProjectSyncPlan) {
        const summaryParts = [
            vscode.l10n.t('{count} update(s)', {count: plan.updates.length}),
            vscode.l10n.t('{count} new file(s)', {count: plan.creates.length}),
            vscode.l10n.t('{count} rename/move(s)', {count: plan.renames.length}),
            vscode.l10n.t('{count} delete(s)', {count: plan.deletes.length}),
        ];

        if (plan.conflicts.length > 0) {
            summaryParts.push(vscode.l10n.t('{count} conflict(s)', {count: plan.conflicts.length}));
        }
        if (plan.unsupported.length > 0) {
            summaryParts.push(vscode.l10n.t('{count} unsupported change(s)', {count: plan.unsupported.length}));
        }
        if (plan.stale.length > 0) {
            summaryParts.push(vscode.l10n.t('{count} stale mirror file(s)', {count: plan.stale.length}));
        }

        let detail = summaryParts.join(', ');
        if (plan.conflicts.length > 0) {
            detail += `\n${vscode.l10n.t('Conflicts: {items}', {items: this.formatIssuePreview(plan.conflicts)})}`;
        }
        if (plan.unsupported.length > 0) {
            detail += `\n${vscode.l10n.t('Unsupported: {items}', {items: this.formatIssuePreview(plan.unsupported)})}`;
        }
        if (plan.stale.length > 0) {
            detail += `\n${vscode.l10n.t('Stale mirror: {items}', {items: this.formatIssuePreview(plan.stale)})}`;
        }

        return detail;
    }

    private async applyProjectSyncPlan(exportRoot: vscode.Uri, manifest: SyncManifest, plan: ProjectSyncPlan) {
        this.logAutoSyncDebug(`applyProjectSyncPlan start (updates=${plan.updates.length}, creates=${plan.creates.length}, renames=${plan.renames.length}, deletes=${plan.deletes.length})`);
        const nextManifestEntries = new Map(manifest.files.map((entry) => [entry.remotePath, entry]));

        for (const entry of plan.alreadyCurrent) {
            nextManifestEntries.set(entry.remotePath, entry);
        }

        for (const update of plan.updates) {
            const uri = this.remotePathToUri(update.remotePath);
            this.logAutoSyncDebug(`applyProjectSyncPlan update ${update.remotePath}`);
            await this.retryMirrorOperation(vscode.l10n.t('syncing update {fileName}', {
                fileName: this.remotePathToRelativePath(update.remotePath),
            }), async () => {
                if (update.entityType === 'doc') {
                    await this.vfs.writeFile(uri, update.content, false, true);
                    return;
                }
                await this.replaceUploadedFile(update.remotePath, update.content);
            });
            this.recordMirrorActivity(
                'info',
                update.entityType === 'doc' ?
                    vscode.l10n.t('Synced text update: {fileName}', {
                        fileName: this.remotePathToRelativePath(update.remotePath),
                    }) :
                    vscode.l10n.t('Synced uploaded file replacement: {fileName}', {
                        fileName: this.remotePathToRelativePath(update.remotePath),
                    }),
            );
            nextManifestEntries.set(update.remotePath, {
                remotePath: update.remotePath,
                entityType: update.entityType,
                text: update.isText,
                hash: update.hash,
                modifiedAt: update.modifiedAt ?? Date.now(),
            });
        }

        for (const rename of plan.renames) {
            const oldUri = this.remotePathToUri(rename.fromRemotePath);
            const newUri = this.remotePathToUri(rename.toRemotePath);
            this.logAutoSyncDebug(`applyProjectSyncPlan rename ${rename.fromRemotePath} -> ${rename.toRemotePath}`);
            await this.ensureRemoteDirectory(rename.toRemotePath);
            await this.retryMirrorOperation(vscode.l10n.t('renaming {fileName}', {
                fileName: this.remotePathToRelativePath(rename.toRemotePath),
            }), async () => {
                await vscode.workspace.fs.rename(oldUri, newUri, {overwrite: false});
            });
            this.recordMirrorActivity('info', vscode.l10n.t('Synced rename/move: {from} -> {to}', {
                from: this.remotePathToRelativePath(rename.fromRemotePath),
                to: this.remotePathToRelativePath(rename.toRemotePath),
            }));
            await this.deleteEmptyRemoteParentDirectories(rename.fromRemotePath);
            nextManifestEntries.delete(rename.fromRemotePath);
            nextManifestEntries.set(rename.toRemotePath, {
                remotePath: rename.toRemotePath,
                entityType: rename.entityType,
                text: rename.entityType === 'doc',
                hash: rename.hash,
                modifiedAt: Date.now(),
            });
        }

        for (const create of plan.creates) {
            this.logAutoSyncDebug(`applyProjectSyncPlan create ${create.remotePath}`);
            if (create.entityType === 'doc') {
                await this.createTextDocument(create.remotePath, create.content);
            } else {
                await this.retryMirrorOperation(vscode.l10n.t('creating upload {fileName}', {
                    fileName: this.remotePathToRelativePath(create.remotePath),
                }), async () => {
                    await this.createUploadedFile(create.remotePath, create.content);
                });
            }
            this.recordMirrorActivity(
                'info',
                create.entityType === 'doc' ?
                    vscode.l10n.t('Synced new file: {fileName}', {
                        fileName: this.remotePathToRelativePath(create.remotePath),
                    }) :
                    vscode.l10n.t('Synced new upload: {fileName}', {
                        fileName: this.remotePathToRelativePath(create.remotePath),
                    }),
            );
            nextManifestEntries.set(create.remotePath, {
                remotePath: create.remotePath,
                entityType: create.entityType,
                text: create.isText,
                hash: create.hash,
                modifiedAt: create.modifiedAt ?? Date.now(),
            });
        }

        for (const deletion of plan.deletes) {
            this.logAutoSyncDebug(`applyProjectSyncPlan delete ${deletion.remotePath}`);
            await this.retryMirrorOperation(vscode.l10n.t('deleting {fileName}', {
                fileName: this.remotePathToRelativePath(deletion.remotePath),
            }), async () => {
                await vscode.workspace.fs.delete(this.remotePathToUri(deletion.remotePath), {recursive: true, useTrash: false});
            });
            this.recordMirrorActivity('warn', vscode.l10n.t('Synced delete: {fileName}', {
                fileName: this.remotePathToRelativePath(deletion.remotePath),
            }));
            await this.deleteEmptyRemoteParentDirectories(deletion.remotePath);
            nextManifestEntries.delete(deletion.remotePath);
        }

        await this.syncRemoteDirectoryStructure(exportRoot);

        const updatedManifest: SyncManifest = {
            ...manifest,
            projectName: this.vfs.projectName,
            updatedAt: new Date().toISOString(),
            files: Array.from(nextManifestEntries.values())
                .sort((left, right) => left.remotePath.localeCompare(right.remotePath)),
        };

        await vscode.workspace.fs.writeFile(
            this.getSyncManifestUri(exportRoot),
            new TextEncoder().encode(JSON.stringify(updatedManifest, null, 2)),
        );
        await this.writeBridgeMetadata(exportRoot, updatedManifest);
        for (const remotePath of [
            ...plan.updates.map((item) => item.remotePath),
            ...plan.creates.map((item) => item.remotePath),
            ...plan.deletes.map((item) => item.remotePath),
            ...plan.renames.flatMap((item) => [item.fromRemotePath, item.toRemotePath]),
        ]) {
            this.forcedLocalPaths.delete(remotePath);
            this.recentLocalDeletionTimestamps.delete(remotePath);
            this.recentRemoteDeletionTimestamps.delete(remotePath);
            this.recentRemoteMutationTimestamps.delete(remotePath);
        }
        this.logAutoSyncDebug('applyProjectSyncPlan wrote updated manifest');
    }

    private async promptForProjectSyncSelection(plan: ProjectSyncPlan, options: SyncSelectionPromptOptions) {
        const selectableItems = this.buildSelectiveSyncQuickPickItems(plan, options.pickAllByDefault);
        const totalSelectableChanges = selectableItems.filter((item) => item.target).length;
        if (totalSelectableChanges === 0) {
            this.showNoActionableSyncPlan(plan);
            return undefined;
        }

        this.activeSyncPreviewKey = undefined;
        const initialTarget = selectableItems.find((item) => item.target && item.picked)?.target ||
            selectableItems.find((item) => item.target)?.target;
        if (initialTarget) {
            void this.showSyncPreviewDocument(plan, initialTarget);
        }

        const selectedTargets = await new Promise<SyncQuickPickTarget[] | undefined>((resolve) => {
            const quickPick = vscode.window.createQuickPick<SyncQuickPickItem>();
            const disposables: vscode.Disposable[] = [];
            let settled = false;
            let acceptedTargets: SyncQuickPickTarget[] | undefined;

            const finish = (value?: SyncQuickPickTarget[]) => {
                if (settled) {
                    return;
                }
                settled = true;
                while (disposables.length > 0) {
                    disposables.pop()?.dispose();
                }
                quickPick.dispose();
                resolve(value);
            };

            quickPick.canSelectMany = true;
            quickPick.title = options.title;
            quickPick.placeholder = options.placeHolder;
            quickPick.ignoreFocusOut = true;
            quickPick.matchOnDescription = true;
            quickPick.matchOnDetail = true;
            quickPick.items = selectableItems;

            disposables.push(
                quickPick.onDidChangeActive((items) => {
                    void this.showSyncPreviewDocument(plan, items[0]?.target);
                }),
                quickPick.onDidAccept(() => {
                    acceptedTargets = quickPick.selectedItems
                        .map((item) => item.target)
                        .filter((target): target is SyncQuickPickTarget => target !== undefined);
                    quickPick.hide();
                }),
                quickPick.onDidHide(() => {
                    finish(acceptedTargets);
                }),
            );

            quickPick.show();
        });
        if (!selectedTargets) {
            return undefined;
        }

        if (selectedTargets.length === 0) {
            vscode.window.showInformationMessage(options.emptySelectionMessage);
            return undefined;
        }

        const selectedPlan = this.buildSelectedProjectSyncPlan(plan, selectedTargets);
        const selectedActionableCount = selectedPlan.updates.length + selectedPlan.creates.length + selectedPlan.renames.length + selectedPlan.deletes.length;
        if (selectedActionableCount === 0) {
            vscode.window.showInformationMessage(options.noEffectSelectionMessage);
            return undefined;
        }

        return {
            selectedPlan,
            selectedTargets,
            totalSelectableChanges,
        } satisfies SyncSelectionPromptResult;
    }

    private buildSyncCompletionMessage(plan: ProjectSyncPlan, selectedCount: number, totalSelectableChanges: number) {
        const result = vscode.l10n.t(
            'Synced {selected} reviewed change(s) across {updates} update(s), {creates} new file(s), {renames} rename/move(s), and {deletes} delete(s).',
            {
                selected: selectedCount,
                updates: plan.updates.length,
                creates: plan.creates.length,
                renames: plan.renames.length,
                deletes: plan.deletes.length,
            },
        );
        const tail = [
            totalSelectableChanges > selectedCount ?
                vscode.l10n.t('{count} change(s) remain only in the mirror.', {count: totalSelectableChanges - selectedCount}) :
                '',
            plan.conflicts.length ? vscode.l10n.t('{count} conflict(s) skipped', {count: plan.conflicts.length}) : '',
            plan.unsupported.length ? vscode.l10n.t('{count} unsupported change(s) skipped', {count: plan.unsupported.length}) : '',
            plan.stale.length ? vscode.l10n.t('{count} stale mirror file(s)', {count: plan.stale.length}) : '',
        ].filter(Boolean).join(', ');
        return tail ? `${result} ${tail}.` : result;
    }

    private detectProjectSyncRenames(creates: ProjectSyncCreate[], deletes: SyncManifestEntry[]) {
        const createsByHash = new Map<string, ProjectSyncCreate[]>();
        for (const create of creates) {
            const bucket = createsByHash.get(create.hash) || [];
            bucket.push(create);
            createsByHash.set(create.hash, bucket);
        }

        const matchedCreatePaths = new Set<string>();
        const matchedDeletePaths = new Set<string>();
        const renames: ProjectSyncRename[] = [];

        for (const deletion of deletes) {
            const candidates = createsByHash.get(deletion.hash);
            if (!candidates || candidates.length === 0) {
                continue;
            }

            const matchIndex = candidates.findIndex((candidate) => {
                if (matchedCreatePaths.has(candidate.remotePath)) {
                    return false;
                }
                if (candidate.remotePath === deletion.remotePath) {
                    return false;
                }
                return deletion.entityType === 'doc' ? candidate.isText : !candidate.isText;
            });
            if (matchIndex < 0) {
                continue;
            }

            const [create] = candidates.splice(matchIndex, 1);
            matchedCreatePaths.add(create.remotePath);
            matchedDeletePaths.add(deletion.remotePath);
            renames.push({
                fromRemotePath: deletion.remotePath,
                toRemotePath: create.remotePath,
                entityType: deletion.entityType,
                hash: deletion.hash,
            });
        }

        return {
            renames: renames.sort((left, right) => left.toRemotePath.localeCompare(right.toRemotePath)),
            creates: creates.filter((create) => !matchedCreatePaths.has(create.remotePath)),
            deletes: deletes.filter((deletion) => !matchedDeletePaths.has(deletion.remotePath)),
        };
    }

    async syncMirrorSyncTargets(targets: MirrorSyncPanelTarget[], options: SyncMirrorTargetsOptions = {}) {
        const confirm = options.confirm !== false;
        const showMessage = options.showMessage !== false;
        const prepared = await this.prepareProjectSyncPlan({interactive: confirm});
        if (!prepared) {
            return false;
        }

        const selectedPlan = this.buildSelectedProjectSyncPlan(prepared.plan, targets as SyncQuickPickTarget[]);
        const selectedActionableCount = selectedPlan.updates.length + selectedPlan.creates.length + selectedPlan.renames.length + selectedPlan.deletes.length;
        if (selectedActionableCount === 0) {
            vscode.window.showInformationMessage(vscode.l10n.t('The approved mirror changes do not change Overleaf yet.'));
            return false;
        }

        if (confirm) {
            const confirmation = await vscode.window.showWarningMessage(
                vscode.l10n.t('Sync the approved mirror changes back to Overleaf?\n{summary}', {
                    summary: this.buildSyncSummary(selectedPlan),
                }),
                {modal: true},
                vscode.l10n.t('Sync Approved'),
            );
            if (confirmation !== vscode.l10n.t('Sync Approved')) {
                return false;
            }
        }

        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: vscode.l10n.t('Syncing approved mirror changes to Overleaf...'),
        }, async () => {
            this.muteLocalMirrorEvents();
            this.muteRemoteEvents();
            await this.applyProjectSyncPlan(prepared.exportRoot, prepared.manifest, selectedPlan);
        });

        const totalSelectableChanges = this.countSelectableTargets(prepared.plan);
        const message = this.buildSyncCompletionMessage(selectedPlan, targets.length, totalSelectableChanges);
        if (showMessage) {
            vscode.window.showInformationMessage(message);
        }
        this.recordMirrorActivity('info', message);
        this.latestMirrorSyncPlan = undefined;
        this.scheduleMirrorSyncPanelRefresh();
        return true;
    }

    async keepLocalMirrorIssue(issue: MirrorSyncIssueSnapshot | {snapshot?: MirrorSyncIssueSnapshot}, options: SyncMirrorTargetsOptions = {}) {
        const normalizedIssue = this.normalizeMirrorSyncIssue(issue);
        if (!normalizedIssue) {
            vscode.window.showWarningMessage(vscode.l10n.t('The selected mirror issue could not be resolved.'));
            return false;
        }

        this.forcedLocalPaths.add(normalizedIssue.remotePath);
        const prepared = await this.prepareProjectSyncPlan({interactive: options.confirm !== false});
        if (!prepared) {
            this.forcedLocalPaths.delete(normalizedIssue.remotePath);
            return false;
        }

        const targets = this.collectTargetsForRemotePath(prepared.plan, normalizedIssue.remotePath);
        if (targets.length === 0) {
            this.forcedLocalPaths.delete(normalizedIssue.remotePath);
            if (options.showMessage !== false) {
                vscode.window.showWarningMessage(vscode.l10n.t('No syncable local action is available for {fileName}.', {
                    fileName: this.remotePathToRelativePath(normalizedIssue.remotePath),
                }));
            }
            return false;
        }

        const applied = await this.syncMirrorSyncTargets(targets, options);
        if (!applied) {
            this.forcedLocalPaths.delete(normalizedIssue.remotePath);
        }
        return applied;
    }

    private async refreshSingleMirrorIssueFromOverleaf(issue: MirrorSyncIssueSnapshot, exportRoot: vscode.Uri, manifest: SyncManifest) {
        let remoteContent: Uint8Array | undefined;
        let remoteEntityType: 'doc' | 'file' = 'doc';
        try {
            remoteContent = await this.readRemoteFile(issue.remotePath);
            const resolved = await this.vfs._resolveUri(this.remotePathToUri(issue.remotePath));
            if (resolved.fileType === 'file') {
                remoteEntityType = 'file';
            }
        } catch {
            remoteContent = undefined;
        }

        const nextManifestEntries = new Map(manifest.files.map((entry) => [entry.remotePath, entry]));
        this.muteLocalMirrorEvents();
        if (remoteContent) {
            await this.writeMirrorFile(exportRoot, issue.remotePath, remoteContent);
            nextManifestEntries.set(issue.remotePath, {
                remotePath: issue.remotePath,
                entityType: remoteEntityType,
                text: this.isTextDocCandidate(issue.remotePath, remoteContent),
                hash: this.hashContent(remoteContent, remoteEntityType),
            });
            this.recordMirrorActivity('info', vscode.l10n.t('Kept Overleaf version for {fileName}', {
                fileName: this.remotePathToRelativePath(issue.remotePath),
            }));
        } else {
            const remoteSegments = issue.remotePath.split('/').filter(Boolean);
            const localUri = vscode.Uri.joinPath(exportRoot, ...remoteSegments);
            try {
                await vscode.workspace.fs.delete(localUri, {recursive: false, useTrash: false});
            } catch {
                // Ignore missing local files.
            }
            await this.deleteEmptyLocalParentDirectories(exportRoot, issue.remotePath);
            nextManifestEntries.delete(issue.remotePath);
            this.recordMirrorActivity('warn', vscode.l10n.t('Accepted Overleaf delete for {fileName}', {
                fileName: this.remotePathToRelativePath(issue.remotePath),
            }));
        }

        await this.syncLocalDirectoryStructure(exportRoot);
        const nextManifest: SyncManifest = {
            ...manifest,
            projectName: this.vfs.projectName,
            updatedAt: new Date().toISOString(),
            files: Array.from(nextManifestEntries.values()).sort((left, right) => left.remotePath.localeCompare(right.remotePath)),
        };
        await vscode.workspace.fs.writeFile(
            this.getSyncManifestUri(exportRoot),
            new TextEncoder().encode(JSON.stringify(nextManifest, null, 2)),
        );
        await this.writeBridgeMetadata(exportRoot, nextManifest);
        this.forcedLocalPaths.delete(issue.remotePath);
        this.latestMirrorSyncPlan = undefined;
        this.scheduleMirrorSyncPanelRefresh();
    }

    async keepRemoteMirrorIssue(issue: MirrorSyncIssueSnapshot | {snapshot?: MirrorSyncIssueSnapshot}, options: SyncMirrorTargetsOptions = {}) {
        const normalizedIssue = this.normalizeMirrorSyncIssue(issue);
        if (!normalizedIssue) {
            vscode.window.showWarningMessage(vscode.l10n.t('The selected mirror issue could not be resolved.'));
            return false;
        }

        if (options.confirm !== false) {
            const confirmation = await vscode.window.showWarningMessage(
                vscode.l10n.t('Replace the local mirror copy with the current Overleaf version for {fileName}?', {
                    fileName: this.remotePathToRelativePath(normalizedIssue.remotePath),
                }),
                {modal: true},
                vscode.l10n.t('Keep Overleaf'),
            );
            if (confirmation !== vscode.l10n.t('Keep Overleaf')) {
                return false;
            }
        }

        const ensured = await this.ensureProjectMirrorReady({
            interactive: options.confirm !== false,
            progressTitle: options.confirm !== false ? vscode.l10n.t('Preparing project mirror...') : undefined,
        });
        if (!ensured) {
            return false;
        }

        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: vscode.l10n.t('Updating the local mirror from Overleaf...'),
        }, async () => {
            await this.refreshSingleMirrorIssueFromOverleaf(normalizedIssue, ensured.rootUri, ensured.manifest);
        });
        if (options.showMessage !== false) {
            vscode.window.showInformationMessage(vscode.l10n.t('Updated the local mirror from Overleaf for {fileName}.', {
                fileName: this.remotePathToRelativePath(normalizedIssue.remotePath),
            }));
        }
        return true;
    }

    private async runProjectSyncReview(prepared: PreparedProjectSyncPlan, options: SyncSelectionPromptOptions) {
        const {exportRoot, manifest, plan} = prepared;
        const actionableCount = plan.updates.length + plan.creates.length + plan.renames.length + plan.deletes.length;
        if (actionableCount === 0) {
            this.showNoActionableSyncPlan(plan);
            return;
        }

        const selection = await this.promptForProjectSyncSelection(plan, options);
        if (!selection) {
            return;
        }

        const confirm = options.confirmLabel;
        const confirmation = await vscode.window.showWarningMessage(
            vscode.l10n.t(options.confirmMessage, {
                summary: this.buildSyncSummary(selection.selectedPlan),
            }),
            {modal: true},
            confirm,
        );
        if (confirmation !== confirm) {
            return;
        }

        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: options.progressTitle,
        }, async () => {
            await this.applyProjectSyncPlan(exportRoot, manifest, selection.selectedPlan);
        });

        const completionMessage = this.buildSyncCompletionMessage(
            selection.selectedPlan,
            selection.selectedTargets.length,
            selection.totalSelectableChanges,
        );
        vscode.window.showInformationMessage(completionMessage);
        this.recordMirrorActivity('info', completionMessage);
        this.latestMirrorSyncPlan = undefined;
        this.scheduleMirrorSyncPanelRefresh();
    }

    private async syncProjectMirror() {
        const prepared = await this.prepareProjectSyncPlan();
        if (!prepared) {
            return;
        }

        await this.runProjectSyncReview(prepared, {
            title: vscode.l10n.t('Review all mirror changes'),
            placeHolder: vscode.l10n.t('Everything starts selected. Deselect anything you do not want to sync.'),
            confirmLabel: vscode.l10n.t('Sync Reviewed'),
            confirmMessage: 'Sync the reviewed mirror changes back to Overleaf?\n{summary}',
            progressTitle: vscode.l10n.t('Syncing reviewed mirror changes to Overleaf...'),
            emptySelectionMessage: vscode.l10n.t('No reviewed mirror changes were selected for sync.'),
            noEffectSelectionMessage: vscode.l10n.t('The reviewed selection does not change Overleaf yet.'),
            pickAllByDefault: true,
        });
    }

    private async reviewProjectMirrorSync() {
        const prepared = await this.prepareProjectSyncPlan();
        if (!prepared) {
            return;
        }

        await this.runProjectSyncReview(prepared, {
            title: vscode.l10n.t('Review mirror sync changes'),
            placeHolder: vscode.l10n.t('Choose which chunks or file actions to sync to Overleaf.'),
            confirmLabel: vscode.l10n.t('Sync Selected'),
            confirmMessage: 'Sync the selected reviewed mirror changes back to Overleaf?\n{summary}',
            progressTitle: vscode.l10n.t('Syncing selected reviewed mirror changes to Overleaf...'),
            emptySelectionMessage: vscode.l10n.t('No reviewed mirror changes were selected for sync.'),
            noEffectSelectionMessage: vscode.l10n.t('The selected reviewed chunks do not change Overleaf yet.'),
            pickAllByDefault: false,
        });
    }

    private async captureSnapshot(kind: SnapshotKind) {
        if (kind === 'project') {
            const snapshot = await this.buildProjectSnapshot();
            const snapshotUri = await this.writeSnapshot(kind, '/', snapshot.fileName, snapshot.content);
            return {
                snapshotUri,
                target: {
                    remotePath: '/',
                },
            } satisfies SnapshotResult;
        }

        const target = this.getActiveTarget(kind === 'selection');
        if (!target) {
            return undefined;
        }

        const snapshot = kind === 'selection' ?
            this.buildSelectionSnapshot(target) :
            this.buildFileSnapshot(target);
        const snapshotUri = await this.writeSnapshot(kind, target.remotePath, snapshot.fileName, snapshot.content);
        return {snapshotUri, target} satisfies SnapshotResult;
    }

    private async copySnapshotPath(kind: SnapshotKind) {
        if (kind === 'project') {
            const autoSyncEnabled = this.isAutoSyncEnabled();
            const exported = autoSyncEnabled ?
                (() => this.ensureProjectMirrorReady({
                    interactive: false,
                    progressTitle: vscode.l10n.t('Preparing project mirror...'),
                }))() :
                undefined;
            const ensured = exported ? await exported : undefined;
            const readyExport = ensured ? {
                rootUri: ensured.rootUri,
                fileCount: ensured.manifest.files.length,
            } : await this.exportProjectFiles();
            await vscode.env.clipboard.writeText(readyExport.rootUri.fsPath);
            vscode.window.showInformationMessage(
                autoSyncEnabled ?
                    vscode.l10n.t('Readied the Overleaf project mirror and copied its local folder path: {projectName}', {
                        projectName: this.vfs.projectName,
                    }) :
                    vscode.l10n.t('Exported the Overleaf project and copied its local folder path: {projectName}', {
                        projectName: this.vfs.projectName,
                    }),
            );
            return;
        }

        const snapshot = await this.captureSnapshot(kind);
        if (!snapshot) {
            return;
        }

        await vscode.env.clipboard.writeText(snapshot.snapshotUri.fsPath);
        const message = kind === 'selection'
            ? vscode.l10n.t('Copied the Overleaf selection snapshot path: {remotePath}', {
                remotePath: snapshot.target.remotePath,
            })
            : vscode.l10n.t('Copied the Overleaf file snapshot path: {remotePath}', {
                    remotePath: snapshot.target.remotePath,
                });
        vscode.window.showInformationMessage(message);
    }

    async copyBridgeMetadataPath() {
        const metadata = await this.readBridgeMetadata();
        if (!metadata) {
            return;
        }

        await vscode.env.clipboard.writeText(metadata.exportMetadataPath);
        vscode.window.showInformationMessage(
            vscode.l10n.t('Copied the Overleaf bridge metadata path: {projectName}', {
                projectName: this.vfs.projectName,
            }),
        );
    }

    getMirrorSyncPanelProvider() {
        return this.mirrorSyncPanel;
    }

    private async addSnapshotToCodex(snapshotUri: vscode.Uri) {
        try {
            await vscode.commands.executeCommand('chatgpt.addFileToThread', snapshotUri);
            return true;
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            vscode.window.showErrorMessage(
                vscode.l10n.t('Failed to add the Overleaf snapshot to Codex: {message}', {message}),
            );
            return false;
        }
    }

    private async bridgeFile() {
        if (!await this.ensureCodexReady()) {
            return;
        }

        const snapshot = await this.captureSnapshot('file');
        if (!snapshot) {
            return;
        }

        await vscode.env.clipboard.writeText(snapshot.snapshotUri.fsPath);
        if (await this.addSnapshotToCodex(snapshot.snapshotUri)) {
            vscode.window.showInformationMessage(
                vscode.l10n.t('Added a read-only Overleaf file snapshot to Codex and copied its local path: {remotePath}', {
                    remotePath: snapshot.target.remotePath,
                }),
            );
        }
    }

    private async bridgeSelection() {
        if (!await this.ensureCodexReady()) {
            return;
        }

        const snapshot = await this.captureSnapshot('selection');
        if (!snapshot) {
            return;
        }

        await vscode.env.clipboard.writeText(snapshot.snapshotUri.fsPath);
        if (await this.addSnapshotToCodex(snapshot.snapshotUri)) {
            const selectionTarget = snapshot.target as SnapshotTarget & {editor?: vscode.TextEditor};
            const selection = selectionTarget.editor?.selection;
            if (!selection || !selectionTarget.editor) {
                return;
            }
            vscode.window.showInformationMessage(
                vscode.l10n.t('Added a read-only Overleaf selection snapshot to Codex and copied its local path: {remotePath} (lines {startLine}-{endLine})', {
                    remotePath: selectionTarget.remotePath,
                    startLine: selection.start.line + 1,
                    endLine: selection.end.line + 1,
                }),
            );
        }
    }

    private async bridgeProject() {
        if (!await this.ensureCodexReady()) {
            return;
        }

        const snapshot = await this.captureSnapshot('project');
        if (!snapshot) {
            return;
        }

        await vscode.env.clipboard.writeText(snapshot.snapshotUri.fsPath);
        if (await this.addSnapshotToCodex(snapshot.snapshotUri)) {
            vscode.window.showInformationMessage(
                vscode.l10n.t('Added a read-only Overleaf project snapshot to Codex and copied its local path: {projectName}', {
                    projectName: this.vfs.projectName,
                }),
            );
        }
    }

    private async configureMirrorSyncMode() {
        const currentMode = this.getMirrorSyncMode();
        const selection = await vscode.window.showQuickPick([
            {
                label: vscode.l10n.t('Legacy review sync'),
                description: currentMode === 'legacy' ? vscode.l10n.t('Current') : undefined,
                detail: vscode.l10n.t('Keep the existing reviewed sync flow. Changes only go to Overleaf after you open Review + Sync All or Review Sync.'),
                mode: 'legacy' as MirrorSyncMode,
            },
            {
                label: vscode.l10n.t('Auto Sync (experimental)'),
                description: currentMode === 'auto' ? vscode.l10n.t('Current') : undefined,
                detail: vscode.l10n.t('Keep the exported project mirror in sync automatically when the extension can do so safely.'),
                mode: 'auto' as MirrorSyncMode,
            },
        ], {
            title: vscode.l10n.t('Mirror Sync Mode'),
            placeHolder: vscode.l10n.t('Choose how the local project mirror syncs with Overleaf.'),
            ignoreFocusOut: true,
        });
        if (!selection) {
            return;
        }

        await this.setMirrorSyncMode(selection.mode, true);
    }

    get triggers() {
        return [
            new vscode.Disposable(() => this.dispose()),
            vscode.workspace.registerTextDocumentContentProvider(this.syncPreviewScheme, {
                provideTextDocumentContent: (uri) => this.provideTextDocumentContent(uri),
                onDidChange: this.syncPreviewEmitter.event,
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.addFileSnapshotToCodex`, async () => {
                await this.bridgeFile();
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.addProjectSnapshotToCodex`, async () => {
                await this.bridgeProject();
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.addSelectionSnapshotToCodex`, async () => {
                await this.bridgeSelection();
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.copyFileSnapshotPath`, async () => {
                await this.copySnapshotPath('file');
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.copyProjectSnapshotPath`, async () => {
                await this.copySnapshotPath('project');
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.copyBridgeMetadataPath`, async () => {
                await this.copyBridgeMetadataPath();
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.syncProjectMirror`, async () => {
                await this.syncProjectMirror();
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.reviewProjectMirrorSync`, async () => {
                await this.reviewProjectMirrorSync();
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.refreshMirrorSyncPanel`, async () => {
                await this.mirrorSyncPanel.refresh();
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.reviewMirrorIssues`, async () => {
                await this.mirrorSyncPanel.reviewIssues();
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.showMirrorSyncLog`, () => {
                this.showMirrorSyncOutput();
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.openMirrorSyncTarget`, async (target: MirrorSyncPanelTarget | MirrorSyncPanelFileSnapshot | {snapshot?: MirrorSyncPanelTarget | MirrorSyncPanelFileSnapshot}) => {
                await this.openMirrorSyncTarget(target);
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.openMirrorSyncIssue`, async (issue: MirrorSyncIssueSnapshot | {snapshot?: MirrorSyncIssueSnapshot}) => {
                await this.openMirrorSyncIssue(issue);
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.toggleMirrorSyncTargetApproval`, async (target: MirrorSyncPanelTarget) => {
                await this.mirrorSyncPanel.toggleTargetApproval(target);
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.approveMirrorSyncTarget`, async (target: MirrorSyncPanelTarget) => {
                await this.mirrorSyncPanel.setTargetApproval(target, true);
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.clearMirrorSyncTargetApproval`, async (target: MirrorSyncPanelTarget) => {
                await this.mirrorSyncPanel.setTargetApproval(target, false);
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.approveMirrorSyncFile`, async (remotePath: string) => {
                await this.mirrorSyncPanel.approveFile(remotePath);
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.clearMirrorSyncFileApproval`, async (remotePath: string) => {
                await this.mirrorSyncPanel.clearFileApproval(remotePath);
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.syncApprovedMirrorChanges`, async () => {
                await this.mirrorSyncPanel.syncApprovedTargets();
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.keepLocalMirrorIssue`, async (issue: MirrorSyncIssueSnapshot | {snapshot?: MirrorSyncIssueSnapshot}) => {
                await this.mirrorSyncPanel.keepLocalIssue(issue);
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.keepRemoteMirrorIssue`, async (issue: MirrorSyncIssueSnapshot | {snapshot?: MirrorSyncIssueSnapshot}) => {
                await this.mirrorSyncPanel.keepRemoteIssue(issue);
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.copySelectionSnapshotPath`, async () => {
                await this.copySnapshotPath('selection');
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.configureMirrorSyncMode`, async () => {
                await this.configureMirrorSyncMode();
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.refreshProjectMirrorFromOverleaf`, async () => {
                await this.refreshProjectMirrorFromOverleaf();
            }),
        ];
    }
}
