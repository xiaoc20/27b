param(
    [switch]$NoSleep,
    [switch]$DryRun,
    [switch]$Force
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'automation-common.ps1')

$cfg = Read-AutomationConfig
Limit-AutomationLog $cfg.LogMaxBytes
$now = Get-Date
$deadline = $now.Date.Add([TimeSpan]::Parse($cfg.NightRetryUntil, [Globalization.CultureInfo]::InvariantCulture))
$windowStart = $now.Date.AddHours(3).AddMinutes(30)
$keepAwakePath = Join-Path $script:RuntimeRoot 'keepawake.flag'
Write-AutomationLog 'night routine starting'

if (Test-Path -LiteralPath $keepAwakePath) {
    Write-AutomationLog ('keepawake flag present (' + $keepAwakePath + '); skipping the nightly sleep')
    exit 0
}

if (-not $Force -and ($now -lt $windowStart -or $now -ge $deadline)) {
    Write-AutomationLog ('outside the night window (' + $windowStart.ToString('HH:mm') + '-' + $deadline.ToString('HH:mm') + '); nothing to do')
    exit 0
}

$automationMutex = Enter-AutomationMutex -TimeoutSeconds 120
if ($null -eq $automationMutex) {
    Write-AutomationLog 'another automation action is still running; refusing to sleep'
    exit 1
}

try {
$state = Get-AiState
Write-AutomationLog ('state: engine=' + $state.Engine + ' guard=' + $state.Guard + ' owned=' + $state.Owned + ' idle=' + [math]::Round((Get-LocalIdleSeconds), 0) + 's')

if ($DryRun) {
    $gpu = Get-GpuStatus
    if ($null -eq $gpu) { Write-AutomationLog 'GPU query unavailable' }
    else { Write-AutomationLog ('GPU: util=' + $gpu.Utilization + '%, free=' + $gpu.FreeMiB + ' MiB') }
    Write-AutomationLog 'dry run: no changes and no sleep'
    exit 0
}

if ($NoSleep) {
    if ($state.Running) {
        try { Invoke-AiStop } catch {
            Write-AutomationLog ('ERROR stopping AI: ' + $_.Exception.Message)
            exit 1
        }
    }
    Write-AutomationLog 'NoSleep requested; AI is stopped and the machine stays awake'
    exit 0
}

# The nightly routine only exists to let the machine sleep at 04:00. It stops the
# AI only when the machine is actually idle and about to sleep, so someone still
# writing at 04:00 keeps their model running and the sleep is simply retried.

while ((Get-Date) -lt $deadline) {
    if (Test-Path -LiteralPath $keepAwakePath) {
        Write-AutomationLog 'keepawake flag appeared; ending the night routine without sleeping'
        break
    }
    $idle = [math]::Round((Get-LocalIdleSeconds), 0)
    $other = Test-OtherConsoleSession
    if ($other -or $idle -lt $cfg.NightIdleSeconds) {
        Write-AutomationLog ('sleep deferred: local use in progress (idle=' + $idle + 's, otherSession=' + $other + '); AI left running')
    } else {
        if (Test-AiRunning) {
            if (Test-EngineBusy) {
                Write-AutomationLog ('remote request in progress; waiting up to ' + $cfg.StopGraceSeconds + 's before the nightly stop')
                $null = Wait-EngineIdle -TimeoutSeconds $cfg.StopGraceSeconds
            }
            try {
                Invoke-AiStop
            } catch {
                Write-AutomationLog ('ERROR stopping AI: ' + $_.Exception.Message + '; refusing to sleep')
                exit 1
            }
        }
        if (Test-AiRunning) {
            Write-AutomationLog 'AI is still running; sleep deferred'
        } else {
            $idle = [math]::Round((Get-LocalIdleSeconds), 0)
            $other = Test-OtherConsoleSession
            $gpuQuiet = Test-GpuQuiet -MaxUtilizationPercent $cfg.GpuMaxUtilizationPercent -Samples 2 -DelaySeconds 2
            if (-not $other -and $idle -ge $cfg.NightIdleSeconds -and $gpuQuiet) {
                try {
                    Invoke-SystemSleep
                    exit 0
                } catch {
                    Write-AutomationLog ('ERROR requesting sleep: ' + $_.Exception.Message)
                    exit 1
                }
            }
            $gpu = Get-GpuStatus
            if ($null -eq $gpu) { $gpuText = 'unavailable' } else { $gpuText = ('util ' + $gpu.Utilization + '%, free ' + $gpu.FreeMiB + ' MiB') }
            Write-AutomationLog ('sleep deferred: idle=' + $idle + 's, otherSession=' + $other + ', GPU ' + $gpuText)
        }
    }

    $remaining = ($deadline - (Get-Date)).TotalSeconds
    if ($remaining -le 0) { break }
    $wait = [math]::Min([double]$cfg.NightRetryIntervalSeconds, $remaining)
    if ($wait -lt 1) { $wait = 1 }
    Start-Sleep -Seconds ([int]$wait)
}

Write-AutomationLog 'night window ended while the machine was still in local use; sleep skipped'
} finally {
    Exit-AutomationMutex $automationMutex
}
exit 0
