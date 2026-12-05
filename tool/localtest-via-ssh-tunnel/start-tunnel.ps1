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
# 先拒绝已占用端口，避免把用户已有连接误认为本次隧道就绪。
foreach ($port in @($FrontPort, $AdminPort)) {
    $listener = New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback, $port)
    try { $listener.Start() } catch { throw "本机端口${port}已被占用，未启动隧道；请更换本机端口。" }
    finally { $listener.Stop() }
}
$sshArgs = @('-N') + @($client.Arguments) + @(
    '-L', "127.0.0.1:${FrontPort}:127.0.0.1:3210",
    '-L', "127.0.0.1:${AdminPort}:127.0.0.1:3211",
    '--', $client.HostName
)
$previousEncoding = [Console]::OutputEncoding
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
Write-Host '请按SSH提示认证；配置中的password字段不用于认证或传入命令。'
Write-Host '正在等待SSH认证和本机端口转发就绪，成功后会显示访问地址。'
Write-Host '保持本窗口打开；Ctrl+C关闭隧道。不在后台运行，不写认证日志，不操作服务器服务。'
# 同进程短时监测线程仅报告状态；SSH仍同步占用前台，结束时立即停止监测。
$monitor = [PowerShell]::Create()
[void]$monitor.AddScript({
    param($front, $admin)
    function Listening($port) {
        $socket = New-Object Net.Sockets.TcpClient
        try { return $socket.ConnectAsync('127.0.0.1', $port).Wait(200) -and $socket.Connected }
        catch { return $false } finally { $socket.Dispose() }
    }
    while (-not ((Listening $front) -and (Listening $admin))) { Start-Sleep -Milliseconds 200 }
    [Console]::WriteLine('SSH隧道已建立，本机两个转发端口已就绪。')
    [Console]::WriteLine("前台：http://127.0.0.1:$front/")
    [Console]::WriteLine("后台：http://127.0.0.1:$admin/")
    $ok = $true
    foreach ($entry in @(@($front, 'client'), @($admin, 'admin'))) {
        try {
            $request = [Net.HttpWebRequest]::Create("http://127.0.0.1:$($entry[0])/api/bootstrap")
            $request.Proxy = $null; $request.Timeout = 5000; $request.AllowAutoRedirect = $false
            $response = $request.GetResponse()
            try {
                $reader = New-Object IO.StreamReader($response.GetResponseStream())
                try { $state = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
                if ($state.surface -ne $entry[1]) { $ok = $false }
            } finally { $response.Dispose() }
        } catch { $ok = $false }
    }
    if ($ok) { [Console]::WriteLine('前台和后台HTTP接口检查通过，可以打开以上地址。') }
    else { [Console]::WriteLine('隧道已建立，但前台或后台HTTP检查未通过；请另用服务管理脚本查询status。') }
}).AddArgument($FrontPort).AddArgument($AdminPort)
$monitorTask = $monitor.BeginInvoke()
try {
    & $client.Executable @sshArgs
    if ($LASTEXITCODE -ne 0) { Write-Warning "SSH已退出，退出码$LASTEXITCODE；若未主动关闭，请检查终端错误、端口占用或认证。" }
} finally { $monitor.Stop(); $monitor.Dispose(); [Console]::OutputEncoding = $previousEncoding }
