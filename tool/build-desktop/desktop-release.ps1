# The publisher keeps a separate Windows user-protected key for each profile.
# Only the public modulus goes into the executable.
function Get-DesktopSigningKey([string]$Directory, [string]$ProfileName) {
    if ($PSVersionTable.PSEdition -eq 'Desktop') { Add-Type -AssemblyName System.Security }
    [void][IO.Directory]::CreateDirectory($Directory)
    $file = Join-Path $Directory ('desktop-update-' + $ProfileName + '.dpapi')
    $key = [Security.Cryptography.RSACryptoServiceProvider]::new(3072)
    $key.PersistKeyInCsp = $false
    $scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
    $blob = $null
    try {
        if ([IO.File]::Exists($file)) {
            $blob = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($file), $null, $scope)
            $key.ImportCspBlob($blob)
        } else {
            $blob = $key.ExportCspBlob($true)
            $protected = [Security.Cryptography.ProtectedData]::Protect($blob, $null, $scope)
            $stream = [IO.File]::Open($file, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
            try { $stream.Write($protected, 0, $protected.Length) }
            finally { $stream.Dispose() }
        }
        return $key
    } catch {
        $key.Dispose()
        throw
    } finally {
        if ($blob) { [Array]::Clear($blob, 0, $blob.Length) }
    }
}

function Get-DesktopDigest([string]$File) {
    $stream = [IO.File]::OpenRead($File)
    $hash = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
    finally { $stream.Dispose(); $hash.Dispose() }
}

function Write-DesktopManifest([string]$File, [string]$Manifest, [string]$ProfileName, [string]$Build, $SigningKey) {
    $size = [IO.FileInfo]::new($File).Length
    $sha256 = Get-DesktopDigest $File
    $payload = [Text.Encoding]::UTF8.GetBytes(("$ProfileName", "$Build", "$size", "$sha256") -join "`n")
    $signature = $SigningKey.SignData($payload, [Security.Cryptography.HashAlgorithmName]::SHA256,
        [Security.Cryptography.RSASignaturePadding]::Pkcs1)
    $data = [ordered]@{ profile = $ProfileName; build = $Build; size = $size; sha256 = $sha256;
        signature = [Convert]::ToBase64String($signature) }
    [IO.File]::WriteAllText($Manifest, (ConvertTo-Json -Compress -InputObject $data), [Text.UTF8Encoding]::new($false))
}

function Install-DesktopBuildFile([string]$Source, [string]$Destination) {
    if ([IO.File]::Exists($Destination)) {
        [IO.File]::Replace($Source, $Destination, [NullString]::Value)
    } else {
        [IO.File]::Move($Source, $Destination)
    }
}
