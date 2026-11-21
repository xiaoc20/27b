$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
Initialize-LocalEnvironment

$script:AutomationLogPath = Join-Path $script:LogRoot 'automation.log'
$script:PresencePausePath = Join-Path $script:RuntimeRoot 'presence-pause.flag'
$script:LocalConfigCache = $null

if (-not ('NInfer.Automation.IdleInput' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

namespace NInfer.Automation {
    [StructLayout(LayoutKind.Sequential)]
    public struct LASTINPUTINFO {
        public uint cbSize;
        public uint dwTime;
    }

    public static class IdleInput {
        [DllImport("user32.dll")]
        private static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
        [DllImport("kernel32.dll")]
        private static extern uint GetTickCount();

        public static double SecondsSinceLastInput() {
            LASTINPUTINFO info = new LASTINPUTINFO();
            info.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
            if (!GetLastInputInfo(ref info)) { return 0.0; }
            uint now = GetTickCount();
            uint elapsed = unchecked(now - info.dwTime);
            return elapsed / 1000.0;
        }
    }

    public static class Session {
        [DllImport("kernel32.dll")]
        public static extern uint WTSGetActiveConsoleSessionId();
    }

    public static class Power {
        [DllImport("powrprof.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool SetSuspendState(bool hibernate, bool forceCritical, bool disableWakeEvent);
    }
}
'@
}

function Get-ConfigValue($Object, [string]$Name, $Default) {
    if ($null -ne $Object) {
        $property = $Object.PSObject.Properties[$Name]
        if ($null -ne $property -and $null -ne $property.Value) { return $property.Value }
    }
    return $Default
}

function Read-AutomationConfig {
    $path = Join-Path $script:ProjectRoot 'config/automation.json'
    $raw = $null
    if (Test-Path -LiteralPath $path) {
        $raw = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
    }
    return [pscustomobject]@{
        PresenceEnabled = [bool](Get-ConfigValue $raw 'PresenceEnabled' $true)
        AutoStartOnIdle = [bool](Get-ConfigValue $raw 'AutoStartOnIdle' $true)
        StopAfterLocalInputSeconds = [int](Get-ConfigValue $raw 'StopAfterLocalInputSeconds' 60)
        StartAfterIdleSeconds = [int](Get-ConfigValue $raw 'StartAfterIdleSeconds' 900)
        ActiveHoursStart = [string](Get-ConfigValue $raw 'ActiveHoursStart' '08:00')
        ActiveHoursEnd = [string](Get-ConfigValue $raw 'ActiveHoursEnd' '04:00')
        StopGraceSeconds = [int](Get-ConfigValue $raw 'StopGraceSeconds' 180)
        NightIdleSeconds = [int](Get-ConfigValue $raw 'NightIdleSeconds' 600)
        NightRetryUntil = [string](Get-ConfigValue $raw 'NightRetryUntil' '07:30')
        NightRetryIntervalSeconds = [int](Get-ConfigValue $raw 'NightRetryIntervalSeconds' 600)
        MorningIdleSeconds = [int](Get-ConfigValue $raw 'MorningIdleSeconds' 300)
        GpuMaxUtilizationPercent = [int](Get-ConfigValue $raw 'GpuMaxUtilizationPercent' 20)
        GpuMinFreeMiB = [int](Get-ConfigValue $raw 'GpuMinFreeMiB' 13000)
        RequireGpuIdle = [bool](Get-ConfigValue $raw 'RequireGpuIdle' $true)
        LogMaxBytes = [long](Get-ConfigValue $raw 'LogMaxBytes' 5242880)
    }
}

function Get-LocalConfigCached {
    if ($null -eq $script:LocalConfigCache) { $script:LocalConfigCache = Read-LocalConfig }
    return $script:LocalConfigCache
}

function Limit-AutomationLog {
    param([long]$MaxBytes = 5242880)
    if (-not (Test-Path -LiteralPath $script:AutomationLogPath)) { return }
    $file = Get-Item -LiteralPath $script:AutomationLogPath
    if ($file.Length -gt $MaxBytes) {
        Move-Item -LiteralPath $file.FullName -Destination ($file.FullName + '.1') -Force
    }
}

function Write-AutomationLog {
    param([string]$Message)
    $line = '{0} {1}' -f (Get-Date).ToString('yyyy-MM-dd HH:mm:ss'), $Message
    try { Add-Content -LiteralPath $script:AutomationLogPath -Value $line -Encoding UTF8 } catch {}
    Write-Host $line
}

function Get-LocalIdleSeconds {
    $seconds = [NInfer.Automation.IdleInput]::SecondsSinceLastInput()
    if ($seconds -lt 0) { return 0.0 }
    return $seconds
}

function Test-OtherConsoleSession {
    $console = [uint32][NInfer.Automation.Session]::WTSGetActiveConsoleSessionId()
    if ($console -eq [uint32]::MaxValue -or $console -eq 0) { return $false }
    $mine = [uint32](Get-Process -Id $PID).SessionId
    return ($console -ne $mine)
}

function Get-NvidiaSmiPath {
    $command = Get-Command nvidia-smi.exe -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }
    $candidate = Join-Path $env:SystemRoot 'System32/nvidia-smi.exe'
    if (Test-Path -LiteralPath $candidate) { return $candidate }
    $legacy = 'C:\Program Files\NVIDIA Corporation\NVSMI\nvidia-smi.exe'
    if (Test-Path -LiteralPath $legacy) { return $legacy }
    return $null
}

function Get-GpuStatus {
    $smi = Get-NvidiaSmiPath
    if (-not $smi) { return $null }
    $line = & $smi --query-gpu=utilization.gpu,memory.free,memory.total --format=csv,noheader,nounits 2>$null | Select-Object -First 1
    if (-not $line) { return $null }
    $parts = @($line -split ',' | ForEach-Object { $_.Trim() })
    if ($parts.Count -lt 2) { return $null }
    try {
        $totalMiB = 0
        if ($parts.Count -ge 3) { $totalMiB = [int]$parts[2] }
        return [pscustomobject]@{
            Utilization = [int]$parts[0]
            FreeMiB = [int]$parts[1]
            TotalMiB = $totalMiB
        }
    } catch {
        return $null
    }
}

function Test-GpuQuiet {
    param(
        [int]$MaxUtilizationPercent = 20,
        [int]$MinFreeMiB = 0,
        [int]$Samples = 1,
        [int]$DelaySeconds = 2
    )
    for ($i = 0; $i -lt $Samples; $i++) {
        $gpu = Get-GpuStatus
        if ($null -eq $gpu) { return $true }
        if ($gpu.Utilization -gt $MaxUtilizationPercent) { return $false }
        if ($MinFreeMiB -gt 0 -and $gpu.FreeMiB -lt $MinFreeMiB) { return $false }
        if ($i -lt ($Samples - 1)) { Start-Sleep -Seconds $DelaySeconds }
    }
    return $true
}

function Test-EndpointHealth {
    param([int]$Port)
    try {
        $response = Invoke-RestMethod -Uri ('http://127.0.0.1:' + $Port + '/health') -TimeoutSec 2
        return ([string]$response.status -eq 'ok')
    } catch {
        return $false
    }
}

function Get-AiState {
    $cfg = Get-LocalConfigCached
    $engine = Test-EndpointHealth ([int]$cfg.EnginePort)
    $guard = Test-EndpointHealth ([int]$cfg.GuardPort)
    $owned = 0
    foreach ($record in @(Get-DeploymentState)) {
        if ($record -and (Test-OwnedProcess $record)) { $owned++ }
    }
    return [pscustomobject]@{
        Engine = $engine
        Guard = $guard
        Owned = $owned
        Running = ($engine -or $guard -or $owned -gt 0)
    }
}

function Test-AiRunning {
    return (Get-AiState).Running
}

function Get-EngineMetrics {
    $cfg = Get-LocalConfigCached
    try {
        $text = (Invoke-WebRequest -Uri ('http://127.0.0.1:' + $cfg.EnginePort + '/metrics') -UseBasicParsing -TimeoutSec 3).Content
    } catch {
        return $null
    }
    $metrics = @{}
    foreach ($line in ($text -split "`n")) {
        if ($line -match '^\s*([A-Za-z_:][A-Za-z0-9_:]*)\s+([0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)\s*$') {
            $metrics[$Matches[1]] = [double]$Matches[2]
        }
    }
    return $metrics
}

function Test-EngineBusy {
    $metrics = Get-EngineMetrics
    if ($null -eq $metrics) { return $false }
    $busy = 0.0
    foreach ($key in @('llamacpp:requests_processing', 'llamacpp:requests_deferred')) {
        if ($metrics.ContainsKey($key)) { $busy += $metrics[$key] }
    }
    if ($busy -eq 0.0 -and $metrics.ContainsKey('ninfer:requests_admitted')) {
        $busy = $metrics['ninfer:requests_admitted']
    }
    return ($busy -gt 0.0)
}

function Wait-EngineIdle {
    param([int]$TimeoutSeconds = 0)
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ($true) {
        if (-not (Test-EngineBusy)) { return $true }
        if ((Get-Date) -ge $deadline) { return $false }
        Start-Sleep -Seconds 2
    }
}

function Test-WithinActiveHours {
    param($Config, [datetime]$Now = (Get-Date))
    $start = [TimeSpan]::Parse([string]$Config.ActiveHoursStart, [Globalization.CultureInfo]::InvariantCulture)
    $end = [TimeSpan]::Parse([string]$Config.ActiveHoursEnd, [Globalization.CultureInfo]::InvariantCulture)
    $time = $Now.TimeOfDay
    if ($start -le $end) { return ($time -ge $start -and $time -lt $end) }
    return ($time -ge $start -or $time -lt $end)
}

function Enter-AutomationMutex {
    param([int]$TimeoutSeconds = 0)
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $key = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($script:ProjectRoot.ToLowerInvariant()))).Replace('-', '').Substring(0, 24)
    } finally {
        $sha.Dispose()
    }
    $mutex = New-Object Threading.Mutex($false, ('Local\NInferAutomation-' + $key))
    try {
        $owned = $mutex.WaitOne([int]($TimeoutSeconds * 1000))
    } catch [Threading.AbandonedMutexException] {
        $owned = $true
    }
    if (-not $owned) {
        $mutex.Dispose()
        return $null
    }
    return $mutex
}

