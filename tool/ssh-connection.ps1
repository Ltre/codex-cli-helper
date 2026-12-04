function Get-ProjectSshClient {
    param([string]$WorkspaceRoot, [string]$ConnectionFile = '')
$ErrorActionPreference = 'Stop'
if (-not $ConnectionFile) { $ConnectionFile = Join-Path $workspaceRoot '.local/remote-test/ssh-connection.json' }
try { $connection = Get-Content -LiteralPath $ConnectionFile -Raw | ConvertFrom-Json }
catch { throw '无法读取私有SSH配置，请检查文件是否存在且为有效JSON；不要把密码贴到聊天或日志。' }

$serverHost = [string]$connection.host
$loginUser = [string]$connection.username
$serverPort = 22
$portProperty = $connection.PSObject.Properties['port']
if ($null -ne $portProperty) {
    if (-not [int]::TryParse([string]$portProperty.Value, [ref]$serverPort)) { throw 'SSH端口必须为整数。' }
}
if ($serverPort -lt 1 -or $serverPort -gt 65535) { throw 'SSH端口超出范围。' }
if ($serverHost.Length -gt 253 -or $serverHost -notmatch '^[A-Za-z0-9:][A-Za-z0-9.:-]*$') { throw 'SSH主机字段格式无效。' }
if ($loginUser -notmatch '^[a-z_][a-z0-9_-]{0,31}$') { throw 'SSH用户名格式无效。' }

$knownHosts = Join-Path $workspaceRoot '.local/remote-test/known_hosts'
if (-not (Test-Path -LiteralPath $knownHosts -PathType Leaf)) {
    throw '缺少已核验的.local/remote-test/known_hosts，请先核验并保存目标主机密钥；本脚本不自动信任未知主机。'
}
$sshExe = (Get-Command ssh.exe -CommandType Application -ErrorAction Stop).Source
$sshArgs = @(
    '-T', '-p', [string]$serverPort, '-l', $loginUser,
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ForkAfterAuthentication=no',
    '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ControlPersist=no',
    '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3',
    '-o', 'StrictHostKeyChecking=yes', '-o', "UserKnownHostsFile=$knownHosts",
    '-o', 'PermitLocalCommand=no', '-o', 'RemoteCommand=none'
)
$keyProperty = $connection.PSObject.Properties['privateKeyPath']
if ($keyProperty -and $keyProperty.Value) {
    $keyPath = [string]$keyProperty.Value
    if (-not [IO.Path]::IsPathRooted($keyPath)) { $keyPath = Join-Path $workspaceRoot $keyPath }
    if (-not (Test-Path -LiteralPath $keyPath -PathType Leaf)) { throw '配置的SSH私钥文件不存在。' }
    $sshArgs += @('-i', (Resolve-Path -LiteralPath $keyPath).Path, '-o', 'IdentitiesOnly=yes')
}

return [pscustomobject]@{ Executable = $sshExe; Arguments = $sshArgs; HostName = $serverHost }
}
