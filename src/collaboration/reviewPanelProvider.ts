import * as vscode from 'vscode';
import {
    CommentThreadMessageSchema,
    CommentThreadSchema,
    DocumentRangesSchema,
    DocumentReviewCommentSchema
} from '../api/extendedBase';
import { SocketIOAPI, UpdateSchema } from '../api/socketio';
import {
    DocumentEntity,
    FileType,
    generateTrackId,
    VirtualFileSystem
} from '../core/remoteFileSystemProvider';
import { ROOT_NAME } from '../consts';
import {
    buildQuotedContext,
    computeQuotedTextDiff,
    findApproximateQuotedLocation,
    QuotedContext,
    rebaseQuotedLocationThroughComputedDiff,
} from './reviewQuotedLocation';
import { LocalReplicaSCMProvider } from '../scm/localReplicaSCM';

type ReviewDecorationKind = 'openComment' | 'resolvedComment';
type ReviewTreeItem = ReviewStatusItem | ReviewFileItem | ReviewBucketItem | ReviewThreadItem | ReviewMessageItem;
type ReviewThreadReference = {threadId: string, docId?: string};

export type ReviewExportMessage = {
    messageId: string,
    userId: string,
    authorName: string,
    content: string,
    createdAt?: string,
    editedAt?: string,
};

