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
const reviewHostPort = Number(process.env.REVIEW_HOST_PORT || '43189');
const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const scratchParent = process.env.REVIEW_SCRATCH_PARENT || (
    process.env.SystemDrive ? `${process.env.SystemDrive}\\` : os.tmpdir()
);
const extensionAliasRoot = process.env.REVIEW_EXTENSION_ALIAS_ROOT || path.join(scratchParent, 'ow-review-bridge', 'extension-src');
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

function assertCondition(condition, message) {
    if (!condition) {
        throw new Error(message);
    }
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForJsonFile(filePath, description, predicate, timeoutMs = 45000) {
    const startedAt = Date.now();
    let lastValue;
    while (Date.now() - startedAt < timeoutMs) {
        if (fs.existsSync(filePath)) {
            try {
                lastValue = JSON.parse(fs.readFileSync(filePath, 'utf8'));
                if (predicate(lastValue)) {
                    return lastValue;
                }
            } catch (_error) {
                // Keep polling while the bridge rewrites the JSON file.
            }
        }
        await sleep(1000);
    }

    throw new Error(`Timed out waiting for ${description}\nLast value: ${JSON.stringify(lastValue)}`);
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

function browserFileState(fileName) {
    return parseRunCodeResult(runBrowserCode(
        `async function(page) {
            await page.goto(${JSON.stringify(projectUrl)});
            await page.waitForLoadState('domcontentloaded');
            await page.waitForTimeout(1500);
            const fileTreeTab = page.getByText('File tree', { exact: true }).first();
            if (await fileTreeTab.count()) {
                await fileTreeTab.click({ timeout: 30000 });
                await page.waitForTimeout(500);
            }
            const fileMatches = page.getByText(${JSON.stringify(fileName)}, { exact: true });
            let fileVisible = false;
            for (let index = 0; index < await fileMatches.count(); index += 1) {
                const candidate = fileMatches.nth(index);
                if (await candidate.isVisible()) {
                    await candidate.click({ timeout: 30000 });
                    await page.waitForTimeout(1200);
                    fileVisible = true;
                    break;
                }
            }
            return {
                fileVisible,
                bodyText: await page.evaluate(() => document.body.innerText),
            };
        }`,
    ));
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
    return requestJson('/invoke', { action, payload });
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

    let bridgeTempRemotePath;
    const cleanup = async () => {
        try {
            if (bridgeTempRemotePath) {
                await invokeHost('deleteRemoteTextFile', { remotePath: bridgeTempRemotePath }).catch(() => undefined);
            }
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

        const docsResult = await invokeHost('listDocs');
        const projectSnapshotA = await invokeHost('copyProjectSnapshotPath');
        const exportRoot = projectSnapshotA.clipboard;
        assertCondition(exportRoot && fs.existsSync(exportRoot), 'Project export folder was not created');
        assertCondition(fs.statSync(exportRoot).isDirectory(), 'Project export path is not a directory');

        const sampleDocs = docsResult.docs.slice(0, Math.min(docsResult.docs.length, 3));
        for (const doc of sampleDocs) {
            const exportedPath = path.join(exportRoot, doc.path.replace(/^\//, '').replace(/\//g, path.sep));
            assertCondition(
                fs.existsSync(exportedPath),
                `Project export does not include ${doc.path}`,
            );
        }

        const sentinel = '[codex-project-snapshot-overwrite-check]';
        const cvPath = path.join(exportRoot, 'CV.tex');
        assertCondition(fs.existsSync(cvPath), 'Exported project is missing CV.tex');
        fs.writeFileSync(cvPath, sentinel, 'utf8');

        const projectSnapshotB = await invokeHost('copyProjectSnapshotPath');
        assertCondition(projectSnapshotB.clipboard === exportRoot, 'Project export path changed across repeated exports');
        const refreshedContent = fs.readFileSync(cvPath, 'utf8');
        assertCondition(!refreshedContent.includes(sentinel), 'Project export did not overwrite the previous file');
        assertCondition(refreshedContent.includes('\\documentclass'), 'Overwritten project export content is invalid');

        const copiedBridgeMetadata = await invokeHost('copyBridgeMetadataPath');
        const bridgeMetadata = await invokeHost('readBridgeMetadata');
        assertCondition(copiedBridgeMetadata.clipboard && fs.existsSync(copiedBridgeMetadata.clipboard), 'Bridge metadata path was not copied or written');
        assertCondition(
            copiedBridgeMetadata.clipboard === bridgeMetadata.exportMetadataPath,
            'Copied bridge metadata path does not match the exported metadata file',
        );
        assertCondition(fs.existsSync(bridgeMetadata.bridgeMetadataPath), 'Shared bridge.json was not written');
        assertCondition(bridgeMetadata.exportMetadata.exportRoot === exportRoot, 'Export metadata did not point at the stable export root');
        assertCondition(bridgeMetadata.bridgeMetadata.exportRoot === exportRoot, 'Shared bridge metadata did not point at the stable export root');
        assertCondition(bridgeMetadata.exportMetadata.projectId === projectId, 'Bridge metadata project id mismatch');
        assertCondition(
            bridgeMetadata.exportMetadata.manifestPath.endsWith('.overleaf-workshop-sync.json'),
            'Bridge metadata manifest path is missing the sync manifest',
        );
        assertCondition(
            bridgeMetadata.exportMetadata.mirrorSyncStatus && typeof bridgeMetadata.exportMetadata.mirrorSyncStatus.state === 'string',
            'Bridge metadata is missing mirror sync status details',
        );
        assertCondition(
            bridgeMetadata.exportMetadata.snapshotDirectories &&
            fs.existsSync(path.dirname(bridgeMetadata.bridgeMetadataPath)),
            'Bridge metadata snapshot directories were not recorded',
        );
        assertCondition(
            typeof bridgeMetadata.exportMetadata.bridgeRequestPath === 'string' &&
            typeof bridgeMetadata.exportMetadata.bridgeResponsePath === 'string',
            'Bridge metadata is missing the bridge request/response paths',
        );
        assertCondition(
            bridgeMetadata.exportMetadata.binaryPolicy &&
            bridgeMetadata.exportMetadata.binaryPolicy.renameExistingBinary === true &&
            bridgeMetadata.exportMetadata.binaryPolicy.createBinary === true &&
            bridgeMetadata.exportMetadata.binaryPolicy.overwriteBinary === true &&
            bridgeMetadata.exportMetadata.binaryPolicy.autoSyncBinary === false,
            'Bridge metadata is missing the binary sync policy',
        );

        const refreshRequestId = `bridge-refresh-${Date.now()}`;
        fs.writeFileSync(
            bridgeMetadata.exportMetadata.bridgeRequestPath,
            JSON.stringify({ id: refreshRequestId, action: 'refreshStatus' }, null, 2),
            'utf8',
        );
        const refreshResponse = await waitForJsonFile(
            bridgeMetadata.exportMetadata.bridgeResponsePath,
            'bridge refreshStatus response',
            (value) => value && value.id === refreshRequestId && value.ok === true && value.snapshot,
        );
        assertCondition(refreshResponse.snapshot.status, 'Bridge refreshStatus response did not include a mirror sync snapshot');

        const bridgeStamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
        const bridgeTempFileName = `codex-bridge-${bridgeStamp}.tex`;
        bridgeTempRemotePath = `/${bridgeTempFileName}`;
        fs.writeFileSync(path.join(exportRoot, bridgeTempFileName), [
            '\\documentclass{article}',
            '\\begin{document}',
            `% [codex-bridge ${bridgeStamp}] sync-approved`,
            '\\end{document}',
            '',
        ].join('\n'), 'utf8');
        const approveRequestId = `bridge-approve-${bridgeStamp}`;
        fs.writeFileSync(
            bridgeMetadata.exportMetadata.bridgeRequestPath,
            JSON.stringify({
                id: approveRequestId,
                action: 'setApproval',
                approved: true,
                remotePaths: [bridgeTempRemotePath],
            }, null, 2),
            'utf8',
        );
        const approveResponse = await waitForJsonFile(
            bridgeMetadata.exportMetadata.bridgeResponsePath,
            'bridge setApproval response',
            (value) => value && value.id === approveRequestId,
        );
        assertCondition(approveResponse.ok === true, `Bridge setApproval request failed: ${approveResponse.message}`);
        assertCondition(
            Array.isArray(approveResponse.snapshot?.approvedTargets) &&
            approveResponse.snapshot.approvedTargets.some((target) => target.remotePath === bridgeTempRemotePath),
            'Bridge setApproval response did not expose the approved mirror target',
        );
        const syncRequestId = `bridge-sync-${bridgeStamp}`;
        fs.writeFileSync(
            bridgeMetadata.exportMetadata.bridgeRequestPath,
            JSON.stringify({
                id: syncRequestId,
                action: 'syncApproved',
            }, null, 2),
            'utf8',
        );
        const syncResponse = await waitForJsonFile(
            bridgeMetadata.exportMetadata.bridgeResponsePath,
            'bridge syncApproved response',
            (value) => value && value.id === syncRequestId,
        );
        assertCondition(syncResponse.ok === true, `Bridge syncApproved request failed: ${syncResponse.message}`);
        const syncedBridgeFile = await invokeHost('readRemoteTextFile', { remotePath: bridgeTempRemotePath });
        assertCondition(
            typeof syncedBridgeFile.content === 'string' && syncedBridgeFile.content.includes(`[codex-bridge ${bridgeStamp}] sync-approved`),
            'Bridge syncApproved request did not update Overleaf',
        );
        const bridgeBrowserState = browserFileState(bridgeTempFileName);
        assertCondition(
            bridgeBrowserState.fileVisible && bridgeBrowserState.bodyText.includes(`[codex-bridge ${bridgeStamp}] sync-approved`),
            'Bridge syncApproved request did not show up in the browser editor',
        );

        const projectBridge = await invokeHost('bridgeSnapshot', { kind: 'project' });
        assertCondition(projectBridge.snapshotUri && fs.existsSync(projectBridge.snapshotUri), 'Project Codex snapshot was not created');
        const bridgeContent = fs.readFileSync(projectBridge.snapshotUri, 'utf8');
        assertCondition(bridgeContent.includes('# Overleaf read-only project snapshot'), 'Project Codex snapshot header is missing');
        assertCondition(
            projectBridge.commands.includes('overleaf-workshop.collaboration.copyProjectSnapshotPath'),
            'Project snapshot copy command is not registered',
        );
        assertCondition(
            projectBridge.commands.includes('overleaf-workshop.collaboration.addProjectSnapshotToCodex'),
            'Project snapshot Codex command is not registered',
        );

        const report = {
            projectId,
            docCount: docsResult.docs.length,
            exportRoot,
            codexSnapshotPath: projectBridge.snapshotUri,
            bridgeMetadataPath: bridgeMetadata.exportMetadataPath,
            bridgeRootMetadataPath: bridgeMetadata.bridgeMetadataPath,
            bridgeRequestPath: bridgeMetadata.exportMetadata.bridgeRequestPath,
            bridgeResponsePath: bridgeMetadata.exportMetadata.bridgeResponsePath,
            sampleDocs: sampleDocs.map((doc) => doc.path),
            status: 'passed',
        };

        const outputDir = path.join(repoRoot, 'output', 'review-smoke');
        fs.mkdirSync(outputDir, { recursive: true });
        fs.writeFileSync(path.join(outputDir, 'project-bridge-report.json'), JSON.stringify(report, null, 2), 'utf8');
        console.log('[project-bridge] verification passed');
    } finally {
        await cleanup();
    }
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
