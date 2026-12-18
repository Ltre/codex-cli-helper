[CmdletBinding(DefaultParameterSetName='Manual')]
param(
    [Parameter(ParameterSetName='Profile', Mandatory)][string]$ConfigFile,
    [Parameter(ParameterSetName='Profile')][string]$Profile,
    [Parameter(ParameterSetName='Legacy', Mandatory)][string]$ConnectionFile,
    [string]$KnownHostsFile,
    [string]$NodePath,
    [switch]$SkipBuild
)
$ErrorActionPreference = 'Stop'
$workspaceRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
. (Join-Path $PSScriptRoot 'deploy-config.ps1')

function Invoke-Remote([string]$Command) {
    & $sshExe @sshArguments -- $serverHost $Command
    if ($LASTEXITCODE -ne 0) { throw "远程部署步骤失败，退出码 $LASTEXITCODE。" }
}

function Resolve-DeployNode([string]$Executable) {
    if (-not $Executable) { $Executable = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source }
    $Executable = (Resolve-Path -LiteralPath $Executable).ProviderPath
    & $Executable (Join-Path $workspaceRoot 'scripts/check-node-version.mjs')
    if ($LASTEXITCODE -ne 0) { throw '发布端 Node.js 校验失败，请核对 PATH 或传入 -NodePath。' }
    $Executable
}

