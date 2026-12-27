[CmdletBinding(DefaultParameterSetName='Profile')]
param(
    [Parameter(ParameterSetName='Lines', Mandatory)][object[]]$EndpointLines,
    [Parameter(ParameterSetName='Lines', Mandatory)][ValidatePattern('^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$')][string]$ReleaseProfile,
    [Parameter(ParameterSetName='Lines')][string]$SigningDirectory,
    [Parameter(ParameterSetName='Profile')][Parameter(ParameterSetName='All')][string]$ConfigFile,
    [Parameter(ParameterSetName='All', Mandatory)][switch]$All,
    [Parameter(ParameterSetName='Profile')][string]$Profile,
    [string]$OutputDirectory
)

$ErrorActionPreference = 'Stop'
$workspace = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
. (Join-Path $PSScriptRoot 'desktop-release.ps1')
if ($All) {
    . (Join-Path $workspace 'tool/deploy-via-ssh/deploy-config.ps1')
    $config = Read-DeployProfiles $ConfigFile
    foreach ($name in $config.Names) {
        $parameters = @{ ConfigFile = $config.ConfigPath; Profile = $name }
        if ($OutputDirectory) { $parameters.OutputDirectory = Join-Path $OutputDirectory $name }
        & $PSCommandPath @parameters
    }
    return
}
$source = Join-Path $workspace 'apps/desktop'
$fileName = 'CodexCH.exe'
$buildProfile = $ReleaseProfile
if ($PSCmdlet.ParameterSetName -eq 'Profile') {
    . (Join-Path $workspace 'tool/deploy-via-ssh/deploy-config.ps1')
    $deployment = Read-DeployProfile $ConfigFile $Profile
    $EndpointLines = $deployment.EndpointLines
    $buildProfile = $deployment.Name
    $SigningDirectory = $deployment.KeyBase
}
if (-not $SigningDirectory) { $SigningDirectory = Join-Path $workspace '.local/deploy-setup' }
$stateDirectory = 'codexch_' + $buildProfile
$output = if ($OutputDirectory) { [IO.Path]::GetFullPath($OutputDirectory) } else { Join-Path $workspace ('dist/desktop/' + $buildProfile) }
$program = Join-Path $output $fileName
$build = [DateTimeOffset]::UtcNow.ToOffset([TimeSpan]::FromHours(8)).ToString('yyyyMMdd.HHmmss.fff', [Globalization.CultureInfo]::InvariantCulture)
$version = (Get-Content -LiteralPath (Join-Path $workspace 'package.json') -Raw | ConvertFrom-Json).version + '+' + $build
$fileDescription = 'CodexCH (' + $buildProfile + ')'
$temporary = Join-Path $output ('.CodexCH-' + [Guid]::NewGuid().ToString('N') + '.exe')
$manifest = Join-Path $output 'desktop-update.json'
$temporaryManifest = $temporary + '.json'
$signingKey = $null
$endpointAsset = Join-Path $source 'endpoints.json'
$endpointData = Join-Path $output ('.endpoint-data-' + [Guid]::NewGuid().ToString('N') + '.json')
$overlayFile = Join-Path $output ('.endpoint-overlay-' + [Guid]::NewGuid().ToString('N') + '.json')
$utf8 = [Text.UTF8Encoding]::new($false, $true)
$go = (Get-Command go -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
[void][IO.Directory]::CreateDirectory($output)

function Read-EndpointLines([object[]]$lines) {
    $index = 0
    foreach ($line in $lines) {
        $index++
        if ($null -eq $line -or $line.id -isnot [string] -or -not $line.id.Trim() -or
            $line.name -isnot [string] -or -not $line.name.Trim() -or
            $line.api -isnot [string] -or -not $line.api.Trim()) {
            throw "第 $index 条接口线路须填写非空的 id、name 和 api。"
        }
        $uri = $null
        if (-not [Uri]::TryCreate($line.api.Trim(), [UriKind]::Absolute, [ref]$uri) -or -not $uri.Host -or
            $uri.UserInfo -or $uri.AbsolutePath -ne '/' -or $uri.Query -or $uri.Fragment -or
            ($uri.Scheme -ne 'https' -and ($uri.Scheme -ne 'http' -or -not $uri.IsLoopback))) {
            throw "第 $index 条接口地址须为 HTTPS 或本机环回 HTTP 的前台根地址。"
        }
        [ordered]@{ id = $line.id; name = $line.name; api = $line.api.Trim() }
    }
}

if (-not ('CodexDesktopResources' -as [type])) {
    Add-Type -Path (Join-Path $PSScriptRoot 'WindowsExecutableResources.cs')
}

Push-Location -LiteralPath $source
try {
    $targetOS = & $go env GOOS
    if ($LASTEXITCODE -ne 0 -or $targetOS -ne 'windows') { throw '桌面客户端的构建目标须为 Windows。' }
    $lines = @(Read-EndpointLines $EndpointLines)
    if ('main' -cnotin $lines.id) { throw '接口线路须包含 id 为 main 的默认线路。' }
    [IO.File]::WriteAllText($endpointData, (ConvertTo-Json -InputObject $lines -Compress -Depth 4), $utf8)
    $replacements = @{}
    $replacements[$endpointAsset] = $endpointData
    [IO.File]::WriteAllText($overlayFile, (ConvertTo-Json -InputObject @{ Replace = $replacements } -Compress), $utf8)
    $signingKey = Get-DesktopSigningKey $SigningDirectory $buildProfile
    $publicKey = [Convert]::ToBase64String($signingKey.ExportParameters($false).Modulus)
    $flags = "-H=windowsgui -X main.desktopStateDirectory=$stateDirectory -X main.desktopBuild=$build -X main.desktopUpdateKey=$publicKey"
    & $go build -trimpath -overlay $overlayFile -ldflags $flags -o $temporary .
    if ($LASTEXITCODE -ne 0) { throw "桌面构建失败，退出码 $LASTEXITCODE。" }
    [CodexDesktopResources]::Install($temporary, [IO.File]::ReadAllBytes((Join-Path $source 'assets/icon-child-256.png')), $version, $fileDescription)
    $details = [Diagnostics.FileVersionInfo]::GetVersionInfo($temporary)
    if ($details.FileDescription -cne $fileDescription -or $details.FileVersion -cne $version) {
        throw 'Windows 文件属性中的 Profile 或版本校验未通过。'
    }
    Write-DesktopManifest $temporary $temporaryManifest $buildProfile $build $signingKey
    Install-DesktopBuildFile $temporary $program
    Install-DesktopBuildFile $temporaryManifest $manifest
    Write-Host "Windows 客户端 $buildProfile 编译版本号 $build"
    Write-Output $program
} finally {
    Pop-Location
    if ($signingKey) { $signingKey.Dispose() }
    if ([IO.File]::Exists($temporaryManifest)) { [IO.File]::Delete($temporaryManifest) }
    if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) }
    if ([IO.File]::Exists($endpointData)) { [IO.File]::Delete($endpointData) }
    if ([IO.File]::Exists($overlayFile)) { [IO.File]::Delete($overlayFile) }
}
