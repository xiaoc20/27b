param(
    [switch]$StartPresence
)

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

$morningScript = Join-Path $PSScriptRoot 'morning.ps1'
$morningTrigger = New-ScheduledTaskTrigger -Daily -At '08:00'
$morningSettings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -WakeToRun `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit (New-TimeSpan -Hours 1) `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 5)
Register-NInferTask -Name 'NInfer Morning Start' -Script $morningScript -Trigger $morningTrigger -Settings $morningSettings

$presenceScript = Join-Path $PSScriptRoot 'presence.ps1'
$presenceTrigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$presenceSettings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 999 `
    -RestartInterval (New-TimeSpan -Minutes 1)
Register-NInferTask -Name 'NInfer Presence' -Script $presenceScript -Trigger $presenceTrigger -Settings $presenceSettings

$morningTask = Get-ScheduledTask -TaskName 'NInfer Morning Start'
Write-AutomationLog ('morning WakeToRun=' + $morningTask.Settings.WakeToRun)
Write-AutomationLog ('tasks registered for ' + $user + '; keep the laptop on AC power for the 08:00 wake')

if ($StartPresence) {
    Start-ScheduledTask -TaskName 'NInfer Presence'
    Write-AutomationLog 'presence watcher started now'
}

Write-AutomationLog 'automation install complete'
