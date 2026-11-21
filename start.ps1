param([switch]$EngineOnly, [switch]$NoDsh, [switch]$NoOpen, [string]$Config = 'config/local.json')
. (Join-Path $PSScriptRoot 'scripts/common.ps1')
Initialize-LocalEnvironment
$cfg = Read-LocalConfig $Config
$kvDType = 'nvfp4'
if ($cfg.PSObject.Properties['KVDType']) { $kvDType = [string]$cfg.KVDType }
if ($kvDType -notin @('nvfp4', 'rk4v4')) { throw 'KVDType must be nvfp4 or rk4v4. See docs/INSTALL.md.' }
$penaltyScope = 'answer'
if ($cfg.PSObject.Properties['AnswerPenaltyScope']) { $penaltyScope = [string]$cfg.AnswerPenaltyScope }
if ($penaltyScope -notin @('answer', 'carry-over')) { throw 'AnswerPenaltyScope must be answer or carry-over. See docs/ANSWER_PENALTY_SCOPE.md.' }
$engine = Resolve-ProjectPath $cfg.EnginePath
$model = Resolve-ProjectPath $cfg.ModelPath
if (-not (Test-Path -LiteralPath $engine) -or -not (Test-Path -LiteralPath $model)) { throw 'Engine/model missing. Run setup.ps1 first.' }
$launchMutex = Enter-LaunchMutex
$previousPenaltyScope = [Environment]::GetEnvironmentVariable('NINFER_POST_THINKING_PENALTY_SCOPE', 'Process')
$anchorDefaults = @{ NINFER_C2_ROLLING_ANCHOR = '1'; NINFER_C2_CONSUME_ANCHOR = '1'; NINFER_KV_DEMOTE_BATCH = '32' }
$queryDefaults = @{ NINFER_KVMEM_QUERY_MODE = 'related-tool-head'; NINFER_KVMEM_SUFFIX_REFRESH = 'tail'; NINFER_KVMEM_QUERY_ASSEMBLE = '1' }
$previousEngineEnv = @{}
foreach ($name in @($anchorDefaults.Keys) + @($queryDefaults.Keys)) { $previousEngineEnv[$name] = [Environment]::GetEnvironmentVariable($name, 'Process') }
try {
$oldState = @(Get-DeploymentState | Where-Object { $_ -and (Test-OwnedProcess $_) })
if ($oldState.Count) { throw 'This checkout already has running processes. Use stop.cmd before restarting.' }
Assert-PortFree $cfg.EnginePort
if (-not $EngineOnly) {
    Assert-PortFree $cfg.GuardPort
    if (-not $NoDsh) { Assert-PortFree $cfg.WebPort }
}
$records = New-Object 'System.Collections.Generic.List[object]'
try {
    $env:CUDA_MODULE_LOADING='LAZY'
    $env:NINFER_POST_THINKING_PENALTY_SCOPE=$penaltyScope
    $env:NINFER_KVMEM_INDEX_HOST='1'
    $env:NINFER_KV_RING='1'
    $env:NINFER_KV_WINDOW=[string]$cfg.RecentTokens
    $env:NINFER_KV_RETRIEVE=[string]$cfg.RetrieveTokens
    $env:NINFER_KV_SINK=[string]$cfg.SinkTokens
    $env:NINFER_KV_REUSE_HOSTBACKED='1'
    $env:NINFER_HOST_PAGEABLE='1'
    $env:NINFER_KV_LEASE_RING='1'
    $env:NINFER_KVMEM_HARVEST_TEXT='1'
    # Qualified semantic-history repairs. Explicit 0 remains available for diagnosis.
    if (-not $env:NINFER_KVMEM_INDEX_DECODE) { $env:NINFER_KVMEM_INDEX_DECODE='1' }
    if (-not $env:NINFER_KVMEM_CACHE_QUERY) { $env:NINFER_KVMEM_CACHE_QUERY='1' }
    foreach ($defaults in @($anchorDefaults, $queryDefaults)) {
        foreach ($name in $defaults.Keys) {
            if (-not [Environment]::GetEnvironmentVariable($name, 'Process')) {
                [Environment]::SetEnvironmentVariable($name, $defaults[$name], 'Process')
            }
        }
    }
    $engineArgs=@($model,'--model-id',$cfg.ModelId,'--chat-template',(Join-Path $PSScriptRoot 'templates/chat_template_qwen3.8-enhanced.jinja'),
        '--max-context',[string]$cfg.MaxContext,'--kv-capacity',[string]$cfg.DeviceKV,'--max-concurrency','1','--max-shared-prefixes','0',
        '--kv-dtype',$kvDType,'--host-kv-mib',[string]$cfg.HostKVMiB,'--cuda-graph-allowance-mib','64','--prefill-chunk','128',
        # 2026-10-29 用户要求把显存占用调回原样：prefill cuBLAS 已关闭，chunk 回到 128，
        # 启动后空闲显存回到约 2.11 GiB（开启时 runtime 1.83 GiB / 空闲 1.37 GiB，整卡 14.7/16.3 GB）。
        # 要重新开启：把下一行的 '--prefill-cublas' 取消注释，并把 --prefill-chunk 同步调大
        # （512/1024/2048 实测 prefill 653/1,170/1,300 tok/s，空闲 1.72/1.35/0.25 GiB）。
        # '--prefill-cublas',
        # --embedding-q4 / --lm-head-q6 在本机不可用：引擎要求 text/token_embedding 与
        # text/output_head 已存成 row-split Q8_G32，而 GGUF 原生量化的制品不满足
        # （FATAL "--embedding-q4 requires text/token_embedding to be stored as row-split Q8_G32"，
        # lm-head 报同款）。要用这两个开关需先用 Q8_G32 输出头/嵌入重新转换模型。
        '--gdn-state-fp16','--spec','mtp','--draft-tokens','3','--default-max-tokens','0','--kv-lease-growth',
        '--default-reasoning-effort',$cfg.ReasoningEffort,'--presence-penalty','1.0','--post-thinking-sampler','temp=0.7,top_p=0.95,presence=1.0',
        '--recover-invariant-failures','--context-cache-policy','rolling','--release-diverged-checkpoints','--recency-eviction',
        '--host-state-slots','8','--auto-long-anchors','--long-anchor-spacing','49152','--max-long-anchors-per-continuation','2',
        '--device-state-slots','0','--no-webui','--log-stats-interval-ms','5000','--host','127.0.0.1','--port',[string]$cfg.EnginePort)
    if ($cfg.PSObject.Properties['Vision'] -and [bool]$cfg.Vision) {
        $engineArgs += @('--vision-cpu','--vision-max-merged',[string]$cfg.VisionMaxMerged)
    }
    $records.Add((Start-OwnedProcess 'engine' $engine $engineArgs $model (Split-Path $engine -Parent)))
    Write-LocalJson (Join-Path $script:RuntimeRoot 'processes.json') @($records.ToArray())
    Write-Host 'Loading model and CUDA graphs ...'
    $ready=$false
    $deadline=[datetime]::UtcNow.AddSeconds(300)
    while ([datetime]::UtcNow -lt $deadline) {
        if (-not (Test-OwnedProcess $records[0])) { throw 'Engine exited. See runtime/logs/engine.stderr.log.' }
        try { $health=Invoke-RestMethod -Uri ('http://127.0.0.1:'+$cfg.EnginePort+'/health') -TimeoutSec 2; $ready=$true; break } catch {}
        Start-Sleep -Seconds 1
    }
    if (-not $ready) { throw 'Engine startup timed out. See runtime/logs/engine.stderr.log.' }
    Write-Host ('API ready: http://127.0.0.1:'+$cfg.EnginePort+'/v1')
    if (-not $EngineOnly) {
        $node=(Get-Command node.exe -ErrorAction Stop).Source
        $dshDir=Join-Path $PSScriptRoot 'integrations/dsh'
        $env:GUARD_PORT=[string]$cfg.GuardPort
        $env:GUARD_UPSTREAM='http://127.0.0.1:'+$cfg.EnginePort
        $env:GUARD_LOG=Join-Path $script:LogRoot 'cache_guard.log'
        $env:GUARD_MAX_TOKENS='500000'
        $env:GUARD_STRICT='1'
        $env:DSH_PRUNE_AT_OCCURRENCE='1'
        # Phone Eta 暂时停用（2026-10-29）：不设 GUARD_ETA_ADAPT，守卫按默认 0 运行，Eta 请求
        # 不做工具 schema 压缩/推理与输出限幅。要恢复就把下面四行取消注释后重启。
        # $env:GUARD_ETA_ADAPT='1'
        # $env:GUARD_ETA_REASONING='medium'
        # $env:GUARD_ETA_MAX_TOKENS='8192'
        # $env:GUARD_ETA_ELIDE_OBS='2'
        $guard=Join-Path $PSScriptRoot 'integrations/cache_guard.mjs'
        $guardRecord=Start-OwnedProcess 'guard' $node @($guard) $guard $dshDir
        $records.Add($guardRecord)
        Write-LocalJson (Join-Path $script:RuntimeRoot 'processes.json') @($records.ToArray())
        Write-Host ('Guard ready: http://127.0.0.1:'+$cfg.GuardPort+'/v1')
        # MCP bridge: expose the local 27B as an `ask_local` tool for Claude Code / Claude Desktop
        # on the tailnet. Engine-direct (not the Eta guard); tailnet exposure is handled by
        # `tailscale serve --http=80 --set-path=/mcp http://127.0.0.1:8765`.
        $env:MCP_PORT='8765'
        $env:MCP_UPSTREAM='http://127.0.0.1:'+$cfg.EnginePort
        $env:MCP_LOG=Join-Path $script:LogRoot 'mcp-bridge.log'
        $mcp=Join-Path $PSScriptRoot 'integrations/mcp-bridge.mjs'
        try {
            $mcpRecord=Start-OwnedProcess 'mcp' $node @($mcp) $mcp $PSScriptRoot
            $records.Add($mcpRecord)
            Write-LocalJson (Join-Path $script:RuntimeRoot 'processes.json') @($records.ToArray())
            Write-Host 'MCP bridge ready: http://127.0.0.1:8765/mcp (tailnet: /mcp)'
        } catch {
            Write-Warning ('MCP bridge unavailable: '+$_.Exception.Message+' Eta and dsh are unaffected.')
        }
        if ($NoDsh) {
            Write-Host 'dsh disabled by -NoDsh; engine and guard are running.'
        } else {
            $dshRecord=$null
            try {
                $dshEntry=Join-Path $dshDir 'node_modules/@deepseek-ai/dsh/lib/bin.js'
                if (-not (Test-Path -LiteralPath $dshEntry)) { throw 'Run setup.ps1 without -SkipDsh first.' }
                & $node (Join-Path $PSScriptRoot 'scripts/configure-dsh.mjs')
                if ($LASTEXITCODE -ne 0) { throw 'dsh configuration failed.' }
                $dshRecord=Start-OwnedProcess 'dsh' $node @($dshEntry,'web','--no-open','--port',[string]$cfg.WebPort) $dshEntry $dshDir
                $records.Add($dshRecord)
                Write-LocalJson (Join-Path $script:RuntimeRoot 'processes.json') @($records.ToArray())
                $webUrl=$null
                $deadline=[datetime]::UtcNow.AddSeconds(120)
                while ([datetime]::UtcNow -lt $deadline) {
                    if (-not (Test-OwnedProcess $dshRecord)) { throw 'dsh exited. See runtime/logs/dsh.stderr.log.' }
                    $log=[string](Get-Content -LiteralPath (Join-Path $script:LogRoot 'dsh.stdout.log') -Raw -ErrorAction SilentlyContinue)
                    if ($log) {
                        $m=[regex]::Match($log,('(?m)^dsh web: (http://127\.0\.0\.1:'+$cfg.WebPort+'/\?token=[A-Za-z0-9_-]+)'))
                        if ($m.Success) {
                            try { $null=Invoke-WebRequest -Uri $m.Groups[1].Value -UseBasicParsing -TimeoutSec 2; $webUrl=$m.Groups[1].Value; break } catch {}
                        }
                    }
                    Start-Sleep -Seconds 1
                }
                if (-not $webUrl) { throw 'dsh did not announce a working login URL. See runtime/logs.' }
                if (-not $NoOpen) { Start-Process -FilePath $webUrl | Out-Null }
                Write-Host ('Agent ready: http://127.0.0.1:'+$cfg.WebPort+' (private login URL is in runtime/logs/dsh.stdout.log)')
            } catch {
                $dshMessage=$_.Exception.Message
                if ($dshRecord) {
                    Stop-OwnedProcess $dshRecord
                    $records.Remove($dshRecord) | Out-Null
                    Write-LocalJson (Join-Path $script:RuntimeRoot 'processes.json') @($records.ToArray())
                }
                Write-Warning ('dsh unavailable: '+$dshMessage+' Engine and guard stay up; Eta is unaffected.')
            }
        }
    }
    Write-Host 'Use stop.cmd to close only the processes started by this checkout.'
} catch {
    for ($i=$records.Count-1;$i -ge 0;$i--) { Stop-OwnedProcess $records[$i] }
    Write-LocalJson (Join-Path $script:RuntimeRoot 'processes.json') @()
    throw
}
} finally {
    [Environment]::SetEnvironmentVariable('NINFER_POST_THINKING_PENALTY_SCOPE', $previousPenaltyScope, 'Process')
    foreach ($name in $previousEngineEnv.Keys) { [Environment]::SetEnvironmentVariable($name, $previousEngineEnv[$name], 'Process') }
    $launchMutex.ReleaseMutex()
    $launchMutex.Dispose()
}
