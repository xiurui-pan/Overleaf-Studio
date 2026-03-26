const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const repoRoot = path.resolve(__dirname, '..', '..');
const scratchParent = process.env.REVIEW_SCRATCH_PARENT || (
    process.env.SystemDrive ? `${process.env.SystemDrive}\\` : os.tmpdir()
);
const scratchRoot = process.env.REVIEW_SCRATCH_ROOT || fs.mkdtempSync(path.join(scratchParent, 'ow-review-'));
const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const extensionAliasRoot = process.env.REVIEW_EXTENSION_ALIAS_ROOT || path.join(scratchRoot, 'extension-src');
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

const browserSession = process.env.OVERLEAF_BROWSER_SESSION || 'overleaf';
const projectId = process.env.OVERLEAF_PROJECT_ID;
const projectUrl = `https://www.overleaf.com/project/${projectId}`;
const reviewHostPort = Number(process.env.REVIEW_HOST_PORT || '43187');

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

function writeTempFile(name, content) {
    fs.mkdirSync(scratchRoot, { recursive: true });
    const filePath = path.join(scratchRoot, name);
    fs.writeFileSync(filePath, content, 'utf8');
    return filePath;
}

function escapeRegex(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function jsQuoted(value) {
    const encoded = Array.from(value).map((char) => {
        const code = char.codePointAt(0);
        if (
            (code >= 48 && code <= 57) ||
            (code >= 65 && code <= 90) ||
            (code >= 97 && code <= 122) ||
            '-._/:'.includes(char)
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
    const output = runBrowserCode(`async function(page) { ${body} }`);
    return parseRunCodeResult(output);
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

function findRefAfterAnchor(snapshotText, anchorText, targetText) {
    const lines = getSnapshotLines(snapshotText);
    const anchorIndex = lines.findIndex((line) => line.includes(anchorText));
    assertCondition(anchorIndex >= 0, `Failed to find anchor text in snapshot: ${anchorText}`);

    for (let index = anchorIndex + 1; index < lines.length; index += 1) {
        if (lines[index].includes(targetText)) {
            const ref = getLineRef(lines[index]);
            if (ref) {
                return ref;
            }
        }
        if (index > anchorIndex + 40) {
            break;
        }
    }

    throw new Error(`Failed to find ${targetText} after ${anchorText}`);
}

function browserClickThread(text) {
    const snapshot = browserSnapshot();
    const ref = findRefInSnapshot(
        snapshot.snapshotText,
        (line) => line.includes('button "') && line.includes(text),
    );
    runPwcli(['--session', browserSession, 'click', ref]);
}

function browserReplyToThread(threadText, replyText) {
    browserClickThread(threadText);
    const snapshot = browserSnapshot();
    const replyRef = findRefAfterAnchor(snapshot.snapshotText, threadText, 'textbox "Reply"');
    runPwcli(['--session', browserSession, 'fill', replyRef, replyText]);
    runPwcli(['--session', browserSession, 'press', 'Enter']);
}

function browserOpenResolvedComments() {
    const snapshot = browserSnapshot();
    const ref = findRefInSnapshot(snapshot.snapshotText, (line) => line.includes('button "Resolved comments"'));
    runPwcli(['--session', browserSession, 'click', ref]);
}

function browserResolveThread(threadText) {
    browserClickThread(threadText);
    const snapshot = browserSnapshot();
    const resolveRef = findRefAfterAnchor(snapshot.snapshotText, threadText, 'button "Resolve comment"');
    runPwcli(['--session', browserSession, 'click', resolveRef]);
}

function browserReopenResolvedThread(threadText) {
    browserOpenResolvedComments();
    const snapshot = browserSnapshot();
    const reopenRef = (() => {
        try {
            return findRefAfterAnchor(snapshot.snapshotText, threadText, 'button "Reopen comment"');
        } catch {
            return findRefAfterAnchor(snapshot.snapshotText, threadText, 'button "Re-open"');
        }
    })();
    runPwcli(['--session', browserSession, 'click', reopenRef]);
}

async function waitForBrowserSnapshot(prepare, predicate, description, timeoutMs = 30000) {
    const startedAt = Date.now();
    let lastSnapshot;

    while (Date.now() - startedAt < timeoutMs) {
        prepare();
        lastSnapshot = browserSnapshot();
        if (predicate(lastSnapshot)) {
            return lastSnapshot;
        }
        await sleep(1000);
    }

    throw new Error(`Timed out waiting for browser snapshot: ${description}\nLast snapshot: ${lastSnapshot?.snapshotPath || 'none'}`);
}

function browserGetCookieHeader() {
    const output = runBrowserCode(
        "async function(page) { const header = (await page.context().cookies()).filter((cookie) => cookie.domain.includes('overleaf.com')).map((cookie) => cookie.name + '=' + cookie.value).join('; '); return { cookieHeader: header, title: await page.title(), url: page.url() }; }",
    );
    return parseRunCodeResult(output);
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
    log(`[review-smoke] host -> ${action}`);
    const result = await requestJson('/invoke', { action, payload });
    log(`[review-smoke] host <- ${action}`);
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
        } catch (_error) {
            // Keep polling while the host boots.
        }

        await new Promise((resolve) => setTimeout(resolve, 1000));
    }

    throw new Error('Timed out waiting for the VS Code review host to start');
}

async function main() {
    assertCondition(projectId, 'OVERLEAF_PROJECT_ID is required');

    if (!fs.existsSync(extensionAliasRoot)) {
        spawnSync(
            'cmd.exe',
            ['/c', 'mklink', '/J', extensionAliasRoot, repoRoot],
            { stdio: 'inherit' },
        );
    }

    log('[review-smoke] Opening the Overleaf project in the persistent browser session...');
    runPwcli(['--session', browserSession, 'open', projectUrl, '--browser', 'chrome', '--headed', '--persistent']);

    log('[review-smoke] Extracting browser cookies for the extension login...');
    const browserIdentity = browserGetCookieHeader();
    assertCondition(browserIdentity.cookieHeader.includes('overleaf_session2='), 'Expected an Overleaf session cookie');

    log('[review-smoke] Starting the VS Code extension host...');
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

    const cleanup = async () => {
        try {
            await invokeHost('shutdown');
        } catch (_error) {
            // The host may already be gone.
        }

        if (!hostProcess.killed) {
            hostProcess.kill();
        }
    };

    let report = {};

    try {
        await waitForHostReady();
        log('[review-smoke] VS Code host is ready.');

        const baselineState = await invokeHost('state');
        const baselineThread = baselineState.threads.find((thread) =>
            thread.docPath === '/CV.tex' &&
            thread.quotedText === 'panxr23@stu.pku.edu.cn' &&
            thread.resolved === false &&
            thread.messages[0]?.author === 'Xiurui Pan',
        );
        assertCondition(baselineThread, 'Failed to find the baseline unresolved thread in the extension state');
        assertCondition(baselineThread.messages[0].author === 'Xiurui Pan', 'Baseline author mismatch');
        assertCondition(baselineThread.messages[0].content === '邮箱需要改', 'Baseline message mismatch');
        assertCondition(baselineThread.resolved === false, 'Baseline thread should be unresolved');

        const baselineOpen = await invokeHost('openThread', { threadId: baselineThread.threadId });
        assertCondition(baselineOpen.selection.selectedText === baselineThread.quotedText, 'Baseline open-thread selection mismatch');

        let snapshot = await waitForBrowserSnapshot(
            () => {
                browserResetToReviewPanel();
            },
            (current) => current.snapshotText.includes('Xiurui Pan') && current.snapshotText.includes('CV.tex'),
            'baseline review thread in browser',
        );

        snapshot = await waitForBrowserSnapshot(
            () => {
                browserResetToReviewPanel();
                browserClickThread('Xiurui Pan');
            },
            (current) => current.snapshotText.includes(baselineThread.quotedText),
            'baseline quoted text location in browser',
        );
        assertCondition(snapshot.snapshotText.includes(baselineThread.quotedText), 'Baseline browser snapshot does not show the quoted text location');

        const uniqueStamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
        const threadPrefix = `[codex-review-test 2026-03-25 ${uniqueStamp}]`;
        const addMessage = `${threadPrefix} add`;
        const pluginReply = `${threadPrefix} reply-original`;
        const browserReply = `${threadPrefix} browser-reply`;
        const editedReply = `${threadPrefix} reply-updated`;

        const addResult = await invokeHost('addComment', { content: addMessage });
        const tempThread = addResult.thread;
        assertCondition(tempThread.messages[0].content === addMessage, 'Plugin add-comment did not create the expected thread');

        snapshot = await waitForBrowserSnapshot(
            () => {
                browserResetToReviewPanel();
            },
            (current) => current.snapshotText.includes(threadPrefix),
            'new plugin-created thread in browser',
        );
        assertCondition(snapshot.snapshotText.includes(threadPrefix), 'Browser review panel did not show the new plugin-created thread');

        snapshot = await waitForBrowserSnapshot(
            () => {
                browserResetToReviewPanel();
                browserClickThread(threadPrefix);
            },
            (current) => current.snapshotText.includes(addResult.target.quotedText),
            'plugin-selected quoted text in browser',
        );
        assertCondition(snapshot.snapshotText.includes(addResult.target.quotedText), 'Browser review panel did not jump to the plugin-selected quoted text');

        const pluginReplyResult = await invokeHost('reply', {
            threadId: tempThread.threadId,
            content: pluginReply,
        });
        const pluginReplyMessage = pluginReplyResult.thread.messages.find((message) => message.content === pluginReply);
        assertCondition(pluginReplyMessage, 'Plugin reply message is missing in the extension state');

        snapshot = await waitForBrowserSnapshot(
            () => {
                browserResetToReviewPanel();
                browserClickThread(threadPrefix);
            },
            (current) => current.snapshotText.includes(pluginReply),
            'plugin reply in browser',
        );
        assertCondition(snapshot.snapshotText.includes(pluginReply), 'Browser review panel did not show the plugin reply');

        browserResetToReviewPanel();
        browserReplyToThread(threadPrefix, browserReply);
        await waitForBrowserSnapshot(
            () => {
                browserResetToReviewPanel();
                browserClickThread(threadPrefix);
            },
            (current) => current.snapshotText.includes(browserReply),
            'browser-originated reply in thread details',
        );
        await invokeHost('waitForThread', {
            threadId: tempThread.threadId,
            messageIncludes: browserReply,
            timeoutMs: 30000,
        });

        let extensionState = await invokeHost('state');
        let syncedThread = extensionState.threads.find((thread) => thread.threadId === tempThread.threadId);
        assertCondition(syncedThread.messages.some((message) => message.content === browserReply), 'Extension did not sync the browser-originated reply');

        const resolveResult = await invokeHost('resolve', { threadId: tempThread.threadId });
        assertCondition(resolveResult.thread.resolved === true, 'Extension resolve command did not mark the thread resolved');

        snapshot = await waitForBrowserSnapshot(
            () => {
                browserResetToReviewPanel();
            },
            (current) => !current.snapshotText.includes(threadPrefix),
            'resolved thread leaving the browser unresolved list',
        );
        assertCondition(!snapshot.snapshotText.includes(threadPrefix), 'Resolved thread still appears in the browser unresolved list');
        snapshot = await waitForBrowserSnapshot(
            () => {
                browserResetToReviewPanel();
                browserOpenResolvedComments();
            },
            (current) => current.snapshotText.includes(threadPrefix),
            'resolved thread in the browser resolved list',
        );
        assertCondition(snapshot.snapshotText.includes(threadPrefix), 'Resolved thread did not appear in the browser resolved list');

        const reopenResult = await invokeHost('reopen', { threadId: tempThread.threadId });
        assertCondition(reopenResult.thread.resolved === false, 'Extension reopen command did not restore the unresolved thread');

        snapshot = await waitForBrowserSnapshot(
            () => {
                browserResetToReviewPanel();
            },
            (current) => current.snapshotText.includes(threadPrefix),
            'reopened thread in the browser unresolved list',
        );
        assertCondition(snapshot.snapshotText.includes(threadPrefix), 'Reopened thread did not return to the browser unresolved list');

        const editResult = await invokeHost('editMessage', {
            threadId: tempThread.threadId,
            messageId: pluginReplyMessage.id,
            content: editedReply,
        });
        assertCondition(editResult.thread.messages.some((message) => message.id === pluginReplyMessage.id && message.content === editedReply), 'Extension edit command did not update the message');

        snapshot = await waitForBrowserSnapshot(
            () => {
                browserResetToReviewPanel();
                browserClickThread(threadPrefix);
            },
            (current) => current.snapshotText.includes(editedReply) && !current.snapshotText.includes(pluginReply),
            'edited reply in browser',
        );
        assertCondition(snapshot.snapshotText.includes(editedReply), 'Browser review panel did not show the edited message');
        assertCondition(!snapshot.snapshotText.includes(pluginReply), 'Browser review panel still shows the old edited message');

        const deleteMessageResult = await invokeHost('deleteMessage', {
            threadId: tempThread.threadId,
            messageId: pluginReplyMessage.id,
        });
        assertCondition(!deleteMessageResult.thread.messages.some((message) => message.id === pluginReplyMessage.id), 'Extension delete-message command did not remove the message');

        snapshot = await waitForBrowserSnapshot(
            () => {
                browserResetToReviewPanel();
                browserClickThread(threadPrefix);
            },
            (current) => !current.snapshotText.includes(editedReply),
            'deleted reply disappearing from browser',
        );
        assertCondition(!snapshot.snapshotText.includes(editedReply), 'Browser review panel still shows the deleted message');

        browserResetToReviewPanel();
        browserResolveThread(threadPrefix);
        await waitForBrowserSnapshot(
            () => {
                browserResetToReviewPanel();
                browserOpenResolvedComments();
            },
            (current) => current.snapshotText.includes(threadPrefix),
            'browser-originated resolve in resolved list',
        );
        await invokeHost('waitForResolvedState', {
            threadId: tempThread.threadId,
            resolved: true,
            timeoutMs: 30000,
        });

        extensionState = await invokeHost('state');
        syncedThread = extensionState.threads.find((thread) => thread.threadId === tempThread.threadId);
        assertCondition(syncedThread && syncedThread.resolved === true, 'Extension did not sync the browser-originated resolve');

        browserResetToReviewPanel();
        browserReopenResolvedThread(threadPrefix);
        await waitForBrowserSnapshot(
            () => {
                browserResetToReviewPanel();
            },
            (current) => current.snapshotText.includes(threadPrefix),
            'browser-originated reopen in unresolved list',
        );
        await invokeHost('waitForResolvedState', {
            threadId: tempThread.threadId,
            resolved: false,
            timeoutMs: 30000,
        });

        extensionState = await invokeHost('state');
        syncedThread = extensionState.threads.find((thread) => thread.threadId === tempThread.threadId);
        assertCondition(syncedThread && syncedThread.resolved === false, 'Extension did not sync the browser-originated reopen');

        const resolveForDelete = await invokeHost('resolve', { threadId: tempThread.threadId });
        const deleteThreadResult = await invokeHost('deleteResolvedThread', {
            docId: resolveForDelete.thread.docId,
            threadId: tempThread.threadId,
        });
        assertCondition(deleteThreadResult.deleted === true, 'Extension delete-thread command did not report success');
        await invokeHost('waitForThreadAbsent', { threadId: tempThread.threadId, timeoutMs: 30000 });

        snapshot = await waitForBrowserSnapshot(
            () => {
                browserResetToReviewPanel();
                browserOpenResolvedComments();
            },
            (current) => !current.snapshotText.includes(threadPrefix),
            'deleted resolved thread disappearing from browser',
        );
        assertCondition(!snapshot.snapshotText.includes(threadPrefix), 'Browser resolved list still shows the deleted temporary thread');

        report = {
            baseline: {
                author: baselineThread.messages[0].author,
                message: baselineThread.messages[0].content,
                docPath: baselineThread.docPath,
                quotedText: baselineThread.quotedText,
            },
            tempThread: {
                prefix: threadPrefix,
                docPath: tempThread.docPath,
                quotedText: addResult.target.quotedText,
            },
            status: 'passed',
        };

        const outputDir = path.join(repoRoot, 'output', 'review-smoke');
        fs.mkdirSync(outputDir, { recursive: true });
        fs.writeFileSync(path.join(outputDir, 'browser-verify-report.json'), JSON.stringify(report, null, 2), 'utf8');
        log('[review-smoke] All review panel checks passed.');
    } finally {
        await cleanup();
    }
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
