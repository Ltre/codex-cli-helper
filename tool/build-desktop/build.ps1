[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$workspace = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$source = Join-Path $workspace 'apps/desktop'
$output = Join-Path $workspace 'dist/desktop'
$program = Join-Path $output 'CodexDesktop.exe'
$temporary = Join-Path $output ('.CodexDesktop-' + [Guid]::NewGuid().ToString('N') + '.exe')
$go = (Get-Command go -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
[void][IO.Directory]::CreateDirectory($output)

Push-Location -LiteralPath $source
try {
    $targetOS = & $go env GOOS
    if ($LASTEXITCODE -ne 0 -or $targetOS -ne 'windows') { throw '桌面客户端的构建目标须为 Windows。' }
    & $go build -trimpath -ldflags '-H=windowsgui' -o $temporary .
    if ($LASTEXITCODE -ne 0) { throw "桌面构建失败，退出码 $LASTEXITCODE。" }
    if ([IO.File]::Exists($program)) {
        [IO.File]::Replace($temporary, $program, [NullString]::Value)
    } else {
        [IO.File]::Move($temporary, $program)
    }
    Write-Output $program
} finally {
    Pop-Location
    if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) }
}
