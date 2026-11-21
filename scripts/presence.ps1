param(
    [switch]$Once,
    [int]$IntervalSeconds = 30
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'automation-common.ps1')

$cfg = Read-AutomationConfig
Limit-AutomationLog $cfg.LogMaxBytes
Write-AutomationLog ('presence watcher starting (once=' + [bool]$Once + ', interval=' + $IntervalSeconds + 's)')

if (-not $cfg.PresenceEnabled) {
    Write-AutomationLog 'presence watcher disabled by config/automation.json'
    exit 0
}

$sha = [Security.Cryptography.SHA256]::Create()
try {
    $key = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($script:ProjectRoot.ToLowerInvariant()))).Replace('-', '').Substring(0, 24)
} finally {
    $sha.Dispose()
}
$singleton = New-Object Threading.Mutex($false, ('Local\NInferPresence-' + $key))
try {
    $owned = $singleton.WaitOne(0)
} catch [Threading.AbandonedMutexException] {
    $owned = $true
}
if (-not $owned) {
    Write-AutomationLog 'presence watcher is already running; exiting'
    $singleton.Dispose()
    exit 0
}

$pendingStopAt = $null
$waitLogged = $false
$pausedLogged = $false
$busyLogged = $false
$startRetryAfter = [datetime]::MinValue
$nextGpuLog = [datetime]::MinValue

try {
    while ($true) {
        $actionMutex = Enter-AutomationMutex -TimeoutSeconds 0
        if ($null -eq $actionMutex) {
            if (-not $busyLogged) {
                Write-AutomationLog 'another automation action is running; skipping this cycle'
                $busyLogged = $true
            }
        } else {
            $busyLogged = $false
            try {
                if (Test-PresencePaused) {
                    if (-not $pausedLogged) {
                        Write-AutomationLog ('presence paused by ' + $script:PresencePausePath)
                        $pausedLogged = $true
                    }
                    $pendingStopAt = $null
                    $waitLogged = $false
                } else {
                    $pausedLogged = $false
                    $state = Get-AiState
                    $idle = [math]::Round((Get-LocalIdleSeconds), 0)
                    $other = Test-OtherConsoleSession
                    $localActive = $other -or ($idle -lt $cfg.StopAfterLocalInputSeconds)

                    if ($state.Running -and ($localActive -or $null -ne $pendingStopAt)) {
                        if ($null -eq $pendingStopAt) {
                            $pendingStopAt = (Get-Date).AddSeconds($cfg.StopGraceSeconds)
                            $waitLogged = $false
                            Write-AutomationLog ('local activity (idle ' + $idle + 's, otherSession=' + $other + '); AI stop pending')
                        }
                        $busy = Test-EngineBusy
                        if ($busy -and (Get-Date) -lt $pendingStopAt) {
                            if (-not $waitLogged) {
                                Write-AutomationLog 'remote request in progress; waiting for the stop grace period'
                                $waitLogged = $true
                            }
                        } else {
                            try {
                                Invoke-AiStop
                                $pendingStopAt = $null
                                $waitLogged = $false
                            } catch {
                                Write-AutomationLog ('ERROR stopping AI: ' + $_.Exception.Message)
                                $pendingStopAt = (Get-Date)
                                $waitLogged = $false
                            }
                        }
                    } elseif (-not $state.Running) {
                        $pendingStopAt = $null
                        $waitLogged = $false
                        if ($cfg.AutoStartOnIdle -and
                            (Test-WithinActiveHours $cfg) -and
                            -not $other -and
                            $idle -ge $cfg.StartAfterIdleSeconds -and
                            (Get-Date) -ge $startRetryAfter) {
                            $gpuQuiet = $true
                            if ($cfg.RequireGpuIdle) {
                                $gpuQuiet = Test-GpuQuiet -MaxUtilizationPercent $cfg.GpuMaxUtilizationPercent -MinFreeMiB $cfg.GpuMinFreeMiB -Samples 3 -DelaySeconds 2
                            }
                            if ($gpuQuiet) {
                                Write-AutomationLog ('idle ' + $idle + 's; starting AI')
                                try {
                                    $null = Invoke-AiEnsureStarted
                                    $startRetryAfter = [datetime]::MinValue
                                } catch {
                                    Write-AutomationLog ('ERROR starting AI: ' + $_.Exception.Message)
                                    $startRetryAfter = (Get-Date).AddMinutes(5)
                                }
                            } elseif ((Get-Date) -ge $nextGpuLog) {
                                $gpu = Get-GpuStatus
                                if ($null -eq $gpu) { $gpuText = 'unavailable' } else { $gpuText = ('util ' + $gpu.Utilization + '%, free ' + $gpu.FreeMiB + ' MiB') }
                                Write-AutomationLog ('idle ' + $idle + 's but GPU is busy (' + $gpuText + '); not starting')
                                $nextGpuLog = (Get-Date).AddMinutes(10)
                            }
                        }
                    } else {
                        $pendingStopAt = $null
                        $waitLogged = $false
                    }
                }
            } catch {
                Write-AutomationLog ('ERROR in presence loop: ' + $_.Exception.Message)
            } finally {
                Exit-AutomationMutex $actionMutex
            }
        }
        if ($Once) { break }
        Start-Sleep -Seconds $IntervalSeconds
    }
} finally {
    try { $singleton.ReleaseMutex() } catch {}
    $singleton.Dispose()
    Write-AutomationLog 'presence watcher stopped'
}
