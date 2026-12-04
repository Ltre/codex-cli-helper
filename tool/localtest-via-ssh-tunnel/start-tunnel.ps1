param(
    [ValidateRange(1, 65535)][int]$FrontPort = 13577,
    [ValidateRange(1, 65535)][int]$AdminPort = 24688,
    [string]$ConnectionFile = ''
)

$ErrorActionPreference = 'Stop'
if ($args.Count -gt 0) { throw '不接受额外参数。' }
if ($FrontPort -eq $AdminPort) { throw '前台和后台的本机端口不能相同。' }
$workspaceRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
. (Join-Path $workspaceRoot 'tool/ssh-connection.ps1')
$client = Get-ProjectSshClient -WorkspaceRoot $workspaceRoot -ConnectionFile $ConnectionFile
$sshArgs = @('-N') + @($client.Arguments) + @(
    '-L', "127.0.0.1:${FrontPort}:127.0.0.1:3210",
    '-L', "127.0.0.1:${AdminPort}:127.0.0.1:3211",
    '--', $client.HostName
)
Write-Host '请按SSH提示认证；配置中的password字段不用于认证或传入命令。'
Write-Host "SSH连接成功后，前台：http://127.0.0.1:$FrontPort/"
Write-Host "SSH连接成功后，后台：http://127.0.0.1:$AdminPort/"
Write-Host '保持本窗口打开；Ctrl+C关闭隧道。不在后台运行，不写认证日志，不操作服务器服务。'
& $client.Executable @sshArgs
if ($LASTEXITCODE -ne 0) { Write-Warning "SSH已退出，退出码$LASTEXITCODE；若未主动关闭，请检查终端错误、端口占用或认证。" }
