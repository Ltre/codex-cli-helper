[CmdletBinding()]
param(
    [object[]]$EndpointLines,
    [string]$OutputDirectory
)

$ErrorActionPreference = 'Stop'
$workspace = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$source = Join-Path $workspace 'apps/desktop'
$output = if ($OutputDirectory) { [IO.Path]::GetFullPath($OutputDirectory) } else { Join-Path $workspace 'dist/desktop' }
$program = Join-Path $output 'CodexDesktop.exe'
$temporary = Join-Path $output ('.CodexDesktop-' + [Guid]::NewGuid().ToString('N') + '.exe')
$endpointFile = Join-Path $workspace '.local/CodexCH-API.json'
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

function Initialize-EndpointLines {
    if ([IO.File]::Exists($endpointFile)) {
        $content = [IO.File]::ReadAllText($endpointFile, $utf8)
        if ($content.Trim()) {
            try {
                $lines = @(Read-EndpointLines $content)
                if ($lines.Count -gt 0) { return $lines }
            } catch {
                $backup = $endpointFile + '.bak-' + [Guid]::NewGuid().ToString('N')
                [IO.File]::Copy($endpointFile, $backup, $false)
                Write-Warning ('接口线路配置无效，原文件已备份到 ' + $backup)
            }
        }
    }
    $sample = @'
[
  {"id":"localtest","name":"本地 SSH 隧道测试专用接口","api":"http://127.0.0.1:13577/"},
  {"id":"main","name":"主线路接口（示例）","api":"https://main.example.com/"},
  {"id":"second","name":"备用线路接口（示例）","api":"https://second.example.com/"}
]
'@
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($endpointFile))
    [IO.File]::WriteAllText($endpointFile, $sample, $utf8)
    return @(Read-EndpointLines $sample)
}

if (-not ('CodexDesktopIcon' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class CodexDesktopIcon {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr BeginUpdateResource(string file, bool removeExisting);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool UpdateResource(IntPtr handle, IntPtr type, IntPtr name, ushort language, byte[] data, uint length);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool EndUpdateResource(IntPtr handle, bool discard);

    public static void Install(string file, byte[] icon) {
        byte[] group = new byte[] { 0,0, 1,0, 1,0, 0,0,0,0, 1,0, 32,0, 0,0,0,0, 1,0 };
        Buffer.BlockCopy(BitConverter.GetBytes(icon.Length), 0, group, 14, 4);
        IntPtr update = BeginUpdateResource(file, false);
        if (update == IntPtr.Zero) throw new Win32Exception();
        bool ready = false;
        try {
            if (!UpdateResource(update, (IntPtr)3, (IntPtr)1, 0, icon, (uint)icon.Length) ||
                !UpdateResource(update, (IntPtr)14, (IntPtr)1, 0, group, (uint)group.Length))
                throw new Win32Exception();
            ready = true;
        } finally {
            if (!EndUpdateResource(update, !ready) && ready) throw new Win32Exception();
        }
    }
}
'@
}

Push-Location -LiteralPath $source
try {
    $targetOS = & $go env GOOS
    if ($LASTEXITCODE -ne 0 -or $targetOS -ne 'windows') { throw '桌面客户端的构建目标须为 Windows。' }
    if ($PSBoundParameters.ContainsKey('EndpointLines')) {
        $lines = @(Read-EndpointLines (ConvertTo-Json -InputObject $EndpointLines -Compress -Depth 4))
        if ('main' -cnotin $lines.id) { throw '接口线路须包含 id 为 main 的默认线路。' }
    } else {
        $lines = @(Initialize-EndpointLines)
    }
    [IO.File]::WriteAllText($endpointData, (ConvertTo-Json -InputObject $lines -Compress -Depth 4), $utf8)
    $replacements = @{}
    $replacements[$endpointAsset] = $endpointData
    [IO.File]::WriteAllText($overlayFile, (ConvertTo-Json -InputObject @{ Replace = $replacements } -Compress), $utf8)
    & $go build -trimpath -overlay $overlayFile -ldflags '-H=windowsgui' -o $temporary .
    if ($LASTEXITCODE -ne 0) { throw "桌面构建失败，退出码 $LASTEXITCODE。" }
    [CodexDesktopIcon]::Install($temporary, [IO.File]::ReadAllBytes((Join-Path $source 'assets/icon-child-256.png')))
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
