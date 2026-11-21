param(
    [switch]$Apply,
    [string]$Repo = 'CSUNX233/qwen3.8-27b-ninfer-5070tilaptop-kvmem-local-agent',
    [string]$Proxy = 'http://127.0.0.1:7897'
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$stateFile = Join-Path $root 'runtime/upstream-state.json'
$updateRoot = Join-Path $root 'runtime/updates'
$logFile = Join-Path $root 'runtime/logs/upstream-check.log'
$engine = Join-Path $root 'runtime/engine/ninfer-serve.exe'
New-Item -ItemType Directory -Force -Path $updateRoot, (Split-Path $logFile -Parent) | Out-Null
function Log([string]$Message) {
    $line = '{0:yyyy-MM-dd HH:mm:ss} {1}' -f (Get-Date), $Message
    Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
    Write-Host $line
}
function Get-Json([string]$Url) {
    $headers = @{ 'User-Agent' = 'NInfer-Upstream-Check'; 'Accept' = 'application/vnd.github+json' }
    try { $result = Invoke-RestMethod -Uri $Url -Headers $headers -Proxy $Proxy -TimeoutSec 30 }
    catch {
        Log ("proxy request failed ({0}); trying direct: {1}" -f $Proxy, $_.Exception.Message)
        $result = Invoke-RestMethod -Uri $Url -Headers $headers -TimeoutSec 30
    }
    foreach ($item in $result) { Write-Output $item }
}
function VersionOf([string]$Tag) {
    try { return [version]($Tag -replace '^[vV]', '') } catch { return [version]'0.0.0' }
}
if (Test-Path -LiteralPath $stateFile) {
    $state = Get-Content -LiteralPath $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json
} else {
    $state = [pscustomobject]@{ installedTag = 'v1.0.0'; installedSha256 = '71259a21f7b525ca7477193a292e4d3623cc58b9efd785005ee934cc29673507' }
}
$releases = @(Get-Json "https://api.github.com/repos/$Repo/releases?per_page=30" | Where-Object { -not $_.draft -and -not $_.prerelease })
if (-not $releases.Count) { throw 'No published releases returned by GitHub.' }
$latest = $releases | Sort-Object { VersionOf $_.tag_name } -Descending | Select-Object -First 1
$head = Get-Json "https://api.github.com/repos/$Repo/commits/main"
$headSha = [string]$head.sha
$headChanged = [bool]($state.lastSeenSha -and $state.lastSeenSha -ne $headSha)
$newer = (VersionOf $latest.tag_name) -gt (VersionOf $state.installedTag)
Log ("installed={0} latest={1} main={2}{3}" -f $state.installedTag, $latest.tag_name, $headSha.Substring(0, [Math]::Min(8, $headSha.Length)), $(if ($headChanged) { ' (main advanced)' } else { '' }))
$state | Add-Member -NotePropertyName lastSeenSha -NotePropertyValue $headSha -Force
$state | Add-Member -NotePropertyName lastSeenTag -NotePropertyValue $latest.tag_name -Force
$state | Add-Member -NotePropertyName checkedAt -NotePropertyValue (Get-Date).ToString('o') -Force
$pendingFile = Join-Path $updateRoot 'PENDING.txt'
if ($newer) {
    $dir = Join-Path $updateRoot $latest.tag_name
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $asset = @($latest.assets) | Where-Object { $_.name -match 'sm120a' -and $_.name -match '\.(exe|zip)$' } | Select-Object -First 1
    $localAsset = $null
    if ($asset) {
        $localAsset = Join-Path $dir $asset.name
        if (-not (Test-Path -LiteralPath $localAsset) -or (Get-Item -LiteralPath $localAsset).Length -ne $asset.size) {
            $part = $localAsset + '.part'
            Log ("downloading {0} ({1:N0} bytes)" -f $asset.name, $asset.size)
            & curl.exe -x $Proxy -L --fail --retry 3 --max-time 3600 -o $part $asset.browser_download_url
            if ($LASTEXITCODE -ne 0) { throw "curl failed with exit code $LASTEXITCODE" }
            Move-Item -LiteralPath $part -Destination $localAsset -Force
        }
        $digest = [string]$asset.digest
        if ($digest -match '^sha256:([0-9a-fA-F]{64})$') {
            $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $localAsset).Hash.ToLowerInvariant()
            if ($actual -ne $Matches[1].ToLowerInvariant()) { throw "sha256 mismatch for $localAsset" }
        }
        Log ("staged {0}" -f $localAsset)
    } else {
        Log ("release {0} has no sm120a engine asset" -f $latest.tag_name)
    }
    @{
        tag = $latest.tag_name; name = $latest.name; publishedAt = $latest.published_at
        mainSha = $headSha; body = $latest.body; asset = $localAsset
        stagedAt = (Get-Date).ToString('o')
    } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $dir 'RELEASE.json') -Encoding UTF8
    $note = @(
        "NInfer 新版本: $($latest.tag_name)  ($($latest.published_at))",
        "当前: $($state.installedTag)",
        "引擎附件: $(if ($localAsset) { $localAsset } else { '无/未下载' })",
        "查看: $($latest.html_url)",
        '',
        '自动应用: 运行 scripts\check-upstream.ps1 -Apply（仅在 27B 停止时替换引擎，自动备份并可回退）',
        '脚本/配置变更仍需人工合并；先看 RELEASE.json 的 body 和仓库 docs。'
    ) -join [Environment]::NewLine
    Set-Content -LiteralPath $pendingFile -Value $note -Encoding UTF8
    Log ("PENDING {0}" -f $latest.tag_name)
    if ($Apply -and $localAsset) {
        $running = @(Get-Process ninfer-serve -ErrorAction SilentlyContinue).Count -gt 0
        if ($running) {
            Log 'apply deferred: ninfer-serve is running'
        } else {
            $installedVersion = $state.installedTag
            $backup = "$engine.$installedVersion.bak"
            if (-not (Test-Path -LiteralPath $backup)) { Copy-Item -LiteralPath $engine -Destination $backup }
            if ($localAsset -match '\.zip$') {
                $expand = Join-Path $dir 'expanded'
                if (Test-Path -LiteralPath $expand) { Remove-Item -LiteralPath $expand -Recurse -Force }
                Expand-Archive -LiteralPath $localAsset -DestinationPath $expand -Force
                $candidate = Get-ChildItem -LiteralPath $expand -Recurse -Filter 'ninfer-serve.exe' | Select-Object -First 1
                if (-not $candidate) { throw 'zip does not contain ninfer-serve.exe' }
                $candidate = $candidate.FullName
            } else {
                $candidate = $localAsset
            }
            Copy-Item -LiteralPath $candidate -Destination $engine -Force
            $state.installedTag = $latest.tag_name
            $state.installedSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $engine).Hash.ToLowerInvariant()
            Remove-Item -LiteralPath $pendingFile -Force -ErrorAction SilentlyContinue
            Log ("applied {0}; backup={1}" -f $latest.tag_name, $backup)
        }
    }
} elseif ($headChanged) {
    Set-Content -LiteralPath $pendingFile -Encoding UTF8 -Value @(
        "仓库 main 有新提交: $headSha",
        "最新 release 仍是 $($latest.tag_name)，已安装 $($state.installedTag)。",
        '源码变化可能只是文档/测试；需要时再对比 commits。'
    )
    Log 'main advanced without a newer release'
} else {
    Remove-Item -LiteralPath $pendingFile -Force -ErrorAction SilentlyContinue
    Log 'up to date'
}
$state | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $stateFile -Encoding UTF8
