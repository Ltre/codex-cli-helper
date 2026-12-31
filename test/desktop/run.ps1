param([switch]$Native)
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$module = Join-Path $root 'apps/desktop'
$workspace = Join-Path $root '.local/desktop-tests'
[void][IO.Directory]::CreateDirectory($workspace)
$overlay = Join-Path $workspace ('overlay-' + [Guid]::NewGuid().ToString('N') + '.json')
$replacement = @{}
$replacement[(Join-Path $module 'transfer_behavior_test.go')] = (Join-Path $PSScriptRoot 'transfer_test.go')
$replacement[(Join-Path $module 'q261217_1_test.go')] = (Join-Path $PSScriptRoot 'q261217_1_test.go')
$replacement[(Join-Path $module 'window_controls_test.go')] = (Join-Path $PSScriptRoot 'window_controls_test.go')
$replacement[(Join-Path $module 'image_receiver_test.go')] = (Join-Path $PSScriptRoot 'image_receiver_test.go')
$replacement[(Join-Path $module 'artifact_sync_test.go')] = (Join-Path $PSScriptRoot 'artifact_sync_test.go')
if ($Native) {
    $replacement[(Join-Path $module 'transfer_windows_test.go')] = (Join-Path $PSScriptRoot 'transfer_windows_test.go')
    $replacement[(Join-Path $module 'update_windows_test.go')] = (Join-Path $PSScriptRoot 'update_windows_test.go')
    $replacement[(Join-Path $module 'packaged_update_windows_test.go')] = (Join-Path $PSScriptRoot 'packaged_update_windows_test.go')
}
$settings = @{ Replace = $replacement } | ConvertTo-Json -Compress
[IO.File]::WriteAllText($overlay, $settings, [Text.UTF8Encoding]::new($false))
try {
    Push-Location -LiteralPath $module
    try {
        & go test -overlay $overlay -v .
        if ($LASTEXITCODE -ne 0) { throw "Go 桌面测试失败，退出码 $LASTEXITCODE" }
    } finally { Pop-Location }
} finally { Remove-Item -LiteralPath $overlay }
