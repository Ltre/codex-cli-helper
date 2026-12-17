$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
. (Join-Path $root 'tool/deploy-via-ssh/deploy-config.ps1')
$directory = Join-Path ([IO.Path]::GetTempPath()) ('codexch profiles ' + [Guid]::NewGuid().ToString('N'))
$config = Join-Path $directory 'servers.json'
$key = Join-Path $directory 'tokyo key'
$known = Join-Path $directory 'known_hosts'
$sshConfig = Join-Path $directory 'ssh config'
[void][IO.Directory]::CreateDirectory($directory)
try {
    $example = Get-Content (Join-Path $root 'tool/deploy-via-ssh/deploy-profiles.example.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $example.profile_TOKYO.deploy_ssh.host = '[2001:db8::42]'
    $example.profile_TOKYO.deploy_ssh.port = 2202
    $example.profile_TOKYO.deploy_ssh.privateKeyPath = 'tokyo key'
    $example | ConvertTo-Json -Depth 6 | Set-Content $config -Encoding UTF8
    Set-Content $key 'fixture'
    Set-Content $known '# SSH configuration fixture'

    $tokyo = Read-DeployProfile $config profile_TOKYO
    $connection = Resolve-DeployConnection $tokyo
    if ($connection.HostName -ne '2001:db8::42' -or $connection.Port -ne 2202 -or $connection.KeyPath -ne $key -or
        $tokyo.EndpointLines[0].api -ne 'https://tokyo.example.com/') { throw 'Selected profile ignored.' }
    Write-DeployHostConfig $sshConfig @($known)
    $arguments = Get-DeployOpenSshArguments $connection $sshConfig
    $effective = @(& ssh.exe -G @arguments -- $connection.HostName 2>$null)
    if ($LASTEXITCODE -ne 0 -or 'user codex-web-deploy' -notin $effective -or 'port 2202' -notin $effective -or
        'stricthostkeychecking true' -notin $effective -or -not ($effective -like '*userknownhostsfile*codexch profiles*')) {
        throw 'Native SSH did not receive the profile options or the trusted file.'
    }
    $scpArguments = Get-DeployOpenSshArguments $connection $sshConfig -Scp
    if ('-P' -notin $scpArguments -or '-T' -in $scpArguments) { throw 'Incorrect SCP options.' }
    $sg = Read-DeployProfile $config profile_SG
    if ((Resolve-DeployConnection $sg).KeyPath -or $sg.EndpointLines.Count -ne 3) { throw 'Incorrect password profile.' }
    $sg.Ssh.username = 'root'
    try { Resolve-DeployConnection $sg; throw 'Unexpected username accepted.' }
    catch { if ($_.Exception.Message -eq 'Unexpected username accepted.') { throw } }

    $script:answers = [Collections.Queue]::new(@('manual.example.com', '', 'password', 'https://manual.example.com/', 'backup', 'Backup line', 'https://backup.example.com/', ''))
    function Read-Host($Prompt) { $script:answers.Dequeue() }
    $manual = Read-ManualDeployment
    if ((Resolve-DeployConnection $manual).Port -ne 22 -or $manual.EndpointLines[1].id -ne 'backup') {
        throw 'Interactive setup did not retain the entered routes.'
    }
    Write-Output 'PASS: interactive and selected profile settings; password and key; native SSH/SCP options'
} finally {
    foreach ($file in @($config, $key, $known, $sshConfig)) { if ([IO.File]::Exists($file)) { [IO.File]::Delete($file) } }
    [IO.Directory]::Delete($directory)
}
