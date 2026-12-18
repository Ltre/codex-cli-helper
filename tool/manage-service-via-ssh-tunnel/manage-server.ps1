param(
    [ValidateSet('prepare','start','restart','stop','status','logs','启动','重启','停止')]
    [string]$Action = 'status',
    [string]$ConfigFile,
    [string]$Profile,
    [string]$KnownHostsFile
)
$ErrorActionPreference = 'Stop'
if ($args.Count -gt 0) { throw '不接受额外参数。' }
switch ($Action) { '启动' { $Action = 'start' }; '重启' { $Action = 'restart' }; '停止' { $Action = 'stop' } }
$Action = $Action.ToLowerInvariant()
$workspaceRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
. (Join-Path $workspaceRoot 'tool/ssh-connection.ps1')
$previousEncoding = [Console]::OutputEncoding
$client = Get-ProjectSshClient -ConfigFile $ConfigFile -Profile $Profile -KnownHostsFile $KnownHostsFile
# Action已经过白名单校验；只发固定入口，不接收任意服务名、路径或命令。
$remoteCommand = "printf '%s\n' '$Action' | sudo -n /opt/codex-web-provision/manage-services"
$sshArgs = @($client.Arguments) + @('--', $client.HostName, $remoteCommand)
try {
    [Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
    Write-Host "执行固定项目服务操作：$Action。这次临时管理连接完成后退出。"
    Invoke-ProjectSsh $client $sshArgs
    if ($LASTEXITCODE -ne 0) { throw "远程服务操作失败，退出码$LASTEXITCODE；未重试或扩大权限。" }

    Write-Host "完成：$Action；本次临时SSH管理连接已结束，另行建立的HTTP隧道不受影响。"
} finally {
    [Console]::OutputEncoding = $previousEncoding
    Close-ProjectSshClient $client
}
