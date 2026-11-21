$ErrorActionPreference = 'Stop'
$pidFile = 'E:\ai\ninfer\runtime\claude-router.pid'

# Only stop processes whose command line actually points at this router.
$targets = Get-CimInstance Win32_Process |
    Where-Object { $_.CommandLine -like '*claude-router.mjs*' }
if ($targets) {
    foreach ($target in $targets) {
        Stop-Process -Id $target.ProcessId -Force -ErrorAction SilentlyContinue
        Write-Host "stopped claude-router (PID $($target.ProcessId))"
    }
} else {
    Write-Host 'claude-router is not running'
}
Remove-Item -LiteralPath $pidFile -ErrorAction SilentlyContinue
