[CmdletBinding(DefaultParameterSetName='Profile')]
param(
    [Parameter(ParameterSetName='Lines', Mandatory)][object[]]$EndpointLines,
    [Parameter(ParameterSetName='Lines', Mandatory)][ValidatePattern('^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$')][string]$ReleaseProfile,
    [Parameter(ParameterSetName='Profile')][string]$ConfigFile,
    [Parameter(ParameterSetName='Profile')][string]$Profile,
    [string]$OutputDirectory
)

$ErrorActionPreference = 'Stop'
$workspace = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$source = Join-Path $workspace 'apps/desktop'
$fileName = 'CodexDesktop.exe'
$buildProfile = $ReleaseProfile
if ($PSCmdlet.ParameterSetName -eq 'Profile') {
    . (Join-Path $workspace 'tool/deploy-via-ssh/deploy-config.ps1')
    $deployment = Read-DeployProfile $ConfigFile $Profile
    $EndpointLines = $deployment.EndpointLines
    $buildProfile = $deployment.Name
    $fileName = 'CodexCH.exe'
    if (-not $OutputDirectory) { $OutputDirectory = Join-Path $workspace ('dist/desktop/' + $buildProfile) }
}
$stateDirectory = switch -CaseSensitive ($buildProfile) {
    'profile_SG_PROD' { 'data' }
    'profile_SG_TEST' { 'data-test' }
    default { if ($buildProfile) { 'data-' + $buildProfile } else { 'data' } }
}
$output = if ($OutputDirectory) { [IO.Path]::GetFullPath($OutputDirectory) } else { Join-Path $workspace 'dist/desktop' }
$program = Join-Path $output $fileName
$version = (Get-Content -LiteralPath (Join-Path $workspace 'package.json') -Raw | ConvertFrom-Json).version
$fileDescription = 'CodexCH (' + $buildProfile + ')'
$temporary = Join-Path $output ('.CodexDesktop-' + [Guid]::NewGuid().ToString('N') + '.exe')
$endpointAsset = Join-Path $source 'endpoints.json'
$endpointData = Join-Path $output ('.endpoint-data-' + [Guid]::NewGuid().ToString('N') + '.json')
$overlayFile = Join-Path $output ('.endpoint-overlay-' + [Guid]::NewGuid().ToString('N') + '.json')
$utf8 = [Text.UTF8Encoding]::new($false, $true)
$go = (Get-Command go -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
[void][IO.Directory]::CreateDirectory($output)

function Read-EndpointLines([string]$content) {
    if (-not $content.TrimStart().StartsWith('[')) { throw '接口线路必须是 JSON 数组。' }
    try { $parsed = @(ConvertFrom-Json -InputObject $content -ErrorAction Stop) }
    catch { throw '接口线路 JSON 无法解析。' }
    $ids = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach ($line in $parsed) {
        if ($null -eq $line -or $line.id -isnot [string] -or -not $line.id.Trim() -or
            $line.name -isnot [string] -or -not $line.name.Trim() -or
            $line.api -isnot [string] -or -not $line.api.Trim() -or -not $ids.Add($line.id)) {
            throw '接口线路须包含唯一且非空的 id、name 和 api。'
        }
        $uri = $null
        if (-not [Uri]::TryCreate($line.api.Trim(), [UriKind]::Absolute, [ref]$uri) -or -not $uri.Host -or
            $uri.UserInfo -or $uri.AbsolutePath -ne '/' -or $uri.Query -or $uri.Fragment -or
            ($uri.Scheme -ne 'https' -and ($uri.Scheme -ne 'http' -or -not $uri.IsLoopback))) {
            throw '接口地址须为 HTTPS 或本机环回 HTTP 的前台根地址。'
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
    $lines = @(Read-EndpointLines (ConvertTo-Json -InputObject $EndpointLines -Compress -Depth 4))
    if ('main' -cnotin $lines.id) { throw '接口线路须包含 id 为 main 的默认线路。' }
    [IO.File]::WriteAllText($endpointData, (ConvertTo-Json -InputObject $lines -Compress -Depth 4), $utf8)
    $replacements = @{}
    $replacements[$endpointAsset] = $endpointData
    [IO.File]::WriteAllText($overlayFile, (ConvertTo-Json -InputObject @{ Replace = $replacements } -Compress), $utf8)
    & $go build -trimpath -overlay $overlayFile -ldflags "-H=windowsgui -X main.desktopStateDirectory=$stateDirectory" -o $temporary .
    if ($LASTEXITCODE -ne 0) { throw "桌面构建失败，退出码 $LASTEXITCODE。" }
    [CodexDesktopResources]::Install($temporary, [IO.File]::ReadAllBytes((Join-Path $source 'assets/icon-child-256.png')), $version, $fileDescription)
    $details = [Diagnostics.FileVersionInfo]::GetVersionInfo($temporary)
    if ($details.FileDescription -cne $fileDescription -or $details.FileVersion -cne $version) {
        throw 'Windows 文件属性中的 Profile 或版本校验未通过。'
    }
    if ([IO.File]::Exists($program)) {
        [IO.File]::Replace($temporary, $program, [NullString]::Value)
    } else {
        [IO.File]::Move($temporary, $program)
    }
    Write-Output $program
} finally {
    Pop-Location
    if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) }
    if ([IO.File]::Exists($endpointData)) { [IO.File]::Delete($endpointData) }
    if ([IO.File]::Exists($overlayFile)) { [IO.File]::Delete($overlayFile) }
}
