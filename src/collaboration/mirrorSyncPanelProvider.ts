import * as vscode from 'vscode';
import { ROOT_NAME } from '../consts';

export type MirrorSyncMode = 'legacy' | 'auto';
export type MirrorSyncState = 'legacy' | 'initializing' | 'syncing' | 'ready' | 'review' | 'error';

export type MirrorSyncStatusSnapshot = {
    mode: MirrorSyncMode,
    state: MirrorSyncState,
    detail?: string,
    hasProjectMirror: boolean,
    pendingReviewCount: number,
    text: string,
    tooltip: string,
};

export type MirrorSyncPanelTarget = {
    kind: 'update' | 'create' | 'rename' | 'delete',
    remotePath: string,
    blockId?: string,
    previousRemotePath?: string,
};

export type MirrorSyncPanelTargetSnapshot = {
    target: MirrorSyncPanelTarget,
    label: string,
    description?: string,
    detail?: string,
    preview: string,
};

export type MirrorSyncPanelFileSnapshot = {
    remotePath: string,
    label: string,
    targets: MirrorSyncPanelTargetSnapshot[],
};

export type MirrorSyncIssueSnapshot = {
    kind: 'conflict' | 'unsupported' | 'stale',
    remotePath: string,
    reason: string,
};

export type MirrorSyncIssueGroupSnapshot = {
    id: 'conflicts' | 'unsupported' | 'stale',
    label: string,
    items: MirrorSyncIssueSnapshot[],
};

export type MirrorSyncActivityEntry = {
    id: number,
    timestamp: string,
    level: 'info' | 'warn' | 'error',
    message: string,
};

export type MirrorSyncPanelSnapshot = {
    status: MirrorSyncStatusSnapshot,
    summary?: string,
    exportRoot?: string,
    bridgeManifestPath?: string,
    totalChanges: number,
    files: MirrorSyncPanelFileSnapshot[],
    issueGroups: MirrorSyncIssueGroupSnapshot[],
    activity: MirrorSyncActivityEntry[],
    approvedTargets: MirrorSyncPanelTarget[],
};

export interface MirrorSyncPanelHost {
    loadMirrorSyncPanelSnapshot(): Promise<MirrorSyncPanelSnapshot | undefined>;
    openMirrorSyncTarget(target: MirrorSyncPanelTarget): Promise<void>;
    syncMirrorSyncTargets(targets: MirrorSyncPanelTarget[]): Promise<boolean>;
    openMirrorSyncIssue(issue: MirrorSyncIssueSnapshot | {snapshot?: MirrorSyncIssueSnapshot}): Promise<void>;
    keepLocalMirrorIssue(issue: MirrorSyncIssueSnapshot | {snapshot?: MirrorSyncIssueSnapshot}): Promise<boolean>;
    keepRemoteMirrorIssue(issue: MirrorSyncIssueSnapshot | {snapshot?: MirrorSyncIssueSnapshot}): Promise<boolean>;
    showMirrorSyncOutput(): void;
}

type MirrorSyncTreeItem =
    | MirrorSyncStatusItem
    | MirrorSyncGroupItem
    | MirrorSyncFileItem
    | MirrorSyncTargetItem
    | MirrorSyncIssueItem
    | MirrorSyncActivityItem;

function stripCodicons(value: string) {
    return value.replace(/\$\([^)]+\)\s*/g, '').trim();
}

function describeSelection(approved: number, total: number) {
    if (total === 0) {
        return '0 approved';
    }
    return `${approved}/${total} approved`;
}

function targetKey(target: MirrorSyncPanelTarget) {
    return JSON.stringify(target);
}

