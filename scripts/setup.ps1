$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'dev-paths.ps1')
Set-Location -LiteralPath $taskSourceRoot
if (-not (Test-Path -LiteralPath $taskPython)) {
    python -m venv (Join-Path $taskDevHome '.venv')
    if ($LASTEXITCODE -ne 0) { throw 'Không tạo được Python venv' }
}
& $taskPython -m pip install -r backend\requirements.lock.txt
if ($LASTEXITCODE -ne 0) { throw 'Cài dependency Python thất bại' }
& $taskPython -m playwright install chromium
if ($LASTEXITCODE -ne 0) { throw 'Cài Chromium thất bại' }
node (Join-Path $PSScriptRoot 'dev.cjs') setup
if ($LASTEXITCODE -ne 0) { throw 'Cài dependency extension thất bại' }
node (Join-Path $PSScriptRoot 'dev.cjs') package
if ($LASTEXITCODE -ne 0) { throw 'Đóng gói VSIX thất bại' }
Write-Host 'Đã chuẩn bị xong. Chạy scripts\start-backend.ps1 và scripts\install-extension.ps1.'
