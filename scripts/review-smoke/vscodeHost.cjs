const crypto = require('crypto');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vscode = require('vscode');

const { BaseAPI } = require('../../out/api/base');
const { ReviewPanelProvider } = require('../../out/collaboration/reviewPanelProvider');
const { ROOT_NAME } = require('../../out/consts');
const { RemoteFileSystemProvider } = require('../../out/core/remoteFileSystemProvider');
const { GlobalStateManager } = require('../../out/utils/globalStateManager');

const SERVER_NAME = process.env.OVERLEAF_SERVER_NAME || 'www.overleaf.com';
const SERVER_URL = process.env.OVERLEAF_SERVER_URL || 'https://www.overleaf.com/';
const PROJECT_ID = process.env.OVERLEAF_PROJECT_ID;
const COOKIE_HEADER = process.env.OVERLEAF_COOKIE_HEADER;
const REVIEW_HOST_PORT = Number(process.env.REVIEW_HOST_PORT || '43187');
const EXTENSION_ROOT = process.env.REVIEW_EXTENSION_ROOT || path.resolve(__dirname, '..', '..');
const SYNTHETIC_ONLY = process.env.REVIEW_SYNTHETIC_ONLY === '1';
const SKIP_FORCE_REVIEW_INIT = process.env.REVIEW_HOST_SKIP_FORCE_INIT === '1';

let server;
let harness;

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientOverleafError(error) {
    const message = error instanceof Error ? error.message : String(error || '');
    return message.includes('joinLeaveEpoch mismatch') ||
        message.includes('Connection lost') ||
        message.includes('Unavailable');
}

async function retryTransientOverleaf(description, callback, attempts = 3) {
    let lastError;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
        try {
            return await callback();
        } catch (error) {
            lastError = error;
            if (!isTransientOverleafError(error) || attempt >= attempts - 1) {
                throw error;
            }
            await sleep(350 + (attempt * 200));
        }
    }
    throw lastError || new Error(`Failed while ${description}`);
}

async function waitFor(predicate, description, timeoutMs = 30000, intervalMs = 250) {
    const startedAt = Date.now();
    let lastError;
    while (Date.now() - startedAt < timeoutMs) {
        try {
            const result = await predicate();
            if (result) {
                return result;
            }
        } catch (error) {
            lastError = error;
        }
        await sleep(intervalMs);
    }

    if (lastError) {
        throw lastError;
    }
    throw new Error(`Timed out waiting for ${description}`);
}

class MemoryMemento {
    constructor() {
        this.store = new Map();
    }

    get(key, defaultValue) {
        return this.store.has(key) ? this.store.get(key) : defaultValue;
    }

    async update(key, value) {
        this.store.set(key, value);
    }
}

function createExtensionContextStub() {
    const extensionUri = vscode.Uri.file(EXTENSION_ROOT);
    const storageRoot = fs.mkdtempSync(path.join(process.env.TEMP || os.tmpdir(), 'ow-review-storage-'));
    const storageUri = vscode.Uri.file(storageRoot);
    return {
        extensionPath: EXTENSION_ROOT,
        extensionUri,
        globalStoragePath: storageRoot,
        storagePath: storageRoot,
        globalStorageUri: storageUri,
        storageUri,
        logPath: storageRoot,
        logUri: storageUri,
        globalState: new MemoryMemento(),
        workspaceState: new MemoryMemento(),
        subscriptions: [],
        asAbsolutePath(relativePath) {
            return path.join(EXTENSION_ROOT, relativePath);
        },
    };
}

class SyntheticSocket {
    updateEventHandlers() {}
}

class SyntheticVfs {
    constructor(rootDir, docs, reviewData) {
        this.rootDir = rootDir;
        this._userId = 'synthetic-self';
        this.userId = this._userId;
        this.reviewData = reviewData;
        this.docsById = new Map(docs.map((doc) => [doc.docId, doc]));
        this.docsByUri = new Map(docs.map((doc) => [vscode.Uri.file(doc.fsPath).toString(), doc]));
        this.root = {
            rootDoc_id: docs[0]?.docId,
            rootFolder: [{
                name: '',
                docs: docs.map((doc) => ({
                    _id: doc.docId,
                    name: path.basename(doc.path),
                    readonly: false,
                })),
                folders: [],
            }],
        };
    }

    async getAllDocumentReviews() {
        return this.reviewData;
    }

    _resolveById(docId) {
        const doc = this.docsById.get(docId);
        if (!doc) {
            return undefined;
        }

        return {
            path: doc.path,
            fileEntity: {
                _id: doc.docId,
                name: path.basename(doc.path),
            },
        };
    }