export type ReviewExportAnchor = {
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

export type ReviewExportThread = {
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

export type ReviewExportFile = {
    docId: string,
    remotePath?: string,
    localPath?: string,
    threadCount: number,
    openThreadCount: number,
    resolvedThreadCount: number,
    openThreads: ReviewExportThread[],
    resolvedThreads: ReviewExportThread[],
};

export type ReviewExportSnapshot = {
    formatVersion: 2,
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

const reviewDecorationOptions: {[kind in ReviewDecorationKind]: vscode.DecorationRenderOptions} = {
    openComment: {
        backgroundColor: new vscode.ThemeColor('editor.findMatchHighlightBackground'),
        light: {gutterIconPath: 'resources/icons/light/gutter-comment-unresolved.svg'},
        dark: {gutterIconPath: 'resources/icons/dark/gutter-comment-unresolved.svg'},
    },
    resolvedComment: {
        backgroundColor: new vscode.ThemeColor('editor.hoverHighlightBackground'),
        light: {gutterIconPath: 'resources/icons/light/gutter-pass.svg'},
        dark: {gutterIconPath: 'resources/icons/dark/gutter-pass.svg'},
    },
};

function trimPreview(text: string, maxLength: number = 60) {
    const collapsed = text.replace(/\s+/g, ' ').trim();
    if (collapsed.length <= maxLength) {
        return collapsed;
    }
    return `${collapsed.slice(0, maxLength - 3)}...`;
}

function formatAbsoluteTime(value?: number | string) {
    if (value === undefined) {
        return '';
    }
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
        return '';
    }
    return date.toLocaleString(undefined, {dateStyle: 'medium', timeStyle: 'short'});
}

function offsetToRange(document: vscode.TextDocument, offset: number, quotedText: string) {
    return new vscode.Range(
        document.positionAt(offset),
        document.positionAt(offset + quotedText.length),
    );
}

function formatUserName(user?: {first_name?: string, last_name?: string, email?: string}, fallback?: string) {
    const name = [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim();
    return name || user?.email || fallback || 'Unknown user';
}

function normalizeTimestamp(value?: number | string) {
    if (value === undefined) {
        return undefined;
    }
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
        return undefined;
    }
    return date.toISOString();
}

function offsetToLineColumn(text: string, offset: number) {
    const safeOffset = Math.max(0, Math.min(offset, text.length));
    let line = 1;
    let column = 1;
    for (let index = 0; index < safeOffset; index += 1) {
        if (text[index] === '\n') {
            line += 1;
            column = 1;
        } else {
            column += 1;
        }
    }
    return {line, column};
}

function offsetToExportPosition(document: vscode.TextDocument | undefined, text: string, offset: number) {
    if (document) {
        const position = document.positionAt(offset);
        return {
            line: position.line + 1,
            column: position.character + 1,
        };
    }
    return offsetToLineColumn(text, offset);
}

type QuotedMatchLocation = {
    offset: number,
    length: number,
    range: vscode.Range,
};

type PersistedReviewAnchorSnapshot = {
    offset: number,
    length: number,
    quotedText: string,
    beforeContext: string,
    afterContext: string,
};

function findApproximateQuotedMatch(
    document: vscode.TextDocument,
    documentText: string,
    quotedText: string,
    preferredOffset: number,
): QuotedMatchLocation | undefined {
    const location = findApproximateQuotedLocation(documentText, quotedText, preferredOffset);
    if (!location) {
        return undefined;
    }

    return {
        offset: location.offset,
        length: location.length,
        range: new vscode.Range(
            document.positionAt(location.offset),
            document.positionAt(location.offset + location.length),
        ),
    };
}

class ReviewStatusItem extends vscode.TreeItem {
    constructor(label: string, description?: string) {
        super(label, vscode.TreeItemCollapsibleState.None);
        this.contextValue = 'reviewStatus';
        this.description = description;
    }
}

class ReviewFileItem extends vscode.TreeItem {
    constructor(
        readonly docId: string,
        label: string,
        openCount: number,
        resolvedCount: number,
        expanded: boolean,
        treeExpansionEpoch: number,
    ) {
        super(label, expanded ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
        this.id = `review-file:${docId}:${treeExpansionEpoch}:${expanded ? 'active' : 'inactive'}`;
        this.contextValue = 'reviewFile';
        this.description = `${openCount} open, ${resolvedCount} resolved`;
        this.iconPath = vscode.ThemeIcon.File;
    }
}

class ReviewBucketItem extends vscode.TreeItem {
    constructor(
        readonly docId: string,
        readonly resolved: boolean,
        count: number,
        expanded: boolean,
        treeExpansionEpoch: number,
    ) {
        super(
            resolved ? `Resolved (${count})` : `Open (${count})`,
            expanded ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed,
        );
        this.id = `review-bucket:${docId}:${resolved ? 'resolved' : 'open'}:${treeExpansionEpoch}:${expanded ? 'expanded' : 'collapsed'}`;
        this.contextValue = 'reviewBucket';
        this.iconPath = new vscode.ThemeIcon(resolved ? 'pass' : 'comment-discussion');
    }
}

class ReviewThreadItem extends vscode.TreeItem {
    constructor(
        readonly docId: string,
        readonly threadId: string,
        readonly comment: DocumentReviewCommentSchema,
        readonly thread: CommentThreadSchema,
        expanded: boolean,
    ) {
        const firstMessage = thread.messages[0]?.content || comment.op.c;
        super(
            trimPreview(firstMessage),
            expanded ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed,
        );
        this.id = `review-thread:${docId}:${threadId}:${thread.resolved ? 'resolved' : 'open'}`;
        this.contextValue = thread.resolved ? 'reviewResolvedThread' : 'reviewThread';
        this.description = trimPreview(comment.op.c, 40);
        this.tooltip = `${trimPreview(comment.op.c, 200)}\n${formatAbsoluteTime(thread.messages[0]?.timestamp || comment.metadata.ts)}`;
        this.iconPath = new vscode.ThemeIcon(thread.resolved ? 'pass' : 'comment-discussion');
        this.command = {
            command: `${ROOT_NAME}.collaboration.openReviewThread`,
            title: vscode.l10n.t('Open Review Thread'),
            arguments: [this],
        };
    }
}

class ReviewMessageItem extends vscode.TreeItem {
    constructor(
        readonly docId: string,
        readonly threadId: string,
        readonly message: CommentThreadMessageSchema,
        readonly resolved: boolean,
        readonly editable: boolean,
        readonly isThreadStarter: boolean,
    ) {
        const author = `${message.user.first_name} ${message.user.last_name || ''}`.trim();
        const preview = trimPreview(message.content, 96);
        super(
            isThreadStarter ? author : (preview ? `${author}: ${preview}` : author),
            vscode.TreeItemCollapsibleState.None,
        );
        this.id = `review-message:${threadId}:${message.id}`;
        this.contextValue = resolved ? 'reviewResolvedMessageReadonly' : (editable ? 'reviewMessageEditable' : 'reviewMessageReadonly');
        this.description = formatAbsoluteTime(message.edited_at || message.timestamp);
        this.tooltip = `${author}\n${formatAbsoluteTime(message.edited_at || message.timestamp)}\n\n${message.content}`;
        this.iconPath = new vscode.ThemeIcon('comment');
        this.command = {
            command: `${ROOT_NAME}.collaboration.openReviewThread`,
            title: vscode.l10n.t('Open Review Thread'),
            arguments: [{threadId}],
        };
    }
}

export class ReviewPanelProvider implements vscode.TreeDataProvider<ReviewTreeItem>, vscode.Disposable {
    private readonly onDidChangeTreeDataEmitter = new vscode.EventEmitter<ReviewTreeItem | undefined | void>();
    readonly onDidChangeTreeData = this.onDidChangeTreeDataEmitter.event;
    private readonly reviewLoadTimeoutMs = 15000;

    private readonly reviewView: vscode.TreeView<ReviewTreeItem>;
    private readonly openCommentDecoration: vscode.TextEditorDecorationType;
    private readonly resolvedCommentDecoration: vscode.TextEditorDecorationType;
    private readonly anchorSnapshots = new Map<string, PersistedReviewAnchorSnapshot>();
    private readonly documentTextSnapshots = new Map<string, string>();

    private reviewRecords: {[docId: string]: DocumentRangesSchema} = {};
    private reviewThreads: {[threadId: string]: CommentThreadSchema} = {};
    private initialized = false;
    private unsupportedReason?: string;
    private initializeTask?: Promise<void>;
    private queuedForcedInitialize = false;
    private reloadTask?: NodeJS.Timeout;
    private pollTask?: NodeJS.Timeout;
    private persistAnchorSnapshotsTask?: NodeJS.Timeout;
    private decorationRefreshTask?: NodeJS.Timeout;
    private selectionSyncTask?: NodeJS.Timeout;
    private pollRefreshInFlight = false;
    private decorationRefreshInFlight = false;
    private pendingDecorationRefresh = false;
    private selectionSyncInFlight = false;
    private pendingSelectionSync?: {
        editor?: vscode.TextEditor,
        revealThread: boolean,
    };
    private rootItems: ReviewTreeItem[] = [];
    private readonly parentLookup = new Map<ReviewTreeItem, ReviewTreeItem>();
    private readonly childrenLookup = new Map<ReviewTreeItem, ReviewTreeItem[]>();
    private readonly fileLookup = new Map<string, ReviewFileItem>();
    private readonly threadLookup = new Map<string, ReviewThreadItem>();
    private readonly recentDocumentEditTimestamps = new Map<string, number>();
    private activeReviewDocId?: string;
    private lastSelectionThreadId?: string;
    private pendingSelectedFileDocId?: string;
    private treeExpansionEpoch = 0;
    private reviewExportRevision = 0;
    private reviewExportCacheKey?: string;
    private reviewExportCache?: ReviewExportSnapshot;
    private reviewExportTask?: Promise<ReviewExportSnapshot>;

    constructor(
        private readonly vfs: VirtualFileSystem,
        private readonly context: vscode.ExtensionContext,
        private readonly socket: SocketIOAPI,
    ) {
        this.openCommentDecoration = this.createDecorationType('openComment');
        this.resolvedCommentDecoration = this.createDecorationType('resolvedComment');
        this.reviewView = vscode.window.createTreeView(`${ROOT_NAME}.reviewThreads`, {
            treeDataProvider: this,
            showCollapseAll: true,
        });
        this.reviewView.onDidChangeVisibility((event) => {
            if (!event.visible) {
                return;
            }

            // Force the tree to re-query when the pane becomes visible again.
            this.refreshTree();
            if (!this.initialized || this.unsupportedReason) {
                void this.initialize(Boolean(this.unsupportedReason));
                return;
            }

            this.scheduleDecorationRefresh(0);
            this.scheduleSelectionSync(vscode.window.activeTextEditor, false, 0);
        });

        this.hydrateAnchorSnapshots();
        this.registerSocketHandlers();
        this.pollTask = setInterval(() => {
            void this.pollForReviewChanges();
        }, 2500);
        void this.initialize();
    }

    dispose() {
        this.reloadTask && clearTimeout(this.reloadTask);
        this.pollTask && clearInterval(this.pollTask);
        this.persistAnchorSnapshotsTask && clearTimeout(this.persistAnchorSnapshotsTask);
        this.decorationRefreshTask && clearTimeout(this.decorationRefreshTask);
        this.selectionSyncTask && clearTimeout(this.selectionSyncTask);
        this.onDidChangeTreeDataEmitter.dispose();
        this.reviewView.dispose();
        this.openCommentDecoration.dispose();
        this.resolvedCommentDecoration.dispose();
    }

    private createDecorationType(kind: ReviewDecorationKind) {
        const options = reviewDecorationOptions[kind];
        return vscode.window.createTextEditorDecorationType({
            ...options,
            light: {gutterIconPath: this.context.asAbsolutePath(options.light?.gutterIconPath as string)},
            dark: {gutterIconPath: this.context.asAbsolutePath(options.dark?.gutterIconPath as string)},
        });
    }

    private registerSocketHandlers() {
        this.socket.updateEventHandlers({
            onCommentThreadResolved: (threadId) => {
                this.pendingSelectedFileDocId = this.getCommentForThread(threadId)?.docId;
                this.scheduleReload();
            },
            onCommentThreadReopen: (threadId) => {
                this.scheduleReload();
            },
            onCommentThreadDeleted: (threadId) => {
                this.scheduleReload();
            },
            onCommentThreadMessageCreated: () => this.scheduleReload(),
            onCommentThreadMessageEdited: () => this.scheduleReload(),
            onCommentThreadMessageDeleted: () => this.scheduleReload(),
            onFileChanged: (update) => {
                if (this.isCommentUpdate(update)) {
                    this.scheduleReload(250);
                    return;
                }
                this.scheduleDecorationRefresh(0);
            },
            onConnectionAccepted: () => this.scheduleReload(100),
        });
    }

    private isCommentUpdate(update: UpdateSchema) {
        return Boolean(update.op?.some((op) => op.t !== undefined && op.c !== undefined));
    }

    private scheduleReload(delay: number = 400) {
        this.reloadTask && clearTimeout(this.reloadTask);
        this.reloadTask = setTimeout(() => {
            void this.initialize(true);
        }, delay);
    }

    private scheduleDecorationRefresh(delay: number = 0) {
        this.decorationRefreshTask && clearTimeout(this.decorationRefreshTask);
        this.decorationRefreshTask = setTimeout(() => {
            this.decorationRefreshTask = undefined;
            void this.runDecorationRefresh();
        }, delay);
    }

    private async runDecorationRefresh() {
        if (this.decorationRefreshInFlight) {
            this.pendingDecorationRefresh = true;
            return;
        }

        this.decorationRefreshInFlight = true;
        try {
            await this.refreshDecorations();
        } finally {
            this.decorationRefreshInFlight = false;
            if (this.pendingDecorationRefresh) {
                this.pendingDecorationRefresh = false;
                this.scheduleDecorationRefresh(0);
            }
        }
    }

    private scheduleSelectionSync(editor?: vscode.TextEditor, revealThread: boolean = false, delay: number = 0) {
        this.pendingSelectionSync = {editor, revealThread};
        this.selectionSyncTask && clearTimeout(this.selectionSyncTask);
        this.selectionSyncTask = setTimeout(() => {
            this.selectionSyncTask = undefined;
            void this.runSelectionSync();
        }, delay);
    }

    private async runSelectionSync() {
        if (this.selectionSyncInFlight) {
            return;
        }

        const pending = this.pendingSelectionSync;
        this.pendingSelectionSync = undefined;
        if (!pending) {
            return;
        }

        this.selectionSyncInFlight = true;
        try {
            await this.syncReviewViewToEditor(pending.editor, pending.revealThread);
        } finally {
            this.selectionSyncInFlight = false;
            const nextPending = this.pendingSelectionSync as ({
                editor?: vscode.TextEditor,
                revealThread: boolean,
            } | undefined);
            if (nextPending !== undefined && !this.selectionSyncTask) {
                this.scheduleSelectionSync(
                    nextPending.editor,
                    nextPending.revealThread,
                    0,
                );
            }
        }
    }

    private markDocumentRecentlyEdited(document: vscode.TextDocument) {
        this.recentDocumentEditTimestamps.set(document.uri.toString(), Date.now());
    }

    private wasDocumentEditedRecently(document: vscode.TextDocument, windowMs: number = 250) {
        const editedAt = this.recentDocumentEditTimestamps.get(document.uri.toString());
        return editedAt !== undefined && (Date.now() - editedAt) < windowMs;
    }

    private getAnchorSnapshotStorageKey() {
        return `${ROOT_NAME}.reviewAnchorSnapshots.${this.vfs.serverName}.${this.vfs.projectId}`;
    }

    private getAnchorSnapshotKey(docId: string, threadId: string) {
        return `${docId}:${threadId}`;
    }

    private hydrateAnchorSnapshots() {
        const stored = this.context.workspaceState.get<Record<string, PersistedReviewAnchorSnapshot>>(this.getAnchorSnapshotStorageKey(), {});
        for (const [key, value] of Object.entries(stored || {})) {
            if (!value || typeof value.offset !== 'number' || typeof value.quotedText !== 'string') {
                continue;
            }
            this.anchorSnapshots.set(key, {
                offset: value.offset,
                length: typeof value.length === 'number' ? value.length : value.quotedText.length,
                quotedText: value.quotedText,
                beforeContext: value.beforeContext || '',
                afterContext: value.afterContext || '',
            });
        }
    }

    private scheduleAnchorSnapshotPersist() {
        this.persistAnchorSnapshotsTask && clearTimeout(this.persistAnchorSnapshotsTask);
        this.persistAnchorSnapshotsTask = setTimeout(() => {
            this.persistAnchorSnapshotsTask = undefined;
            const serialized = Object.fromEntries(this.anchorSnapshots.entries());
            void this.context.workspaceState.update(this.getAnchorSnapshotStorageKey(), serialized);
        }, 200);
    }

    private pruneAnchorSnapshots() {
        const activeKeys = new Set<string>();
        for (const [docId, record] of Object.entries(this.reviewRecords)) {
            for (const comment of record.comments || []) {
                activeKeys.add(this.getAnchorSnapshotKey(docId, comment.op.t));
            }
        }

        let changed = false;
        for (const key of Array.from(this.anchorSnapshots.keys())) {
            if (!activeKeys.has(key)) {
                this.anchorSnapshots.delete(key);
                changed = true;
            }
        }

        if (changed) {
            this.markReviewExportDirty();
            this.scheduleAnchorSnapshotPersist();
        }
    }

    private markReviewExportDirty() {
        this.reviewExportRevision += 1;
        this.reviewExportCacheKey = undefined;
        this.reviewExportCache = undefined;
    }

    private getReviewLoadErrorMessage(error: unknown) {
        if (error instanceof Error && error.message) {
            return error.message;
        }
        return vscode.l10n.t('Review data could not be loaded.');
    }

    private async loadReviewDataWithTimeout() {
        return await new Promise<Awaited<ReturnType<VirtualFileSystem['getAllDocumentReviews']>>>((resolve, reject) => {
            const timeout = setTimeout(() => {
                reject(new Error(vscode.l10n.t('Timed out while loading review data.')));
            }, this.reviewLoadTimeoutMs);

            void this.vfs.getAllDocumentReviews()
                .then((reviewData) => {
                    clearTimeout(timeout);
                    resolve(reviewData);
                })
                .catch((error) => {
                    clearTimeout(timeout);
                    reject(error);
                });
        });
    }

    private async pollForReviewChanges() {
        if (this.pollRefreshInFlight || !this.initialized) {
            return;
        }

        if (!this.reviewView.visible && vscode.window.visibleTextEditors.length === 0) {
            return;
        }

        this.pollRefreshInFlight = true;
        try {
            await this.initialize(true);
        } finally {
            this.pollRefreshInFlight = false;
        }
    }

    private async initialize(force: boolean = false) {
        if (this.initializeTask) {
            if (force) {
                this.queuedForcedInitialize = true;
            }
            return await this.initializeTask;
        }

        const task = this.runInitialize(force)
            .finally(() => {
                if (this.initializeTask === task) {
                    this.initializeTask = undefined;
                }
                if (this.queuedForcedInitialize) {
                    this.queuedForcedInitialize = false;
                    void this.initialize(true);
                }
            });
        this.initializeTask = task;
        return await task;
    }

    private async runInitialize(force: boolean = false) {
        if (this.initialized && !force) {
            await this.runDecorationRefresh();
            return;
        }

        try {
            const reviewData = await this.loadReviewDataWithTimeout();
            this.initialized = true;
            if (!reviewData) {
                this.reviewRecords = {};
                this.reviewThreads = {};
                this.unsupportedReason = vscode.l10n.t('Review data is unavailable on this server or project.');
            } else {
                this.reviewRecords = reviewData.ranges;
                this.reviewThreads = reviewData.threads;
                this.unsupportedReason = undefined;
            }
        } catch (error) {
            this.initialized = true;
            this.reviewRecords = {};
            this.reviewThreads = {};
            this.unsupportedReason = this.getReviewLoadErrorMessage(error);
        }

        this.markReviewExportDirty();
        this.pruneAnchorSnapshots();
        this.refreshTree();
        try {
            await this.syncActiveReviewDocument(vscode.window.activeTextEditor);
            this.refreshTree();
            await this.runDecorationRefresh();
            await this.syncReviewViewToEditor(vscode.window.activeTextEditor, false);
            await this.applyPendingFileSelection();
        } catch (error) {
            console.warn('[Overleaf Workshop] Review panel post-load refresh failed:', error);
            this.refreshTree();
        }
    }

    private refreshTree() {
        this.rebuildTreeModel();
        this.onDidChangeTreeDataEmitter.fire();
    }

    private rebuildTreeModel() {
        this.rootItems = [];
        this.parentLookup.clear();
        this.childrenLookup.clear();
        this.fileLookup.clear();
        this.threadLookup.clear();
        this.lastSelectionThreadId = undefined;

        if (!this.initialized || this.unsupportedReason) {
            return;
        }

        for (const docId of this.getDocumentIdsWithComments()) {
            const openComments = this.getComments(docId, false);
            const resolvedComments = this.getComments(docId, true);
            const fileItem = new ReviewFileItem(
                docId,
                this.getDocumentLabel(docId),
                openComments.length,
                resolvedComments.length,
                docId === this.activeReviewDocId,
                this.treeExpansionEpoch,
            );
            this.rootItems.push(fileItem);
            this.fileLookup.set(docId, fileItem);

            const buckets: ReviewTreeItem[] = [];
            if (openComments.length > 0) {
                buckets.push(this.createBucketItem(docId, false, openComments));
            }
            if (resolvedComments.length > 0) {
                buckets.push(this.createBucketItem(docId, true, resolvedComments));
            }
            this.linkChildren(fileItem, buckets);
        }
    }

    private createBucketItem(docId: string, resolved: boolean, comments: DocumentReviewCommentSchema[]) {
        const bucketItem = new ReviewBucketItem(docId, resolved, comments.length, !resolved, this.treeExpansionEpoch);
        const threadItems = comments.map((comment) => {
            const thread = this.reviewThreads[comment.op.t] || comment.thread;
            if (!thread) {
                return undefined;
            }

            const threadItem = new ReviewThreadItem(docId, comment.op.t, comment, thread, !thread.resolved);
            this.threadLookup.set(threadItem.threadId, threadItem);
            const messageItems = thread.messages.map((message) => new ReviewMessageItem(
                docId,
                threadItem.threadId,
                message,
                Boolean(thread.resolved),
                !thread.resolved && message.user_id === this.vfs._userId,
                message.id === thread.messages[0]?.id,
            ));
            this.linkChildren(threadItem, messageItems);
            return threadItem;
        }).filter((item): item is ReviewThreadItem => item !== undefined);

        this.linkChildren(bucketItem, threadItems);
        return bucketItem;
    }

    private linkChildren(parent: ReviewTreeItem, children: ReviewTreeItem[]) {
        this.childrenLookup.set(parent, children);
        for (const child of children) {
            this.parentLookup.set(child, parent);
        }
    }

    getTreeItem(element: ReviewTreeItem) {
        return element;
    }

    getParent(element: ReviewTreeItem) {
        return this.parentLookup.get(element);
    }

    getChildren(element?: ReviewTreeItem): Thenable<ReviewTreeItem[]> {
        if (!this.initialized) {
            if (!this.initializeTask) {
                void this.initialize();
            }
            return Promise.resolve([new ReviewStatusItem(vscode.l10n.t('Loading review threads...'))]);
        }

        if (this.unsupportedReason) {
            return Promise.resolve([new ReviewStatusItem(vscode.l10n.t('Review unavailable'), this.unsupportedReason)]);
        }

        if (!element) {
            if (this.rootItems.length === 0) {
                return Promise.resolve([new ReviewStatusItem(vscode.l10n.t('No review threads'))]);
            }

            return Promise.resolve(this.rootItems);
        }

        return Promise.resolve(this.childrenLookup.get(element) || []);
    }

    private getDocumentIdsWithComments() {
        return Object.keys(this.reviewRecords)
            .filter((docId) => (this.reviewRecords[docId]?.comments?.length || 0) > 0)
            .sort((left, right) => this.getDocumentLabel(left).localeCompare(this.getDocumentLabel(right)));
    }

    private tryResolveById(docId?: string) {
        if (!docId) {
            return undefined;
        }
        try {
            return this.vfs._resolveById(docId);
        } catch {
            return undefined;
        }
    }

    private async tryResolveUri(uri: vscode.Uri) {
        try {
            return await this.vfs._resolveUri(uri);
        } catch {
            return undefined;
        }
    }

    private getDocumentLabel(docId: string) {
        return this.tryResolveById(docId)?.path.slice(1) || docId;
    }

    private getComments(docId: string, resolved: boolean) {
        const comments = this.reviewRecords[docId]?.comments || [];
        return comments
            .filter((comment) => {
                const thread = this.reviewThreads[comment.op.t] || comment.thread;
                return Boolean(thread) && Boolean(thread?.resolved) === resolved;
            })
            .sort((left, right) => this.getThreadSortValue(left) - this.getThreadSortValue(right));
    }

    private getThreadSortValue(comment: DocumentReviewCommentSchema) {
        const thread = this.reviewThreads[comment.op.t] || comment.thread;
        const firstMessageTs = thread?.messages[0]?.timestamp;
        const metadataTs = new Date(comment.metadata.ts).getTime();
        return firstMessageTs || metadataTs || 0;
    }

    private getCommentForThread(threadId: string) {
        for (const [docId, record] of Object.entries(this.reviewRecords)) {
            const comment = record.comments?.find((item) => item.op.t === threadId);
            if (comment) {
                return {docId, comment};
            }
        }
        return undefined;
    }

    private getCommentForSelection(docId: string, document: vscode.TextDocument, selection: vscode.Selection) {
        const comments = this.reviewRecords[docId]?.comments || [];
        if (comments.length === 0) {
            return undefined;
        }

        const selectionStart = document.offsetAt(selection.start);
        const selectionEnd = document.offsetAt(selection.end);
        const activeOffset = document.offsetAt(selection.active);
        const documentText = document.getText();

        return comments.map((comment) => {
            const thread = this.reviewThreads[comment.op.t] || comment.thread;
            const location = this.resolveCommentLocation(document, comment, docId, documentText);
            if (!thread) {
                return undefined;
            }
            if (!location) {
                return undefined;
            }

            const start = location.offset;
            const end = start + location.length;
            const containsActive = activeOffset >= start && activeOffset <= end;
            const intersects = selection.isEmpty ? containsActive :
                Math.max(start, selectionStart) < Math.min(end, selectionEnd);

            if (!containsActive && !intersects) {
                return undefined;
            }

            return {comment, thread, start, containsActive};
        }).filter((entry): entry is {
            comment: DocumentReviewCommentSchema,
            thread: CommentThreadSchema,
            start: number,
            containsActive: boolean,
        } => entry !== undefined)
            .sort((left, right) => {
                if (left.containsActive !== right.containsActive) {
                    return left.containsActive ? -1 : 1;
                }
                if (left.thread.resolved !== right.thread.resolved) {
                    return left.thread.resolved ? 1 : -1;
                }
                return left.start - right.start;
             })[0]?.comment;
    }

    private updateAnchorSnapshot(
        docId: string,
        threadId: string,
        documentText: string,
        location: QuotedMatchLocation,
    ) {
        const currentText = documentText.slice(location.offset, location.offset + location.length);
        const context = buildQuotedContext(documentText, location.offset, location.length);
        const nextSnapshot: PersistedReviewAnchorSnapshot = {
            offset: location.offset,
            length: location.length,
            quotedText: currentText,
            beforeContext: context.beforeContext || '',
            afterContext: context.afterContext || '',
        };
        const key = this.getAnchorSnapshotKey(docId, threadId);
        const previous = this.anchorSnapshots.get(key);
        if (
            previous?.offset === nextSnapshot.offset &&
            previous.length === nextSnapshot.length &&
            previous.quotedText === nextSnapshot.quotedText &&
            previous.beforeContext === nextSnapshot.beforeContext &&
            previous.afterContext === nextSnapshot.afterContext
        ) {
            return;
        }

        this.anchorSnapshots.set(key, nextSnapshot);
        this.markReviewExportDirty();
        this.scheduleAnchorSnapshotPersist();
    }

    private buildCommentContexts(documentText: string, preferredOffset: number, quotedText: string): QuotedContext {
        return buildQuotedContext(documentText, preferredOffset, quotedText.length);
    }

    private rememberDocumentTextSnapshot(docId: string, documentText: string) {
        this.documentTextSnapshots.set(docId, documentText);
    }

    private getPreferredAnchorContext(docId: string, comment: DocumentReviewCommentSchema, documentText: string) {
        const anchorKey = this.getAnchorSnapshotKey(docId, comment.op.t);
        const snapshot = this.anchorSnapshots.get(anchorKey);
        if (snapshot) {
            return {
                offset: snapshot.offset,
                quotedText: snapshot.quotedText,
                context: {
                    beforeContext: snapshot.beforeContext,
                    afterContext: snapshot.afterContext,
                } satisfies QuotedContext,
            };
        }

        return {
            offset: comment.op.p,
            quotedText: comment.op.c,
            context: this.buildCommentContexts(documentText, comment.op.p, comment.op.c),
        };
    }

    private resolvePreferredAnchorLocationFromText(
        docId: string,
        comment: DocumentReviewCommentSchema,
        documentText: string,
    ) {
        const preferred = this.getPreferredAnchorContext(docId, comment, documentText);
        return findApproximateQuotedLocation(
            documentText,
            preferred.quotedText,
            preferred.offset,
            preferred.context,
        ) || findApproximateQuotedLocation(
            documentText,
            comment.op.c,
            comment.op.p,
            this.buildCommentContexts(documentText, comment.op.p, comment.op.c),
        );
    }

    private rebaseAnchorSnapshotsFromDocumentDiff(
        document: vscode.TextDocument,
        docId: string,
        previousText: string,
        nextText: string,
    ) {
        const textDiff = computeQuotedTextDiff(previousText, nextText);
        for (const comment of this.reviewRecords[docId]?.comments || []) {
            const baseLocation = this.resolvePreferredAnchorLocationFromText(docId, comment, previousText);
            if (!baseLocation) {
                continue;
            }

            const rebased = rebaseQuotedLocationThroughComputedDiff(
                previousText.length,
                nextText,
                textDiff,
                baseLocation.offset,
                baseLocation.length,
            );
            if (rebased && rebased.length > 0) {
                this.updateAnchorSnapshot(docId, comment.op.t, nextText, {
                    offset: rebased.offset,
                    length: rebased.length,
                    range: new vscode.Range(
                        document.positionAt(rebased.offset),
                        document.positionAt(rebased.offset + rebased.length),
                    ),
                });
                continue;
            }

            const preferred = this.getPreferredAnchorContext(docId, comment, previousText);
            const fallback = findApproximateQuotedLocation(
                nextText,
                preferred.quotedText,
                rebased?.offset ?? baseLocation.offset,
                preferred.context,
            ) || findApproximateQuotedLocation(
                nextText,
                comment.op.c,
                comment.op.p,
                this.buildCommentContexts(nextText, comment.op.p, comment.op.c),
            );
            if (!fallback || fallback.length <= 0) {
                continue;
            }

            this.updateAnchorSnapshot(docId, comment.op.t, nextText, {
                offset: fallback.offset,
                length: fallback.length,
                range: new vscode.Range(
                    document.positionAt(fallback.offset),
                    document.positionAt(fallback.offset + fallback.length),
                ),
            });
        }
    }

    private transformAnchorRangeThroughContentChanges(
        start: number,
        end: number,
        contentChanges: readonly vscode.TextDocumentContentChangeEvent[],
    ) {
        let nextStart = start;
        let nextEnd = end;
        let appliedDelta = 0;

        for (const change of [...contentChanges].sort((left, right) => left.rangeOffset - right.rangeOffset)) {
            const changeStart = change.rangeOffset + appliedDelta;
            const changeEnd = changeStart + change.rangeLength;
            const insertedLength = change.text.length;
            const delta = insertedLength - change.rangeLength;

            nextStart = this.transformAnchorOffsetThroughChange(nextStart, changeStart, changeEnd, insertedLength, -1);
            nextEnd = this.transformAnchorOffsetThroughChange(nextEnd, changeStart, changeEnd, insertedLength, 1);
            if (nextEnd < nextStart) {
                nextEnd = nextStart;
            }

            appliedDelta += delta;
        }

        return {
            start: nextStart,
            end: nextEnd,
        };
    }

    private transformAnchorOffsetThroughChange(
        offset: number,
        changeStart: number,
        changeEnd: number,
        insertedLength: number,
        affinity: -1 | 1,
    ) {
        if (offset < changeStart) {
            return offset;
        }
        if (offset > changeEnd) {
            return offset + insertedLength - (changeEnd - changeStart);
        }
        return affinity < 0 ? changeStart : changeStart + insertedLength;
    }

    private rebaseAnchorSnapshotsFromContentChanges(
        document: vscode.TextDocument,
        docId: string,
        previousText: string,
        nextText: string,
        contentChanges: readonly vscode.TextDocumentContentChangeEvent[],
    ) {
        for (const comment of this.reviewRecords[docId]?.comments || []) {
            const baseLocation = this.resolvePreferredAnchorLocationFromText(docId, comment, previousText);
            if (!baseLocation) {
                continue;
            }

            const transformed = this.transformAnchorRangeThroughContentChanges(
                baseLocation.offset,
                baseLocation.offset + baseLocation.length,
                contentChanges,
            );
            const nextOffset = Math.max(0, Math.min(transformed.start, nextText.length));
            const nextEnd = Math.max(nextOffset, Math.min(transformed.end, nextText.length));

            this.updateAnchorSnapshot(docId, comment.op.t, nextText, {
                offset: nextOffset,
                length: nextEnd - nextOffset,
                range: new vscode.Range(
                    document.positionAt(nextOffset),
                    document.positionAt(nextEnd),
                ),
            });
        }
    }

    private async resolveDocumentIdentity(document: vscode.TextDocument): Promise<{fileType?: FileType, fileId?: string}> {
        let uri = document.uri;
        if (uri.scheme === 'file') {
            const path = await LocalReplicaSCMProvider.uriToPath(uri);
            if (!path) {
                return await this.tryResolveUri(uri) || {};
            }
            uri = this.vfs.pathToUri(path);
        }
        return await this.tryResolveUri(uri) || {};
    }

    private async resolveEditorDocument(editor: vscode.TextEditor): Promise<{fileType?: FileType, fileId?: string}> {
        return this.resolveDocumentIdentity(editor.document);
    }

    private resolveCommentLocation(
        document: vscode.TextDocument,
        comment: DocumentReviewCommentSchema,
        docId: string,
        documentText: string = document.getText(),
    ): QuotedMatchLocation | undefined {
        const preferred = this.getPreferredAnchorContext(docId, comment, documentText);
        const preferredLocation = findApproximateQuotedLocation(
            documentText,
            preferred.quotedText,
            preferred.offset,
            preferred.context,
        );
        if (preferredLocation) {
            const resolved = {
                offset: preferredLocation.offset,
                length: preferredLocation.length,
                range: new vscode.Range(
                    document.positionAt(preferredLocation.offset),
                    document.positionAt(preferredLocation.offset + preferredLocation.length),
                ),
            } satisfies QuotedMatchLocation;
            this.updateAnchorSnapshot(docId, comment.op.t, documentText, resolved);
            return resolved;
        }

        const fallbackLocation = findApproximateQuotedMatch(document, documentText, comment.op.c, comment.op.p);
        if (fallbackLocation) {
            this.updateAnchorSnapshot(docId, comment.op.t, documentText, fallbackLocation);
        }
        return fallbackLocation;
    }

    private async handleTextDocumentChanged(event: vscode.TextDocumentChangeEvent) {
        this.markDocumentRecentlyEdited(event.document);
        const {fileType, fileId} = await this.resolveDocumentIdentity(event.document);
        if (fileType !== 'doc' || !fileId) {
            return;
        }

        const nextText = event.document.getText();
        const previousText = this.documentTextSnapshots.get(fileId);
        this.rememberDocumentTextSnapshot(fileId, nextText);

        const comments = this.reviewRecords[fileId]?.comments || [];
        if (comments.length === 0) {
            return;
        }

        if (previousText !== undefined && previousText !== nextText) {
            this.rebaseAnchorSnapshotsFromContentChanges(
                event.document,
                fileId,
                previousText,
                nextText,
                event.contentChanges,
            );
        }
        this.scheduleDecorationRefresh(180);
    }

    private async resolveDocUri(docId: string) {
        const docPath = this.tryResolveById(docId)?.path;
        if (!docPath) {
            return undefined;
        }

        if (vscode.workspace.workspaceFolders?.[0]?.uri.scheme === ROOT_NAME) {
            return this.vfs.pathToUri(docPath);
        }

        return (await LocalReplicaSCMProvider.pathToUri(docPath)) || this.vfs.pathToUri(docPath);
    }

    private async syncActiveReviewDocument(editor?: vscode.TextEditor) {
        let nextDocId: string | undefined;
        if (editor) {
            const {fileType, fileId} = await this.resolveEditorDocument(editor);
            if (fileType === 'doc' && fileId) {
                nextDocId = fileId;
            }
        }

        const changed = this.activeReviewDocId !== nextDocId;
        this.activeReviewDocId = nextDocId;
        if (changed && this.initialized) {
            this.treeExpansionEpoch += 1;
            this.refreshTree();
        }
        return changed;
    }

    private async revealActiveFileInReviewView(docId?: string) {
        if (!docId) {
            return;
        }

        const item = this.fileLookup.get(docId);
        if (!item) {
            return;
        }

        try {
            await this.reviewView.reveal(item, {
                expand: 1,
                focus: false,
                select: false,
            });
        } catch {
            // Ignore reveal races during tree refreshes.
        }
    }

    private async applyPendingFileSelection() {
        const docId = this.pendingSelectedFileDocId;
        this.pendingSelectedFileDocId = undefined;
        if (!docId) {
            return;
        }

        const item = this.fileLookup.get(docId);
        if (!item) {
            return;
        }

        try {
            await this.reviewView.reveal(item, {
                expand: 1,
                focus: false,
                select: true,
            });
        } catch {
            // Ignore reveal races during tree refreshes.
        }
    }

    private async revealThreadInReviewView(threadId: string) {
        const item = this.threadLookup.get(threadId);
        if (!item) {
            return;
        }

        try {
            await this.reviewView.reveal(item, {
                expand: 3,
                focus: false,
                select: true,
            });
        } catch {
            // Ignore reveal races during tree refreshes.
        }
    }

    private async revealSelectionThread(editor?: vscode.TextEditor) {
        if (!editor || !this.initialized || this.unsupportedReason) {
            this.lastSelectionThreadId = undefined;
            return;
        }

        const {fileType, fileId} = await this.resolveEditorDocument(editor);
        if (fileType !== 'doc' || !fileId) {
            this.lastSelectionThreadId = undefined;
            return;
        }

        const comment = this.getCommentForSelection(fileId, editor.document, editor.selection);
        const threadId = comment?.op.t;
        const thread = threadId ? this.reviewThreads[threadId] || comment?.thread : undefined;
        if (!threadId) {
            this.lastSelectionThreadId = undefined;
            return;
        }

        if (thread?.resolved) {
            this.lastSelectionThreadId = undefined;
            return;
        }

        if (threadId === this.lastSelectionThreadId) {
            return;
        }

        this.lastSelectionThreadId = threadId;
        await this.revealThreadInReviewView(threadId);
    }

    private async syncReviewViewToEditor(editor?: vscode.TextEditor, revealThread: boolean = false) {
        const changed = await this.syncActiveReviewDocument(editor);
        if (changed) {
            await this.revealActiveFileInReviewView(this.activeReviewDocId);
        }
        if (revealThread) {
            await this.revealSelectionThread(editor);
        }
    }

    private buildCommandUri(command: string, payload: unknown) {
        return vscode.Uri.parse(`command:${command}?${encodeURIComponent(JSON.stringify([payload]))}`);
    }

    private buildThreadHoverMessage(docId: string, comment: DocumentReviewCommentSchema, thread: CommentThreadSchema) {
        const markdown = new vscode.MarkdownString();
        markdown.isTrusted = true;
        markdown.supportHtml = true;

        markdown.appendMarkdown(`**${vscode.l10n.t('Quoted text')}**\n\n`);
        markdown.appendMarkdown(`> ${comment.op.c.replace(/\n/g, '\n> ')}\n\n`);

        for (const message of thread.messages) {
            const author = `${message.user.first_name} ${message.user.last_name || ''}`.trim();
            markdown.appendMarkdown(`**${author}** - ${formatAbsoluteTime(message.edited_at || message.timestamp)}\n\n`);
            markdown.appendMarkdown(`${message.content}\n\n`);

            if (!thread.resolved && message.user_id === this.vfs._userId) {
                const editUri = this.buildCommandUri(`${ROOT_NAME}.collaboration.editReviewMessage`, {
                    threadId: comment.op.t,
                    messageId: message.id,
                });
                const deleteUri = this.buildCommandUri(`${ROOT_NAME}.collaboration.deleteReviewMessage`, {
                    threadId: comment.op.t,
                    messageId: message.id,
                });
                markdown.appendMarkdown(`[Edit](${editUri}) | [Delete](${deleteUri})\n\n`);
            }

            markdown.appendMarkdown(`---\n\n`);
        }

        const openUri = this.buildCommandUri(`${ROOT_NAME}.collaboration.openReviewThread`, {threadId: comment.op.t});
        if (thread.resolved) {
            const reopenUri = this.buildCommandUri(`${ROOT_NAME}.collaboration.reopenReviewThread`, {docId, threadId: comment.op.t});
            const deleteUri = this.buildCommandUri(`${ROOT_NAME}.collaboration.deleteResolvedReviewThread`, {
                docId,
                threadId: comment.op.t,
            });
            markdown.appendMarkdown(`[Open](${openUri}) | [Reopen](${reopenUri}) | [Delete](${deleteUri})`);
        } else {
            const replyUri = this.buildCommandUri(`${ROOT_NAME}.collaboration.replyToReviewThread`, {threadId: comment.op.t});
            const resolveUri = this.buildCommandUri(`${ROOT_NAME}.collaboration.resolveReviewThread`, {docId, threadId: comment.op.t});
            markdown.appendMarkdown(`[Open](${openUri}) | [Reply](${replyUri}) | [Resolve](${resolveUri})`);
        }

        return markdown;
    }

    private async refreshDecorations() {
        const visibleEditors = [...vscode.window.visibleTextEditors];
        await Promise.all(visibleEditors.map(async (editor) => {
            const {fileType, fileId} = await this.resolveEditorDocument(editor);
            if (fileType !== 'doc' || !fileId) {
                editor.setDecorations(this.openCommentDecoration, []);
                editor.setDecorations(this.resolvedCommentDecoration, []);
                return;
            }

            const comments = this.reviewRecords[fileId]?.comments || [];
            if (comments.length === 0) {
                editor.setDecorations(this.openCommentDecoration, []);
                editor.setDecorations(this.resolvedCommentDecoration, []);
                return;
            }

            const openOptions: vscode.DecorationOptions[] = [];
            const resolvedOptions: vscode.DecorationOptions[] = [];
            const documentText = editor.document.getText();
            this.rememberDocumentTextSnapshot(fileId, documentText);

            for (const comment of comments) {
                const thread = this.reviewThreads[comment.op.t] || comment.thread;
                const location = this.resolveCommentLocation(editor.document, comment, fileId, documentText);
                if (!thread) {
                    continue;
                }
                if (!location) {
                    continue;
                }

                const option: vscode.DecorationOptions = {
                    range: location.range,
                    hoverMessage: this.buildThreadHoverMessage(fileId, comment, thread),
                };
                if (thread.resolved) {
                    resolvedOptions.push(option);
                } else {
                    openOptions.push(option);
                }
            }

            editor.setDecorations(this.openCommentDecoration, openOptions);
            editor.setDecorations(this.resolvedCommentDecoration, resolvedOptions);
        }));
    }

    private async promptForComment(initialValue?: string, title?: string, prompt?: string) {
        return vscode.window.showInputBox({
            title: title || vscode.l10n.t('Review comment'),
            prompt,
            value: initialValue,
            placeHolder: vscode.l10n.t('Enter your comment'),
            ignoreFocusOut: true,
        });
    }

    private async addComment() {
        const editor = vscode.window.activeTextEditor;
        if (!editor || editor.selection.isEmpty) {
            return;
        }

        const resolved = await this.tryResolveUri(editor.document.uri);
        const doc = resolved?.fileEntity as DocumentEntity | undefined;
        if (resolved?.fileType !== 'doc' || !doc?._id) {
            return;
        }

        const quotedRange = editor.selection;
        const quotedText = editor.document.getText(quotedRange);
        const preview = trimPreview(quotedText, 80);
        const content = await this.promptForComment(
            undefined,
            vscode.l10n.t('Add comment'),
            vscode.l10n.t('Quoted text: "{preview}"', {preview}),
        );
        if (!content) {
            return;
        }

        const quotedOffset = editor.document.offsetAt(quotedRange.start);
        const created = await this.vfs.createCommentThread(doc._id, generateTrackId(), quotedOffset, quotedText, content);
        if (!created) {
            vscode.window.showErrorMessage(vscode.l10n.t('Failed to create the review thread.'));
            return;
        }

        this.scheduleReload();
    }

    private async replyToThread(args: {threadId: string}) {
        const thread = this.reviewThreads[args.threadId];
        if (!thread) {
            this.scheduleReload(0);
            return;
        }

        const content = await this.promptForComment(
            undefined,
            vscode.l10n.t('Reply to comment'),
            thread.messages.at(-1)?.content,
        );
        if (!content) {
            return;
        }

        const created = await this.vfs.postCommentThreadMessage(args.threadId, content);
        if (!created) {
            vscode.window.showErrorMessage(vscode.l10n.t('Failed to post the reply.'));
            return;
        }

        this.scheduleReload();
    }

    private getThreadReference(args: ReviewThreadReference | ReviewThreadItem | ReviewMessageItem) {
        const threadId = args.threadId;
        const docId = args.docId;
        if (docId) {
            return {docId, threadId};
        }
        const located = this.getCommentForThread(threadId);
        return located ? {docId: located.docId, threadId} : undefined;
    }

    private async resolveThread(args: ReviewThreadReference | ReviewThreadItem | ReviewMessageItem) {
        const reference = this.getThreadReference(args);
        if (!reference) {
            this.scheduleReload(0);
            return;
        }

        const ok = await this.vfs.resolveCommentThread(reference.docId, reference.threadId);
        if (!ok) {
            vscode.window.showErrorMessage(vscode.l10n.t('Failed to resolve the review thread.'));
            return;
        }
        this.pendingSelectedFileDocId = reference.docId;
        this.scheduleReload();
    }

    private async reopenThread(args: ReviewThreadReference | ReviewThreadItem | ReviewMessageItem) {
        const reference = this.getThreadReference(args);
        if (!reference) {
            this.scheduleReload(0);
            return;
        }

        const ok = await this.vfs.reopenResolvedCommentThread(reference.docId, reference.threadId);
        if (!ok) {
            vscode.window.showErrorMessage(vscode.l10n.t('Failed to reopen the review thread.'));
            return;
        }
        this.scheduleReload();
    }

    private async editMessage(args: {threadId: string, messageId: string}) {
        const thread = this.reviewThreads[args.threadId];
        const originalMessage = thread?.messages.find((message) => message.id === args.messageId);
        if (!originalMessage) {
            this.scheduleReload(0);
            return;
        }

        const updated = await this.promptForComment(
            originalMessage.content,
            vscode.l10n.t('Edit comment'),
        );
        if (!updated || updated === originalMessage.content) {
            return;
        }

        const ok = await this.vfs.editCommentThreadMessage(args.threadId, args.messageId, updated);
        if (!ok) {
            vscode.window.showErrorMessage(vscode.l10n.t('Failed to edit the review message.'));
            return;
        }
        this.scheduleReload();
    }

    private async deleteMessage(args: {threadId: string, messageId: string}) {
        const confirmation = await vscode.window.showWarningMessage(
            vscode.l10n.t('Delete this review message?'),
            vscode.l10n.t('Delete'),
            vscode.l10n.t('Cancel'),
        );
        if (confirmation !== vscode.l10n.t('Delete')) {
            return;
        }

        const ok = await this.vfs.deleteCommentThreadMessage(args.threadId, args.messageId);
        if (!ok) {
            vscode.window.showErrorMessage(vscode.l10n.t('Failed to delete the review message.'));
            return;
        }
        this.scheduleReload();
    }

    private async deleteResolvedThread(args: {docId: string, threadId: string}) {
        const confirmation = await vscode.window.showWarningMessage(
            vscode.l10n.t('Delete this resolved review thread?'),
            vscode.l10n.t('Delete'),
            vscode.l10n.t('Cancel'),
        );
        if (confirmation !== vscode.l10n.t('Delete')) {
            return;
        }

        const ok = await this.vfs.deleteResolvedCommentThread(args.docId, args.threadId);
        if (!ok) {
            vscode.window.showErrorMessage(vscode.l10n.t('Failed to delete the resolved review thread.'));
            return;
        }
        this.scheduleReload();
    }

    private async openThread(args: {threadId: string} | ReviewThreadItem) {
        const threadId = args.threadId;
        const located = this.getCommentForThread(threadId);
        if (!located) {
            this.scheduleReload(0);
            return;
        }

        const uri = await this.resolveDocUri(located.docId);
        if (!uri) {
            return;
        }

        const document = await vscode.workspace.openTextDocument(uri);
        const range = this.resolveCommentLocation(document, located.comment, located.docId)?.range ||
            offsetToRange(document, located.comment.op.p, located.comment.op.c);
        const editor = await vscode.window.showTextDocument(document, {
            selection: new vscode.Selection(range.start, range.end),
            preview: false,
        });
        editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
        await this.runDecorationRefresh();
        await this.revealThreadInReviewView(threadId);
    }

    private getLocalPathForExport(exportRoot: vscode.Uri | undefined, remotePath?: string) {
        if (!exportRoot || !remotePath) {
            return undefined;
        }
        const segments = remotePath.split('/').filter(Boolean);
        return segments.length > 0 ? vscode.Uri.joinPath(exportRoot, ...segments).fsPath : exportRoot.fsPath;
    }

    private buildUnavailableReviewExport(exportRoot?: vscode.Uri, reason?: string): ReviewExportSnapshot {
        return {
            formatVersion: 2,
            exportedAt: new Date().toISOString(),
            serverName: this.vfs.serverName,
            projectId: this.vfs.projectId,
            projectName: this.vfs.projectName,
            exportRoot: exportRoot?.fsPath,
            unsupportedReason: reason || this.unsupportedReason || vscode.l10n.t('Review data is unavailable on this server or project.'),
            fileCount: 0,
            threadCount: 0,
            openThreadCount: 0,
            resolvedThreadCount: 0,
            files: [],
        };
    }

    async exportReviewSnapshot(options?: {exportRoot?: vscode.Uri, forceRefresh?: boolean}): Promise<ReviewExportSnapshot> {
        const exportRoot = options?.exportRoot;
        if (options?.forceRefresh) {
            await this.initialize(true);
        } else if (!this.initialized) {
            await this.initialize();
        }

        const exportKey = `${this.reviewExportRevision}:${exportRoot?.fsPath || ''}:${this.unsupportedReason || ''}`;
        if (!options?.forceRefresh && this.reviewExportCacheKey === exportKey && this.reviewExportCache) {
            return this.reviewExportCache;
        }
        if (this.reviewExportTask) {
            return this.reviewExportTask;
        }

        const task = (async () => {
            if (this.unsupportedReason) {
                const unavailable = this.buildUnavailableReviewExport(exportRoot, this.unsupportedReason);
                this.reviewExportCacheKey = `${this.reviewExportRevision}:${exportRoot?.fsPath || ''}:${this.unsupportedReason || ''}`;
                this.reviewExportCache = unavailable;
                return unavailable;
            }

            const files: ReviewExportFile[] = [];
            for (const docId of this.getDocumentIdsWithComments()) {
                const resolvedDoc = this.tryResolveById(docId);
                const remotePath = resolvedDoc?.path;
                let document: vscode.TextDocument | undefined;
                let documentText = this.documentTextSnapshots.get(docId) || '';

                if (remotePath) {
                    try {
                        document = await vscode.workspace.openTextDocument(this.vfs.pathToUri(remotePath));
                        documentText = document.getText();
                        this.rememberDocumentTextSnapshot(docId, documentText);
                    } catch {
                        document = undefined;
                    }
                }

                const comments = (this.reviewRecords[docId]?.comments || [])
                    .slice()
                    .sort((left, right) => this.getThreadSortValue(left) - this.getThreadSortValue(right));
                const openThreads: ReviewExportThread[] = [];
                const resolvedThreads: ReviewExportThread[] = [];
                for (const comment of comments) {
                    const thread = this.reviewThreads[comment.op.t] || comment.thread;
                    if (!thread) {
                        continue;
                    }

                    const location = document ? this.resolveCommentLocation(document, comment, docId, documentText) : (
                        documentText ? this.resolvePreferredAnchorLocationFromText(docId, comment, documentText) : undefined
                    );
                    const anchorOffset = location?.offset ?? comment.op.p;
                    const anchorLength = location?.length ?? comment.op.c.length;
                    const anchorText = documentText ?
                        documentText.slice(anchorOffset, anchorOffset + anchorLength) || comment.op.c :
                        comment.op.c;
                    const anchorContext = documentText ?
                        buildQuotedContext(documentText, anchorOffset, anchorLength) :
                        {
                            beforeContext: this.getPreferredAnchorContext(docId, comment, comment.op.c).context.beforeContext || '',
                            afterContext: this.getPreferredAnchorContext(docId, comment, comment.op.c).context.afterContext || '',
                        };
                    const startPosition = offsetToExportPosition(document, documentText, anchorOffset);
                    const endPosition = offsetToExportPosition(document, documentText, anchorOffset + anchorLength);
                    const threadMessages = thread.messages.map((message) => ({
                        messageId: message.id,
                        userId: message.user_id,
                        authorName: formatUserName(message.user, message.user_id),
                        content: message.content,
                        createdAt: normalizeTimestamp(message.timestamp),
                        editedAt: normalizeTimestamp(message.edited_at),
                    }));
                    const firstMessageTime = thread.messages[0]?.timestamp ?? comment.metadata.ts;
                    const lastActivityTime = [
                        ...thread.messages.flatMap((message) => [message.timestamp, message.edited_at]),
                        comment.metadata.ts,
                        thread.resolved_at,
                    ].filter((value): value is number | string => value !== undefined)
                        .map((value) => new Date(value).getTime())
                        .filter((value) => !Number.isNaN(value))
                        .sort((left, right) => right - left)[0];

                    const exportedThread: ReviewExportThread = {
                        threadId: comment.op.t,
                        docId,
                        remotePath,
                        resolved: Boolean(thread.resolved),
                        resolvedAt: normalizeTimestamp(thread.resolved_at),
                        resolvedByUserId: thread.resolved_by_user_id,
                        resolvedByName: thread.resolved_by_user || thread.resolved_by_user_id ?
                            formatUserName(thread.resolved_by_user, thread.resolved_by_user_id) :
                            undefined,
                        createdAt: normalizeTimestamp(firstMessageTime),
                        updatedAt: lastActivityTime ? new Date(lastActivityTime).toISOString() : undefined,
                        anchor: {
                            located: Boolean(location),
                            offset: anchorOffset,
                            length: anchorLength,
                            startLine: startPosition.line,
                            startColumn: startPosition.column,
                            endLine: endPosition.line,
                            endColumn: endPosition.column,
                            quotedText: anchorText,
                            beforeContext: anchorContext.beforeContext || '',
                            afterContext: anchorContext.afterContext || '',
                            originalOffset: comment.op.p,
                            originalQuotedText: comment.op.c,
                        },
                        messages: threadMessages,
                    };
                    if (exportedThread.resolved) {
                        resolvedThreads.push(exportedThread);
                    } else {
                        openThreads.push(exportedThread);
                    }
                }

                files.push({
                    docId,
                    remotePath,
                    localPath: this.getLocalPathForExport(exportRoot, remotePath),
                    threadCount: openThreads.length + resolvedThreads.length,
                    openThreadCount: openThreads.length,
                    resolvedThreadCount: resolvedThreads.length,
                    openThreads,
                    resolvedThreads,
                });
            }

            const snapshot: ReviewExportSnapshot = {
                formatVersion: 2,
                exportedAt: new Date().toISOString(),
                serverName: this.vfs.serverName,
                projectId: this.vfs.projectId,
                projectName: this.vfs.projectName,
                exportRoot: exportRoot?.fsPath,
                unsupportedReason: this.unsupportedReason,
                fileCount: files.length,
                threadCount: files.reduce((count, file) => count + file.threadCount, 0),
                openThreadCount: files.reduce((count, file) => count + file.openThreadCount, 0),
                resolvedThreadCount: files.reduce((count, file) => count + file.resolvedThreadCount, 0),
                files,
            };
            this.reviewExportCacheKey = `${this.reviewExportRevision}:${exportRoot?.fsPath || ''}:${this.unsupportedReason || ''}`;
            this.reviewExportCache = snapshot;
            return snapshot;
        })();

        this.reviewExportTask = task;
        try {
            return await task;
        } finally {
            if (this.reviewExportTask === task) {
                this.reviewExportTask = undefined;
            }
        }
    }

    get triggers(): vscode.Disposable[] {
        return [
            this.reviewView,
            this,
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.revealReviewView`, async () => {
                await vscode.commands.executeCommand(`${ROOT_NAME}.reviewThreads.focus`);
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.openReviewThread`, async (args: {threadId: string} | ReviewThreadItem) => {
                await this.openThread(args);
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.addComment`, async () => {
                await this.addComment();
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.replyToReviewThread`, async (args: {threadId: string}) => {
                await this.replyToThread(args);
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.resolveReviewThread`, async (args: {threadId: string, docId?: string} | ReviewThreadItem) => {
                await this.resolveThread(args);
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.reopenReviewThread`, async (args: {threadId: string, docId?: string} | ReviewThreadItem) => {
                await this.reopenThread(args);
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.editReviewMessage`, async (args: {threadId: string, messageId: string}) => {
                await this.editMessage(args);
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.deleteReviewMessage`, async (args: {threadId: string, messageId: string}) => {
                await this.deleteMessage(args);
            }),
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.deleteResolvedReviewThread`, async (args: {docId: string, threadId: string}) => {
                await this.deleteResolvedThread(args);
            }),
            vscode.window.onDidChangeActiveTextEditor(() => {
                this.scheduleDecorationRefresh(0);
                void this.syncReviewViewToEditor(vscode.window.activeTextEditor, false);
            }),
            vscode.window.onDidChangeVisibleTextEditors(() => {
                this.scheduleDecorationRefresh(0);
            }),
            vscode.window.onDidChangeTextEditorSelection((event) => {
                if (event.kind === undefined) {
                    return;
                }
                if (!this.reviewView.visible) {
                    return;
                }
                if (
                    event.kind === vscode.TextEditorSelectionChangeKind.Keyboard &&
                    this.wasDocumentEditedRecently(event.textEditor.document)
                ) {
                    return;
                }
                this.scheduleSelectionSync(
                    event.textEditor,
                    true,
                    event.kind === vscode.TextEditorSelectionChangeKind.Keyboard ? 120 : 0,
                );
            }),
            vscode.workspace.onDidChangeTextDocument((event) => {
                void this.handleTextDocumentChanged(event);
            }),
            vscode.workspace.onDidSaveTextDocument(() => {
                this.scheduleDecorationRefresh(0);
            }),
        ];
    }
}
