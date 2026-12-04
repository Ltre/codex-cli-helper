# Windows原生OpenSSH配置回归；不连接服务器，不读取真实SSH配置或凭据。
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
. (Join-Path $root 'tool/ssh-connection.ps1')
$fixture = Join-Path $root ('.local/ssh options test ' + [Guid]::NewGuid().ToString('N'))
$remote = Join-Path $fixture '.local/remote-test'
$config = Join-Path $fixture 'connection.json'
$known = Join-Path $remote 'known_hosts'
$utf8 = New-Object System.Text.UTF8Encoding($false)
try {
    [IO.Directory]::CreateDirectory($remote) | Out-Null
    [IO.File]::WriteAllText($config, '{"host":"example.invalid","username":"codex-web-deploy","port":2222}', $utf8)
    foreach ($state in @('missing', 'empty', 'comment_only')) {
        if ($state -eq 'empty') { [IO.File]::WriteAllText($known, '', $utf8) }
        if ($state -eq 'comment_only') { [IO.File]::WriteAllText($known, '# fixture only', $utf8) }
        $client = Get-ProjectSshClient -WorkspaceRoot $fixture -ConnectionFile $config
        $effective = @(& $client.Executable -G @($client.Arguments) -- $client.HostName 2>$null)
        if ($LASTEXITCODE -ne 0) { throw '原生SSH配置解析失败。' }
        $line = $effective | Where-Object { $_ -like 'userknownhostsfile *' }
        if ($line -notlike '*known_hosts*known_hosts*known_hosts2*') { throw '项目记录屏蔽了用户已有主机密钥记录。' }
        if (-not ($effective -contains 'stricthostkeychecking true')) { throw '严格主机密钥校验被关闭。' }
        if (-not ($effective -contains 'forkafterauthentication no')) { throw 'SSH不应转后台。' }
        if (-not ($effective -contains 'controlmaster false')) { throw 'SSH不应建立复用常驻连接。' }
        if (-not ($effective -contains 'controlpersist no')) { throw 'SSH不应保留复用连接。' }
        Write-Output "PASS: $state project known_hosts; native configuration; strict verification; foreground lifecycle"
    }
    foreach ($file in @('tool/ssh-connection.ps1', 'tool/localtest-via-ssh-tunnel/start-tunnel.ps1', 'tool/manage-service-via-ssh-tunnel/manage-server.ps1')) {
        $tokens = $null
        $errors = $null
        [Management.Automation.Language.Parser]::ParseFile((Join-Path $root $file), [ref]$tokens, [ref]$errors) | Out-Null
        if ($errors.Count -gt 0) { throw "PowerShell语法错误：$file" }
    }
    Write-Output 'PASS: three PowerShell files parse successfully'
} finally {
    # 仅删除本次创建的固定文件及空目录，不递归清理。
    foreach ($file in @($known, $config)) { if ([IO.File]::Exists($file)) { [IO.File]::Delete($file) } }
    foreach ($directory in @($remote, (Join-Path $fixture '.local'), $fixture)) {
        if ([IO.Directory]::Exists($directory)) { [IO.Directory]::Delete($directory, $false) }
    }
}
