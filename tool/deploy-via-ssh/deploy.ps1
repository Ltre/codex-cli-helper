param(
    [string]$ConnectionFile = '',
    [string]$NodePath = '',
    [switch]$SkipBuild
)
$ErrorActionPreference = 'Stop'
if ($args.Count) { throw '不接受额外参数。' }
$previousEncoding = [Console]::OutputEncoding
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
try {
$workspaceRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
. (Join-Path $workspaceRoot 'tool/ssh-connection.ps1')
$client = Get-ProjectSshClient -WorkspaceRoot $workspaceRoot -ConnectionFile $ConnectionFile
$scp = (Get-Command scp.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$tar = (Get-Command tar.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
function Invoke-Remote([string]$Command) {
    $arguments = @($client.Arguments) + @('--', $client.HostName, $Command)
    & $client.Executable @arguments
    if ($LASTEXITCODE -ne 0) { throw "远程部署步骤失败，退出码$LASTEXITCODE；请按上述阶段核查，未自动删除旧版本。" }
}
if (-not $SkipBuild) {
    Write-Host '[1/4] 在项目根目录安装缺少的构建依赖并构建。'
    if (-not $NodePath) {
        $privateNode = Join-Path $workspaceRoot '.local/node22/node_modules/node-win-x64/bin/node.exe'
        $NodePath = if (Test-Path -LiteralPath $privateNode -PathType Leaf) { $privateNode } else { (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source }
    }
    $NodePath = (Resolve-Path -LiteralPath $NodePath).Path
    $npmCommand = Get-Command npm.cmd -CommandType Application -ErrorAction Stop | Select-Object -First 1
    $npmCli = Join-Path (Split-Path -Parent $npmCommand.Source) 'node_modules/npm/bin/npm-cli.js'
    if (-not (Test-Path -LiteralPath $npmCli -PathType Leaf)) { throw '找不到npm CLI，请检查本机npm安装。' }
    $previousPath = $env:PATH
    Push-Location -LiteralPath $workspaceRoot
    try {
        $version = & $NodePath --version
        if ($LASTEXITCODE -ne 0 -or $version -notmatch '^v22\.') { throw '本机构建需要Node22。' }
        $env:PATH = (Split-Path -Parent $NodePath) + [IO.Path]::PathSeparator + $env:PATH
        if (-not (Test-Path -LiteralPath 'node_modules/typescript' -PathType Container)) {
            & $NodePath $npmCli ci
            if ($LASTEXITCODE -ne 0) { throw '构建依赖安装失败。' }
        }
        & $NodePath $npmCli run build
        if ($LASTEXITCODE -ne 0) { throw '构建失败，未发布。' }
    } finally { $env:PATH = $previousPath; Pop-Location }
}
foreach ($entry in @('dist/server/entry.js','dist/web/index.html','package.json','package-lock.json')) {
    if (-not (Test-Path -LiteralPath (Join-Path $workspaceRoot $entry) -PathType Leaf)) { throw "缺少发布文件：$entry" }
}
$id = [Guid]::NewGuid().ToString('N')
$cache = Join-Path $workspaceRoot '.local/deploy-packages'
[IO.Directory]::CreateDirectory($cache) | Out-Null
$archive = Join-Path $cache ("release-$id.tar.gz")
try {
    $releaseItems = @('dist/server', 'dist/web', 'package.json', 'package-lock.json', 'tool/manage-service', 'tool/create-deploy-user/manage-services.sh')
    if (Test-Path -LiteralPath (Join-Path $workspaceRoot 'dist/desktop/CodexDesktop.exe') -PathType Leaf) {
        $releaseItems += 'dist/desktop/CodexDesktop.exe'
    }
    & $tar -czf $archive -C $workspaceRoot @releaseItems -C $PSScriptRoot deploy-release.sh prune-releases.py
    if ($LASTEXITCODE -ne 0) { throw '发布打包失败。' }
    $hasher = [Security.Cryptography.SHA256]::Create()
    $stream = [IO.File]::OpenRead($archive)
    try { $sha = [BitConverter]::ToString($hasher.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
    finally { $stream.Dispose(); $hasher.Dispose() }
    Write-Host '[2/4] 检查Deploy与固定发布目录，建立本次临时发布目录。'
    Invoke-Remote "set -eu; test `"`$(id -un)`" = codex-web-deploy; test -d /opt/codex-web-monitor; test ! -L /opt/codex-web-monitor; test -w /opt/codex-web-monitor; test `"`$(stat -c %u /opt/codex-web-monitor)`" = `"`$(id -u)`"; umask 077; mkdir /opt/codex-web-monitor/.deploy-$id"
    Write-Host '[3/4] 上传校验过的发布包；不包含.local、SSH信息或客户数据。'
    # scp的端口是-P，-T在scp中含义不同，不能照搬SSH的-T/-p/-l。
    $scpArgs = @()
    for ($i = 0; $i -lt $client.Arguments.Count; $i++) {
        $argument = $client.Arguments[$i]
        switch ($argument) {
            '-T' { }
            '-p' { $i++; $scpArgs += @('-P', $client.Arguments[$i]) }
            '-l' { $i++; $scpArgs += @('-o', ('User=' + $client.Arguments[$i])) }
            default { $scpArgs += $argument }
        }
    }
    $destinationHost = $client.HostName
    if ($destinationHost.Contains(':')) { $destinationHost = '[' + $destinationHost + ']' }
    $scpArgs += @($archive, "${destinationHost}:/opt/codex-web-monitor/.deploy-$id/release.tar.gz")
    & $scp @scpArgs
    if ($LASTEXITCODE -ne 0) { throw '发布包上传失败；未切换已运行版本。' }
    Write-Host '[4/4] 核验SHA、准备依赖并发布，按需准备服务定义，最后重启并检查HTTP。'
    Invoke-Remote "set -eu; cd /opt/codex-web-monitor/.deploy-$id; printf '%s  %s\n' '$sha' release.tar.gz | sha256sum -c -; tar -xzf release.tar.gz; sh ./deploy-release.sh '$id'"
    Write-Host '部署完成。服务管理连接已退出；浏览器预览请单独运行localtest隧道脚本。'
} catch {
    Write-Warning "本次服务器暂存目录：/opt/codex-web-monitor/.deploy-$id；若已切换，旧版在其中previous目录。"
    throw
} finally {
    # 仅清理本次创建的本地包，不递归删除目录或远程旧版本。
    if ([IO.File]::Exists($archive)) { [IO.File]::Delete($archive) }
}
} finally { [Console]::OutputEncoding = $previousEncoding }