class MirrorSyncStatusItem extends vscode.TreeItem {
    constructor(snapshot: MirrorSyncStatusSnapshot) {
        super(stripCodicons(snapshot.text), vscode.TreeItemCollapsibleState.None);
        this.contextValue = 'mirrorSyncStatus';
        this.description = snapshot.mode === 'auto' ? 'Auto Sync' : 'Legacy review';
        this.tooltip = snapshot.tooltip;
        this.iconPath = new vscode.ThemeIcon(
            snapshot.state === 'error' ? 'error' :
                snapshot.state === 'review' ? 'warning' :
                    snapshot.state === 'syncing' || snapshot.state === 'initializing' ? 'sync' :
                        'pass',
        );
        this.command = {
            command: `${ROOT_NAME}.collaboration.showMirrorSyncLog`,
            title: vscode.l10n.t('Show Mirror Sync Log'),
        };
    }
}

class MirrorSyncGroupItem extends vscode.TreeItem {
    constructor(
        readonly groupId: string,
        label: string,
        description?: string,
        expanded: boolean = true,
        contextValue: string = 'mirrorSyncGroup',
    ) {
        super(label, expanded ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
        this.contextValue = contextValue;
        this.description = description;
    }
}

class MirrorSyncFileItem extends vscode.TreeItem {
    constructor(
        readonly snapshot: MirrorSyncPanelFileSnapshot,
        readonly approvedCount: number,
    ) {
        super(snapshot.label, vscode.TreeItemCollapsibleState.Expanded);
        this.contextValue = 'mirrorSyncFile';
        this.description = describeSelection(approvedCount, snapshot.targets.length);
        this.tooltip = snapshot.remotePath;
        this.iconPath = new vscode.ThemeIcon('file-code');
        if (snapshot.targets[0]) {
            this.command = {
                command: `${ROOT_NAME}.collaboration.openMirrorSyncTarget`,
                title: vscode.l10n.t('Open Mirror Change'),
                arguments: [snapshot.targets[0].target],
            };
        }
    }
}

class MirrorSyncTargetItem extends vscode.TreeItem {
    constructor(
        readonly file: MirrorSyncPanelFileSnapshot,
        readonly snapshot: MirrorSyncPanelTargetSnapshot,
        readonly approved: boolean,
    ) {
        super(snapshot.label, vscode.TreeItemCollapsibleState.None);
        this.contextValue = 'mirrorSyncTarget';
        this.description = snapshot.description;
        this.tooltip = snapshot.preview;
        this.iconPath = new vscode.ThemeIcon(approved ? 'pass-filled' : 'circle-large-outline');
        this.command = {
            command: `${ROOT_NAME}.collaboration.openMirrorSyncTarget`,
            title: vscode.l10n.t('Open Mirror Change'),
            arguments: [snapshot.target],
        };
    }
}

class MirrorSyncIssueItem extends vscode.TreeItem {
    constructor(readonly snapshot: MirrorSyncIssueSnapshot) {
        super(snapshot.remotePath, vscode.TreeItemCollapsibleState.None);
        this.contextValue =
            snapshot.kind === 'conflict' ? 'mirrorSyncIssueConflict' :
                snapshot.kind === 'stale' ? 'mirrorSyncIssueStale' :
                    'mirrorSyncIssueUnsupported';
        this.description = snapshot.reason;
        this.tooltip = `${snapshot.remotePath}\n${snapshot.reason}`;
        this.iconPath = new vscode.ThemeIcon('warning');
        this.command = {
            command: `${ROOT_NAME}.collaboration.openMirrorSyncIssue`,
            title: vscode.l10n.t('Open Mirror Issue'),
            arguments: [snapshot],
        };
    }
}

class MirrorSyncActivityItem extends vscode.TreeItem {
    constructor(readonly entry: MirrorSyncActivityEntry) {
        super(entry.message, vscode.TreeItemCollapsibleState.None);
        this.contextValue = 'mirrorSyncActivity';
        this.description = entry.timestamp;
        this.tooltip = `${entry.timestamp}\n${entry.message}`;
        this.iconPath = new vscode.ThemeIcon(
            entry.level === 'error' ? 'error' :
                entry.level === 'warn' ? 'warning' :
                    'info',
        );
    }
}

export class MirrorSyncPanelProvider implements vscode.TreeDataProvider<MirrorSyncTreeItem>, vscode.Disposable {
    private readonly onDidChangeTreeDataEmitter = new vscode.EventEmitter<MirrorSyncTreeItem | undefined | void>();
    readonly onDidChangeTreeData = this.onDidChangeTreeDataEmitter.event;
    private readonly onDidChangeApprovalEmitter = new vscode.EventEmitter<void>();
    readonly onDidChangeApproval = this.onDidChangeApprovalEmitter.event;

