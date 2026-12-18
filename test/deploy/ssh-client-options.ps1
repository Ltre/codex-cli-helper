# Windows OpenSSH profile selection and safeguards, with no remote connection.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
. (Join-Path $root 'tool/ssh-connection.ps1')
$fixture = Join-Path $root ('.local/ssh profile fixture ' + [Guid]::NewGuid().ToString('N'))
$config = Join-Path $fixture 'profiles.json'
$known = Join-Path $fixture 'known_hosts'
$utf8 = [Text.UTF8Encoding]::new($false)
$client = $null
try {
    [void][IO.Directory]::CreateDirectory($fixture)
    [IO.File]::WriteAllText($config, '{"profile_SG_TEST":{"deploy_ssh":{"host":"test.example.invalid","username":"codex-web-deploy","port":2222,"authentication":"password","password":"fixture-only"},"api":[{"id":"main","name":"test","api":"https://test.example.invalid/"}]}}', $utf8)
    [IO.File]::WriteAllText($known, '# unrelated record', $utf8)
    try { Get-ProjectSshClient -ConfigFile $config -Profile profile_SG_TEST -KnownHostsFile $known; throw 'Unknown host was accepted.' }
    catch { if ($_.Exception.Message -eq 'Unknown host was accepted.') { throw } }
    [IO.File]::WriteAllText($known, '[test.example.invalid]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', $utf8)
    $client = Get-ProjectSshClient -ConfigFile $config -Profile profile_SG_TEST -KnownHostsFile $known
    $effective = @(& $client.Executable -G @($client.Arguments) -- $client.HostName 2>$null)
    if ($LASTEXITCODE -ne 0) { throw '原生 SSH 配置解析失败。' }
    if ($client.Profile -ne 'profile_SG_TEST' -or 'port 2222' -notin $effective -or
        'user codex-web-deploy' -notin $effective -or 'stricthostkeychecking true' -notin $effective -or
        'forkafterauthentication no' -notin $effective -or 'controlmaster false' -notin $effective -or
        'controlpersist no' -notin $effective -or ($client.Arguments -join ' ') -like '*fixture-only*' -or
        -not ($effective -like '*userknownhostsfile*ssh profile fixture*')) { throw 'SSH Profile 选项错误。' }
    foreach ($file in @('tool/ssh-connection.ps1', 'tool/localtest-via-ssh-tunnel/start-tunnel.ps1', 'tool/manage-service-via-ssh-tunnel/manage-server.ps1')) {
        $tokens = $null; $errors = $null
        [Management.Automation.Language.Parser]::ParseFile((Join-Path $root $file), [ref]$tokens, [ref]$errors) | Out-Null
        if ($errors.Count -gt 0) { throw "PowerShell 语法错误：$file" }
    }
    Write-Output 'PASS: profile selection, missing trust rejection, foreground SSH, no password arguments, and PowerShell syntax'
} finally {
    if ($client) { Close-ProjectSshClient $client }
    foreach ($file in @($known, $config)) { if ([IO.File]::Exists($file)) { [IO.File]::Delete($file) } }
    if ([IO.Directory]::Exists($fixture)) { [IO.Directory]::Delete($fixture) }
}