function Invoke-ProjectBuild([string]$Executable, [bool]$NeedsPasswordClient) {
    $installNeeded = (-not $SkipBuild -and -not (Test-Path -LiteralPath (Join-Path $workspaceRoot 'node_modules/esbuild/package.json'))) -or
        ($NeedsPasswordClient -and -not (Test-Path -LiteralPath (Join-Path $workspaceRoot 'node_modules/ssh2/package.json')))
    if ($SkipBuild -and -not $installNeeded) { return }
    Push-Location -LiteralPath $workspaceRoot
    $previousPath = $env:PATH
    try {
        $env:PATH = (Split-Path -Parent $Executable) + [IO.Path]::PathSeparator + $previousPath
        $npm = (Get-Command npm.cmd -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
        $npmCli = Join-Path (Split-Path -Parent $npm) 'node_modules/npm/bin/npm-cli.js'
        if (-not (Test-Path -LiteralPath $npmCli -PathType Leaf)) { throw '找不到 npm CLI，请核对本机 npm 安装。' }
        if ($installNeeded) {
            & $Executable $npmCli ci --include=dev --no-audit --no-fund
            if ($LASTEXITCODE -ne 0) { throw '安装发布端依赖失败。' }
        }
        if (-not $SkipBuild) {
            & $Executable $npmCli run build
            if ($LASTEXITCODE -ne 0) { throw 'Web 或服务端构建失败。' }
        }
    } finally { $env:PATH = $previousPath; Pop-Location }
}

$knownHosts = @()
$passwordAuth = $false
if ($ConnectionFile) {
    if ($KnownHostsFile) { throw '旧版 -ConnectionFile 沿用原主机密钥设置。请用 -ConfigFile 指定新的主机密钥记录。' }
    . (Join-Path $workspaceRoot 'tool/ssh-connection.ps1')
    $client = Get-ProjectSshClient -WorkspaceRoot $workspaceRoot -ConnectionFile $ConnectionFile
    if ($client.Username -cne 'codex-web-deploy') { throw '发布账号固定为 codex-web-deploy。' }
    $serverHost = $client.HostName
    $sshExe = $client.Executable
    $sshArguments = $client.Arguments
    $scpArguments = @()
    for ($i = 0; $i -lt $sshArguments.Count; $i++) {
        switch ($sshArguments[$i]) {
            '-T' { }
            '-p' { $i++; $scpArguments += @('-P', $sshArguments[$i]) }
            '-l' { $i++; $scpArguments += @('-o', ('User=' + $sshArguments[$i])) }
            default { $scpArguments += $sshArguments[$i] }
        }
    }
} else {
    $deployment = if ($ConfigFile) { Read-DeployProfile $ConfigFile $Profile } else { Read-ManualDeployment }
    $connection = Resolve-DeployConnection $deployment
    $serverHost = $connection.HostName
    $knownHosts = @(Get-DeployKnownHosts $KnownHostsFile)
    $sshKeygen = (Get-Command ssh-keygen.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    Confirm-DeployHostRecord $connection $knownHosts $sshKeygen
    $passwordAuth = -not $connection.KeyPath
    if (-not $passwordAuth) {
        $sshExe = (Get-Command ssh.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    }
}
if (-not $passwordAuth) { $scp = (Get-Command scp.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source }
$tar = (Get-Command tar.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source

$id = [Guid]::NewGuid().ToString('N')
$serverStage = "/opt/codex-web-monitor/.deploy-$id"
$temp = Join-Path ([IO.Path]::GetTempPath()) "codexch-deploy-$id"
$archive = Join-Path $temp 'release.tar.gz'
$sshConfig = Join-Path $temp 'ssh_config'
$desktopRoot = if ($ConnectionFile) { $workspaceRoot } else { $temp }
$desktopOutput = Join-Path $desktopRoot 'dist/desktop'
$desktopFile = Join-Path $desktopOutput 'CodexDesktop.exe'
$encoding = [Text.UTF8Encoding]::new($false)
$previousEncoding = [Console]::OutputEncoding
$previousPipeEncoding = $OutputEncoding
$remoteStarted = $false
$totalTime = [Diagnostics.Stopwatch]::StartNew()
[void][IO.Directory]::CreateDirectory($temp)
try {
    [Console]::OutputEncoding = $encoding
    $OutputEncoding = $encoding
    if (-not $ConnectionFile -and -not $passwordAuth) {
        Write-DeployHostConfig $sshConfig $knownHosts
        $sshArguments = Get-DeployOpenSshArguments $connection $sshConfig
        $scpArguments = Get-DeployOpenSshArguments $connection $sshConfig -Scp
    }
    if (-not $SkipBuild -or $passwordAuth) {
        $NodePath = Resolve-DeployNode $NodePath
        Invoke-ProjectBuild $NodePath $passwordAuth
    }
    foreach ($entry in @('dist/server/entry.js', 'dist/web/index.html', 'package.json', 'package-lock.json')) {
        if (-not (Test-Path -LiteralPath (Join-Path $workspaceRoot $entry) -PathType Leaf)) { throw "缺少发布文件：$entry" }
    }
    if (-not $ConnectionFile) {
        Write-Host '编译该 profile 的 Windows 桌面客户端。'
        & (Join-Path $workspaceRoot 'tool/build-desktop/build.ps1') -EndpointLines $deployment.EndpointLines -OutputDirectory $desktopOutput | Out-Null
    }

    $releaseItems = @('dist/server', 'dist/web', 'package.json', 'package-lock.json', 'scripts/check-node-version.mjs', 'tool/manage-service', 'tool/create-deploy-user/manage-services.sh')
    $tarArguments = @('-czf', $archive, '-C', $workspaceRoot) + $releaseItems
    if (Test-Path -LiteralPath $desktopFile -PathType Leaf) { $tarArguments += @('-C', $desktopRoot, 'dist/desktop/CodexDesktop.exe') }
    $tarArguments += @('-C', $PSScriptRoot, 'deploy-release.sh', 'prune-releases.py')
    Write-Host '正在打包并计算 SHA-256。'
    & $tar @tarArguments
    if ($LASTEXITCODE -ne 0) { throw '发布打包失败。' }
    $stream = [IO.File]::OpenRead($archive)
    $archiveBytes = $stream.Length
    $hasher = [Security.Cryptography.SHA256]::Create()
    try { $sha = [BitConverter]::ToString($hasher.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
    finally { $stream.Dispose(); $hasher.Dispose() }
    $prepare = 'set -eu; test "$(id -un)" = codex-web-deploy; test -d /opt/codex-web-monitor; test ! -L /opt/codex-web-monitor; test -w /opt/codex-web-monitor; test "$(stat -c %u /opt/codex-web-monitor)" = "$(id -u)"; umask 077; mkdir ' + $serverStage
    $release = "set -eu; umask 022; cd $serverStage; printf '%s  %s\n' '$sha' release.tar.gz | sha256sum -c -; tar -xzf release.tar.gz; sh ./deploy-release.sh '$id'"
    $remoteStarted = $true
    Write-Host "开始发布到 $serverHost，本次暂存目录 $serverStage，发布包 $archiveBytes B。"
    if ($passwordAuth) {
        $password = $deployment.Ssh.password
        if ($null -ne $password -and $password -isnot [string]) { throw '配置中的 SSH 密码必须是字符串。' }
        if (-not $password) {
            $secret = Read-Host 'codex-web-deploy 的 SSH 密码' -AsSecureString
            try { $password = [Net.NetworkCredential]::new('', $secret).Password }
            finally { $secret.Dispose() }
        }
        if (-not $password) { throw 'SSH 密码不能为空。' }
        try {
            @{ host = $serverHost; port = $connection.Port; password = $password; sshKeygen = $sshKeygen; knownHosts = $knownHosts;
               archive = $archive; target = "$serverStage/release.tar.gz"; prepare = $prepare; release = $release } |
                ConvertTo-Json -Compress | & $NodePath (Join-Path $PSScriptRoot 'password-release.mjs')
            if ($LASTEXITCODE -ne 0) { throw '密码认证发布失败。' }
        } finally { $password = $null }
    } else {
        Invoke-Remote $prepare
        $destinationHost = if ($serverHost.Contains(':')) { "[$serverHost]" } else { $serverHost }
        & $scp @scpArguments -- $archive "${destinationHost}:$serverStage/release.tar.gz"
        if ($LASTEXITCODE -ne 0) { throw '发布包上传失败，尚未切换已运行版本。' }
        Invoke-Remote $release
    }
    Write-Host "发布完成，前后台健康检查已通过。总耗时 $([int]$totalTime.Elapsed.TotalSeconds) 秒。"
} catch {
    if ($remoteStarted) { Write-Warning "若服务器已创建本次暂存目录，可在 $serverStage 核查进度和 previous 目录。" }
    throw
} finally {
    [Console]::OutputEncoding = $previousEncoding
    $OutputEncoding = $previousPipeEncoding
    foreach ($file in @($archive, $sshConfig)) { if ([IO.File]::Exists($file)) { [IO.File]::Delete($file) } }
    if ($desktopRoot -eq $temp) {
        if ([IO.File]::Exists($desktopFile)) { [IO.File]::Delete($desktopFile) }
        foreach ($directory in @($desktopOutput, (Join-Path $temp 'dist'))) {
            if ([IO.Directory]::Exists($directory)) { [IO.Directory]::Delete($directory) }
        }
    }
    [IO.Directory]::Delete($temp)
}
