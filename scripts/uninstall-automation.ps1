param(
    [switch]$StopAi
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'automation-common.ps1')

Limit-AutomationLog 5242880
foreach ($name in @('NInfer Presence', 'NInfer Night Sleep', 'NInfer Morning Start', 'NInfer Morning Wake')) {
    $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    if ($task) {
        try { Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue } catch {}
        Unregister-ScheduledTask -TaskName $name -Confirm:$false
        Write-AutomationLog ('unregistered ' + $name)
    }
}

if ($StopAi) {
    try { Invoke-AiStop } catch { Write-AutomationLog ('ERROR stopping AI: ' + $_.Exception.Message) }
}

Write-AutomationLog 'automation uninstall complete'
