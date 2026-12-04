param(
    [ValidateSet('prepare','start','restart','stop','status','logs','启动','重启','停止')]
    [string]$Action = 'status',
    [string]$ConnectionFile = ''
)
$ErrorActionPreference = 'Stop'
if ($args.Count -gt 0) { throw '不接受额外参数。' }
switch ($Action) { '启动' { $Action = 'start' }; '重启' { $Action = 'restart' }; '停止' { $Action = 'stop' } }
$Action = $Action.ToLowerInvariant()
$workspaceRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
. (Join-Path $workspaceRoot 'tool/ssh-connection.ps1')
$client = Get-ProjectSshClient -WorkspaceRoot $workspaceRoot -ConnectionFile $ConnectionFile
# Action已经过白名单校验；只发固定入口，不接收任意服务名、路径或命令。
$remoteCommand = "printf '%s\n' '$Action' | sudo -n /opt/codex-web-provision/manage-services"
$sshArgs = @($client.Arguments) + @('--', $client.HostName, $remoteCommand)
Write-Host "执行固定项目服务操作：$Action。请按SSH提示认证；命令完成后连接自动关闭。"
& $client.Executable @sshArgs
if ($LASTEXITCODE -ne 0) { throw "远程服务操作失败，退出码$LASTEXITCODE；未重试或扩大权限。" }

Write-Host "完成：$Action；SSH连接已关闭。"
