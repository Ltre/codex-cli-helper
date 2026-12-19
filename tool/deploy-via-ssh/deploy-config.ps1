function Read-DeployProfiles([string]$ConfigFile) {
    if (-not $ConfigFile) { $ConfigFile = Join-Path $PSScriptRoot '../../.local/deploy-setup/deploy-setup.json' }
    $file = (Resolve-Path -LiteralPath $ConfigFile -ErrorAction Stop).ProviderPath
    try { $profiles = Get-Content -LiteralPath $file -Encoding UTF8 -Raw | ConvertFrom-Json -ErrorAction Stop }
    catch { throw '无法读取发布配置，请检查 JSON 格式。' }
    if ($profiles -isnot [pscustomobject]) { throw '发布配置顶层必须是以 profile 名称为键的对象。' }
    $names = @($profiles.PSObject.Properties.Name)
    if (-not $names.Count) { throw '发布配置中没有 profile。' }
    [pscustomobject]@{ ConfigPath = $file; Profiles = $profiles; Names = $names }
}

function Read-DeployProfile([string]$ConfigFile, [string]$Profile) {
    $config = Read-DeployProfiles $ConfigFile
    $names = $config.Names
    if (-not $Profile) {
        if ($names.Count -eq 1) { $Profile = $names[0] }
        else {
            Write-Host ('可用 profile：' + ($names -join '、'))
            $Profile = Read-Host '选择 profile'
        }
    }
    if ($Profile -cnotin $names -or $Profile -notmatch '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$') { throw '找不到指定的发布 profile。' }
    $selected = $config.Profiles.PSObject.Properties[$Profile].Value
    if ($selected.deploy_ssh -isnot [pscustomobject] -or $selected.api -isnot [array] -or -not $selected.api.Count) {
        throw '所选 profile 必须包含 deploy_ssh 对象和非空 api 数组。'
    }
    [pscustomobject]@{ Name = $Profile; Ssh = $selected.deploy_ssh; EndpointLines = $selected.api; KeyBase = (Split-Path -Parent $config.ConfigPath) }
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
    $projectRecord = Join-Path $PSScriptRoot '../../.local/deploy-setup/known_hosts'
    if (Test-Path -LiteralPath $projectRecord -PathType Leaf) { (Resolve-Path -LiteralPath $projectRecord).ProviderPath }
    foreach ($name in @('known_hosts', 'known_hosts2')) {
        $record = Join-Path $HOME ".ssh/$name"
        if (Test-Path -LiteralPath $record -PathType Leaf) { $record }
    }
}

function Get-DeployHostLookup($Connection) {
    $hostName = $Connection.HostName.ToLowerInvariant()
    if ($Connection.Port -eq 22) { $hostName } else { '[' + $hostName + ']:' + $Connection.Port }
}

function Find-DeployHostRecords([string]$Lookup, [string[]]$KnownHosts, [string]$Keygen) {
    foreach ($record in $KnownHosts) {
        & $Keygen -F $Lookup -f $record | Where-Object { $_ -and -not $_.StartsWith('#') }
    }
}

function Save-DeployHostRecords([string]$Path, [string[]]$Records) {
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $Path))
    [IO.File]::AppendAllText($Path, "`n" + ($Records -join "`n") + "`n", [Text.UTF8Encoding]::new($false))
}