function Exit-AutomationMutex {
    param($Mutex)
    if ($null -eq $Mutex) { return }
    try { $Mutex.ReleaseMutex() } catch {}
    $Mutex.Dispose()
}

function Test-PresencePaused {
    return (Test-Path -LiteralPath $script:PresencePausePath)
}

function Invoke-ProcessWithTimeout {
    param(
        [string]$FilePath,
        [string[]]$Arguments,
        [int]$TimeoutSeconds = 15
    )
    $stdout = [IO.Path]::GetTempFileName()
    $stderr = [IO.Path]::GetTempFileName()
    try {
        $proc = Start-Process -FilePath $FilePath -ArgumentList $Arguments -NoNewWindow -PassThru `
            -RedirectStandardOutput $stdout -RedirectStandardError $stderr
        $exited = $proc.WaitForExit($TimeoutSeconds * 1000)
        if (-not $exited) {
            try { $proc.Kill() } catch {}
            try { $null = $proc.WaitForExit(3000) } catch {}
            return [pscustomobject]@{ TimedOut = $true; ExitCode = -1; StdOut = ''; StdErr = ('timeout after ' + $TimeoutSeconds + 's') }
        }
        $out = ''
        $err = ''
        try { $out = [IO.File]::ReadAllText($stdout) } catch {}
        try { $err = [IO.File]::ReadAllText($stderr) } catch {}
        $code = -1
        try { $code = [int]$proc.ExitCode } catch {}
        return [pscustomobject]@{ TimedOut = $false; ExitCode = $code; StdOut = $out; StdErr = $err }
    } finally {
        Remove-Item -LiteralPath $stdout, $stderr -Force -ErrorAction SilentlyContinue
    }
}

function Write-ProcessOutput {
    param($Result)
    $text = ([string]$Result.StdOut + "`n" + [string]$Result.StdErr)
    foreach ($line in ($text -split "`r?`n")) {
        if ($line.Trim().Length -gt 0) { Write-AutomationLog ('  ' + $line.TrimEnd()) }
    }
}

function Invoke-AiStop {
    $stopScript = Join-Path $script:ProjectRoot 'stop.ps1'
    Write-AutomationLog 'stopping AI processes'
    $result = Invoke-ProcessWithTimeout -FilePath 'powershell.exe' -Arguments @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $stopScript) -TimeoutSeconds 90
    Write-ProcessOutput $result
    if ($result.TimedOut) { throw 'stop.ps1 timed out' }
    $deadline = (Get-Date).AddSeconds(20)
    while ((Get-Date) -lt $deadline -and (Test-AiRunning)) { Start-Sleep -Seconds 1 }
    if (Test-AiRunning) { throw ('AI still responds after stop.ps1 (exit code ' + $result.ExitCode + ')') }
    Write-AutomationLog 'AI stopped'
}

