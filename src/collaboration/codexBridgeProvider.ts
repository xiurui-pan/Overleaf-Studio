import * as path from 'path';
import * as vscode from 'vscode';
import { ROOT_NAME } from '../consts';
import { parseUri, VirtualFileSystem } from '../core/remoteFileSystemProvider';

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

export class CodexBridgeProvider {
    private readonly textExtensions = new Set([
        '.bbx', '.bib', '.bst', '.cbx', '.cfg', '.cls', '.ctx', '.csv', '.def',
        '.json', '.ltx', '.lua', '.md', '.markdown', '.pgf', '.py', '.sh', '.sty',
        '.svg', '.tex', '.tikz', '.toml', '.tsv', '.txt', '.xml', '.yaml', '.yml',
    ]);

    constructor(
        private readonly vfs: VirtualFileSystem,
        private readonly context: vscode.ExtensionContext,
    ) {}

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
        const root = await this.getBridgeProjectRoot();
        return vscode.Uri.joinPath(root, 'project-export');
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

    private isJoinLeaveEpochMismatch(error: unknown) {
        const message = error instanceof Error ? error.message : String(error || '');
        return message.includes('joinLeaveEpoch mismatch');
    }

    private async readRemoteFile(remotePath: string) {
        const uri = this.vfs.pathToUri(remotePath);
        try {
            return await this.vfs.openFile(uri);
        } catch (error) {
            if (!this.isJoinLeaveEpochMismatch(error)) {
                throw error;
            }

            // Overleaf can reject a burst of fresh joinDoc calls while the project socket settles.
            await new Promise((resolve) => setTimeout(resolve, 200));
            return this.vfs.openFile(uri);
        }
    }

    private async readProjectFiles() {
        await this.vfs.init();
        const entries = this.vfs.walk((entity) => entity._type === 'doc' || entity._type === 'file')
            .sort((left, right) => left.path.localeCompare(right.path));
        const files: {remotePath: string, content: Uint8Array}[] = [];

        for (const entry of entries) {
            const remotePath = entry.path;
            const content = await this.readRemoteFile(remotePath);
            files.push({remotePath, content});
        }

        return files;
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
        try {
            await vscode.workspace.fs.delete(exportRoot, {recursive: true, useTrash: false});
        } catch {
            // Ignore the first export when the folder does not exist yet.
        }
        await vscode.workspace.fs.createDirectory(exportRoot);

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

        return {
            rootUri: exportRoot,
            fileCount: fileEntries.length,
        };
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
            const exported = await this.exportProjectFiles();
            await vscode.env.clipboard.writeText(exported.rootUri.fsPath);
            vscode.window.showInformationMessage(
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

    get triggers() {
        return [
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
            vscode.commands.registerCommand(`${ROOT_NAME}.collaboration.copySelectionSnapshotPath`, async () => {
                await this.copySnapshotPath('selection');
            }),
        ];
    }
}