function Resolve-DeployHostRecords($Connection, [string]$KnownHostsFile, [string]$Keygen, [string]$Profile) {
    $lookup = Get-DeployHostLookup $Connection
    $knownHosts = @(Get-DeployKnownHosts $KnownHostsFile)
    $destination = if ($KnownHostsFile) { $knownHosts[0] } else { Join-Path $PSScriptRoot '../../.local/deploy-setup/known_hosts' }
    $exact = @(Find-DeployHostRecords $lookup $knownHosts $Keygen)
    if ($exact -match '^[^@\s]|^@cert-authority\s') {
        if (-not $KnownHostsFile -and (-not (Test-Path -LiteralPath $destination -PathType Leaf) -or
            -not @(Find-DeployHostRecords $lookup @($destination) $Keygen))) {
            $profileRecords = foreach ($line in $exact) {
                [regex]::Replace($line, '^(@\S+\s+)?\S+', { param($m) $m.Groups[1].Value + $lookup })
            }
            Save-DeployHostRecords $destination $profileRecords
            return @(Get-DeployKnownHosts $KnownHostsFile)
        }
        return $knownHosts
    }

    $name = $Connection.HostName.ToLowerInvariant()
    $aliasPattern = '^\[' + [regex]::Escape($name) + '\]:[1-9][0-9]{0,4}$'
    $aliases = @($name)
    foreach ($record in $knownHosts) {
        foreach ($line in Get-Content -LiteralPath $record -Encoding UTF8) {
            if ($line -match '^(?:@revoked\s+)?([^#@\s]+)\s+') {
                $aliases += @($Matches[1].Split(',') | Where-Object { $_ -match $aliasPattern })
            }
        }
    }
    $allowed = @{}
    $revoked = @()
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        foreach ($alias in ($aliases | Select-Object -Unique)) {
            foreach ($line in @(Find-DeployHostRecords $alias $knownHosts $Keygen)) {
                if ($line -notmatch '^(?<revoked>@revoked\s+)?[^@\s]+\s+(?<type>ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521))\s+(?<blob>[A-Za-z0-9+/=]+)(?:\s|$)') { continue }
                try { $bytes = [Convert]::FromBase64String($Matches.blob) } catch { continue }
                $fingerprint = 'SHA256:' + [Convert]::ToBase64String($sha.ComputeHash($bytes)).TrimEnd('=')
                if ($Matches.revoked) { $revoked += $fingerprint }
                else { $allowed[$fingerprint] = "$lookup $($Matches.type) $($Matches.blob)" }
            }
        }
    } finally { $sha.Dispose() }
    foreach ($fingerprint in $revoked) { $allowed.Remove($fingerprint) }

    if ($allowed.Count) {
        $pinned = [IO.Path]::GetTempFileName()
        $sshConfig = [IO.Path]::GetTempFileName()
        try {
            [IO.File]::WriteAllLines($pinned, [string[]]$allowed.Values, [Text.UTF8Encoding]::new($false))
            Write-DeployHostConfig $sshConfig @($pinned)
            $ssh = (Get-Command ssh.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
            # Authentication is disabled for this probe. OpenSSH must accept a previously trusted key first.
            $ErrorActionPreference = 'Continue'
            $trace = @(& $ssh -v -F $sshConfig -o StrictHostKeyChecking=yes -o UpdateHostKeys=no -o BatchMode=yes `
                -o PreferredAuthentications=none -o ConnectionAttempts=1 -o ConnectTimeout=6 -p $Connection.Port `
                -l codex-web-deploy -- $Connection.HostName 'true' 2>&1 | ForEach-Object { [string]$_ })
            if ($trace -match '^debug1: Host .* is known and matches ') {
                $match = [regex]::Match(($trace -join "`n"), '(?m)^debug1: Server host key: \S+ (SHA256:[A-Za-z0-9+/]+)')
                if ($match.Success -and $allowed.ContainsKey($match.Groups[1].Value)) {
                    Save-DeployHostRecords $destination @($allowed[$match.Groups[1].Value])
                    Write-Host "已复用 Profile $Profile 的受信任密钥，并保存当前端口 $($Connection.Port) 的记录。"
                    return @(Get-DeployKnownHosts $KnownHostsFile)
                }
            }
        } finally {
            [IO.File]::Delete($pinned)
            [IO.File]::Delete($sshConfig)
        }
    }
    throw "Profile $Profile 的 SSH 端口 $($Connection.Port) 未通过已知主机密钥验证。请核对该端口是否为预期服务器。"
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
