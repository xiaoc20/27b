. (Join-Path $PSScriptRoot 'scripts/common.ps1')
Initialize-LocalEnvironment
$launchMutex = Enter-LaunchMutex
try {
$records=@(Get-DeploymentState)
for ($i=$records.Count-1;$i -ge 0;$i--) { if ($records[$i]) { Stop-OwnedProcess $records[$i] } }
$deadline=[datetime]::UtcNow.AddSeconds(15)
while ([datetime]::UtcNow -lt $deadline) {
    $remaining=@($records | Where-Object { $_ -and (Test-OwnedProcess $_) })
    if ($remaining.Count -eq 0) { break }
    Start-Sleep -Milliseconds 250
}
$remaining=@($records | Where-Object { $_ -and (Test-OwnedProcess $_) })
if ($remaining.Count) {
    $names=@($remaining | ForEach-Object { [string]$_.name + ' (PID ' + (Get-RecordProcessId $_) + ')' })
    throw ('Failed to stop: ' + ($names -join ', ') + '. See runtime/logs.')
}
Write-LocalJson (Join-Path $script:RuntimeRoot 'processes.json') @()
Write-Host 'Stopped this checkout. Model files, sessions and application settings are retained.'
} finally {
    $launchMutex.ReleaseMutex()
    $launchMutex.Dispose()
}
