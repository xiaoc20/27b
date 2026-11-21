$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'automation-common.ps1')

$cfg = Read-AutomationConfig
$local = Get-LocalConfigCached
$state = Get-AiState
$gpu = Get-GpuStatus
$idle = [math]::Round((Get-LocalIdleSeconds), 0)
$other = Test-OtherConsoleSession

Write-Output ('time             : ' + (Get-Date).ToString('yyyy-MM-dd HH:mm:ss zzz'))
Write-Output ('user/session     : ' + [Security.Principal.WindowsIdentity]::GetCurrent().Name + ' / ' + (Get-Process -Id $PID).SessionId)
Write-Output ('idle             : ' + $idle + 's')
Write-Output ('other console    : ' + $other)
Write-Output ('engine/guard     : ' + $state.Engine + ' / ' + $state.Guard)
Write-Output ('owned processes  : ' + $state.Owned)
Write-Output ('AI running       : ' + $state.Running)
Write-Output ('active hours     : ' + $cfg.ActiveHoursStart + '-' + $cfg.ActiveHoursEnd + ' (now in window: ' + (Test-WithinActiveHours $cfg) + ')')
Write-Output ('presence paused  : ' + (Test-PresencePaused))
Write-Output ('engine busy      : ' + (Test-EngineBusy))
if ($null -eq $gpu) {
    Write-Output 'GPU              : unavailable'
} else {
    Write-Output ('GPU              : util ' + $gpu.Utilization + '%, free ' + $gpu.FreeMiB + ' / ' + $gpu.TotalMiB + ' MiB')
}
Write-Output ('ports            : engine ' + $local.EnginePort + ', guard ' + $local.GuardPort)
foreach ($name in @('NInfer Presence', 'NInfer Night Sleep', 'NInfer Morning Start')) {
    $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    if ($task) {
        $info = Get-ScheduledTaskInfo -TaskName $name
        Write-Output ('task             : ' + $name + ' | ' + $task.State + ' | next ' + $info.NextRunTime)
    } else {
        Write-Output ('task             : ' + $name + ' | not registered')
    }
}