    private readonly treeView: vscode.TreeView<MirrorSyncTreeItem>;
    private readonly childrenLookup = new Map<MirrorSyncTreeItem, MirrorSyncTreeItem[]>();
    private readonly targetLookup = new Map<string, MirrorSyncPanelTargetSnapshot>();
    private readonly fileLookup = new Map<string, MirrorSyncPanelFileSnapshot>();
    private readonly selectedTargetKeys = new Set<string>();
    private rootItems: MirrorSyncTreeItem[] = [];
    private snapshot?: MirrorSyncPanelSnapshot;
    private refreshTask?: Promise<void>;

    constructor(private readonly host: MirrorSyncPanelHost) {
        this.treeView = vscode.window.createTreeView(`${ROOT_NAME}.mirrorSync`, {
            treeDataProvider: this,
            showCollapseAll: true,
        });

        this.treeView.onDidChangeVisibility((event) => {
            if (event.visible) {
                void this.refresh();
            }
        });

        void this.refresh();
    }

    dispose() {
        this.onDidChangeTreeDataEmitter.dispose();
        this.onDidChangeApprovalEmitter.dispose();
        this.treeView.dispose();
    }

    getTreeItem(element: MirrorSyncTreeItem) {
        return element;
    }

    getChildren(element?: MirrorSyncTreeItem) {
        return element ? (this.childrenLookup.get(element) || []) : this.rootItems;
    }

    getParent(): MirrorSyncTreeItem | undefined {
        return undefined;
    }

    private pruneSelection(snapshot?: MirrorSyncPanelSnapshot) {
        const available = new Set<string>();
        for (const file of snapshot?.files || []) {
            for (const target of file.targets) {
                available.add(targetKey(target.target));
            }
        }

        for (const key of Array.from(this.selectedTargetKeys)) {
            if (!available.has(key)) {
                this.selectedTargetKeys.delete(key);
            }
        }
    }

