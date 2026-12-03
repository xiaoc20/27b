param()

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'automation-common.ps1')

$cfg = Read-AutomationConfig
Limit-AutomationLog $cfg.LogMaxBytes
$powershell = (Get-Command powershell.exe -ErrorAction Stop).Source
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited

function Register-NInferTask {
    param(
        [string]$Name,
        [string]$Script,
        $Trigger,
        $Settings
    )
    $action = New-ScheduledTaskAction -Execute $powershell -Argument ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $Script + '"')
    Register-ScheduledTask -TaskName $Name -Action $action -Trigger $Trigger -Principal $principal -Settings $Settings -Force | Out-Null
    $task = Get-ScheduledTask -TaskName $Name
    $info = Get-ScheduledTaskInfo -TaskName $Name
    Write-AutomationLog ('registered ' + $Name + ' | state=' + $task.State + ' | next=' + $info.NextRunTime)
}

$nightScript = Join-Path $PSScriptRoot 'night.ps1'
$nightTrigger = New-ScheduledTaskTrigger -Daily -At '04:00'
$nightSettings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit (New-TimeSpan -Hours 8) `
    -RestartCount 2 `
    -RestartInterval (New-TimeSpan -Minutes 10)
Register-NInferTask -Name 'NInfer Night Sleep' -Script $nightScript -Trigger $nightTrigger -Settings $nightSettings

$wakeScript = Join-Path $PSScriptRoot 'wake.ps1'
$wakeTrigger = New-ScheduledTaskTrigger -Daily -At '08:00'
$wakeSettings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -WakeToRun `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit (New-TimeSpan -Hours 2)
Register-NInferTask -Name 'NInfer Morning Wake' -Script $wakeScript -Trigger $wakeTrigger -Settings $wakeSettings

Write-AutomationLog ('tasks registered for ' + $user + '; keep the laptop on AC power for the 08:00 wake')
Write-AutomationLog 'mode: 04:00 sleep + 08:00 wake only; no presence watcher and no automatic AI start'

Write-AutomationLog 'automation install complete'