function Invoke-AiStart {
    param([switch]$NoDsh)
    $startScript = Join-Path $script:ProjectRoot 'start.ps1'
    $arguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $startScript, '-NoOpen')
    if ($NoDsh) { $arguments += '-NoDsh' }
    Write-AutomationLog 'starting AI processes'
    $result = Invoke-ProcessWithTimeout -FilePath 'powershell.exe' -Arguments $arguments -TimeoutSeconds 420
    Write-ProcessOutput $result
    if ($result.TimedOut) { throw 'start.ps1 timed out' }
    $cfg = Get-LocalConfigCached
    if (-not (Test-EndpointHealth ([int]$cfg.EnginePort))) { throw ('engine health check failed after start (exit code ' + $result.ExitCode + ')') }
    $deadline = (Get-Date).AddSeconds(30)
    while ((Get-Date) -lt $deadline -and -not (Test-EndpointHealth ([int]$cfg.GuardPort))) {
        Start-Sleep -Seconds 1
    }
    if (-not (Test-EndpointHealth ([int]$cfg.GuardPort))) { throw 'guard health check failed after start' }
    Write-AutomationLog 'AI ready'
}

function Invoke-AiEnsureStarted {
    param([switch]$NoDsh)
    $state = Get-AiState
    if ($state.Engine -and $state.Guard) { return $false }
    if ($state.Running) { Invoke-AiStop }
    Invoke-AiStart -NoDsh:$NoDsh
    return $true
}

function Invoke-SystemSleep {
    Write-AutomationLog 'requesting S3 sleep'
    $ok = [NInfer.Automation.Power]::SetSuspendState($false, $true, $false)
    if (-not $ok) { throw 'SetSuspendState returned false' }
    Write-AutomationLog 'resumed from sleep'
}
