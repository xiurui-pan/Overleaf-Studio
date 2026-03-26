const fs = require('fs');
const os = require('os');
const path = require('path');
const { runTests } = require('@vscode/test-electron');

const extensionRoot = process.env.REVIEW_EXTENSION_ROOT || path.resolve(__dirname, '..', '..');
const extensionTestsPath = path.join(extensionRoot, 'scripts', 'review-smoke', 'vscodeHost.cjs');
const scratchParent = process.env.REVIEW_SCRATCH_PARENT || (
    process.env.SystemDrive ? `${process.env.SystemDrive}\\` : os.tmpdir()
);
const testDataRoot = process.env.REVIEW_SMOKE_ROOT || path.join(scratchParent, 'ow-review-smoke');
const userDataDir = path.join(testDataRoot, 'user-data');
const extensionsDir = path.join(testDataRoot, 'extensions');
const useDownloadedVSCode = process.env.REVIEW_USE_DOWNLOADED_VSCODE === '1';
const vscodeExecutablePath = useDownloadedVSCode ? undefined : (
    process.env.VSCODE_EXECUTABLE_PATH || path.join(
        process.env.LOCALAPPDATA || '',
        'Programs',
        'Microsoft VS Code',
        'Code.exe',
    )
);

async function main() {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(extensionsDir, { recursive: true });

    const options = {
        vscodeExecutablePath,
        extensionDevelopmentPath: extensionRoot,
        extensionTestsPath,
        extensionTestsEnv: {
            ...process.env,
        },
        launchArgs: [
            extensionRoot,
            `--user-data-dir=${userDataDir}`,
            `--extensions-dir=${extensionsDir}`,
        ],
    };

    if (!vscodeExecutablePath) {
        delete options.vscodeExecutablePath;
    }

    await runTests(options);
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