    private rebuildTree(snapshot?: MirrorSyncPanelSnapshot) {
        this.childrenLookup.clear();
        this.targetLookup.clear();
        this.fileLookup.clear();
        this.rootItems = [];
        this.snapshot = snapshot;

        if (!snapshot) {
            const emptyStatus = new MirrorSyncStatusItem({
                mode: 'legacy',
                state: 'legacy',
                detail: vscode.l10n.t('Mirror Sync is unavailable.'),
                hasProjectMirror: false,
                pendingReviewCount: 0,
                text: 'Mirror Sync',
                tooltip: vscode.l10n.t('Mirror Sync is unavailable.'),
            });
            this.rootItems = [emptyStatus];
            return;
        }

        const statusItem = new MirrorSyncStatusItem(snapshot.status);
        this.rootItems.push(statusItem);

        const selectedTargets = snapshot.files
            .flatMap((file) => file.targets)
            .filter((target) => this.selectedTargetKeys.has(targetKey(target.target)));

        const changesGroup = new MirrorSyncGroupItem(
            'changes',
            vscode.l10n.t('Pending Changes ({count})', {count: snapshot.totalChanges}),
            describeSelection(selectedTargets.length, snapshot.totalChanges),
            true,
            'mirrorSyncChanges',
        );
        const changeChildren: MirrorSyncTreeItem[] = [];
        for (const file of snapshot.files) {
            this.fileLookup.set(file.remotePath, file);
            const approvedCount = file.targets.filter((target) => this.selectedTargetKeys.has(targetKey(target.target))).length;
            const fileItem = new MirrorSyncFileItem(file, approvedCount);
            const targetChildren = file.targets.map((target) => {
                const approved = this.selectedTargetKeys.has(targetKey(target.target));
                const targetItem = new MirrorSyncTargetItem(file, target, approved);
                this.targetLookup.set(targetKey(target.target), target);
                return targetItem;
            });
            this.childrenLookup.set(fileItem, targetChildren);
            changeChildren.push(fileItem);
        }
        this.childrenLookup.set(changesGroup, changeChildren);
        this.rootItems.push(changesGroup);

        for (const issueGroup of snapshot.issueGroups) {
            if (issueGroup.items.length === 0) {
                continue;
            }
            const groupItem = new MirrorSyncGroupItem(
                issueGroup.id,
                `${issueGroup.label} (${issueGroup.items.length})`,
                undefined,
                false,
                'mirrorSyncIssueGroup',
            );
            this.childrenLookup.set(groupItem, issueGroup.items.map((item) => new MirrorSyncIssueItem(item)));
            this.rootItems.push(groupItem);
        }

        if (snapshot.activity.length > 0) {
            const activityGroup = new MirrorSyncGroupItem(
                'activity',
                vscode.l10n.t('Recent Activity'),
                undefined,
                false,
                'mirrorSyncActivityGroup',
            );
            this.childrenLookup.set(activityGroup, snapshot.activity.map((entry) => new MirrorSyncActivityItem(entry)));
            this.rootItems.push(activityGroup);
        }
    }

    async refresh() {
        if (this.refreshTask) {
            return this.refreshTask;
        }

        this.refreshTask = (async () => {
            const snapshot = await this.host.loadMirrorSyncPanelSnapshot();
            this.pruneSelection(snapshot);
            this.rebuildTree(snapshot);
            this.onDidChangeTreeDataEmitter.fire();
        })().finally(() => {
            this.refreshTask = undefined;
        });

        return this.refreshTask;
    }

    async toggleTargetApproval(target: MirrorSyncPanelTarget) {
        const key = targetKey(target);
        if (this.selectedTargetKeys.has(key)) {
            this.selectedTargetKeys.delete(key);
        } else {
            this.selectedTargetKeys.add(key);
        }
        this.onDidChangeApprovalEmitter.fire();
        await this.refresh();
    }

    async setTargetApproval(target: MirrorSyncPanelTarget, approved: boolean) {
        const key = targetKey(target);
        if (approved) {
            this.selectedTargetKeys.add(key);
        } else {
            this.selectedTargetKeys.delete(key);
        }
        this.onDidChangeApprovalEmitter.fire();
        await this.refresh();
    }

    isTargetApproved(target: MirrorSyncPanelTarget) {
        return this.selectedTargetKeys.has(targetKey(target));
    }

    async approveFile(remotePath: string) {
        const file = this.fileLookup.get(remotePath);
        if (!file) {
            await this.refresh();
            return;
        }
        for (const target of file.targets) {
            this.selectedTargetKeys.add(targetKey(target.target));
        }
        this.onDidChangeApprovalEmitter.fire();
        await this.refresh();
    }

    async clearFileApproval(remotePath: string) {
        const file = this.fileLookup.get(remotePath);
        if (!file) {
            await this.refresh();
            return;
        }
        for (const target of file.targets) {
            this.selectedTargetKeys.delete(targetKey(target.target));
        }
        this.onDidChangeApprovalEmitter.fire();
        await this.refresh();
    }

    async openTarget(target: MirrorSyncPanelTarget) {
        await this.host.openMirrorSyncTarget(target);
    }

    async openIssue(issue: MirrorSyncIssueSnapshot | {snapshot?: MirrorSyncIssueSnapshot}) {
        await this.host.openMirrorSyncIssue(issue);
    }

