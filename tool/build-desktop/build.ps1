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
    & $go build -trimpath -ldflags '-H=windowsgui' -o $temporary .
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
}
