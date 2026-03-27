$ErrorActionPreference = 'Stop'

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

npm --prefix $repoRoot run compile
if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
}