    async keepLocalIssue(issue: MirrorSyncIssueSnapshot | {snapshot?: MirrorSyncIssueSnapshot}) {
        const updated = await this.host.keepLocalMirrorIssue(issue);
        await this.refresh();
        return updated;
    }

    async keepRemoteIssue(issue: MirrorSyncIssueSnapshot | {snapshot?: MirrorSyncIssueSnapshot}) {
        const updated = await this.host.keepRemoteMirrorIssue(issue);
        await this.refresh();
        return updated;
    }

    async syncApprovedTargets() {
        const targets = Array.from(this.selectedTargetKeys)
            .map((key) => this.targetLookup.get(key)?.target)
            .filter((target): target is MirrorSyncPanelTarget => target !== undefined);
        if (targets.length === 0) {
            vscode.window.showInformationMessage(vscode.l10n.t('Approve one or more mirror changes before syncing.'));
            return false;
        }

        const synced = await this.host.syncMirrorSyncTargets(targets);
        await this.refresh();
        return synced;
    }

    getApprovedTargets() {
        return Array.from(this.selectedTargetKeys)
            .map((key) => this.targetLookup.get(key)?.target)
            .filter((target): target is MirrorSyncPanelTarget => target !== undefined);
    }

    async setApprovedTargets(targets: MirrorSyncPanelTarget[], approved: boolean) {
        for (const target of targets) {
            const key = targetKey(target);
            if (approved) {
                this.selectedTargetKeys.add(key);
            } else {
                this.selectedTargetKeys.delete(key);
            }
        }
        this.onDidChangeApprovalEmitter.fire();
        await this.refresh();
    }

    private getIssueSnapshots() {
        return this.snapshot?.issueGroups.flatMap((group) => group.items) || [];
    }

    async reviewIssues() {
        const issues = this.getIssueSnapshots();
        if (issues.length === 0) {
            vscode.window.showInformationMessage(vscode.l10n.t('There are no mirror issues to review.'));
            return;
        }

        const selectedIssue = await vscode.window.showQuickPick(
            issues.map((issue) => ({
                label: issue.remotePath,
                description: issue.kind,
                detail: issue.reason,
                issue,
            })),
            {
                title: vscode.l10n.t('Mirror Issues'),
                placeHolder: vscode.l10n.t('Choose a blocked/conflicted mirror item to inspect.'),
                ignoreFocusOut: true,
                matchOnDescription: true,
                matchOnDetail: true,
            },
        );
        if (!selectedIssue) {
            return;
        }

        const issue = selectedIssue.issue;
        const selectedAction = await vscode.window.showQuickPick(
            [
                {
                    label: vscode.l10n.t('Open Mirror Issue'),
                    detail: vscode.l10n.t('Open the local-vs-Overleaf diff preview for this issue.'),
                    action: 'open' as const,
                },
                ...(issue.kind !== 'unsupported' ? [
                    {
                        label: vscode.l10n.t('Keep Local Version'),
                        detail: vscode.l10n.t('Push the reviewed local mirror version to Overleaf.'),
                        action: 'keepLocal' as const,
                    },
                    {
                        label: vscode.l10n.t('Keep Overleaf Version'),
                        detail: vscode.l10n.t('Restore the Overleaf copy back into the local mirror.'),
                        action: 'keepRemote' as const,
                    },
                ] : []),
            ],
            {
                title: vscode.l10n.t('Review Mirror Issue'),
                placeHolder: issue.remotePath,
                ignoreFocusOut: true,
            },
        );
        if (!selectedAction) {
            return;
        }

        if (selectedAction.action === 'open') {
            await this.openIssue(issue);
        } else if (selectedAction.action === 'keepLocal') {
            await this.keepLocalIssue(issue);
        } else {
            await this.keepRemoteIssue(issue);
        }
        await this.refresh();
    }

    showOutput() {
        this.host.showMirrorSyncOutput();
    }
}
