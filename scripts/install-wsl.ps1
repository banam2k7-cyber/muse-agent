param(
    [string]$Distro = 'Ubuntu'
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'dev-paths.ps1')

$vsix = $taskVsix
if (-not (Test-Path -LiteralPath $vsix)) {
    node (Join-Path $PSScriptRoot 'dev.cjs') package
    if ($LASTEXITCODE -ne 0) { throw 'Đóng gói VSIX thất bại.' }
}

$winSource = $taskSourceRoot.Replace('\', '/')
$wslSource = (wsl -d $Distro -- wslpath -a $winSource)
if ($LASTEXITCODE -ne 0 -or -not $wslSource) { throw "Không chuyển đổi được đường dẫn sang WSL ($Distro)." }
$wslSource = ($wslSource | Out-String).Trim()

Write-Host "Cài môi trường backend Muse Agent trong WSL ($Distro)..."
wsl -d $Distro -- bash -c "tr -d '\r' < '$wslSource/scripts/setup-wsl.sh' | bash -s -- '$wslSource'"
if ($LASTEXITCODE -ne 0) { throw 'Cài đặt backend trong WSL thất bại.' }

$winVsix = $vsix.Replace('\', '/')
$wslVsix = ((wsl -d $Distro -- wslpath -a $winVsix) | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or -not $wslVsix) { throw "Không chuyển đổi được đường dẫn VSIX sang WSL ($Distro)." }

Write-Host "Cài extension vào VS Code Remote - WSL ($Distro)..."
$serverBin = ((wsl -d $Distro -- bash -c 'find "$HOME/.vscode-server" -maxdepth 6 -name code-server 2>/dev/null | head -n 1') | Out-String).Trim()
if (-not $serverBin) { throw "Không tìm thấy VS Code Server trong WSL ($Distro). Hãy mở VS Code kết nối WSL trước." }
wsl -d $Distro -- $serverBin --install-extension $wslVsix --force
if ($LASTEXITCODE -ne 0) { throw "Cài extension vào VS Code WSL ($Distro) thất bại." }

Write-Host "Hoàn tất! Mở VS Code kết nối WSL ($Distro), chạy Developer: Reload Window rồi mở Sidebar Muse Agent."