    pathToUri(docPath) {
        const doc = [...this.docsById.values()].find((item) => item.path === docPath);
        return doc ? vscode.Uri.file(doc.fsPath) : vscode.Uri.file(path.join(this.rootDir, docPath.replace(/^\//, '')));
    }

    async _resolveUri(uri) {
        const doc = this.docsByUri.get(uri.toString()) ||
            [...this.docsById.values()].find((item) => item.fsPath === uri.fsPath);
        if (!doc) {
            return {};
        }

        return {
            fileType: 'doc',
            fileId: doc.docId,
            fileEntity: {
                _id: doc.docId,
                name: path.basename(doc.path),
            },
        };
    }
}

function createSyntheticThread(threadId, authorName, content, timestamp, userId = 'synthetic-peer', resolved = false) {
    const [firstName, ...rest] = authorName.split(' ');
    return {
        id: threadId,
        resolved,
        messages: [{
            id: `${threadId}-message-1`,
            content,
            timestamp,
            user_id: userId,
            user: {
                first_name: firstName,
                last_name: rest.join(' '),
            },
        }],
    };
}

function createSyntheticComment(threadId, quotedText, offset, timestamp, thread) {
    return {
        op: {
            t: threadId,
            p: offset,
            c: quotedText,
        },
        metadata: {
            ts: timestamp,
        },
        thread,
    };
}

async function activateSyntheticHarness() {
    const context = createExtensionContextStub();
    const syntheticRoot = fs.mkdtempSync(path.join(process.env.TEMP || os.tmpdir(), 'ow-review-synth-'));
    const docs = [
        {
            docId: 'synthetic-doc-alpha',
            path: '/alpha.tex',
            fsPath: path.join(syntheticRoot, 'alpha.tex'),
            content: [
                '\\section{Alpha}',
                'alpha@example.com',
                'This is the alpha synthetic review anchor.',
                '',
            ].join('\n'),
        },
        {
            docId: 'synthetic-doc-beta',
            path: '/beta.tex',
            fsPath: path.join(syntheticRoot, 'beta.tex'),
            content: [
                '\\section{Beta}',
                'beta@example.com',
                'This is the beta synthetic review anchor.',
                '',
            ].join('\n'),
        },
    ];
    for (const doc of docs) {
        fs.writeFileSync(doc.fsPath, doc.content, 'utf8');
    }

    const alphaThread = createSyntheticThread(
        'synthetic-thread-alpha',
        'Alpha Reviewer',
        'Alpha review message',
        '2026-03-25T09:00:00.000Z',
    );
    const betaThread = createSyntheticThread(
        'synthetic-thread-beta',
        'Beta Reviewer',
        'Beta review message',
        '2026-03-25T10:00:00.000Z',
    );
    const alphaQuotedText = 'alpha@example.com';
    const betaQuotedText = 'beta@example.com';
    const reviewData = {
        ranges: {
            'synthetic-doc-alpha': {
                comments: [
                    createSyntheticComment(
                        alphaThread.id,
                        alphaQuotedText,
                        docs[0].content.indexOf(alphaQuotedText),
                        '2026-03-25T09:00:00.000Z',
                        alphaThread,
                    ),
                ],
            },
            'synthetic-doc-beta': {
                comments: [
                    createSyntheticComment(
                        betaThread.id,
                        betaQuotedText,
                        docs[1].content.indexOf(betaQuotedText),
                        '2026-03-25T10:00:00.000Z',
                        betaThread,
                    ),
                ],
            },
        },
        threads: {
            [alphaThread.id]: alphaThread,
            [betaThread.id]: betaThread,
        },
    };

    const vfs = new SyntheticVfs(syntheticRoot, docs, reviewData);
    const reviewPanel = new ReviewPanelProvider(vfs, context, new SyntheticSocket());
    context.subscriptions.push(...reviewPanel.triggers);

    await vscode.commands.executeCommand('setContext', `${ROOT_NAME}.activate`, true);
    await reviewPanel.initialize(true);
    await vscode.window.showTextDocument(vscode.Uri.file(docs[0].fsPath), { preview: false });
    await reviewPanel.initialize(true);

    return {
        api: undefined,
        context,
        project: {
            id: 'synthetic-project',
            name: 'Synthetic Review Project',
        },
        projectUri: vscode.Uri.file(syntheticRoot),
        remoteFileSystemProvider: undefined,
        reviewPanel,
        vfs,
        syntheticDocs: docs,
        syntheticRoot,
    };
}

function getReviewPanel() {
    return harness.reviewPanel;
}

function getReviewThreads() {
    const reviewPanel = getReviewPanel();
    const threads = [];

    for (const [docId, record] of Object.entries(reviewPanel.reviewRecords || {})) {
        for (const comment of record.comments || []) {
            const thread = reviewPanel.reviewThreads[comment.op.t] || comment.thread;
            if (!thread) {
                continue;
            }

            threads.push({
                threadId: comment.op.t,
                docId,
                docPath: harness.vfs._resolveById(docId)?.path || docId,
                quotedOffset: comment.op.p,
                quotedText: comment.op.c,
                resolved: Boolean(thread.resolved),
                resolvedAt: thread.resolved_at,
                resolvedByUserId: thread.resolved_by_user_id,
                messages: thread.messages.map((message) => ({
                    id: message.id,
                    content: message.content,
                    timestamp: message.timestamp,
                    editedAt: message.edited_at,
                    userId: message.user_id,
                    author: `${message.user.first_name} ${message.user.last_name || ''}`.trim(),
                })),
            });
        }
    }

    threads.sort((left, right) => {
        if (left.docPath !== right.docPath) {
            return left.docPath.localeCompare(right.docPath);
        }
        return left.quotedOffset - right.quotedOffset;
    });

    return threads;
}

function getState() {
    return {
        projectId: harness.project.id,
        projectName: harness.project.name,
        threadCount: getReviewThreads().length,
        threads: getReviewThreads(),
        selection: getSelectionInfo(),
    };
}

function getSelectionInfo() {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
        return undefined;
    }

    return {
        uri: editor.document.uri.toString(),
        path: editor.document.uri.path,
        selectedText: editor.document.getText(editor.selection),
        start: {
            line: editor.selection.start.line,
            character: editor.selection.start.character,
        },
        end: {
            line: editor.selection.end.line,
            character: editor.selection.end.character,
        },
    };
}

function getReviewPanelDiagnostics() {
    const panel = harness.reviewPanel;
    return {
        initialized: Boolean(panel.initialized),
        initializeInFlight: Boolean(panel.initializeTask),
        unsupportedReason: panel.unsupportedReason,
        treeVisible: Boolean(panel.reviewView?.visible),
        rootItemCount: Array.isArray(panel.rootItems) ? panel.rootItems.length : 0,
        recordDocCount: Object.keys(panel.reviewRecords || {}).length,
        reviewThreadCount: Object.keys(panel.reviewThreads || {}).length,
        activeReviewDocId: panel.activeReviewDocId,
    };
}

function listFilesRecursive(rootPath) {
    if (!fs.existsSync(rootPath)) {
        return [];
    }

    const results = [];
    const queue = [rootPath];
    while (queue.length > 0) {
        const nextPath = queue.shift();
        const entries = fs.readdirSync(nextPath, { withFileTypes: true });
        for (const entry of entries) {
            const fullPath = path.join(nextPath, entry.name);
            if (entry.isDirectory()) {
                queue.push(fullPath);
            } else if (entry.isFile()) {
                results.push(fullPath);
            }
        }
    }

    return results.sort();
}

function findThread(match = {}) {
    return getReviewThreads().find((thread) => {
        if (match.threadId && thread.threadId !== match.threadId) {
            return false;
        }
        if (match.docId && thread.docId !== match.docId) {
            return false;
        }
        if (match.resolved !== undefined && thread.resolved !== match.resolved) {
            return false;
        }
        if (match.quotedText && thread.quotedText !== match.quotedText) {
            return false;
        }
        if (match.messageIncludes && !thread.messages.some((message) => message.content.includes(match.messageIncludes))) {
            return false;
        }
        if (match.messageExact && !thread.messages.some((message) => message.content === match.messageExact)) {
            return false;
        }
        return true;
    });
}

function findCommentRecord(threadId) {
    for (const [docId, record] of Object.entries(harness.reviewPanel.reviewRecords || {})) {
        const comment = (record.comments || []).find((item) => item.op.t === threadId);
        if (comment) {
            return { docId, comment };
        }
    }
    return undefined;
}

async function waitForThread(match, timeoutMs = 30000) {
    return waitFor(() => findThread(match), `thread ${JSON.stringify(match)}`, timeoutMs);
}

async function waitForThreadCondition(match, condition, description, timeoutMs = 30000) {
    return waitFor(() => {
        const thread = findThread(match);
        if (!thread) {
            return undefined;
        }
        return condition(thread) ? thread : undefined;
    }, description, timeoutMs);
}

async function inspectThreadLocation(threadId) {
    const record = findCommentRecord(threadId);
    if (!record) {
        throw new Error(`Thread ${threadId} is unavailable`);
    }

    const resolved = harness.vfs._resolveById(record.docId);
    if (!resolved?.path) {
        throw new Error(`Document ${record.docId} is unavailable`);
    }

    const document = await vscode.workspace.openTextDocument(harness.vfs.pathToUri(resolved.path));
    const location = harness.reviewPanel.resolveCommentLocation(document, record.comment, document.getText());

    return {
        docId: record.docId,
        docPath: resolved.path,
        location: location ? {
            offset: location.offset,
            length: location.length,
            text: document.getText(location.range),
            start: {
                line: location.range.start.line,
                character: location.range.start.character,
            },
            end: {
                line: location.range.end.line,
                character: location.range.end.character,
            },
        } : undefined,
    };
}

async function editInsideThreadQuote(threadId, relativeStart, deleteCount, insertText = '') {
    const record = findCommentRecord(threadId);
    if (!record) {
        throw new Error(`Thread ${threadId} is unavailable`);
    }

    const resolved = harness.vfs._resolveById(record.docId);
    if (!resolved?.path) {
        throw new Error(`Document ${record.docId} is unavailable`);
    }

    const document = await vscode.workspace.openTextDocument(harness.vfs.pathToUri(resolved.path));
    const editor = await vscode.window.showTextDocument(document, { preview: false });
    const location = harness.reviewPanel.resolveCommentLocation(document, record.comment, document.getText());
    if (!location) {
        throw new Error(`Thread ${threadId} location could not be resolved`);
    }

    const clampedStart = Math.max(0, Math.min(relativeStart, location.length));
    const clampedDeleteCount = Math.max(0, Math.min(deleteCount, location.length - clampedStart));
    const startOffset = location.offset + clampedStart;
    const endOffset = startOffset + clampedDeleteCount;
    const editRange = new vscode.Range(
        document.positionAt(startOffset),
        document.positionAt(endOffset),
    );

    const updated = await editor.edit((editBuilder) => {
        editBuilder.replace(editRange, insertText);
    });
    if (!updated) {
        throw new Error(`Failed to edit thread ${threadId}`);
    }

    await sleep(250);
    return inspectThreadLocation(threadId);
}

function normalizeLines(text) {
    return text.split('\n');
}

function listProjectDocsFromFolder(folder, prefix = '') {
    const docs = [];
    for (const doc of folder.docs || []) {
        docs.push({
            docId: doc._id,
            path: `${prefix}/${doc.name}`,
            readonly: Boolean(doc.readonly),
        });
    }
    for (const child of folder.folders || []) {
        docs.push(...listProjectDocsFromFolder(child, `${prefix}/${child.name}`));
    }
    return docs;
}

function listProjectDocs() {
    const docs = [];
    for (const folder of harness.vfs.root?.rootFolder || []) {
        docs.push(...listProjectDocsFromFolder(folder, ''));
    }
    return docs
        .filter((doc) => doc.path.endsWith('.tex') || doc.path.endsWith('.bib') || doc.path.endsWith('.cls'))
        .sort((left, right) => left.path.localeCompare(right.path));
}

function listProjectFilesFromFolder(folder, prefix = '') {
    const files = [];
    for (const doc of folder.docs || []) {
        files.push({
            path: `${prefix}/${doc.name}`,
            type: 'doc',
            readonly: Boolean(doc.readonly),
        });
    }
    for (const file of folder.fileRefs || []) {
        files.push({
            path: `${prefix}/${file.name}`,
            type: 'file',
            readonly: Boolean(file.readonly),
        });
    }
    for (const child of folder.folders || []) {
        files.push(...listProjectFilesFromFolder(child, `${prefix}/${child.name}`));
    }
    return files;
}

function listProjectFiles() {
    const files = [];
    for (const folder of harness.vfs.root?.rootFolder || []) {
        files.push(...listProjectFilesFromFolder(folder, ''));
    }
    return files.sort((left, right) => left.path.localeCompare(right.path));
}

async function readRemoteFileMetadata(remotePath) {
    if (!remotePath) {
        throw new Error('remotePath is required');
    }
    const content = await harness.vfs.openFile(
        harness.vfs.pathToUri(...remotePath.split('/').filter(Boolean)),
    );
    return {
        remotePath,
        byteLength: content.byteLength,
        sha256: crypto.createHash('sha256').update(Buffer.from(content)).digest('hex'),
    };
}

function collectCommentRanges(docId) {
    return (harness.reviewPanel.reviewRecords[docId]?.comments || []).map((comment) => ({
        start: comment.op.p,
        end: comment.op.p + comment.op.c.length,
    }));
}

function pickCommentTarget(document, docId) {
    const blockedRanges = collectCommentRanges(docId);
    const fullText = document.getText();
    const lines = normalizeLines(fullText);

    const tryPick = (asciiOnly) => {
        let offset = 0;
        for (const line of lines) {
            const trimmed = line.trim();
            const lineLength = line.length + 1;
            if (trimmed.length >= 8 && trimmed.length <= 120) {
                const candidate = trimmed.slice(0, Math.min(trimmed.length, 48));
                const candidateOffset = fullText.indexOf(candidate, offset);
                const isAscii = /^[\x20-\x7E]+$/.test(candidate);
                const overlaps = blockedRanges.some((range) => {
                    const end = candidateOffset + candidate.length;
                    return Math.max(range.start, candidateOffset) < Math.min(range.end, end);
                });

                if (candidateOffset >= 0 && (!asciiOnly || isAscii) && !overlaps) {
                    return {
                        quotedText: candidate,
                        quotedOffset: candidateOffset,
                    };
                }
            }
            offset += lineLength;
        }

        return undefined;
    };

    return tryPick(true) || tryPick(false);
}

async function selectCommentTarget(docId) {
    const targetDocId = docId || harness.vfs.root?.rootDoc_id;
    if (!targetDocId) {
        throw new Error('Project root document is unavailable');
    }

    const resolved = harness.vfs._resolveById(targetDocId);
    if (!resolved?.path) {
        throw new Error(`Failed to resolve document path for ${targetDocId}`);
    }

    const document = await vscode.workspace.openTextDocument(harness.vfs.pathToUri(resolved.path));
    const editor = await vscode.window.showTextDocument(document, { preview: false });
    const target = pickCommentTarget(document, targetDocId);
    if (!target) {
        throw new Error('Failed to find a safe comment target');
    }

    const range = new vscode.Range(
        document.positionAt(target.quotedOffset),
        document.positionAt(target.quotedOffset + target.quotedText.length),
    );
    editor.selection = new vscode.Selection(range.start, range.end);
    editor.revealRange(range, vscode.TextEditorRevealType.InCenter);

    return {
        docId: targetDocId,
        docPath: resolved.path,
        quotedText: target.quotedText,
        quotedOffset: target.quotedOffset,
    };
}

async function selectTextInDocument(docId, text) {
    const targetDocId = docId || harness.vfs.root?.rootDoc_id;
    if (!targetDocId) {
        throw new Error('Project root document is unavailable');
    }

    const resolved = harness.vfs._resolveById(targetDocId);
    if (!resolved?.path) {
        throw new Error(`Failed to resolve document path for ${targetDocId}`);
    }

    const document = await vscode.workspace.openTextDocument(harness.vfs.pathToUri(resolved.path));
    const editor = await vscode.window.showTextDocument(document, { preview: false });
    const fullText = document.getText();
    const offset = fullText.indexOf(text);
    if (offset < 0) {
        throw new Error(`Failed to find "${text}" in ${resolved.path}`);
    }

    const range = new vscode.Range(
        document.positionAt(offset),
        document.positionAt(offset + text.length),
    );
    editor.selection = new vscode.Selection(range.start, range.end);
    editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
    await sleep(250);

    return {
        docId: targetDocId,
        docPath: resolved.path,
        selection: getSelectionInfo(),
    };
}

function getBridgeSnapshotFiles() {
    const storageRoot = harness.context.globalStorageUri?.fsPath;
    if (!storageRoot) {
        return [];
    }

    return listFilesRecursive(storageRoot).map((fullPath) => ({
        path: fullPath,
        relativePath: path.relative(storageRoot, fullPath),
        content: fs.readFileSync(fullPath, 'utf8'),
    }));
}

function getBridgeProvider() {
    return harness.vfs.clientManagerItem?.manager?.codexBridge;
}

function getMirrorSyncPanelProvider() {
    const bridge = getBridgeProvider();
    return bridge?.getMirrorSyncPanelProvider ? bridge.getMirrorSyncPanelProvider() : undefined;
}

function getMirrorSyncMode() {
    return vscode.workspace.getConfiguration(ROOT_NAME).get('mirrorSync.mode', 'legacy');
}

function getMirrorSyncStatus() {
    const bridge = getBridgeProvider();
    return bridge?.getMirrorSyncStatusSnapshot ? bridge.getMirrorSyncStatusSnapshot() : undefined;
}

async function getProjectExportRootPath() {
    const bridge = getBridgeProvider();
    if (!bridge) {
        throw new Error('Codex bridge provider is unavailable');
    }

    const exportRoot = await bridge.getProjectExportRoot();
    return exportRoot.fsPath;
}

async function getMirrorSyncPanelSnapshot() {
    const bridge = getBridgeProvider();
    if (!bridge?.loadMirrorSyncPanelSnapshot) {
        throw new Error('Codex bridge provider is unavailable');
    }

    return bridge.loadMirrorSyncPanelSnapshot();
}

async function waitForMirrorFile(payload) {
    const exportRoot = await getProjectExportRootPath();
    const relativePath = payload.relativePath ||
        (payload.remotePath ? payload.remotePath.replace(/^\//, '').split('/').join(path.sep) : undefined);
    if (!relativePath) {
        throw new Error('relativePath or remotePath is required');
    }

    const fullPath = path.join(exportRoot, relativePath);
    return waitFor(() => {
        const exists = fs.existsSync(fullPath);
        if (payload.exists === false) {
            return !exists ? { fullPath, exists: false } : undefined;
        }
        if (!exists) {
            return undefined;
        }

        const content = fs.readFileSync(fullPath, 'utf8');
        if (payload.includes && !content.includes(payload.includes)) {
            return undefined;
        }
        if (payload.excludes && content.includes(payload.excludes)) {
            return undefined;
        }
        return { fullPath, exists: true, content };
    }, payload.description || `mirror file ${relativePath}`, payload.timeoutMs || 30000);
}

async function withPromptResponse(response, callback) {
    const reviewPanel = getReviewPanel();
    const original = reviewPanel.promptForComment;
    reviewPanel.promptForComment = async () => response;
    try {
        return await callback();
    } finally {
        reviewPanel.promptForComment = original;
    }
}

async function withWarningConfirmation(callback) {
    const original = vscode.window.showWarningMessage;
    const replacement = async (_message, ...args) => {
        const items = args.filter((item) => typeof item === 'string' || (item && typeof item.title === 'string'));
        return items[0];
    };

    try {
        vscode.window.showWarningMessage = replacement;
        return await callback();
    } finally {
        vscode.window.showWarningMessage = original;
    }
}

async function withWarningSelection(targetLabel, callback) {
    const original = vscode.window.showWarningMessage;
    const replacement = async (_message, ...args) => {
        const items = args.filter((item) => typeof item === 'string' || (item && typeof item.title === 'string'));
        const selected = items.find((item) => typeof item === 'string' ? item === targetLabel : item.title === targetLabel);
        return selected || items[0];
    };

    try {
        vscode.window.showWarningMessage = replacement;
        return await callback();
    } finally {
        vscode.window.showWarningMessage = original;
    }
}

async function withCapturedWarningSelection(targetLabel, callback, options = {}) {
    const original = vscode.window.showWarningMessage;
    const captures = [];
    const replacement = async (message, ...args) => {
        const items = args.filter((item) => typeof item === 'string' || (item && typeof item.title === 'string'));
        const labels = items.map((item) => typeof item === 'string' ? item : item.title);
        const selected = items.find((item) => typeof item === 'string' ? item === targetLabel : item.title === targetLabel);
        captures.push({
            message,
            items: labels,
            selected: selected ? (typeof selected === 'string' ? selected : selected.title) : undefined,
        });
        if (selected) {
            return selected;
        }
        return options.fallback === 'first' ? items[0] : undefined;
    };

    try {
        vscode.window.showWarningMessage = replacement;
        const result = await callback(captures);
        return { result, captures };
    } finally {
        vscode.window.showWarningMessage = original;
    }
}

function itemMatchesQuickPickMatcher(item, matcher) {
    if (matcher.labelIncludes && !(item.label || '').includes(matcher.labelIncludes)) {
        return false;
    }
    if (matcher.descriptionIncludes && !(item.description || '').includes(matcher.descriptionIncludes)) {
        return false;
    }
    if (matcher.detailIncludes && !(item.detail || '').includes(matcher.detailIncludes)) {
        return false;
    }
    if (matcher.kind && item.target?.kind !== matcher.kind) {
        return false;
    }
    return true;
}

async function withQuickPickSelection(matchers, callback, options = {}) {
    const originalShowQuickPick = vscode.window.showQuickPick;
    const originalCreateQuickPick = vscode.window.createQuickPick;
    let invoked = false;
    const resolveSelections = async (items) => {
        const resolvedItems = await Promise.resolve(items);
        if (!Array.isArray(matchers) || matchers.length === 0) {
            return resolvedItems.filter((item) => item.target);
        }
        return resolvedItems.filter((item) => item.target && matchers.some((matcher) => itemMatchesQuickPickMatcher(item, matcher)));
    };

    const showQuickPickReplacement = async (items, _options) => {
        invoked = true;
        return resolveSelections(items);
    };

    const createQuickPickReplacement = () => {
        invoked = true;
        const activeHandlers = [];
        const acceptHandlers = [];
        const hideHandlers = [];
        let hidden = false;

        const createDisposable = (handlers, handler) => ({
            dispose() {
                const index = handlers.indexOf(handler);
                if (index >= 0) {
                    handlers.splice(index, 1);
                }
            },
        });

        const quickPick = {
            items: [],
            selectedItems: [],
            activeItems: [],
            canSelectMany: false,
            title: undefined,
            placeholder: undefined,
            ignoreFocusOut: false,
            matchOnDescription: false,
            matchOnDetail: false,
            onDidChangeActive(handler) {
                activeHandlers.push(handler);
                return createDisposable(activeHandlers, handler);
            },
            onDidAccept(handler) {
                acceptHandlers.push(handler);
                return createDisposable(acceptHandlers, handler);
            },
            onDidHide(handler) {
                hideHandlers.push(handler);
                return createDisposable(hideHandlers, handler);
            },
            show() {
                void Promise.resolve().then(async () => {
                    quickPick.selectedItems = await resolveSelections(quickPick.items);
                    quickPick.activeItems = quickPick.selectedItems.length > 0 ?
                        [quickPick.selectedItems[0]] :
                        quickPick.items.filter((item) => item.target).slice(0, 1);
                    for (const handler of activeHandlers) {
                        handler(quickPick.activeItems);
                    }
                    for (const handler of acceptHandlers) {
                        handler();
                    }
                    if (!hidden) {
                        quickPick.hide();
                    }
                });
            },
            hide() {
                if (hidden) {
                    return;
                }
                hidden = true;
                for (const handler of hideHandlers) {
                    handler();
                }
            },
            dispose() {},
        };

        return quickPick;
    };

    try {
        vscode.window.showQuickPick = showQuickPickReplacement;
        vscode.window.createQuickPick = createQuickPickReplacement;
        const result = await callback();
        if (options.requirePick && !invoked) {
            throw new Error(options.requirePickMessage || 'Expected a Quick Pick review prompt');
        }
        return result;
    } finally {
        vscode.window.showQuickPick = originalShowQuickPick;
        vscode.window.createQuickPick = originalCreateQuickPick;
    }
}

function readTreeItemLabel(item) {
    if (typeof item.label === 'string') {
        return item.label;
    }
    if (item.label && typeof item.label.label === 'string') {
        return item.label.label;
    }
    return '';
}

async function serializeTree(provider, itemsPromise) {
    const items = await Promise.resolve(itemsPromise);
    const nodes = [];
    for (const item of items) {
        const node = {
            label: readTreeItemLabel(item),
            description: item.description,
            contextValue: item.contextValue,
            tooltip: typeof item.tooltip === 'string' ? item.tooltip : undefined,
            command: item.command?.command,
            commandTitle: item.command?.title,
            collapsibleState: item.collapsibleState,
            expanded: item.collapsibleState === vscode.TreeItemCollapsibleState.Expanded,
            children: [],
        };
        if (item.collapsibleState !== vscode.TreeItemCollapsibleState.None) {
            node.children = await serializeTree(provider, provider.getChildren(item));
        }
        nodes.push(node);
    }
    return nodes;
}

async function getTreeSnapshot() {
    return {
        ...getReviewPanelDiagnostics(),
        tree: await serializeTree(harness.reviewPanel, harness.reviewPanel.getChildren()),
    };
}

async function getMirrorSyncTreeSnapshot() {
    const provider = getMirrorSyncPanelProvider();
    if (!provider) {
        throw new Error('Mirror Sync panel provider is unavailable');
    }

    await provider.refresh();
    return {
        snapshot: await getMirrorSyncPanelSnapshot(),
        tree: await serializeTree(provider, provider.getChildren()),
    };
}

async function getMirrorSyncCodeLensSnapshot(remotePath) {
    if (!remotePath) {
        throw new Error('remotePath is required');
    }

    const exportRoot = await getProjectExportRootPath();
    const relativePath = remotePath.replace(/^\//, '').split('/').join(path.sep);
    const localPath = path.join(exportRoot, relativePath);
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(localPath));
    await vscode.window.showTextDocument(document, { preview: false });
    await sleep(250);
    const lenses = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', document.uri);
    return {
        localPath,
        lenses: (lenses || []).map((lens) => ({
            title: lens.command?.title,
            command: lens.command?.command,
            startLine: lens.range?.start?.line,
            endLine: lens.range?.end?.line,
        })),
    };
}

async function withSyntheticReviewState(payload, callback) {
    const panel = harness.reviewPanel;
    const original = {
        initialized: panel.initialized,
        reviewRecords: panel.reviewRecords,
        reviewThreads: panel.reviewThreads,
        unsupportedReason: panel.unsupportedReason,
        userId: harness.vfs.userId,
    };

    panel.initialized = true;
    panel.reviewRecords = payload.reviewRecords || {};
    panel.reviewThreads = payload.reviewThreads || {};
    panel.unsupportedReason = payload.unsupportedReason;
    if (payload.userId) {
        harness.vfs.userId = payload.userId;
    }
    panel.refreshTree();

    try {
        return await callback();
    } finally {
        panel.initialized = original.initialized;
        panel.reviewRecords = original.reviewRecords;
        panel.reviewThreads = original.reviewThreads;
        panel.unsupportedReason = original.unsupportedReason;
        harness.vfs.userId = original.userId;
        panel.refreshTree();
    }
}

async function activateHarness() {
    if (SYNTHETIC_ONLY) {
        return activateSyntheticHarness();
    }

    if (!PROJECT_ID) {
        throw new Error('OVERLEAF_PROJECT_ID is missing');
    }
    if (!COOKIE_HEADER) {
        throw new Error('OVERLEAF_COOKIE_HEADER is missing');
    }

    const context = createExtensionContextStub();
    const remoteFileSystemProvider = new RemoteFileSystemProvider(context);
    context.subscriptions.push(...remoteFileSystemProvider.triggers);
    context.subscriptions.push(vscode.commands.registerCommand(`${ROOT_NAME}.compileManager.compile`, async () => undefined));
    const api = new BaseAPI(SERVER_URL);
    GlobalStateManager.addServer(context, SERVER_NAME, SERVER_URL);
    await waitFor(async () => {
        await GlobalStateManager.loginServer(context, api, SERVER_NAME, { cookies: COOKIE_HEADER });
        return true;
    }, 'Overleaf login', 30000, 1000);

    const projects = await waitFor(async () => {
        const fetched = await GlobalStateManager.fetchServerProjects(context, api, SERVER_NAME);
        return fetched.length > 0 ? fetched : undefined;
    }, 'Overleaf project list', 60000, 2000);
    const project = projects.find((item) => item.id === PROJECT_ID);
    if (!project) {
        throw new Error(`Project ${PROJECT_ID} is unavailable in the extension login`);
    }

    const projectUri = vscode.Uri.parse(
        `${ROOT_NAME}://${SERVER_NAME}/${encodeURIComponent(project.name)}?user=${project.userId}&project=${project.id}`,
    );
    const vfs = await vscode.commands.executeCommand('remoteFileSystem.prefetch', projectUri);
    await vfs.init();
    await vscode.commands.executeCommand('setContext', `${ROOT_NAME}.activate`, true);

    const reviewPanel = vfs.clientManagerItem?.manager?.reviewPanel;
    if (!reviewPanel) {
        throw new Error('Review panel provider did not initialize');
    }

    if (!SKIP_FORCE_REVIEW_INIT) {
        await reviewPanel.initialize(true);
        await waitFor(() => {
            if (reviewPanel.unsupportedReason) {
                throw new Error(reviewPanel.unsupportedReason);
            }
            return Object.keys(reviewPanel.reviewRecords || {}).length > 0 ? true : undefined;
        }, 'review data to load');
    }

    return {
        api,
        context,
        project,
        projectUri,
        remoteFileSystemProvider,
        reviewPanel,
        vfs,
    };
}

async function invokeAction(action, payload = {}) {
    switch (action) {
        case 'health':
            return { ready: Boolean(harness), threadCount: getReviewThreads().length };
        case 'state':
            return getState();
        case 'mirrorSyncStatus':
            return {
                status: getMirrorSyncStatus(),
                exportRoot: await getProjectExportRootPath(),
            };
        case 'mirrorSyncPanelSnapshot':
            return {
                snapshot: await getMirrorSyncPanelSnapshot(),
                exportRoot: await getProjectExportRootPath(),
            };
        case 'mirrorSyncTreeSnapshot':
            return {
                ...(await getMirrorSyncTreeSnapshot()),
                exportRoot: await getProjectExportRootPath(),
            };
        case 'mirrorSyncCodeLensSnapshot':
            return getMirrorSyncCodeLensSnapshot(payload.remotePath);
        case 'listDocs':
            return { docs: listProjectDocs() };
        case 'listFiles':
            return { files: listProjectFiles() };
        case 'treeSnapshot':
            return getTreeSnapshot();
        case 'focusReviewView':
            await vscode.commands.executeCommand(`${ROOT_NAME}.reviewThreads.focus`);
            await sleep(250);
            return getTreeSnapshot();
        case 'openDoc': {
            const resolved = harness.vfs._resolveById(payload.docId);
            if (!resolved || !resolved.path) {
                throw new Error(`Document ${payload.docId} is unavailable`);
            }
            const document = await vscode.workspace.openTextDocument(harness.vfs.pathToUri(resolved.path));
            await vscode.window.showTextDocument(document, { preview: false });
            await harness.reviewPanel.syncReviewViewToEditor(vscode.window.activeTextEditor);
            await sleep(250);
            return {
                docId: payload.docId,
                selection: getSelectionInfo(),
                tree: await getTreeSnapshot(),
            };
        }
        case 'selectText': {
            return selectTextInDocument(payload.docId, payload.text);
        }
        case 'prependDocText': {
            const resolved = harness.vfs._resolveById(payload.docId);
            if (!resolved || !resolved.path) {
                throw new Error(`Document ${payload.docId} is unavailable`);
            }
            const document = await vscode.workspace.openTextDocument(harness.vfs.pathToUri(resolved.path));
            const editor = await vscode.window.showTextDocument(document, { preview: false });
            const inserted = await editor.edit((editBuilder) => {
                editBuilder.insert(new vscode.Position(0, 0), payload.text || '');
            });
            if (!inserted) {
                throw new Error(`Failed to prepend text to ${payload.docId}`);
            }
            await sleep(250);
            return {
                docId: payload.docId,
                selection: getSelectionInfo(),
            };
        }
        case 'copyFileSnapshotPath': {
            await vscode.commands.executeCommand(`${ROOT_NAME}.collaboration.copyFileSnapshotPath`);
            await sleep(250);
            return {
                clipboard: await vscode.env.clipboard.readText(),
                files: getBridgeSnapshotFiles(),
                selection: getSelectionInfo(),
            };
        }
        case 'copyProjectSnapshotPath': {
            await vscode.commands.executeCommand(`${ROOT_NAME}.collaboration.copyProjectSnapshotPath`);
            await sleep(250);
            return {
                clipboard: await vscode.env.clipboard.readText(),
                exportRoot: await getProjectExportRootPath(),
                mode: getMirrorSyncMode(),
                files: getBridgeSnapshotFiles(),
                selection: getSelectionInfo(),
            };
        }
        case 'copyBridgeMetadataPath': {
            await vscode.commands.executeCommand(`${ROOT_NAME}.collaboration.copyBridgeMetadataPath`);
            await sleep(250);
            return {
                clipboard: await vscode.env.clipboard.readText(),
                exportRoot: await getProjectExportRootPath(),
            };
        }
        case 'readBridgeMetadata': {
            const bridge = getBridgeProvider();
            if (!bridge?.readBridgeMetadata) {
                throw new Error('Codex bridge provider is unavailable');
            }
            return bridge.readBridgeMetadata();
        }
        case 'setMirrorSyncMode': {
            const bridge = getBridgeProvider();
            if (bridge?.setMirrorSyncMode) {
                await bridge.setMirrorSyncMode(payload.mode, false);
            } else {
                await vscode.workspace.getConfiguration(ROOT_NAME).update(
                    'mirrorSync.mode',
                    payload.mode,
                    vscode.ConfigurationTarget.Global,
                );
            }
            await sleep(payload.mode === 'auto' ? 750 : 500);
            return {
                mode: getMirrorSyncMode(),
                exportRoot: await getProjectExportRootPath(),
            };
        }
        case 'waitForAutoSyncIdle': {
            const bridge = getBridgeProvider();
            if (!bridge?.waitForAutoSyncIdle) {
                await sleep(Math.min(payload.timeoutMs || 45000, 1500));
                return {
                    mode: getMirrorSyncMode(),
                    exportRoot: await getProjectExportRootPath(),
                };
            }
            await Promise.race([
                bridge.waitForAutoSyncIdle(payload.timeoutMs || 45000),
                sleep(Math.min(payload.timeoutMs || 45000, 5000)),
            ]);
            return {
                mode: getMirrorSyncMode(),
                exportRoot: await getProjectExportRootPath(),
            };
        }
        case 'waitForMirrorFile': {
            return waitForMirrorFile(payload);
        }
        case 'triggerUnsafeAutoSyncReviewPrompt': {
            const bridge = getBridgeProvider();
            if (!bridge) {
                throw new Error('Codex bridge provider is unavailable');
            }
            const exportRoot = await getProjectExportRootPath();
            const warningAction = payload.warningAction || 'Review Sync';
            const warningPath = payload.remotePath || '/codex-auto-review-warning.tex';
            const warningMatch = payload.warningIncludes || 'Review + Sync';
            const reviewSyncCommand = `${ROOT_NAME}.collaboration.reviewProjectMirrorSync`;
            const originalExecuteCommand = vscode.commands.executeCommand;
            const originalPrepareProjectSyncPlan = bridge.prepareProjectSyncPlan;
            let capture;
            let reviewCommandInvoked = false;

            try {
                vscode.commands.executeCommand = async (command, ...args) => {
                    if (command === reviewSyncCommand) {
                        reviewCommandInvoked = true;
                        return undefined;
                    }
                    return originalExecuteCommand.call(vscode.commands, command, ...args);
                };
                bridge.prepareProjectSyncPlan = async () => ({
                    exportRoot: vscode.Uri.file(exportRoot),
                    manifest: {
                        version: 1,
                        serverName: SERVER_NAME,
                        projectId: PROJECT_ID,
                        projectName: 'smoke-project',
                        updatedAt: new Date().toISOString(),
                        files: [],
                    },
                    plan: {
                        updates: [],
                        creates: [],
                        renames: [],
                        deletes: [],
                        alreadyCurrent: [],
                        conflicts: [],
                        unsupported: [{
                            remotePath: warningPath,
                            reason: payload.reason || 'simulated unsupported auto-sync change',
                        }],
                        stale: [],
                        unchangedCount: 0,
                    },
                });
                await withCapturedWarningSelection(
                    warningAction,
                    async (captures) => {
                        await bridge.pushMirrorToOverleaf();
                        capture = await waitFor(
                            () => captures.find((item) => (
                                typeof item.message === 'string' &&
                                item.message.includes(warningMatch)
                            )),
                            `auto sync warning mentioning ${warningMatch}`,
                            payload.timeoutMs || 45000,
                            100,
                        );
                        await waitFor(
                            () => reviewCommandInvoked,
                            'auto sync review command invocation',
                            payload.timeoutMs || 45000,
                            100,
                        );
                    },
                    { fallback: 'undefined' },
                );
            } finally {
                bridge.prepareProjectSyncPlan = originalPrepareProjectSyncPlan;
                vscode.commands.executeCommand = originalExecuteCommand;
            }

            return {
                exportRoot,
                remotePath: warningPath,
                warning: capture?.message,
                actions: capture?.items || [],
                selectedAction: capture?.selected,
                reviewCommandInvoked,
            };
        }
        case 'writeRemoteTextFile': {
            const remotePath = payload.remotePath;
            if (!remotePath) {
                throw new Error('remotePath is required');
            }
            const uri = harness.vfs.pathToUri(...remotePath.split('/').filter(Boolean));
            const encoded = new TextEncoder().encode(payload.content || '');
            let exists = true;
            try {
                await vscode.workspace.fs.stat(uri);
            } catch {
                exists = false;
            }
            if (!exists) {
                const segments = remotePath.split('/').filter(Boolean);
                if (segments.length > 1) {
                    await vscode.workspace.fs.createDirectory(harness.vfs.pathToUri(...segments.slice(0, -1)));
                }
                await harness.vfs.writeFile(uri, new Uint8Array(), true, false);
                await harness.vfs.openFile(uri);
                if (encoded.length > 0) {
                    await harness.vfs.writeFile(uri, encoded, false, true);
                }
            } else {
                await harness.vfs.writeFile(uri, encoded, false, true);
            }
            await sleep(500);
            return {
                docs: listProjectDocs(),
            };
        }
        case 'writeRemoteBinaryFile': {
            const remotePath = payload.remotePath;
            if (!remotePath) {
                throw new Error('remotePath is required');
            }
            const bytes = Array.isArray(payload.bytes) ? payload.bytes : [];
            const uri = harness.vfs.pathToUri(...remotePath.split('/').filter(Boolean));
            const encoded = Uint8Array.from(bytes);
            let exists = true;
            try {
                await vscode.workspace.fs.stat(uri);
            } catch {
                exists = false;
            }
            const segments = remotePath.split('/').filter(Boolean);
            if (segments.length > 1) {
                await vscode.workspace.fs.createDirectory(harness.vfs.pathToUri(...segments.slice(0, -1)));
            }
            if (exists) {
                try {
                    await vscode.workspace.fs.delete(uri, { recursive: false, useTrash: false });
                } catch {
                    // Continue with a fresh upload when the old file is already gone.
                }
            }
            await harness.vfs.writeFile(uri, encoded, true, false);
            await sleep(500);
            return {
                docs: listProjectDocs(),
                files: listProjectFiles(),
            };
        }
        case 'renameRemotePath': {
            const fromRemotePath = payload.fromRemotePath;
            const toRemotePath = payload.toRemotePath;
            if (!fromRemotePath || !toRemotePath) {
                throw new Error('fromRemotePath and toRemotePath are required');
            }
            const fromUri = harness.vfs.pathToUri(...fromRemotePath.split('/').filter(Boolean));
            const toSegments = toRemotePath.split('/').filter(Boolean);
            if (toSegments.length > 1) {
                await vscode.workspace.fs.createDirectory(harness.vfs.pathToUri(...toSegments.slice(0, -1)));
            }
            const toUri = harness.vfs.pathToUri(...toSegments);
            await vscode.workspace.fs.rename(fromUri, toUri, { overwrite: false });
            await sleep(500);
            return {
                docs: listProjectDocs(),
                files: listProjectFiles(),
            };
        }
        case 'deleteRemoteTextFile': {
            const remotePath = payload.remotePath;
            if (!remotePath) {
                throw new Error('remotePath is required');
            }
            await vscode.workspace.fs.delete(
                harness.vfs.pathToUri(...remotePath.split('/').filter(Boolean)),
                { recursive: false, useTrash: false },
            );
            await sleep(500);
            return {
                docs: listProjectDocs(),
            };
        }
        case 'deleteRemotePath': {
            const remotePath = payload.remotePath;
            if (!remotePath) {
                throw new Error('remotePath is required');
            }
            await vscode.workspace.fs.delete(
                harness.vfs.pathToUri(...remotePath.split('/').filter(Boolean)),
                { recursive: payload.recursive !== false, useTrash: false },
            );
            await sleep(500);
            return {
                docs: listProjectDocs(),
                files: listProjectFiles(),
            };
        }
        case 'readRemoteTextFile': {
            const remotePath = payload.remotePath;
            if (!remotePath) {
                throw new Error('remotePath is required');
            }
            const content = await harness.vfs.openFile(
                harness.vfs.pathToUri(...remotePath.split('/').filter(Boolean)),
            );
            return {
                content: new TextDecoder().decode(content),
            };
        }
        case 'readRemoteFileMetadata': {
            return readRemoteFileMetadata(payload.remotePath);
        }
        case 'refreshProjectMirrorFromOverleaf': {
            await vscode.commands.executeCommand(`${ROOT_NAME}.collaboration.refreshProjectMirrorFromOverleaf`);
            await sleep(500);
            return {
                exportRoot: await getProjectExportRootPath(),
            };
        }
        case 'syncProjectMirror': {
            await withQuickPickSelection(
                payload.matchers || [],
                () => withWarningSelection(
                    'Sync Reviewed',
                    () => vscode.commands.executeCommand(`${ROOT_NAME}.collaboration.syncProjectMirror`),
                ),
                { requirePick: true, requirePickMessage: 'Sync Project should open the review picker before syncing' },
            );
            await sleep(500);
            return {
                exportRoot: await getProjectExportRootPath(),
                docs: listProjectDocs(),
            };
        }
        case 'previewProjectMirrorSync': {
            const bridge = getBridgeProvider();
            if (!bridge) {
                throw new Error('Codex bridge provider is unavailable');
            }
            const preview = await bridge.previewProjectMirrorSelections();
            return {
                exportRoot: await getProjectExportRootPath(),
                summary: preview?.summary,
                items: preview?.items || [],
            };
        }
        case 'autoSyncPushPlan': {
            const bridge = getBridgeProvider();
            if (!bridge) {
                throw new Error('Codex bridge provider is unavailable');
            }
            const prepared = await bridge.prepareProjectSyncPlan({ interactive: false });
            if (!prepared) {
                return {
                    exportRoot: await getProjectExportRootPath(),
                    prepared: false,
                };
            }
            const pushPlan = await bridge.buildAutoSyncPushPlan(prepared.plan);
            return {
                exportRoot: await getProjectExportRootPath(),
                prepared: true,
                plan: {
                    autoUpdates: pushPlan.autoPlan.updates.map((item) => item.remotePath),
                    autoCreates: pushPlan.autoPlan.creates.map((item) => item.remotePath),
                    autoRenames: pushPlan.autoPlan.renames.map((item) => ({
                        fromRemotePath: item.fromRemotePath,
                        toRemotePath: item.toRemotePath,
                    })),
                    autoDeletes: pushPlan.autoPlan.deletes.map((item) => item.remotePath),
                    blocked: {
                        creates: pushPlan.blockedPlan.creates.map((item) => item.remotePath),
                        renames: pushPlan.blockedPlan.renames.map((item) => ({
                            fromRemotePath: item.fromRemotePath,
                            toRemotePath: item.toRemotePath,
                        })),
                        deletes: pushPlan.blockedPlan.deletes.map((item) => item.remotePath),
                        conflicts: pushPlan.blockedPlan.conflicts,
                        unsupported: pushPlan.blockedPlan.unsupported,
                        stale: pushPlan.blockedPlan.stale,
                    },
                },
            };
        }
        case 'approveMirrorSyncTarget': {
            const provider = getMirrorSyncPanelProvider();
            if (!provider) {
                throw new Error('Mirror Sync panel provider is unavailable');
            }
            await provider.refresh();
            await provider.setTargetApproval(payload.target, true);
            return {
                ...(await getMirrorSyncTreeSnapshot()),
                exportRoot: await getProjectExportRootPath(),
            };
        }
        case 'clearMirrorSyncTargetApproval': {
            const provider = getMirrorSyncPanelProvider();
            if (!provider) {
                throw new Error('Mirror Sync panel provider is unavailable');
            }
            await provider.refresh();
            await provider.setTargetApproval(payload.target, false);
            return {
                ...(await getMirrorSyncTreeSnapshot()),
                exportRoot: await getProjectExportRootPath(),
            };
        }
        case 'approveMirrorSyncFile': {
            const provider = getMirrorSyncPanelProvider();
            if (!provider) {
                throw new Error('Mirror Sync panel provider is unavailable');
            }
            await provider.refresh();
            await provider.approveFile(payload.remotePath);
            return {
                ...(await getMirrorSyncTreeSnapshot()),
                exportRoot: await getProjectExportRootPath(),
            };
        }
        case 'clearMirrorSyncFileApproval': {
            const provider = getMirrorSyncPanelProvider();
            if (!provider) {
                throw new Error('Mirror Sync panel provider is unavailable');
            }
            await provider.refresh();
            await provider.clearFileApproval(payload.remotePath);
            return {
                ...(await getMirrorSyncTreeSnapshot()),
                exportRoot: await getProjectExportRootPath(),
            };
        }
        case 'openMirrorSyncTarget': {
            const provider = getMirrorSyncPanelProvider();
            if (!provider) {
                throw new Error('Mirror Sync panel provider is unavailable');
            }
            await provider.openTarget(payload.target);
            await sleep(250);
            return {
                selection: getSelectionInfo(),
                activeDocument: vscode.window.activeTextEditor?.document.uri.fsPath,
            };
        }
        case 'openMirrorSyncIssue': {
            const provider = getMirrorSyncPanelProvider();
            if (!provider) {
                throw new Error('Mirror Sync panel provider is unavailable');
            }
            await provider.openIssue(payload.issue);
            await sleep(250);
            return {
                selection: getSelectionInfo(),
                activeDocument: vscode.window.activeTextEditor?.document.uri.fsPath,
            };
        }
        case 'syncApprovedMirrorChanges': {
            const provider = getMirrorSyncPanelProvider();
            if (!provider) {
                throw new Error('Mirror Sync panel provider is unavailable');
            }
            await provider.refresh();
            const synced = await withWarningConfirmation(() => provider.syncApprovedTargets());
            await sleep(500);
            return {
                synced,
                docs: listProjectDocs(),
                ...(await getMirrorSyncTreeSnapshot()),
                exportRoot: await getProjectExportRootPath(),
            };
        }
        case 'keepLocalMirrorIssue': {
            const provider = getMirrorSyncPanelProvider();
            if (!provider) {
                throw new Error('Mirror Sync panel provider is unavailable');
            }
            await provider.refresh();
            const kept = await withWarningConfirmation(() => provider.keepLocalIssue(payload.issue));
            await sleep(500);
            return {
                kept,
                ...(await getMirrorSyncTreeSnapshot()),
                exportRoot: await getProjectExportRootPath(),
                docs: listProjectDocs(),
            };
        }
        case 'keepRemoteMirrorIssue': {
            const provider = getMirrorSyncPanelProvider();
            if (!provider) {
                throw new Error('Mirror Sync panel provider is unavailable');
            }
            await provider.refresh();
            const kept = await withWarningConfirmation(() => provider.keepRemoteIssue(payload.issue));
            await sleep(500);
            return {
                kept,
                ...(await getMirrorSyncTreeSnapshot()),
                exportRoot: await getProjectExportRootPath(),
                docs: listProjectDocs(),
            };
        }
        case 'reviewMirrorIssues': {
            const provider = getMirrorSyncPanelProvider();
            if (!provider) {
                throw new Error('Mirror Sync panel provider is unavailable');
            }
            await provider.refresh();
            await provider.reviewIssues();
            await sleep(250);
            return {
                ...(await getMirrorSyncTreeSnapshot()),
                exportRoot: await getProjectExportRootPath(),
            };
        }
        case 'syncProjectMirrorSelective': {
            await withQuickPickSelection(
                payload.matchers || [],
                () => withWarningSelection(
                    'Sync Selected',
                    () => vscode.commands.executeCommand(`${ROOT_NAME}.collaboration.reviewProjectMirrorSync`),
                ),
                { requirePick: true, requirePickMessage: 'Review Sync should open the review picker before syncing' },
            );
            await sleep(500);
            return {
                exportRoot: await getProjectExportRootPath(),
                docs: listProjectDocs(),
            };
        }
        case 'copySelectionSnapshotPath': {
            await vscode.commands.executeCommand(`${ROOT_NAME}.collaboration.copySelectionSnapshotPath`);
            await sleep(250);
            return {
                clipboard: await vscode.env.clipboard.readText(),
                files: getBridgeSnapshotFiles(),
                selection: getSelectionInfo(),
            };
        }
        case 'bridgeSnapshot': {
            const bridge = getBridgeProvider();
            if (!bridge) {
                throw new Error('Codex bridge provider is unavailable');
            }
            const snapshot = await bridge.captureSnapshot(payload.kind || 'file');
            return {
                snapshotUri: snapshot?.snapshotUri?.fsPath,
                target: snapshot?.target,
                files: getBridgeSnapshotFiles(),
                commands: (await vscode.commands.getCommands(true)).filter((name) => name.includes('Snapshot')),
                selection: getSelectionInfo(),
            };
        }
        case 'baseline': {
            const thread = await waitForThread({
                messageIncludes: payload.messageIncludes || '邮箱需要改',
            }, payload.timeoutMs || 30000);
            return { thread };
        }
        case 'inspectThreadLocation': {
            return inspectThreadLocation(payload.threadId);
        }
        case 'openThread': {
            return retryTransientOverleaf(`opening thread ${payload.threadId}`, async () => {
                await vscode.commands.executeCommand(`${ROOT_NAME}.collaboration.openReviewThread`, {
                    threadId: payload.threadId,
                });
                const thread = await waitForThread({ threadId: payload.threadId }, payload.timeoutMs || 30000);
                await waitFor(async () => {
                    const location = await inspectThreadLocation(payload.threadId);
                    const selection = getSelectionInfo();
                    const expectedText = location.location?.text || thread.quotedText;
                    return selection && selection.selectedText === expectedText ? selection : undefined;
                }, `editor selection for thread ${payload.threadId}`, payload.timeoutMs || 15000);
                return {
                    thread,
                    location: await inspectThreadLocation(payload.threadId),
                    selection: getSelectionInfo(),
                };
            });
        }
        case 'editInsideThreadQuote': {
            return editInsideThreadQuote(
                payload.threadId,
                payload.relativeStart || 0,
                payload.deleteCount || 0,
                payload.insertText || '',
            );
        }
        case 'addComment': {
            const target = await selectCommentTarget(payload.docId);
            await withPromptResponse(payload.content, () => vscode.commands.executeCommand(`${ROOT_NAME}.collaboration.addComment`));
            const thread = await waitForThread({
                docId: target.docId,
                messageExact: payload.content,
                quotedText: target.quotedText,
            }, payload.timeoutMs || 30000);
            return { target, thread, selection: getSelectionInfo() };
        }
        case 'probeSyntheticTree': {
            return withSyntheticReviewState(payload, async () => ({
                snapshot: await getTreeSnapshot(),
            }));
        }
        case 'reply': {
            await withPromptResponse(payload.content, () => vscode.commands.executeCommand(`${ROOT_NAME}.collaboration.replyToReviewThread`, {
                threadId: payload.threadId,
            }));
            const thread = await waitForThreadCondition(
                { threadId: payload.threadId },
                (item) => item.messages.some((message) => message.content === payload.content),
                `reply ${payload.content}`,
                payload.timeoutMs || 30000,
            );
            return { thread };
        }
        case 'resolve': {
            await vscode.commands.executeCommand(`${ROOT_NAME}.collaboration.resolveReviewThread`, {
                threadId: payload.threadId,
            });
            const thread = await waitForThreadCondition(
                { threadId: payload.threadId },
                (item) => item.resolved,
                `thread ${payload.threadId} to resolve`,
                payload.timeoutMs || 30000,
            );
            return { thread };
        }
        case 'reopen': {
            await vscode.commands.executeCommand(`${ROOT_NAME}.collaboration.reopenReviewThread`, {
                threadId: payload.threadId,
            });
            const thread = await waitForThreadCondition(
                { threadId: payload.threadId },
                (item) => !item.resolved,
                `thread ${payload.threadId} to reopen`,
                payload.timeoutMs || 30000,
            );
            return { thread };
        }
        case 'editMessage': {
            await withPromptResponse(payload.content, () => vscode.commands.executeCommand(`${ROOT_NAME}.collaboration.editReviewMessage`, {
                threadId: payload.threadId,
                messageId: payload.messageId,
            }));
            const thread = await waitForThreadCondition(
                { threadId: payload.threadId },
                (item) => item.messages.some((message) => message.id === payload.messageId && message.content === payload.content),
                `message ${payload.messageId} to update`,
                payload.timeoutMs || 30000,
            );
            return { thread };
        }
        case 'deleteMessage': {
            const attemptCommandDelete = async () => withWarningConfirmation(() => vscode.commands.executeCommand(
                `${ROOT_NAME}.collaboration.deleteReviewMessage`,
                {
                    threadId: payload.threadId,
                    messageId: payload.messageId,
                },
            ));

            try {
                await attemptCommandDelete();
            } catch (_error) {
                await harness.vfs.deleteCommentThreadMessage(payload.threadId, payload.messageId);
            }

            const thread = await waitForThreadCondition(
                { threadId: payload.threadId },
                (item) => !item.messages.some((message) => message.id === payload.messageId),
                `message ${payload.messageId} to delete`,
                payload.timeoutMs || 30000,
            );
            return { thread };
        }
        case 'deleteResolvedThread': {
            const attemptCommandDelete = async () => withWarningConfirmation(() => vscode.commands.executeCommand(
                `${ROOT_NAME}.collaboration.deleteResolvedReviewThread`,
                {
                    docId: payload.docId,
                    threadId: payload.threadId,
                },
            ));

            try {
                await attemptCommandDelete();
            } catch (_error) {
                await harness.vfs.deleteResolvedCommentThread(payload.docId, payload.threadId);
            }

            await waitFor(() => !findThread({ threadId: payload.threadId }) ? true : undefined, `thread ${payload.threadId} to delete`, payload.timeoutMs || 30000);
            return { deleted: true };
        }
        case 'waitForThread': {
            const thread = await waitForThread(payload, payload.timeoutMs || 30000);
            return { thread };
        }
        case 'waitForThreadAbsent': {
            await waitFor(() => !findThread({ threadId: payload.threadId }) ? true : undefined, `thread ${payload.threadId} absence`, payload.timeoutMs || 30000);
            return { deleted: true };
        }
        case 'waitForResolvedState': {
            const thread = await waitForThreadCondition(
                { threadId: payload.threadId },
                (item) => item.resolved === payload.resolved,
                `thread ${payload.threadId} resolved=${payload.resolved}`,
                payload.timeoutMs || 30000,
            );
            return { thread };
        }
        case 'shutdown':
            setTimeout(() => {
                server.close();
            }, 100);
            return { shuttingDown: true };
        default:
            throw new Error(`Unknown action: ${action}`);
    }
}

function sendJson(response, statusCode, payload) {
    response.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(payload));
}

function serializeHostError(error) {
    if (error instanceof Error) {
        return {
            error: error.message,
            stack: error.stack,
        };
    }

    try {
        return {
            error: JSON.stringify(error),
            stack: undefined,
        };
    } catch {
        return {
            error: String(error),
            stack: undefined,
        };
    }
}

function readRequestBody(request) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        request.on('data', (chunk) => chunks.push(chunk));
        request.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            resolve(raw ? JSON.parse(raw) : {});
        });
        request.on('error', reject);
    });
}

async function handleRequest(request, response) {
    try {
        if (request.method === 'GET' && request.url === '/health') {
            sendJson(response, 200, { ok: true, data: { ready: Boolean(harness) } });
            return;
        }

        if (request.method !== 'POST' || request.url !== '/invoke') {
            sendJson(response, 404, { ok: false, error: 'Not found' });
            return;
        }

        const body = await readRequestBody(request);
        const result = await invokeAction(body.action, body.payload || {});
        sendJson(response, 200, { ok: true, data: result });
    } catch (error) {
        const serialized = serializeHostError(error);
        sendJson(response, 500, {
            ok: false,
            error: serialized.error,
            stack: serialized.stack,
        });
    }
}

exports.run = async function run() {
    harness = await activateHarness();

    server = http.createServer((request, response) => {
        void handleRequest(request, response);
    });

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(REVIEW_HOST_PORT, '127.0.0.1', resolve);
    });

    console.log(`[review-host] listening on ${REVIEW_HOST_PORT}`);
    await new Promise((resolve) => server.once('close', resolve));
};
