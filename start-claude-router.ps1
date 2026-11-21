$ErrorActionPreference = 'Stop'
$root = 'E:\ai\ninfer'
$node = Join-Path $root 'runtime\node\node.exe'
$entry = Join-Path $root 'integrations\claude-router.mjs'
$logDir = Join-Path $root 'runtime\logs'
$pidFile = Join-Path $root 'runtime\claude-router.pid'

$listening = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 1849 -State Listen -ErrorAction SilentlyContinue
if ($listening) {
    Write-Host 'claude-router already listening on 127.0.0.1:1849'
    exit 0
}
if (-not (Test-Path -LiteralPath $node)) { throw "Missing node: $node" }
if (-not (Test-Path -LiteralPath $entry)) { throw "Missing router: $entry" }
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

$process = Start-Process -FilePath $node -ArgumentList @("`"$entry`"") `
    -WorkingDirectory $root -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput (Join-Path $logDir 'claude-router.stdout.log') `
    -RedirectStandardError (Join-Path $logDir 'claude-router.stderr.log')
Set-Content -LiteralPath $pidFile -Value $process.Id -Encoding ascii
Write-Host "claude-router started (PID $($process.Id))"
