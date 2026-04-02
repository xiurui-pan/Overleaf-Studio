const crypto = require('crypto');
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
const reviewHostPort = Number(process.env.REVIEW_HOST_PORT || '43192');
const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const scratchParent = process.env.REVIEW_SCRATCH_PARENT || (
    process.env.SystemDrive ? `${process.env.SystemDrive}\\` : os.tmpdir()
);
const extensionAliasRoot = process.env.REVIEW_EXTENSION_ALIAS_ROOT || path.join(scratchParent, 'ow-review-auto-sync', 'extension-src');
const pwcliPath = process.env.PWCLI_PATH || path.join(
    codexHome,
    'skills',
    'overleaf-browser-collab',
    'scripts',
    'pwcli.ps1',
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

function stateContains(state, marker) {
    if (typeof state.editorText === 'string' && state.editorText.length > 0) {
        return state.editorText.includes(marker);
    }
    return typeof state.bodyText === 'string' && state.bodyText.includes(marker);
}

function isAutoSyncArtifactName(name) {
    return name === 'codex-debug-switch.tex' || name.startsWith('codex-auto-');
}

function isAutoSyncArtifactRemotePath(remotePath) {
    return remotePath === '/codex-debug-switch.tex' || remotePath.startsWith('/codex-auto-');
}

function sha256(content) {
    return crypto.createHash('sha256').update(content).digest('hex');
}

function stripAutoSyncMarkers(content) {
    return content.replace(/^% \[codex-auto-sync [^\r\n]*\r?\n/gm, '');
}

function summarizeMirrorPathState(snapshot, remotePath) {
    const file = (snapshot?.files || []).find((entry) => entry.remotePath === remotePath);
    const issues = (snapshot?.issueGroups || []).flatMap((group) => (
        (group.items || [])
            .filter((item) => item.remotePath === remotePath)
            .map((item) => ({
                groupId: group.id,
                kind: item.kind,
                reason: item.reason,
            }))
    ));

    return {
        fileTargets: (file?.targets || []).map((target) => ({
            kind: target.target?.kind,
            preview: typeof target.preview === 'string' ? target.preview.slice(0, 160) : undefined,
        })),
        issues,
    };
}

function listLocalAutoSyncArtifacts(exportRoot) {
    if (!exportRoot || !fs.existsSync(exportRoot)) {
        return [];
    }

    return fs.readdirSync(exportRoot, { withFileTypes: true })
        .filter((entry) => isAutoSyncArtifactName(entry.name))
        .map((entry) => ({
            name: entry.name,
            isDirectory: entry.isDirectory(),
            localPath: path.join(exportRoot, entry.name),
            remotePath: `/${entry.name}`,
        }));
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

function browserFileState(filePath, openFile = true) {
    return runBrowserJson(`
        await page.goto(${jsQuoted(projectUrl)});
        await page.waitForLoadState('domcontentloaded');
        await page.waitForTimeout(1500);

        const fileTreeTab = page.getByText('File tree', { exact: true }).first();
        if (await fileTreeTab.count()) {
            await fileTreeTab.click({ timeout: 30000 });
            await page.waitForTimeout(500);
        }

        const filePath = ${jsQuoted(filePath)};
        const fileSegments = filePath.split('/').filter(Boolean);
        const fileName = fileSegments[fileSegments.length - 1] || filePath;
        const folderSegments = fileSegments.slice(0, -1);
        for (const folderName of folderSegments) {
            const treeItems = page.getByRole('treeitem');
            let folderItem = null;
            for (let index = 0; index < await treeItems.count(); index += 1) {
                const candidate = treeItems.nth(index);
                if (!await candidate.isVisible()) {
                    continue;
                }
                const text = (await candidate.innerText()).trim();
                if (text.includes(folderName)) {
                    folderItem = candidate;
                    break;
                }
            }
            if (!folderItem) {
                break;
            }
            await folderItem.scrollIntoViewIfNeeded();
            const expanded = await folderItem.getAttribute('aria-expanded');
            if (expanded === 'false') {
                await folderItem.click({ timeout: 30000 });
                await page.waitForTimeout(400);
                if (await folderItem.getAttribute('aria-expanded') === 'false') {
                    await folderItem.press('ArrowRight');
                    await page.waitForTimeout(700);
                }
            }
        }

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

        const editorText = await page.evaluate(() => {
            const cmLines = Array.from(document.querySelectorAll('.cm-line'))
                .map((node) => node.textContent || '');
            if (cmLines.length > 0) {
                return cmLines.join('\n');
            }

            const aceLines = Array.from(document.querySelectorAll('.ace_line'))
                .map((node) => node.textContent || '');
            if (aceLines.length > 0) {
                return aceLines.join('\n');
            }

            const textarea = document.querySelector('textarea');
            return textarea && 'value' in textarea ? textarea.value || '' : '';
        });
        const bodyText = await page.evaluate(() => document.body.innerText);
        return { fileVisible: visibleCount > 0, clicked, bodyText, editorText };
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

async function waitForHostValue(getter, predicate, description, timeoutMs = 30000) {
    const startedAt = Date.now();
    let lastValue;
    while (Date.now() - startedAt < timeoutMs) {
        try {
            lastValue = await getter();
            if (predicate(lastValue)) {
                return lastValue;
            }
        } catch (error) {
            lastValue = {
                error: error instanceof Error ? error.message : String(error),
            };
        }
        await sleep(1000);
    }

    throw new Error(`Timed out waiting for host state: ${description}\nLast value: ${JSON.stringify(lastValue)}`);
}

async function cleanupStaleAutoSyncState(exportRoot, cvRemotePath, cvPath) {
    const localArtifacts = listLocalAutoSyncArtifacts(exportRoot);
    for (const artifact of localArtifacts) {
        await invokeHost('deleteRemotePath', {
            remotePath: artifact.remotePath,
            recursive: artifact.isDirectory,
        }).catch(() => undefined);
        fs.rmSync(artifact.localPath, { recursive: true, force: true });
    }

    const remoteFiles = (await invokeHost('listFiles')).files || [];
    const remoteArtifacts = remoteFiles.filter((file) => isAutoSyncArtifactRemotePath(file.path));
    const remoteArtifactFolders = [...new Set(
        remoteArtifacts
            .map((file) => {
                const segments = file.path.split('/').filter(Boolean);
                return segments.length > 1 ? `/${segments[0]}` : undefined;
            })
            .filter((value) => typeof value === 'string' && isAutoSyncArtifactRemotePath(value))
    )];

    for (const artifact of remoteArtifacts) {
        await invokeHost('deleteRemotePath', { remotePath: artifact.path, recursive: false }).catch(() => undefined);
    }
    for (const folderPath of remoteArtifactFolders) {
        await invokeHost('deleteRemotePath', { remotePath: folderPath, recursive: true }).catch(() => undefined);
    }

    if (localArtifacts.length > 0 || remoteArtifacts.length > 0 || remoteArtifactFolders.length > 0) {
        await waitForHostValue(
            () => invokeHost('listFiles'),
            (result) => !result.files.some((file) => isAutoSyncArtifactRemotePath(file.path)),
            'stale auto-sync remote artifacts to disappear',
            60000,
        );
        await waitForHostValue(
            async () => listLocalAutoSyncArtifacts(exportRoot),
            (result) => Array.isArray(result) && result.length === 0,
            'stale auto-sync local artifacts to disappear',
            30000,
        );
    }

    const remoteCv = await invokeHost('readRemoteTextFile', { remotePath: cvRemotePath });
    const cleanedRemoteCvContent = stripAutoSyncMarkers(remoteCv.content || '');
    if (cleanedRemoteCvContent !== remoteCv.content) {
        await invokeHost('writeRemoteTextFile', {
            remotePath: cvRemotePath,
            content: cleanedRemoteCvContent,
        });
    }
    await invokeHost('refreshProjectMirrorFromOverleaf');
    await invokeHost('waitForMirrorFile', {
        remotePath: cvRemotePath,
        excludes: '% [codex-auto-sync ',
        timeoutMs: 60000,
        description: 'clean local CV.tex auto-sync markers',
    });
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
                        const details = [
                            typeof body.error === 'string' ? body.error : JSON.stringify(body.error),
                            body.stack,
                            raw && raw !== '{}' ? raw : undefined,
                        ].filter(Boolean).join('\n');
                        reject(new Error(details || `Request failed with status ${response.statusCode}`));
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
    log(`[project-auto-sync] host -> ${action}`);
    const result = await requestJson('/invoke', { action, payload });
    log(`[project-auto-sync] host <- ${action}`);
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
    let originalCvContent;
    let baselineThread;
    const cvRemotePath = '/CV.tex';
    const cvFileName = 'CV.tex';
    let cvPath;
    let localCreateFileName;
    let localCreateRemotePath;
    let localCreatePath;
    let remoteCreateFileName;
    let remoteCreateRemotePath;
    let renameSourceFileName;
    let renameSourceRemotePath;
    let renameSourcePath;
    let renameDestFolderName;
    let renameDestFolderPath;
    let renameDestFileName;
    let renameDestRemotePath;
    let renameDestPath;
    let autoBinaryFileName;
    let autoBinaryRemotePath;
    let autoBinaryPath;
    let autoBinaryRenamedFileName;
    let autoBinaryRenamedRemotePath;
    let autoBinaryRenamedPath;
    let remoteBinaryFileName;
    let remoteBinaryRemotePath;
    let remoteBinaryPath;
    let remoteBinaryRenamedFileName;
    let remoteBinaryRenamedRemotePath;
    let remoteBinaryRenamedPath;

    const cleanup = async () => {
        try {
            if (localCreatePath && fs.existsSync(localCreatePath)) {
                fs.unlinkSync(localCreatePath);
                await sleep(2500);
            }
            if (localCreateRemotePath) {
                await invokeHost('deleteRemoteTextFile', { remotePath: localCreateRemotePath }).catch(() => undefined);
            }
            if (remoteCreateRemotePath) {
                await invokeHost('deleteRemoteTextFile', { remotePath: remoteCreateRemotePath }).catch(() => undefined);
            }
            if (renameDestFolderPath && fs.existsSync(renameDestFolderPath)) {
                fs.rmSync(renameDestFolderPath, { recursive: true, force: true });
                await sleep(1500);
            }
            if (renameSourceRemotePath) {
                await invokeHost('deleteRemoteTextFile', { remotePath: renameSourceRemotePath }).catch(() => undefined);
            }
            if (renameDestRemotePath) {
                await invokeHost('deleteRemoteTextFile', { remotePath: renameDestRemotePath }).catch(() => undefined);
            }
            for (const binaryPath of [autoBinaryPath, autoBinaryRenamedPath, remoteBinaryPath, remoteBinaryRenamedPath]) {
                if (binaryPath && fs.existsSync(binaryPath)) {
                    fs.unlinkSync(binaryPath);
                    await sleep(1000);
                }
            }
            for (const remotePath of [autoBinaryRemotePath, autoBinaryRenamedRemotePath, remoteBinaryRemotePath, remoteBinaryRenamedRemotePath]) {
                if (remotePath) {
                    await invokeHost('deleteRemotePath', { remotePath }).catch(() => undefined);
                }
            }
            if (exportRoot && cvPath && originalCvContent !== undefined) {
                fs.writeFileSync(cvPath, originalCvContent, 'utf8');
                await sleep(3000);
            }
            await invokeHost('setMirrorSyncMode', { mode: 'legacy', timeoutMs: 15000 }).catch(() => undefined);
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

        const modeResult = await invokeHost('setMirrorSyncMode', { mode: 'auto', timeoutMs: 60000 });
        assertCondition(modeResult.mode === 'auto', 'Failed to switch the extension to auto sync mode');
        exportRoot = modeResult.exportRoot;
        assertCondition(exportRoot && fs.existsSync(exportRoot), 'Project mirror folder was not created');
        const initialStatus = await invokeHost('mirrorSyncStatus');
        assertCondition(initialStatus.status && initialStatus.status.mode === 'auto', 'Mirror sync status did not report auto mode');
        assertCondition(initialStatus.status && initialStatus.status.hasProjectMirror, 'Mirror sync status did not report a ready project mirror');
        assertCondition(initialStatus.status && initialStatus.status.state === 'ready', 'Mirror sync status bar did not settle into the ready state');
        cvPath = path.join(exportRoot, cvFileName);
        await cleanupStaleAutoSyncState(exportRoot, cvRemotePath, cvPath);
        await waitForHostValue(
            () => invokeHost('mirrorSyncStatus'),
            (result) => result.status &&
                result.status.mode === 'auto' &&
                result.status.hasProjectMirror &&
                result.status.state === 'ready',
            'auto sync ready after stale-state cleanup',
            60000,
        );
        await sleep(2500);

        const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
        const localMarker = `% [codex-auto-sync 2026-03-26 ${stamp}] local-update`;
        const remoteMarker = `% [codex-auto-sync 2026-03-26 ${stamp}] remote-update`;
        const localCreateMarker = `% [codex-auto-sync 2026-03-26 ${stamp}] local-create`;
        const remoteCreateMarker = `% [codex-auto-sync 2026-03-26 ${stamp}] remote-create`;
        const renameMarker = `% [codex-auto-sync 2026-03-26 ${stamp}] rename-blocked`;
        originalCvContent = fs.readFileSync(cvPath, 'utf8');
        localCreateFileName = `codex-auto-local-${stamp}.tex`;
        localCreateRemotePath = `/${localCreateFileName}`;
        localCreatePath = path.join(exportRoot, localCreateFileName);
        remoteCreateFileName = `codex-auto-remote-${stamp}.tex`;
        remoteCreateRemotePath = `/${remoteCreateFileName}`;
        renameSourceFileName = `codex-auto-rename-src-${stamp}.tex`;
        renameSourceRemotePath = `/${renameSourceFileName}`;
        renameSourcePath = path.join(exportRoot, renameSourceFileName);
        renameDestFolderName = `codex-auto-folder-${stamp}`;
        renameDestFolderPath = path.join(exportRoot, renameDestFolderName);
        renameDestFileName = `codex-auto-rename-dst-${stamp}.tex`;
        renameDestRemotePath = `/${renameDestFolderName}/${renameDestFileName}`;
        renameDestPath = path.join(renameDestFolderPath, renameDestFileName);

        fs.writeFileSync(cvPath, `${localMarker}\n${originalCvContent}`, 'utf8');
        await sleep(2500);

        const autoSyncObservation = await waitForHostValue(
            async () => {
                const [remote, statusResult, panelResult, autoPlanResult] = await Promise.all([
                    invokeHost('readRemoteTextFile', { remotePath: cvRemotePath }),
                    invokeHost('mirrorSyncStatus'),
                    invokeHost('mirrorSyncPanelSnapshot'),
                    invokeHost('autoSyncPushPlan'),
                ]);
                return {
                    remote,
                    status: statusResult.status,
                    panel: summarizeMirrorPathState(panelResult.snapshot, cvRemotePath),
                    autoPlan: autoPlanResult.plan,
                };
            },
            (result) => (
                typeof result.remote?.content === 'string' && result.remote.content.includes(localMarker)
            ) || (
                result.status && (result.status.state === 'review' || result.status.state === 'error')
            ) || (
                Array.isArray(result.panel?.fileTargets) && result.panel.fileTargets.length > 0
            ) || (
                Array.isArray(result.panel?.issues) && result.panel.issues.length > 0
            ) || (
                Array.isArray(result.autoPlan?.blocked?.unsupported) && result.autoPlan.blocked.unsupported.length > 0
            ),
            'auto sync update on Overleaf',
            60000,
        );
        assertCondition(
            typeof autoSyncObservation.remote?.content === 'string' && autoSyncObservation.remote.content.includes(localMarker),
            `Overleaf did not receive the auto-synced local CV.tex update. Status: ${JSON.stringify(autoSyncObservation.status)} Panel: ${JSON.stringify(autoSyncObservation.panel)} AutoPlan: ${JSON.stringify(autoSyncObservation.autoPlan)}`,
        );

        let browserState = await waitForBrowserState(
            () => browserFileState(cvFileName, true),
            (state) => state.fileVisible && stateContains(state, localMarker),
            'auto sync update in browser',
            60000,
        );
        assertCondition(stateContains(browserState, localMarker), 'Browser editor did not show the auto-synced local file update');

        baselineThread = (await invokeHost('baseline')).thread;
        assertCondition(baselineThread && baselineThread.docPath === '/CV.tex', 'Failed to resolve the baseline review thread');

        const shiftedThreadResult = await invokeHost('openThread', { threadId: baselineThread.threadId });
        assertCondition(
            shiftedThreadResult.selection && shiftedThreadResult.selection.selectedText === baselineThread.quotedText,
            'Extension could not reopen the baseline review thread after auto sync moved CV.tex',
        );

        await waitForBrowserState(
            () => {
                browserResetToReviewPanel();
                browserClickThread('Xiurui Pan');
                return browserSnapshot();
            },
            (snapshot) => snapshot.snapshotText.includes(baselineThread.quotedText),
            'baseline review highlight after auto sync',
            60000,
        );

        await invokeHost('writeRemoteTextFile', {
            remotePath: cvRemotePath,
            content: `${remoteMarker}\n${originalCvContent}`,
        });
        const mirrorFile = await invokeHost('waitForMirrorFile', {
            remotePath: cvRemotePath,
            includes: remoteMarker,
            excludes: localMarker,
            timeoutMs: 60000,
            description: 'mirror file remote auto refresh',
        });
        assertCondition(mirrorFile.content.includes(remoteMarker), 'Local mirror did not receive the remote auto-refresh update');

        browserState = await waitForBrowserState(
            () => browserFileState(cvFileName, true),
            (state) => state.fileVisible && stateContains(state, remoteMarker) && !stateContains(state, localMarker),
            'remote update reflected in browser and local mirror',
            60000,
        );
        assertCondition(stateContains(browserState, remoteMarker), 'Browser editor did not show the remote update after auto refresh');

        fs.writeFileSync(localCreatePath, `${localCreateMarker}\n\\section{Local Auto Sync Create}\n`, 'utf8');
        await sleep(3000);

        const createdRemoteTextFile = await waitForHostValue(
            () => invokeHost('readRemoteTextFile', {
                remotePath: localCreateRemotePath,
            }),
            (result) => typeof result.content === 'string' && result.content.includes(localCreateMarker),
            'auto-created local file content on Overleaf',
            60000,
        );
        assertCondition(
            typeof createdRemoteTextFile.content === 'string' && createdRemoteTextFile.content.includes(localCreateMarker),
            'Overleaf did not receive the content of the auto-created local text file',
        );

        browserState = await waitForBrowserState(
            () => browserFileState(localCreateFileName, true),
            (state) => state.fileVisible && stateContains(state, localCreateMarker),
            'local text file creation auto sync',
            60000,
        );
        assertCondition(stateContains(browserState, localCreateMarker), 'Browser editor did not show the auto-synced local file creation');

        fs.unlinkSync(localCreatePath);
        await sleep(3000);

        browserState = await waitForBrowserState(
            () => browserFileState(localCreateFileName, false),
            (state) => !state.fileVisible,
            'local text file deletion auto sync',
            60000,
        );
        assertCondition(!browserState.fileVisible, 'Browser file tree still showed the locally deleted text file');

        await invokeHost('writeRemoteTextFile', {
            remotePath: remoteCreateRemotePath,
            content: `${remoteCreateMarker}\n\\section{Remote Auto Sync Create}\n`,
        });
        const remoteCreateMirrorFile = await invokeHost('waitForMirrorFile', {
            remotePath: remoteCreateRemotePath,
            includes: remoteCreateMarker,
            timeoutMs: 60000,
            description: 'mirror file remote create auto refresh',
        });
        assertCondition(remoteCreateMirrorFile.content.includes(remoteCreateMarker), 'Local mirror did not receive the remote-created text file');

        browserState = await waitForBrowserState(
            () => browserFileState(remoteCreateFileName, true),
            (state) => state.fileVisible && stateContains(state, remoteCreateMarker),
            'remote text file creation reflected in browser and mirror',
            60000,
        );
        assertCondition(stateContains(browserState, remoteCreateMarker), 'Browser editor did not show the remote-created text file');

        await invokeHost('deleteRemoteTextFile', { remotePath: remoteCreateRemotePath });
        const deletedRemoteCreateMirrorFile = await invokeHost('waitForMirrorFile', {
            remotePath: remoteCreateRemotePath,
            exists: false,
            timeoutMs: 60000,
            description: 'mirror file remote delete auto refresh',
        });
        assertCondition(deletedRemoteCreateMirrorFile.exists === false, 'Local mirror still contained the remote-deleted text file');

        browserState = await waitForBrowserState(
            () => browserFileState(remoteCreateFileName, false),
            (state) => !state.fileVisible,
            'remote text file deletion reflected in browser and mirror',
            60000,
        );
        assertCondition(!browserState.fileVisible, 'Browser file tree still showed the remote-deleted text file');

        await invokeHost('writeRemoteTextFile', {
            remotePath: renameSourceRemotePath,
            content: `${renameMarker}\n\\section{Auto Sync Rename Source}\n`,
        });
        const renameMirrorFile = await invokeHost('waitForMirrorFile', {
            remotePath: renameSourceRemotePath,
            includes: renameMarker,
            timeoutMs: 60000,
            description: 'mirror file for rename source',
        });
        assertCondition(renameMirrorFile.content.includes(renameMarker), 'Local mirror did not receive the rename source file');
        assertCondition(fs.existsSync(renameSourcePath), 'Rename source file was not created in the local mirror');
        fs.mkdirSync(renameDestFolderPath, { recursive: true });
        fs.renameSync(renameSourcePath, renameDestPath);
        const renameStatus = await waitForHostValue(
            () => invokeHost('mirrorSyncStatus'),
            (result) => result.status &&
                result.status.state === 'ready' &&
                typeof result.status.detail === 'string' &&
                result.status.detail.includes('safe mirror change'),
            'auto rename ready state with applied-change detail',
            60000,
        );
        assertCondition(renameStatus.status && renameStatus.status.state === 'ready', 'Safe local rename should keep mirror sync in the ready state');
        assertCondition(
            renameStatus.status && typeof renameStatus.status.detail === 'string' && renameStatus.status.detail.includes('safe mirror change'),
            'Safe local rename did not surface a successful auto-sync status message',
        );

        browserState = await waitForBrowserState(
            () => browserFileState(renameSourceFileName, false),
            (state) => !state.fileVisible,
            'rename source removed from Overleaf after auto rename',
            60000,
        );
        assertCondition(!browserState.fileVisible, 'Overleaf still showed the rename source file after auto rename');

        const renameBrowserState = await waitForBrowserState(
            () => browserFileState(`${renameDestFolderName}/${renameDestFileName}`, true),
            (state) => state.fileVisible && stateContains(state, renameMarker),
            'safe rename appears on Overleaf',
            60000,
        );
        assertCondition(stateContains(renameBrowserState, renameMarker), 'Overleaf did not show the auto-synced renamed file');

        const renamedRemoteFile = await waitForHostValue(
            () => invokeHost('readRemoteTextFile', { remotePath: renameDestRemotePath }),
            (result) => typeof result.content === 'string' && result.content.includes(renameMarker),
            'renamed remote file content',
            60000,
        );
        assertCondition(renamedRemoteFile.content.includes(renameMarker), 'Overleaf did not expose the renamed file content after auto sync');
        const removedRenameSource = await invokeHost('waitForMirrorFile', {
            remotePath: renameSourceRemotePath,
            exists: false,
            timeoutMs: 60000,
            description: 'rename source removed from local mirror',
        });
        assertCondition(removedRenameSource.exists === false, 'Local mirror still contained the rename source after auto rename');

        const unsafeTempFileName = `codex-auto-review-${stamp}.tex`;
        const unsafePromptResult = await invokeHost('triggerUnsafeAutoSyncReviewPrompt', {
            remotePath: `/${unsafeTempFileName}`,
            content: `% [codex-auto-sync 2026-03-26 ${stamp}] unsafe-new-file\n`,
            warningIncludes: 'Review + Sync',
            warningAction: 'Review Sync',
            timeoutMs: 60000,
        });
        assertCondition(
            typeof unsafePromptResult.warning === 'string' &&
            unsafePromptResult.warning.includes('Auto Sync'),
            'Unsafe auto-sync change did not raise an auto-sync review warning',
        );
        assertCondition(
            Array.isArray(unsafePromptResult.actions) && unsafePromptResult.actions.includes('Review Sync'),
            'Unsafe auto-sync warning did not offer the Review Sync action',
        );
        assertCondition(
            Array.isArray(unsafePromptResult.actions) &&
            unsafePromptResult.actions.includes('Open Issues') &&
            unsafePromptResult.actions.includes('Show Log'),
            'Unsafe auto-sync warning did not expose the richer issue/log actions',
        );
        assertCondition(
            typeof unsafePromptResult.warning === 'string' &&
            unsafePromptResult.warning.includes(unsafeTempFileName),
            'Unsafe auto-sync warning did not mention the blocked file name',
        );

        const unsafeBrowserState = await waitForBrowserState(
            () => browserFileState(unsafeTempFileName, false),
            (state) => !state.fileVisible,
            'unsafe auto-sync file remains local only',
            30000,
        );
        assertCondition(!unsafeBrowserState.fileVisible, 'Unsafe auto-sync file should not be pushed to Overleaf automatically');

        autoBinaryFileName = `codex-auto-binary-${stamp}.png`;
        autoBinaryRemotePath = `/${autoBinaryFileName}`;
        autoBinaryPath = path.join(exportRoot, autoBinaryFileName);
        const autoBinaryV1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03, 0x04]);
        const autoBinaryV2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xaa, 0xbb, 0xcc, 0xdd]);
        fs.writeFileSync(autoBinaryPath, autoBinaryV1);
        await invokeHost('waitForAutoSyncIdle', { timeoutMs: 60000 });
        const autoBinaryRemoteV1 = await invokeHost('readRemoteFileMetadata', { remotePath: autoBinaryRemotePath });
        assertCondition(
            autoBinaryRemoteV1.byteLength === autoBinaryV1.length &&
            autoBinaryRemoteV1.sha256 === sha256(autoBinaryV1),
            'Binary auto sync did not upload the new local binary file',
        );
        const autoBinaryCreateBrowserState = await waitForBrowserState(
            () => browserFileState(autoBinaryFileName, false),
            (state) => state.fileVisible,
            'auto binary file creation in browser',
            60000,
        );
        assertCondition(autoBinaryCreateBrowserState.fileVisible, 'Browser file tree did not show the auto-synced binary upload');
        let autoBinaryPanel = await invokeHost('mirrorSyncPanelSnapshot');
        assertCondition(
            !(autoBinaryPanel.snapshot?.files || []).some((file) => file.remotePath === autoBinaryRemotePath),
            'Mirror Sync panel should not keep a locally auto-synced binary upload pending',
        );

        fs.writeFileSync(autoBinaryPath, autoBinaryV2);
        await invokeHost('waitForAutoSyncIdle', { timeoutMs: 60000 });
        const autoBinaryRemoteV2 = await invokeHost('readRemoteFileMetadata', { remotePath: autoBinaryRemotePath });
        assertCondition(
            autoBinaryRemoteV2.byteLength === autoBinaryV2.length &&
            autoBinaryRemoteV2.sha256 === sha256(autoBinaryV2),
            'Binary auto sync did not replace the uploaded binary content',
        );

        autoBinaryRenamedFileName = `codex-auto-binary-renamed-${stamp}.png`;
        autoBinaryRenamedRemotePath = `/${autoBinaryRenamedFileName}`;
        autoBinaryRenamedPath = path.join(exportRoot, autoBinaryRenamedFileName);
        fs.renameSync(autoBinaryPath, autoBinaryRenamedPath);
        autoBinaryPath = undefined;
        await invokeHost('waitForAutoSyncIdle', { timeoutMs: 60000 });
        const autoBinaryRenameBrowserState = await waitForBrowserState(
            () => browserFileState(autoBinaryRenamedFileName, false),
            (state) => state.fileVisible,
            'auto binary rename in browser',
            60000,
        );
        assertCondition(autoBinaryRenameBrowserState.fileVisible, 'Browser file tree did not show the renamed binary upload');
        const autoBinaryRenameSourceState = await waitForBrowserState(
            () => browserFileState(autoBinaryFileName, false),
            (state) => !state.fileVisible,
            'auto binary rename source removed in browser',
            60000,
        );
        assertCondition(!autoBinaryRenameSourceState.fileVisible, 'Browser file tree still shows the old binary path after auto rename');

        fs.unlinkSync(autoBinaryRenamedPath);
        autoBinaryRenamedPath = undefined;
        await invokeHost('waitForAutoSyncIdle', { timeoutMs: 60000 });
        const autoBinaryDeleteBrowserState = await waitForBrowserState(
            () => browserFileState(autoBinaryRenamedFileName, false),
            (state) => !state.fileVisible,
            'auto binary deletion in browser',
            60000,
        );
        assertCondition(!autoBinaryDeleteBrowserState.fileVisible, 'Browser file tree still shows the deleted binary upload after auto sync');

        remoteBinaryFileName = `codex-auto-remote-binary-${stamp}.png`;
        remoteBinaryRemotePath = `/${remoteBinaryFileName}`;
        remoteBinaryPath = path.join(exportRoot, remoteBinaryFileName);
        const remoteBinaryV1 = [0x89, 0x50, 0x4e, 0x47, 0x10, 0x11, 0x12, 0x13];
        const remoteBinaryV2 = [0x89, 0x50, 0x4e, 0x47, 0x20, 0x21, 0x22, 0x23];
        await invokeHost('writeRemoteBinaryFile', { remotePath: remoteBinaryRemotePath, bytes: remoteBinaryV1 });
        await invokeHost('waitForAutoSyncIdle', { timeoutMs: 60000 });
        assertCondition(fs.existsSync(remoteBinaryPath), 'Remote binary create did not appear in the local mirror');
        assertCondition(sha256(fs.readFileSync(remoteBinaryPath)) === sha256(Buffer.from(remoteBinaryV1)), 'Remote binary create did not preserve the expected bytes locally');
        const remoteBinaryCreateBrowserState = await waitForBrowserState(
            () => browserFileState(remoteBinaryFileName, false),
            (state) => state.fileVisible,
            'remote binary create visible in browser',
            60000,
        );
        assertCondition(remoteBinaryCreateBrowserState.fileVisible, 'Browser file tree did not show the remotely created binary file');

        await invokeHost('writeRemoteBinaryFile', { remotePath: remoteBinaryRemotePath, bytes: remoteBinaryV2 });
        await invokeHost('waitForAutoSyncIdle', { timeoutMs: 60000 });
        assertCondition(sha256(fs.readFileSync(remoteBinaryPath)) === sha256(Buffer.from(remoteBinaryV2)), 'Remote binary update did not overwrite the local mirror bytes');

        remoteBinaryRenamedFileName = `codex-auto-remote-binary-renamed-${stamp}.png`;
        remoteBinaryRenamedRemotePath = `/${remoteBinaryRenamedFileName}`;
        remoteBinaryRenamedPath = path.join(exportRoot, remoteBinaryRenamedFileName);
        await invokeHost('renameRemotePath', { fromRemotePath: remoteBinaryRemotePath, toRemotePath: remoteBinaryRenamedRemotePath });
        await invokeHost('waitForAutoSyncIdle', { timeoutMs: 60000 });
        assertCondition(fs.existsSync(remoteBinaryRenamedPath), 'Remote binary rename did not move the local mirror file');
        assertCondition(!fs.existsSync(remoteBinaryPath), 'Remote binary rename left the old local mirror path behind');
        const remoteBinaryRenameBrowserState = await waitForBrowserState(
            () => browserFileState(remoteBinaryRenamedFileName, false),
            (state) => state.fileVisible,
            'remote binary rename visible in browser',
            60000,
        );
        assertCondition(remoteBinaryRenameBrowserState.fileVisible, 'Browser file tree did not show the renamed remote binary file');

        await invokeHost('deleteRemotePath', { remotePath: remoteBinaryRenamedRemotePath });
        await invokeHost('waitForAutoSyncIdle', { timeoutMs: 60000 });
        assertCondition(!fs.existsSync(remoteBinaryRenamedPath), 'Remote binary delete did not remove the local mirror file');
        const remoteBinaryDeleteBrowserState = await waitForBrowserState(
            () => browserFileState(remoteBinaryRenamedFileName, false),
            (state) => !state.fileVisible,
            'remote binary delete reflected in browser',
            60000,
        );
        assertCondition(!remoteBinaryDeleteBrowserState.fileVisible, 'Browser file tree still shows the deleted remote binary file');

        autoBinaryFileName = `codex-auto-binary-conflict-${stamp}.png`;
        autoBinaryRemotePath = `/${autoBinaryFileName}`;
        autoBinaryPath = path.join(exportRoot, autoBinaryFileName);
        const binaryConflictRemote = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x30, 0x31, 0x32, 0x33]);
        const binaryConflictLocal = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x40, 0x41, 0x42, 0x43]);
        await invokeHost('writeRemoteBinaryFile', { remotePath: autoBinaryRemotePath, bytes: Array.from(binaryConflictRemote) });
        await invokeHost('waitForAutoSyncIdle', { timeoutMs: 60000 });
        fs.writeFileSync(autoBinaryPath, binaryConflictLocal);
        const futureTime = new Date(Date.now() + 2000);
        fs.utimesSync(autoBinaryPath, futureTime, futureTime);
        await invokeHost('waitForAutoSyncIdle', { timeoutMs: 60000 });
        const binaryConflictRemoteMetadata = await invokeHost('readRemoteFileMetadata', { remotePath: autoBinaryRemotePath });
        assertCondition(
            binaryConflictRemoteMetadata.sha256 === sha256(binaryConflictLocal),
            'Binary conflict resolution should prefer the newer local file when its mtime is newer',
        );
        autoBinaryPanel = await invokeHost('mirrorSyncPanelSnapshot');
        assertCondition(
            !(autoBinaryPanel.snapshot?.files || []).some((file) => file.remotePath === autoBinaryRemotePath),
            'Binary conflict resolution should not leave the path pending in Mirror Sync review',
        );
        fs.unlinkSync(autoBinaryPath);
        autoBinaryPath = undefined;
        await invokeHost('waitForAutoSyncIdle', { timeoutMs: 60000 });

        const outputDir = path.join(repoRoot, 'output', 'review-smoke');
        fs.mkdirSync(outputDir, { recursive: true });
        fs.writeFileSync(path.join(outputDir, 'project-mirror-auto-sync-report.json'), JSON.stringify({
            projectId,
            exportRoot,
            debugFile: cvRemotePath,
            localMarker,
            remoteMarker,
            localCreateFileName,
            localCreateMarker,
            remoteCreateFileName,
            remoteCreateMarker,
            renameSourceFileName,
            renameDestFileName,
            renameMarker,
            unsafeReviewWarning: unsafePromptResult.warning,
            unsafeReviewAction: unsafePromptResult.actions,
            autoBinaryFileName,
            autoBinaryRenamedFileName,
            remoteBinaryFileName,
            remoteBinaryRenamedFileName,
            reviewThreadId: baselineThread.threadId,
            reviewQuotedText: baselineThread.quotedText,
            status: 'passed',
        }, null, 2), 'utf8');
        log('[project-auto-sync] auto mirror sync verification passed');
    } finally {
        await cleanup();
    }
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
