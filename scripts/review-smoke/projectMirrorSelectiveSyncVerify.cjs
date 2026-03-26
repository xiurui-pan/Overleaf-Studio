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
const reviewHostPort = Number(process.env.REVIEW_HOST_PORT || '43191');
const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const scratchParent = process.env.REVIEW_SCRATCH_PARENT || (
    process.env.SystemDrive ? `${process.env.SystemDrive}\\` : os.tmpdir()
);
const extensionAliasRoot = process.env.REVIEW_EXTENSION_ALIAS_ROOT || path.join(scratchParent, 'ow-review-selective-sync', 'extension-src');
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
    log(`[project-selective-sync] host -> ${action}`);
    const result = await requestJson('/invoke', { action, payload });
    log(`[project-selective-sync] host <- ${action}`);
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
    let tempFileName;
    let tempRemotePath;
    let originalCvContent;
    let baselineThread;

    const cleanup = async () => {
        try {
            if (exportRoot && tempFilePath && fs.existsSync(tempFilePath)) {
                fs.unlinkSync(tempFilePath);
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

        const previewBootstrap = await invokeHost('previewProjectMirrorSync');
        exportRoot = previewBootstrap.exportRoot;
        assertCondition(exportRoot && fs.existsSync(exportRoot), 'Project mirror folder was not auto-initialized for selective sync');

        const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
        tempFileName = `codex-selective-${stamp}.tex`;
        tempRemotePath = `/${tempFileName}`;
        tempFilePath = path.join(exportRoot, tempFileName);
        const alphaMarker = `[codex-selective ${stamp}] alpha-synced`;
        const omegaMarker = `[codex-selective ${stamp}] omega-pending`;
        const shiftMarker = `% [codex-selective-review-shift ${stamp}]`;
        const unsyncedMarker = `% [codex-selective-unsynced ${stamp}]`;

        fs.writeFileSync(tempFilePath, [
            '\\documentclass{article}',
            '\\begin{document}',
            'alpha original',
            'middle line',
            'omega original',
            '\\end{document}',
            '',
        ].join('\n'), 'utf8');
        await invokeHost('syncProjectMirror');

        fs.writeFileSync(tempFilePath, [
            '\\documentclass{article}',
            '\\begin{document}',
            alphaMarker,
            'middle line',
            omegaMarker,
            '\\end{document}',
            '',
        ].join('\n'), 'utf8');

        const selectivePreview = await invokeHost('previewProjectMirrorSync');
        const tempItems = (selectivePreview.items || []).filter((item) => item.description === tempRemotePath && item.target?.kind === 'update');
        assertCondition(tempItems.length >= 2, 'Expected at least two selectable chunks for the temporary file');
        assertCondition(tempItems.every((item) => (item.detail || '').includes('@@ -')), 'Expected selective sync chunks to show a unified diff preview');

        await invokeHost('syncProjectMirrorSelective', {
            matchers: [{
                kind: 'update',
                descriptionIncludes: tempRemotePath,
                detailIncludes: alphaMarker,
            }],
        });

        let browserState = await waitForBrowserState(
            () => browserFileState(tempFileName, true),
            (state) => state.fileVisible && state.bodyText.includes(alphaMarker) && state.bodyText.includes('omega original') && !state.bodyText.includes(omegaMarker),
            'partial selective sync for temporary file',
            45000,
        );
        assertCondition(browserState.bodyText.includes(alphaMarker), 'Browser editor did not show the selected temp-file chunk');
        assertCondition(browserState.bodyText.includes('omega original'), 'Browser editor lost the unselected temp-file line');
        assertCondition(!browserState.bodyText.includes(omegaMarker), 'Browser editor incorrectly applied the unselected temp-file chunk');

        const remainingPreview = await invokeHost('previewProjectMirrorSync');
        const remainingTempItems = (remainingPreview.items || []).filter((item) => item.description === tempRemotePath && item.target?.kind === 'update');
        assertCondition(remainingTempItems.some((item) => (item.detail || '').includes(omegaMarker)), 'Expected the unselected temp-file chunk to remain pending');

        await invokeHost('syncProjectMirrorSelective', {
            matchers: [{
                kind: 'update',
                descriptionIncludes: tempRemotePath,
                detailIncludes: omegaMarker,
            }],
        });

        browserState = await waitForBrowserState(
            () => browserFileState(tempFileName, true),
            (state) => state.fileVisible && state.bodyText.includes(alphaMarker) && state.bodyText.includes(omegaMarker),
            'second selective sync for temporary file',
            45000,
        );
        assertCondition(browserState.bodyText.includes(omegaMarker), 'Browser editor did not show the second selected temp-file chunk');

        baselineThread = (await invokeHost('baseline')).thread;
        assertCondition(baselineThread && baselineThread.docPath === '/CV.tex', 'Failed to resolve the baseline review thread');
        const cvPath = path.join(exportRoot, 'CV.tex');
        originalCvContent = fs.readFileSync(cvPath, 'utf8');
        fs.writeFileSync(cvPath, `${shiftMarker}\n${originalCvContent}\n${unsyncedMarker}\n`, 'utf8');

        const cvPreview = await invokeHost('previewProjectMirrorSync');
        const cvItems = (cvPreview.items || []).filter((item) => item.description === '/CV.tex' && item.target?.kind === 'update');
        assertCondition(cvItems.some((item) => (item.detail || '').includes(shiftMarker)), 'Expected a selectable CV.tex chunk for the review-preserving shift');
        assertCondition(cvItems.some((item) => (item.detail || '').includes(unsyncedMarker)), 'Expected a second selectable CV.tex chunk');
        assertCondition(cvItems.every((item) => (item.detail || '').includes('@@ -')), 'Expected CV.tex chunks to show a unified diff preview');

        await invokeHost('syncProjectMirrorSelective', {
            matchers: [{
                kind: 'update',
                descriptionIncludes: '/CV.tex',
                detailIncludes: shiftMarker,
            }],
        });

        browserState = await waitForBrowserState(
            () => browserFileState('CV.tex', true),
            (state) => state.fileVisible && state.bodyText.includes(shiftMarker) && !state.bodyText.includes(unsyncedMarker),
            'partial selective sync for CV.tex',
            45000,
        );
        assertCondition(browserState.bodyText.includes(shiftMarker), 'Browser editor did not show the selected CV.tex shift chunk');
        assertCondition(!browserState.bodyText.includes(unsyncedMarker), 'Browser editor incorrectly applied the unselected CV.tex chunk');

        const shiftedThreadResult = await invokeHost('openThread', { threadId: baselineThread.threadId });
        assertCondition(
            shiftedThreadResult.selection && shiftedThreadResult.selection.selectedText === baselineThread.quotedText,
            'Extension could not reopen the baseline review thread after selective sync moved CV.tex',
        );

        await waitForBrowserState(
            () => {
                browserResetToReviewPanel();
                browserClickThread('Xiurui Pan');
                return browserSnapshot();
            },
            (snapshot) => snapshot.snapshotText.includes(baselineThread.quotedText),
            'baseline review highlight after selective sync',
            45000,
        );

        fs.writeFileSync(cvPath, originalCvContent, 'utf8');
        await invokeHost('syncProjectMirror');

        fs.unlinkSync(tempFilePath);
        await invokeHost('syncProjectMirror');
        browserState = await waitForBrowserState(
            () => browserFileState(tempFileName, false),
            (state) => !state.fileVisible,
            'temporary file deletion after selective sync',
            45000,
        );
        assertCondition(browserState.fileVisible === false, 'Temporary file still appears in the browser after cleanup');

        const outputDir = path.join(repoRoot, 'output', 'review-smoke');
        fs.mkdirSync(outputDir, { recursive: true });
        fs.writeFileSync(path.join(outputDir, 'project-mirror-selective-sync-report.json'), JSON.stringify({
            projectId,
            exportRoot,
            tempFile: tempRemotePath,
            alphaMarker,
            omegaMarker,
            shiftMarker,
            reviewThreadId: baselineThread.threadId,
            reviewQuotedText: baselineThread.quotedText,
            status: 'passed',
        }, null, 2), 'utf8');
        log('[project-selective-sync] selective mirror sync verification passed');
    } finally {
        await cleanup();
    }
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
