function Read-DeployProfile([string]$ConfigFile, [string]$Profile) {
    $file = (Resolve-Path -LiteralPath $ConfigFile -ErrorAction Stop).ProviderPath
    try { $profiles = Get-Content -LiteralPath $file -Encoding UTF8 -Raw | ConvertFrom-Json -ErrorAction Stop }
    catch { throw '无法读取发布配置，请检查 JSON 格式。' }
    if ($profiles -isnot [pscustomobject]) { throw '发布配置顶层必须是以 profile 名称为键的对象。' }
    $names = @($profiles.PSObject.Properties.Name)
    if (-not $names.Count) { throw '发布配置中没有 profile。' }
    if (-not $Profile) {
        if ($names.Count -eq 1) { $Profile = $names[0] }
        else {
            Write-Host ('可用 profile：' + ($names -join '、'))
            $Profile = Read-Host '选择 profile'
        }
    }
    if ($Profile -cnotin $names) { throw '找不到指定的发布 profile。' }
    $selected = $profiles.PSObject.Properties[$Profile].Value
    if ($selected.deploy_ssh -isnot [pscustomobject] -or $selected.api -isnot [array] -or -not $selected.api.Count) {
        throw '所选 profile 必须包含 deploy_ssh 对象和非空 api 数组。'
    }
    [pscustomobject]@{ Ssh = $selected.deploy_ssh; EndpointLines = $selected.api; KeyBase = (Split-Path -Parent $file) }
}

function Read-ManualDeployment {
    $serverHost = (Read-Host '服务器 IP 或域名').Trim()
    $port = (Read-Host 'SSH 端口 [22]').Trim()
    if (-not $port) { $port = 22 }
    $authentication = (Read-Host 'SSH 认证方式 [password/key]').Trim().ToLowerInvariant()
    if (-not $authentication) { $authentication = 'password' }
    $key = if ($authentication -eq 'key') { Read-Host 'SSH 私钥文件路径' } else { '' }
    $url = (Read-Host '桌面客户端主线路地址 [https://域名/]').Trim()
    if (-not $url) { throw '需要桌面客户端主线路地址。' }
    $lines = @([pscustomobject]@{ id = 'main'; name = '主线路接口'; api = $url })
    while ($true) {
        $id = (Read-Host '附加线路 ID（直接回车完成）').Trim()
        if (-not $id) { break }
        $lines += [pscustomobject]@{ id = $id; name = (Read-Host '线路名称'); api = (Read-Host '线路地址').Trim() }
    }
    [pscustomobject]@{
        Ssh = [pscustomobject]@{ host = $serverHost; port = $port; username = 'codex-web-deploy'; authentication = $authentication; privateKeyPath = $key }
        EndpointLines = $lines
        KeyBase = (Get-Location).ProviderPath
    }
}

function Resolve-DeployConnection($Deployment) {
    $ssh = $Deployment.Ssh
    if ($ssh.username -cne 'codex-web-deploy') { throw '发布账号固定为 codex-web-deploy。' }
    $serverHost = ([string]$ssh.host).Trim()
    if ($serverHost.StartsWith('[') -and $serverHost.EndsWith(']')) { $serverHost = $serverHost.Trim('[', ']') }
    $address = $null
    if ($serverHost.Length -gt 253 -or ($serverHost -notmatch '^[a-zA-Z0-9][a-zA-Z0-9.-]*$' -and
        (-not [Net.IPAddress]::TryParse($serverHost, [ref]$address) -or $address.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetworkV6))) {
        throw 'SSH 主机必须是 IP 地址或域名。'
    }
    $port = 22
    if (($null -ne $ssh.port -and -not [int]::TryParse([string]$ssh.port, [ref]$port)) -or $port -lt 1 -or $port -gt 65535) {
        throw 'SSH 端口必须是 1 到 65535 的整数。'
    }
    $key = ''
    if ($ssh.authentication -in @('key', 'privateKey', 'publickey')) {
        $key = [string]$ssh.privateKeyPath
        if (-not $key) { throw '密钥认证须提供 privateKeyPath。' }
        if (-not [IO.Path]::IsPathRooted($key)) { $key = Join-Path $Deployment.KeyBase $key }
        if (-not (Test-Path -LiteralPath $key -PathType Leaf)) { throw '配置的 SSH 私钥文件不存在。' }
        $key = (Resolve-Path -LiteralPath $key).ProviderPath
    } elseif ($ssh.authentication -ne 'password') { throw 'SSH 认证方式必须为 password 或 key。' }

    [pscustomobject]@{ HostName = $serverHost; Port = $port; KeyPath = $key }
}

function Get-DeployKnownHosts([string]$KnownHostsFile) {
    if ($KnownHostsFile) {
        if (-not (Test-Path -LiteralPath $KnownHostsFile -PathType Leaf)) { throw '找不到指定的 SSH 主机密钥记录文件。' }
        return (Resolve-Path -LiteralPath $KnownHostsFile).ProviderPath
    }
    foreach ($name in @('known_hosts', 'known_hosts2')) {
        $record = Join-Path $HOME ".ssh/$name"
        if (Test-Path -LiteralPath $record -PathType Leaf) { $record }
    }
}

function Confirm-DeployHostRecord($Connection, [string[]]$KnownHosts, [string]$Keygen) {
    $lookup = if ($Connection.Port -eq 22) { $Connection.HostName } else { '[' + $Connection.HostName + ']:' + $Connection.Port }
    foreach ($record in $KnownHosts) {
        $matches = & $Keygen -F $lookup -f $record
        if ($LASTEXITCODE -eq 0 -and ($matches -match '^[^#@\s]|^@cert-authority\s')) { return }
    }
    $hostName = $Connection.HostName
    $port = $Connection.Port
    throw "未找到此主机和端口的可信密钥。请核对服务器指纹，运行 ssh -p $port -l codex-web-deploy $hostName 保存密钥后，再执行发布。"
}

function Write-DeployHostConfig([string]$Path, [string[]]$KnownHosts) {
    $quoted = @($KnownHosts | ForEach-Object { '"' + $_.Replace('\', '/').Replace('%', '%%') + '"' }) -join ' '
    [IO.File]::WriteAllText($Path, "Host *`n    UserKnownHostsFile $quoted`n    GlobalKnownHostsFile none`n", [Text.UTF8Encoding]::new($false))
}

function Get-DeployOpenSshArguments($Connection, [string]$ConfigPath, [switch]$Scp) {
    $portOption = if ($Scp) { '-P' } else { '-p' }
    $arguments = @('-F', $ConfigPath, $portOption, [string]$Connection.Port, '-o', 'User=codex-web-deploy',
        '-o', 'StrictHostKeyChecking=yes', '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes',
        '-o', 'PreferredAuthentications=publickey', '-o', 'IdentitiesOnly=yes', '-i', $Connection.KeyPath,
        '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3')
    if (-not $Scp) { $arguments += '-T' }
    $arguments
}
