param(
    [switch]$NoDsh,
    [switch]$DryRun,
    [switch]$Force
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'automation-common.ps1')

$cfg = Read-AutomationConfig
Limit-AutomationLog $cfg.LogMaxBytes
$now = Get-Date
$windowStart = $now.Date.AddHours(7).AddMinutes(30)
$windowEnd = $now.Date.AddHours(10)
Write-AutomationLog 'morning routine starting'

if (Test-Path -LiteralPath (Join-Path $script:RuntimeRoot 'presence-pause.flag')) {
    Write-AutomationLog 'presence is paused (drama mode); skipping the morning AI start'
    exit 0
}

if (-not $Force -and ($now -lt $windowStart -or $now -ge $windowEnd)) {
    Write-AutomationLog ('outside the morning window (' + $windowStart.ToString('HH:mm') + '-' + $windowEnd.ToString('HH:mm') + '); nothing to do')
    exit 0
}

$automationMutex = Enter-AutomationMutex -TimeoutSeconds 60
if ($null -eq $automationMutex) {
    Write-AutomationLog 'another automation action is still running; leaving the start to it'
    exit 0
}

try {
$state = Get-AiState
$idle = [math]::Round((Get-LocalIdleSeconds), 0)
$other = Test-OtherConsoleSession
Write-AutomationLog ('state: engine=' + $state.Engine + ' guard=' + $state.Guard + ' owned=' + $state.Owned + ' idle=' + $idle + 's, otherSession=' + $other)

if ($DryRun) {
    $gpu = Get-GpuStatus
    if ($null -eq $gpu) { Write-AutomationLog 'GPU query unavailable' }
    else { Write-AutomationLog ('GPU: util=' + $gpu.Utilization + '%, free=' + $gpu.FreeMiB + ' MiB') }
    Write-AutomationLog 'dry run: no changes'
    exit 0
}

if (-not $Force -and ($other -or $idle -lt $cfg.MorningIdleSeconds)) {
    Write-AutomationLog 'local user is active; skipping the morning start (the presence watcher will start AI after it becomes idle)'
    exit 0
}

if ($state.Engine -and $state.Guard) {
    Write-AutomationLog 'AI is already running'
} else {
    if ($state.Running) {
        Write-AutomationLog 'partial AI deployment detected; stopping it before a clean start'
        try { Invoke-AiStop } catch {
            Write-AutomationLog ('ERROR stopping partial deployment: ' + $_.Exception.Message)
            exit 1
        }
    }
    $gpuQuiet = $true
    if ($cfg.RequireGpuIdle) {
        $gpuQuiet = Test-GpuQuiet -MaxUtilizationPercent $cfg.GpuMaxUtilizationPercent -MinFreeMiB $cfg.GpuMinFreeMiB -Samples 3 -DelaySeconds 2
    }
    if (-not $gpuQuiet) {
        $gpu = Get-GpuStatus
        if ($null -eq $gpu) { $gpuText = 'unavailable' } else { $gpuText = ('util ' + $gpu.Utilization + '%, free ' + $gpu.FreeMiB + ' MiB') }
        Write-AutomationLog ('GPU is busy (' + $gpuText + '); skipping the morning start')
        exit 0
    }
    try {
        Invoke-AiStart -NoDsh:$NoDsh
    } catch {
        Write-AutomationLog ('ERROR starting AI: ' + $_.Exception.Message)
        exit 1
    }
}

$cfgLocal = Get-LocalConfigCached
try {
    $null = Invoke-RestMethod -Uri ('http://127.0.0.1:' + $cfgLocal.GuardPort + '/v1/models') -TimeoutSec 5
    Write-AutomationLog ('guard API ready at http://127.0.0.1:' + $cfgLocal.GuardPort + '/v1')
} catch {
    Write-AutomationLog ('WARN guard /v1/models check failed: ' + $_.Exception.Message)
}

try {
$tailscale = 'C:\Program Files\Tailscale\tailscale.exe'
if (-not (Test-Path -LiteralPath $tailscale)) {
    $command = Get-Command tailscale.exe -ErrorAction SilentlyContinue
    if ($command) { $tailscale = $command.Source } else { $tailscale = $null }
}
if ($tailscale) {
    $online = $false
    $deadline = (Get-Date).AddSeconds(90)
    while ((Get-Date) -lt $deadline) {
        $status = Invoke-ProcessWithTimeout -FilePath $tailscale -Arguments @('status') -TimeoutSeconds 15
        if (-not $status.TimedOut -and $status.StdOut.Trim().Length -gt 0) { $online = $true; break }
        Start-Sleep -Seconds 5
    }
    if ($online) {
        $serveResult = Invoke-ProcessWithTimeout -FilePath $tailscale -Arguments @('serve', 'status') -TimeoutSeconds 15
        if ($serveResult.TimedOut) {
            Write-AutomationLog 'WARN tailscale serve status timed out; route not verified'
        } elseif ($serveResult.StdOut -match '1236') {
            Write-AutomationLog 'Tailscale Serve current (guard port 1236 present)'
        } else {
            Write-AutomationLog 'Tailscale Serve is missing the guard route; restoring it'
            $restore = Invoke-ProcessWithTimeout -FilePath $tailscale -Arguments @('serve', '--bg', '--yes', '--http=80', '1236') -TimeoutSeconds 30
            Write-ProcessOutput $restore
            if ($restore.TimedOut) { Write-AutomationLog 'WARN tailscale serve restore timed out' }
        }
    } else {
        Write-AutomationLog 'WARN Tailscale is not online yet; the Serve route could not be verified'
    }
} else {
    Write-AutomationLog 'WARN tailscale.exe not found; the Serve route could not be verified'
}
} catch {
    Write-AutomationLog ('WARN Tailscale check failed: ' + $_.Exception.Message)
}

Write-AutomationLog 'morning routine complete'
} finally {
    Exit-AutomationMutex $automationMutex
}
exit 0
