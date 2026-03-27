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
const reviewHostPort = Number(process.env.REVIEW_HOST_PORT || '43190');
const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const scratchParent = process.env.REVIEW_SCRATCH_PARENT || (
    process.env.SystemDrive ? `${process.env.SystemDrive}\\` : os.tmpdir()
);
const extensionAliasRoot = process.env.REVIEW_EXTENSION_ALIAS_ROOT || path.join(scratchParent, 'ow-review-sync', 'extension-src');
const pwcliPath = process.env.PWCLI_PATH || path.join(
    codexHome,
    'skills',
    'overleaf-browser-collab',
    'scripts',
    'pwcli.ps1',
);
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

function log(message) {
    process.stdout.write(`${message}\n`);
}

function assertCondition(condition, message) {
    if (!condition) {
        throw new Error(message);
    }
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function jsQuoted(value) {
    const encoded = Array.from(value).map((char) => {
        const code = char.codePointAt(0);
        if (
            (code >= 48 && code <= 57) ||
            (code >= 65 && code <= 90) ||
            (code >= 97 && code <= 122) ||
            '-._/:[] '.includes(char)
        ) {
            return char;
        }
        if (code <= 0xff) {
            return `\\x${code.toString(16).padStart(2, '0')}`;
        }
        return `\\u${code.toString(16).padStart(4, '0')}`;
    }).join('');

    return `"${encoded}"`;
}

function parseSnapshotPath(output) {
    const match = output.match(/\[Snapshot\]\(([^)]+)\)/);
    assertCondition(match, `Failed to parse snapshot path from output:\n${output}`);
    return path.resolve(repoRoot, match[1].replace(/\\/g, '/'));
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

function runPwcli(args) {
    return runPowerShellFile(pwcliPath, args);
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

function runBrowserJson(body) {
    const output = runBrowserCode(`async function(page) { return await (async function() { ${body} })(); }`);
    return parseRunCodeResult(output);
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

function browserSnapshot() {
    const output = runPwcli(['--session', browserSession, 'snapshot']);
    const snapshotPath = parseSnapshotPath(output);
    const snapshotText = fs.readFileSync(snapshotPath, 'utf8');
    return { output, snapshotPath, snapshotText };
}

function getSnapshotLines(snapshotText) {
    return snapshotText.split(/\r?\n/);
}

function getLineRef(line) {
    const match = line.match(/\[ref=(e\d+)\]/);
    return match ? match[1] : undefined;
}

function findRefInSnapshot(snapshotText, predicate) {
    const line = getSnapshotLines(snapshotText).find(predicate);
    const ref = line && getLineRef(line);
    assertCondition(ref, `Failed to find a snapshot ref for predicate ${predicate.toString()}`);
    return ref;
}

function tryFindRefInSnapshot(snapshotText, predicate) {
    const line = getSnapshotLines(snapshotText).find(predicate);
    return line ? getLineRef(line) : undefined;
}

function browserResetToReviewPanel() {
    runBrowserCode(
        `async function(page) {
            await page.goto(${jsQuoted(projectUrl)});
            await page.waitForLoadState(${jsQuoted('domcontentloaded')});
            await page.waitForTimeout(1500);
        }`,
    );
    let snapshot = browserSnapshot();
    const reviewPanelRef = findRefInSnapshot(
        snapshot.snapshotText,
        (line) => line.includes('tab "Review panel"'),
    );
    runPwcli(['--session', browserSession, 'click', reviewPanelRef]);
    snapshot = browserSnapshot();

    const showPanelRef = tryFindRefInSnapshot(
        snapshot.snapshotText,
        (line) => line.includes('button "Click to show the panel"'),
    );
    if (showPanelRef) {
        runPwcli(['--session', browserSession, 'click', showPanelRef]);
        snapshot = browserSnapshot();
    }

    const overviewRef = tryFindRefInSnapshot(
        snapshot.snapshotText,
        (line) => line.includes('tab "Overview"'),
    );
    if (overviewRef) {
        runPwcli(['--session', browserSession, 'click', overviewRef]);
    }
}

function browserClickThread(text) {
    const snapshot = browserSnapshot();
    const ref = tryFindRefInSnapshot(
        snapshot.snapshotText,
        (line) => line.includes('button "') && line.includes(text),
    );
    if (!ref) {
        return false;
    }
    runPwcli(['--session', browserSession, 'click', ref]);
    return true;
}

function browserOpenProject() {
    runPwcli(['--session', browserSession, 'open', projectUrl, '--browser', 'chrome', '--headed', '--persistent']);
}

function browserFileState(fileName, openFile = true) {
    return runBrowserJson(`
        await page.goto(${jsQuoted(projectUrl)});
        await page.waitForLoadState('domcontentloaded');
        await page.waitForTimeout(1500);

        const fileTreeTab = page.getByText('File tree', { exact: true }).first();
        if (await fileTreeTab.count()) {
            await fileTreeTab.click({ timeout: 30000 });
            await page.waitForTimeout(500);
        }

        const fileName = ${jsQuoted(fileName)};
        const fileMatches = page.getByText(fileName, { exact: true });
        const visibleIndices = [];
        for (let index = 0; index < await fileMatches.count(); index += 1) {
            const candidate = fileMatches.nth(index);
            if (await candidate.isVisible()) {
                visibleIndices.push(index);
            }
        }
        const visibleCount = visibleIndices.length;

        let clicked = false;
        if (${openFile ? 'true' : 'false'} && visibleCount > 0) {
            const locator = fileMatches.nth(visibleIndices[0]);
            await locator.scrollIntoViewIfNeeded();
            await locator.click({ timeout: 30000 });
            clicked = true;
            await page.waitForTimeout(1200);
        }

        const bodyText = await page.evaluate(() => document.body.innerText);
        return { fileVisible: visibleCount > 0, clicked, bodyText };
    `);
}

async function waitForBrowserState(getter, predicate, description, timeoutMs = 30000) {
    const startedAt = Date.now();
    let lastState;
    while (Date.now() - startedAt < timeoutMs) {
        lastState = getter();
        if (predicate(lastState)) {
            return lastState;
        }
        await sleep(1000);
    }

    throw new Error(`Timed out waiting for browser state: ${description}\nLast state: ${JSON.stringify(lastState)}`);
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
    log(`[project-sync] host -> ${action}`);
    const result = await requestJson('/invoke', { action, payload });
    log(`[project-sync] host <- ${action}`);
    return result;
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
        } catch {
            // Keep polling while the host starts.
        }

        await sleep(1000);
    }

    throw new Error('Timed out waiting for the VS Code bridge host to start');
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
    browserOpenProject();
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

    let exportRoot;
    let tempFilePath;
    let tempRemotePath;
    let tempFileName;
    let binaryFilePath;
    let binaryRemotePath;
    let binaryFileName;
    let baselineThread;
    let originalCvContent;

    const cleanup = async () => {
        try {
            if (exportRoot && tempFilePath && fs.existsSync(tempFilePath)) {
                fs.unlinkSync(tempFilePath);
            }
            if (exportRoot && binaryFilePath && fs.existsSync(binaryFilePath)) {
                fs.unlinkSync(binaryFilePath);
            }
            if (exportRoot && originalCvContent !== undefined) {
                fs.writeFileSync(path.join(exportRoot, 'CV.tex'), originalCvContent, 'utf8');
            }
            if (exportRoot) {
                try {
                    await invokeHost('syncProjectMirror');
                } catch (_error) {
                    // Best-effort cleanup only.
                }
            }
        } finally {
            try {
                await invokeHost('shutdown');
            } catch (_error) {
                // The host may already be gone.
            }

            if (!hostProcess.killed) {
                hostProcess.kill();
            }
        }
    };

    try {
        await waitForHostReady();

        const previewResult = await invokeHost('previewProjectMirrorSync');
        exportRoot = previewResult.exportRoot;
        assertCondition(exportRoot && fs.existsSync(exportRoot), 'Project mirror folder was not auto-initialized for reviewed sync');
        const manifestPath = path.join(exportRoot, '.overleaf-workshop-sync.json');
        assertCondition(fs.existsSync(manifestPath), 'Sync manifest was not written during automatic mirror initialization');
        const ignoredMetadataRemotePaths = [
            '/.overleaf-workshop-sync.json',
            '/.overleaf-workshop-bridge.json',
            '/.overleaf-workshop-reviews.json',
        ];
        assertCondition(
            fs.existsSync(path.join(exportRoot, '.overleaf-workshop-reviews.json')),
            'The local review snapshot was not written into the mirror root',
        );
        const bootstrapPanel = await invokeHost('mirrorSyncTreeSnapshot');
        assertCondition(bootstrapPanel.snapshot && bootstrapPanel.snapshot.status, 'Mirror Sync panel snapshot was not available');
        assertCondition(
            Array.isArray(bootstrapPanel.tree) && bootstrapPanel.tree.some((node) => node.label.includes('Pending Changes')),
            'Mirror Sync tree did not expose the pending-changes group',
        );
        const bootstrapSnapshot = await invokeHost('mirrorSyncPanelSnapshot');
        assertCondition(
            !(bootstrapSnapshot.snapshot?.files || []).some((file) => ignoredMetadataRemotePaths.includes(file.remotePath)),
            'Mirror Sync panel should not surface internal bridge metadata files as pending project changes',
        );
        assertCondition(
            !((bootstrapSnapshot.snapshot?.issueGroups || []).flatMap((group) => group.items || []))
                .some((item) => ignoredMetadataRemotePaths.includes(item.remotePath)),
            'Mirror Sync panel should not surface internal bridge metadata files as mirror issues',
        );

        const poisonedManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        poisonedManifest.files.push({
            remotePath: '/.overleaf-workshop-reviews.json',
            entityType: 'doc',
            text: true,
            hash: `poisoned-metadata-${Date.now()}`,
        });
        fs.writeFileSync(manifestPath, JSON.stringify(poisonedManifest, null, 2), 'utf8');

        await invokeHost('previewProjectMirrorSync');
        const sanitizedManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        assertCondition(
            !sanitizedManifest.files.some((file) => ignoredMetadataRemotePaths.includes(file.remotePath)),
            'Mirror Sync manifest should scrub leaked internal metadata entries before planning a sync',
        );
        const sanitizedPanel = await invokeHost('mirrorSyncPanelSnapshot');
        assertCondition(
            !(sanitizedPanel.snapshot?.files || []).some((file) => ignoredMetadataRemotePaths.includes(file.remotePath)),
            'Mirror Sync should keep ignoring internal metadata files after sanitizing a stale manifest',
        );
        assertCondition(
            !((sanitizedPanel.snapshot?.issueGroups || []).flatMap((group) => group.items || []))
                .some((item) => ignoredMetadataRemotePaths.includes(item.remotePath)),
            'Mirror Sync should not report leaked metadata files as conflicts after manifest sanitization',
        );

        const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
        tempFileName = `codex-sync-${stamp}.tex`;
        tempRemotePath = `/${tempFileName}`;
        tempFilePath = path.join(exportRoot, tempFileName);
        const initialMarker = `[codex-sync-test 2026-03-26 ${stamp}] version-1`;
        const updatedMarker = `[codex-sync-test 2026-03-26 ${stamp}] version-2`;

        fs.writeFileSync(tempFilePath, [
            '\\documentclass{article}',
            '\\begin{document}',
            initialMarker,
            '\\end{document}',
            '',
        ].join('\n'), 'utf8');

        const createPanel = await invokeHost('mirrorSyncPanelSnapshot');
        const createFile = (createPanel.snapshot?.files || []).find((file) => file.remotePath === tempRemotePath);
        assertCondition(createFile && createFile.targets.length === 1 && createFile.targets[0].target.kind === 'create', 'Mirror Sync panel did not surface the pending file creation');
        const createSync = await invokeHost('approveMirrorSyncFile', { remotePath: tempRemotePath });
        assertCondition(
            (createSync.snapshot?.files || []).some((file) => file.remotePath === tempRemotePath),
            'Mirror Sync panel stopped tracking the approved file creation before syncing',
        );
        const createResult = await invokeHost('syncApprovedMirrorChanges');
        assertCondition((createResult.snapshot?.activity || []).length > 0, 'Mirror Sync activity log did not record the completed sync');
        assertCondition(createResult.docs.some((doc) => doc.path === tempRemotePath), 'Sync did not create the temporary file in the extension tree');

        let browserState = await waitForBrowserState(
            () => browserFileState(tempFileName, true),
            (state) => state.fileVisible && state.bodyText.includes(initialMarker),
            'temporary file creation in browser',
            45000,
        );
        assertCondition(browserState.bodyText.includes(initialMarker), 'Browser editor did not show the initial synced content');

        fs.writeFileSync(tempFilePath, [
            '\\documentclass{article}',
            '\\begin{document}',
            updatedMarker,
            '\\end{document}',
            '',
        ].join('\n'), 'utf8');

        const updatePanel = await invokeHost('mirrorSyncPanelSnapshot');
        const updateFile = (updatePanel.snapshot?.files || []).find((file) => file.remotePath === tempRemotePath);
        assertCondition(updateFile && updateFile.targets.some((target) => target.target.kind === 'update'), 'Mirror Sync panel did not surface the pending temp-file edit');
        assertCondition(updateFile.targets.every((target) => (target.preview || '').includes('@@ -')), 'Mirror Sync panel update targets did not include unified diff previews');
        const updateCodeLenses = await invokeHost('mirrorSyncCodeLensSnapshot', { remotePath: tempRemotePath });
        assertCondition(updateCodeLenses.lenses.some((lens) => lens.title === 'Approve'), 'Expected an Approve code lens for the pending temp-file edit');
        assertCondition(updateCodeLenses.lenses.some((lens) => lens.title === 'Diff'), 'Expected a Diff code lens for the pending temp-file edit');
        const updateTarget = updateFile.targets.find((target) => (target.preview || '').includes(updatedMarker)) || updateFile.targets[0];
        const updateOpen = await invokeHost('openMirrorSyncTarget', { target: updateTarget.target });
        assertCondition(
            updateOpen.activeDocument && updateOpen.activeDocument.endsWith(tempFileName),
            'Open Mirror Change did not focus the local mirror file',
        );
        await invokeHost('approveMirrorSyncTarget', { target: updateTarget.target });
        const updateResult = await invokeHost('syncApprovedMirrorChanges');
        assertCondition(updateResult.docs.some((doc) => doc.path === tempRemotePath), 'Updated temporary file disappeared from the extension tree');

        browserState = await waitForBrowserState(
            () => browserFileState(tempFileName, true),
            (state) => state.fileVisible && state.bodyText.includes(updatedMarker) && !state.bodyText.includes(initialMarker),
            'temporary file update in browser',
            45000,
        );
        assertCondition(browserState.bodyText.includes(updatedMarker), 'Browser editor did not show the updated synced content');

        const remoteConflictMarker = `[codex-sync-test 2026-03-26 ${stamp}] remote-conflict`;
        const localConflictMarker = `[codex-sync-test 2026-03-26 ${stamp}] local-conflict`;
        await invokeHost('writeRemoteTextFile', {
            remotePath: tempRemotePath,
            content: [
                '\\documentclass{article}',
                '\\begin{document}',
                remoteConflictMarker,
                '\\end{document}',
                '',
            ].join('\n'),
        });
        fs.writeFileSync(tempFilePath, [
            '\\documentclass{article}',
            '\\begin{document}',
            localConflictMarker,
            '\\end{document}',
            '',
        ].join('\n'), 'utf8');
        const conflictPanel = await invokeHost('mirrorSyncPanelSnapshot');
        const conflictIssue = ((conflictPanel.snapshot?.issueGroups || []).find((group) => group.id === 'conflicts')?.items || [])
            .find((item) => item.remotePath === tempRemotePath);
        assertCondition(conflictIssue && conflictIssue.kind === 'conflict', 'Mirror Sync panel did not surface a conflict issue for the diverged temp file');
        const conflictOpen = await invokeHost('openMirrorSyncIssue', { issue: conflictIssue });
        assertCondition(
            conflictOpen.activeDocument && conflictOpen.activeDocument.endsWith(tempFileName),
            'Open Mirror Issue did not focus the conflicted local mirror file',
        );
        const keepLocalResult = await invokeHost('keepLocalMirrorIssue', { issue: conflictIssue });
        assertCondition(keepLocalResult.kept === true, 'Keep Local Version did not apply the conflicted local mirror file');
        browserState = await waitForBrowserState(
            () => browserFileState(tempFileName, true),
            (state) => state.fileVisible && state.bodyText.includes(localConflictMarker) && !state.bodyText.includes(remoteConflictMarker),
            'keep-local conflict resolution in browser',
            45000,
        );
        assertCondition(browserState.bodyText.includes(localConflictMarker), 'Browser editor did not show the Keep Local conflict resolution');

        const remoteKeepMarker = `[codex-sync-test 2026-03-26 ${stamp}] keep-remote`;
        const localDiscardMarker = `[codex-sync-test 2026-03-26 ${stamp}] local-discard`;
        await invokeHost('writeRemoteTextFile', {
            remotePath: tempRemotePath,
            content: [
                '\\documentclass{article}',
                '\\begin{document}',
                remoteKeepMarker,
                '\\end{document}',
                '',
            ].join('\n'),
        });
        fs.writeFileSync(tempFilePath, [
            '\\documentclass{article}',
            '\\begin{document}',
            localDiscardMarker,
            '\\end{document}',
            '',
        ].join('\n'), 'utf8');
        const keepRemotePanel = await invokeHost('mirrorSyncPanelSnapshot');
        const keepRemoteIssue = ((keepRemotePanel.snapshot?.issueGroups || []).find((group) => group.id === 'conflicts')?.items || [])
            .find((item) => item.remotePath === tempRemotePath);
        assertCondition(keepRemoteIssue, 'Mirror Sync panel did not expose the second conflict for Keep Overleaf');
        const keepRemoteResult = await invokeHost('keepRemoteMirrorIssue', { issue: keepRemoteIssue });
        assertCondition(keepRemoteResult.kept === true, 'Keep Overleaf Version did not refresh the conflicted mirror file');
        const keptRemoteContent = fs.readFileSync(tempFilePath, 'utf8');
        assertCondition(
            keptRemoteContent.includes(remoteKeepMarker) && !keptRemoteContent.includes(localDiscardMarker),
            'Keep Overleaf Version did not replace the local mirror content',
        );
        browserState = await waitForBrowserState(
            () => browserFileState(tempFileName, true),
            (state) => state.fileVisible && state.bodyText.includes(remoteKeepMarker) && !state.bodyText.includes(localDiscardMarker),
            'keep-remote conflict resolution in browser',
            45000,
        );
        assertCondition(browserState.bodyText.includes(remoteKeepMarker), 'Browser editor did not retain the Overleaf version after Keep Overleaf');

        binaryFileName = `codex-sync-${stamp}.png`;
        binaryRemotePath = `/${binaryFileName}`;
        binaryFilePath = path.join(exportRoot, binaryFileName);
        const binaryV1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03, 0x04]);
        const binaryV2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xaa, 0xbb, 0xcc, 0xdd]);
        fs.writeFileSync(binaryFilePath, binaryV1);

        const binaryCreatePanel = await invokeHost('mirrorSyncPanelSnapshot');
        const binaryCreateFile = (binaryCreatePanel.snapshot?.files || []).find((file) => file.remotePath === binaryRemotePath);
        assertCondition(
            binaryCreateFile &&
            binaryCreateFile.targets.length === 1 &&
            binaryCreateFile.targets[0].target.kind === 'create',
            'Mirror Sync panel did not surface the pending binary upload creation',
        );
        await invokeHost('approveMirrorSyncFile', { remotePath: binaryRemotePath });
        const binaryCreateResult = await invokeHost('syncApprovedMirrorChanges');
        const remoteBinaryV1 = await invokeHost('readRemoteFileMetadata', { remotePath: binaryRemotePath });
        assertCondition(
            remoteBinaryV1.byteLength === binaryV1.length &&
            remoteBinaryV1.sha256 === require('crypto').createHash('sha256').update(binaryV1).digest('hex'),
            'Reviewed sync did not create the binary upload with the expected content',
        );
        const binaryCreateBrowserState = await waitForBrowserState(
            () => browserFileState(binaryFileName, false),
            (state) => state.fileVisible,
            'binary upload creation in browser',
            45000,
        );
        assertCondition(binaryCreateBrowserState.fileVisible === true, 'Browser file tree did not show the synced binary upload');
        assertCondition(
            (binaryCreateResult.snapshot?.activity || []).some((entry) => entry.message.includes(binaryFileName)),
            'Mirror Sync activity log did not record the binary upload creation',
        );

        fs.writeFileSync(binaryFilePath, binaryV2);
        const binaryUpdatePanel = await invokeHost('mirrorSyncPanelSnapshot');
        const binaryUpdateFile = (binaryUpdatePanel.snapshot?.files || []).find((file) => file.remotePath === binaryRemotePath);
        assertCondition(
            binaryUpdateFile &&
            binaryUpdateFile.targets.some((target) => target.target.kind === 'update') &&
            binaryUpdateFile.targets.some((target) => (target.preview || '').includes('replace uploaded file')),
            'Mirror Sync panel did not surface the pending binary upload replacement',
        );
        await invokeHost('approveMirrorSyncFile', { remotePath: binaryRemotePath });
        await invokeHost('syncApprovedMirrorChanges');
        const remoteBinaryV2 = await invokeHost('readRemoteFileMetadata', { remotePath: binaryRemotePath });
        assertCondition(
            remoteBinaryV2.byteLength === binaryV2.length &&
            remoteBinaryV2.sha256 === require('crypto').createHash('sha256').update(binaryV2).digest('hex'),
            'Reviewed sync did not replace the binary upload with the updated content',
        );
        await waitForBrowserState(
            () => browserFileState(binaryFileName, false),
            (state) => state.fileVisible,
            'binary upload replacement in browser',
            45000,
        );

        baselineThread = (await invokeHost('baseline')).thread;
        assertCondition(baselineThread && baselineThread.docPath === '/CV.tex', 'Failed to resolve the baseline review thread');
        const cvPath = path.join(exportRoot, 'CV.tex');
        originalCvContent = fs.readFileSync(cvPath, 'utf8');
        const reviewShiftLine = `% [codex-sync-review-shift ${stamp}]`;
        fs.writeFileSync(cvPath, `${reviewShiftLine}\n${originalCvContent}`, 'utf8');

        const cvPanel = await invokeHost('mirrorSyncPanelSnapshot');
        const cvFile = (cvPanel.snapshot?.files || []).find((file) => file.remotePath === '/CV.tex');
        assertCondition(cvFile && cvFile.targets.some((target) => (target.preview || '').includes(reviewShiftLine)), 'Mirror Sync panel did not expose the CV.tex review-preserving shift');
        const cvCodeLenses = await invokeHost('mirrorSyncCodeLensSnapshot', { remotePath: '/CV.tex' });
        assertCondition(cvCodeLenses.lenses.some((lens) => lens.title === 'Approve'), 'Expected an Approve code lens for the CV.tex review-preserving shift');
        const cvTarget = cvFile.targets.find((target) => (target.preview || '').includes(reviewShiftLine)) || cvFile.targets[0];
        await invokeHost('approveMirrorSyncTarget', { target: cvTarget.target });
        const cvSync = await invokeHost('syncApprovedMirrorChanges');
        const shiftedThreadResult = await invokeHost('openThread', { threadId: baselineThread.threadId });
        assertCondition(
            shiftedThreadResult.selection && shiftedThreadResult.selection.selectedText === baselineThread.quotedText,
            'Extension could not reopen the baseline review thread after mirror sync moved the file contents',
        );

        await waitForBrowserState(
            () => {
                browserResetToReviewPanel();
                browserClickThread('Xiurui Pan');
                return browserSnapshot();
            },
            (snapshot) => snapshot.snapshotText.includes(baselineThread.quotedText),
            'baseline review highlight after mirror sync',
            45000,
        );

        fs.writeFileSync(cvPath, originalCvContent, 'utf8');
        await invokeHost('syncProjectMirror');

        fs.unlinkSync(tempFilePath);
        const deletePanel = await invokeHost('mirrorSyncPanelSnapshot');
        const deleteFile = (deletePanel.snapshot?.files || []).find((file) => file.remotePath === tempRemotePath);
        assertCondition(deleteFile && deleteFile.targets.length === 1 && deleteFile.targets[0].target.kind === 'delete', 'Mirror Sync panel did not surface the pending file deletion');
        await invokeHost('approveMirrorSyncFile', { remotePath: tempRemotePath });
        const deleteResult = await invokeHost('syncApprovedMirrorChanges');
        assertCondition(!deleteResult.docs.some((doc) => doc.path === tempRemotePath), 'Sync did not delete the temporary file from the extension tree');

        browserState = await waitForBrowserState(
            () => browserFileState(tempFileName, false),
            (state) => !state.fileVisible,
            'temporary file deletion in browser',
            45000,
        );
        assertCondition(browserState.fileVisible === false, 'Browser file tree still shows the deleted temporary file');

        fs.unlinkSync(binaryFilePath);
        const binaryDeletePanel = await invokeHost('mirrorSyncPanelSnapshot');
        const binaryDeleteFile = (binaryDeletePanel.snapshot?.files || []).find((file) => file.remotePath === binaryRemotePath);
        assertCondition(
            binaryDeleteFile &&
            binaryDeleteFile.targets.length === 1 &&
            binaryDeleteFile.targets[0].target.kind === 'delete',
            'Mirror Sync panel did not surface the pending binary upload deletion',
        );
        await invokeHost('approveMirrorSyncFile', { remotePath: binaryRemotePath });
        await invokeHost('syncApprovedMirrorChanges');
        const binaryDeleteBrowserState = await waitForBrowserState(
            () => browserFileState(binaryFileName, false),
            (state) => !state.fileVisible,
            'binary upload deletion in browser',
            45000,
        );
        assertCondition(binaryDeleteBrowserState.fileVisible === false, 'Browser file tree still shows the deleted binary upload');
        binaryFilePath = undefined;

        const report = {
            projectId,
            exportRoot,
            tempFile: tempRemotePath,
            binaryFile: binaryRemotePath,
            updatedMarker,
            reviewThreadId: baselineThread.threadId,
            reviewQuotedText: baselineThread.quotedText,
            status: 'passed',
        };

        const outputDir = path.join(repoRoot, 'output', 'review-smoke');
        fs.mkdirSync(outputDir, { recursive: true });
        fs.writeFileSync(path.join(outputDir, 'project-mirror-sync-report.json'), JSON.stringify(report, null, 2), 'utf8');
        log('[project-sync] mirror sync verification passed');
    } finally {
        await cleanup();
    }
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
