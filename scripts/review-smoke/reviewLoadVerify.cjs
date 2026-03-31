const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const repoRoot = path.resolve(__dirname, '..', '..');
const scratchParent = process.env.REVIEW_SCRATCH_PARENT || (
    process.env.SystemDrive ? `${process.env.SystemDrive}\\` : os.tmpdir()
);
const scratchRoot = process.env.REVIEW_SCRATCH_ROOT || fs.mkdtempSync(path.join(scratchParent, 'ow-review-load-'));
const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const extensionAliasRoot = process.env.REVIEW_EXTENSION_ALIAS_ROOT || path.join(scratchRoot, 'extension-src');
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

const browserSession = process.env.OVERLEAF_BROWSER_SESSION || 'overleaf';
const projectId = process.env.OVERLEAF_PROJECT_ID;
const projectUrl = `https://www.overleaf.com/project/${projectId}`;
const reviewHostPort = Number(process.env.REVIEW_HOST_PORT || '43188');

function log(message) {
    process.stdout.write(`${message}\n`);
}

function assertCondition(condition, message) {
    if (!condition) {
        throw new Error(message);
    }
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
    log(`[review-load] host -> ${action}`);
    const result = await requestJson('/invoke', { action, payload });
    log(`[review-load] host <- ${action}`);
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

async function waitForReviewTreeLoaded(timeoutMs = 60000) {
    const startedAt = Date.now();
    let lastSnapshot;

    while (Date.now() - startedAt < timeoutMs) {
        lastSnapshot = await invokeHost('treeSnapshot');
        const loadingNode = lastSnapshot.tree[0]?.label === 'Loading review threads...';
        if (
            lastSnapshot.initialized &&
            !lastSnapshot.initializeInFlight &&
            !lastSnapshot.unsupportedReason &&
            !loadingNode &&
            lastSnapshot.rootItemCount > 0
        ) {
            return lastSnapshot;
        }

        await new Promise((resolve) => setTimeout(resolve, 1000));
    }

    throw new Error(`Timed out waiting for review tree to load\nLast snapshot: ${JSON.stringify(lastSnapshot)}`);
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

    log('[review-load] Opening the Overleaf project in the persistent browser session...');
    runPwcli(['--session', browserSession, 'open', projectUrl, '--browser', 'chrome', '--headed', '--persistent']);

    log('[review-load] Extracting browser cookies for the extension login...');
    const browserIdentity = browserGetCookieHeader();
    assertCondition(browserIdentity.cookieHeader.includes('overleaf_session2='), 'Expected an Overleaf session cookie');

    log('[review-load] Starting the VS Code extension host...');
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
                REVIEW_HOST_SKIP_FORCE_INIT: '1',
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

    try {
        await waitForHostReady();
        log('[review-load] VS Code host is ready.');

        const focused = await invokeHost('focusReviewView');
        log(`[review-load] Initial review tree snapshot: ${JSON.stringify(focused)}`);

        const loadedSnapshot = await waitForReviewTreeLoaded();
        const labels = loadedSnapshot.tree.map((item) => item.label);
        log(`[review-load] Loaded review tree labels: ${JSON.stringify(labels)}`);

        assertCondition(labels.some((label) => label === 'CV.tex'), 'Expected the review tree to include CV.tex');
    } finally {
        await cleanup();
    }
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
