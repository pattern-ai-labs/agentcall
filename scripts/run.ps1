# Runtime detection for Windows PowerShell — mirrors scripts/run.sh.
# Checks python, python3, py -3 (with aiohttp + websockets), then node >= 18 (with ws).
$ErrorActionPreference = 'SilentlyContinue'
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path

function Test-PythonCandidate {
    param([string]$Exe, [string[]]$PrefixArgs = @())
    if (-not (Get-Command $Exe -ErrorAction SilentlyContinue)) { return $false }
    & $Exe @PrefixArgs -c "import aiohttp, websockets" 2>$null | Out-Null
    return ($LASTEXITCODE -eq 0)
}

function Test-NodeRuntime {
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) { return $false }
    & node -e "const m = parseInt(process.versions.node.split('.')[0], 10); process.exit(m >= 18 ? 0 : 1)" 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) { return $false }
    $wsDir = Join-Path $ScriptDir 'node\node_modules\ws'
    return (Test-Path $wsDir)
}

$ErrorActionPreference = 'Continue'

if (Test-PythonCandidate -Exe 'python') {
    & python (Join-Path $ScriptDir 'python\join.py') @args
    exit $LASTEXITCODE
}
if (Test-PythonCandidate -Exe 'python3') {
    & python3 (Join-Path $ScriptDir 'python\join.py') @args
    exit $LASTEXITCODE
}
if (Test-PythonCandidate -Exe 'py' -PrefixArgs @('-3')) {
    & py -3 (Join-Path $ScriptDir 'python\join.py') @args
    exit $LASTEXITCODE
}
if (Test-NodeRuntime) {
    & node (Join-Path $ScriptDir 'node\join.js') @args
    exit $LASTEXITCODE
}

[Console]::Error.WriteLine('Error: no working Python or Node.js (>= 18) runtime found.')
if ((Get-Command python -ErrorAction SilentlyContinue) -or (Get-Command python3 -ErrorAction SilentlyContinue) -or (Get-Command py -ErrorAction SilentlyContinue)) {
    [Console]::Error.WriteLine("  Python is on PATH but missing deps - run: pip install -r `"$ScriptDir\python\requirements.txt`"")
}
if (Get-Command node -ErrorAction SilentlyContinue) {
    [Console]::Error.WriteLine("  node is on PATH but needs Node >= 18 and ws - run: npm install --prefix `"$ScriptDir\node`"")
}
if (-not (Get-Command python -ErrorAction SilentlyContinue) -and -not (Get-Command python3 -ErrorAction SilentlyContinue) -and -not (Get-Command py -ErrorAction SilentlyContinue) -and -not (Get-Command node -ErrorAction SilentlyContinue)) {
    [Console]::Error.WriteLine('  neither python nor node was found on PATH')
}
exit 1
