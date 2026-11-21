$ErrorActionPreference = 'SilentlyContinue'
$pidFile = 'E:\ai\ninfer\runtime\claude-router.pid'

# Only stop processes whose command line actually points at this router.
$targets = @(Get-CimInstance Win32_Process |
    Where-Object { $_.Name -ieq 'node.exe' -and $_.ProcessId -ne $PID -and $_.CommandLine -like '*claude-router.mjs*' })
foreach ($target in $targets) {
    Stop-Process -Id $target.ProcessId -Force -ErrorAction SilentlyContinue
    Write-Host "stopped claude-router (PID $($target.ProcessId))"
}
if ($targets.Count -eq 0) { Write-Host 'claude-router is not running' }
Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
exit 0
