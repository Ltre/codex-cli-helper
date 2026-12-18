function Get-ProjectSshClient {
    param([string]$ConfigFile, [string]$Profile, [string]$KnownHostsFile)
    $ErrorActionPreference = 'Stop'
    . (Join-Path $PSScriptRoot 'deploy-via-ssh/deploy-config.ps1')
    $deployment = Read-DeployProfile $ConfigFile $Profile
    $connection = Resolve-DeployConnection $deployment
    $keygen = (Get-Command ssh-keygen.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    $knownHosts = @(Resolve-DeployHostRecords $connection $KnownHostsFile $keygen $deployment.Name)
    $sshExe = (Get-Command ssh.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    $sshArgs = @(
        '-T', '-p', [string]$connection.Port, '-l', 'codex-web-deploy',
        '-o', 'ExitOnForwardFailure=yes', '-o', 'ForkAfterAuthentication=no',
        '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ControlPersist=no',
        '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3',
        '-o', 'StrictHostKeyChecking=yes',
        '-o', 'ForwardAgent=no', '-o', 'PermitLocalCommand=no', '-o', 'RemoteCommand=none'
    )
    $password = $null
    if ($connection.KeyPath) {
        $sshArgs += @('-i', $connection.KeyPath, '-o', 'IdentitiesOnly=yes', '-o', 'PreferredAuthentications=publickey')
    } elseif ($deployment.Ssh.password) {
        if ($deployment.Ssh.password -isnot [string] -or $deployment.Ssh.password -match '[\r\n\x00]') { throw '配置中的 SSH 密码格式无效。' }
        $password = [Security.SecureString]::new()
        foreach ($character in $deployment.Ssh.password.ToCharArray()) { $password.AppendChar($character) }
        $password.MakeReadOnly()
        $sshArgs += @('-o', 'PreferredAuthentications=password', '-o', 'NumberOfPasswordPrompts=1')
    } else {
        $sshArgs += @('-o', 'PreferredAuthentications=keyboard-interactive,password')
    }
    $sshConfig = [IO.Path]::GetTempFileName()
    try {
        Write-DeployHostConfig $sshConfig $knownHosts
        [pscustomobject]@{
            Executable = $sshExe; Arguments = @('-F', $sshConfig) + $sshArgs
            HostName = $connection.HostName; Profile = $deployment.Name; ConfigPath = $sshConfig; Password = $password
        }
    } catch {
        [IO.File]::Delete($sshConfig)
        if ($password) { $password.Dispose() }
        throw
    }
}

function Invoke-ProjectSsh($Client, [string[]]$SshArguments) {
    if (-not $Client.Password) {
        & $Client.Executable @SshArguments
        return
    }

    $framework = if ([Environment]::Is64BitOperatingSystem) { 'Framework64' } else { 'Framework' }
    $compiler = Join-Path $env:WINDIR "Microsoft.NET/$framework/v4.0.30319/csc.exe"
    if (-not (Test-Path -LiteralPath $compiler -PathType Leaf)) { throw '找不到 Windows .NET Framework 的 SSH 密码助手编译器。' }
    $helper = $Client.ConfigPath + '.exe'
    $oldAskPass = $env:SSH_ASKPASS
    $oldAskPassMode = $env:SSH_ASKPASS_REQUIRE
    $oldPassword = $env:CODEXCH_SSH_PASSWORD
    try {
        & $compiler /nologo /target:exe ("/out:" + $helper) (Join-Path $PSScriptRoot 'ssh-askpass.cs')
        if ($LASTEXITCODE -ne 0) { throw '无法构建本机 SSH 密码助手。' }
        $env:SSH_ASKPASS = $helper
        $env:SSH_ASKPASS_REQUIRE = 'force'
        $env:CODEXCH_SSH_PASSWORD = [Net.NetworkCredential]::new('', $Client.Password).Password
        & $Client.Executable @SshArguments
    } finally {
        $env:SSH_ASKPASS = $oldAskPass
        $env:SSH_ASKPASS_REQUIRE = $oldAskPassMode
        $env:CODEXCH_SSH_PASSWORD = $oldPassword
        [IO.File]::Delete($helper)
    }
}

function Close-ProjectSshClient($Client) {
    if ($Client.Password) { $Client.Password.Dispose() }
    [IO.File]::Delete($Client.ConfigPath)
}
