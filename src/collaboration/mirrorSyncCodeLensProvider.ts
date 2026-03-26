import * as vscode from 'vscode';
import { ROOT_NAME } from '../consts';
import { MirrorSyncPanelTarget } from './mirrorSyncPanelProvider';

export type MirrorSyncCodeLensEntry = {
    target: MirrorSyncPanelTarget,
    range: vscode.Range,
};

export interface MirrorSyncCodeLensHost {
    loadMirrorSyncCodeLensSnapshot(document: vscode.TextDocument): Promise<MirrorSyncCodeLensEntry[] | undefined>;
    isMirrorSyncTargetApproved(target: MirrorSyncPanelTarget): boolean;
}

export class MirrorSyncCodeLensProvider implements vscode.CodeLensProvider, vscode.Disposable {
    private readonly onDidChangeCodeLensesEmitter = new vscode.EventEmitter<void>();
    readonly onDidChangeCodeLenses = this.onDidChangeCodeLensesEmitter.event;

    constructor(private readonly host: MirrorSyncCodeLensHost) {}

    dispose() {
        this.onDidChangeCodeLensesEmitter.dispose();
    }

    refresh() {
        this.onDidChangeCodeLensesEmitter.fire();
    }

    async provideCodeLenses(document: vscode.TextDocument) {
        const entries = await this.host.loadMirrorSyncCodeLensSnapshot(document);
        if (!entries || entries.length === 0) {
            return [];
        }

        return entries.flatMap((entry) => {
            const approved = this.host.isMirrorSyncTargetApproved(entry.target);
            const approvalCommand = approved ?
                `${ROOT_NAME}.collaboration.clearMirrorSyncTargetApproval` :
                `${ROOT_NAME}.collaboration.approveMirrorSyncTarget`;
            const approvalTitle = approved ? vscode.l10n.t('Clear') : vscode.l10n.t('Approve');
            return [
                new vscode.CodeLens(entry.range, {
                    command: approvalCommand,
                    title: approvalTitle,
                    arguments: [entry.target],
                }),
                new vscode.CodeLens(entry.range, {
                    command: `${ROOT_NAME}.collaboration.openMirrorSyncTarget`,
                    title: vscode.l10n.t('Diff'),
                    arguments: [entry.target],
                }),
            ];
        });
    }
}
