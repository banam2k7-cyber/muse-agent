$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'dev-paths.ps1')
Set-Location -LiteralPath $taskSourceRoot
if (-not (Test-Path -LiteralPath $taskPython)) { throw 'Chạy scripts\setup.ps1 trước.' }
$existing = Get-NetTCPConnection -LocalPort 8766 -State Listen -ErrorAction SilentlyContinue
if ($existing) {
    try { $health = Invoke-RestMethod -Uri 'http://127.0.0.1:8766/health' -TimeoutSec 3 } catch { throw 'Port 8766 đang được ứng dụng khác dùng.' }
    if ($health.app -eq 'muse-agent-trial' -and $health.version -eq $taskVersion) { Write-Host "Muse Agent backend $taskVersion đã chạy tại http://127.0.0.1:8766"; exit 0 }
    if ($health.app -eq 'muse-agent-trial') { throw 'Backend cũ đang chạy. Dừng terminal backend cũ rồi chạy lại script này.' }
    throw 'Port 8766 đang được ứng dụng khác dùng.'
}
Write-Host 'Muse Agent backend: http://127.0.0.1:8766 (Ctrl+C để dừng)'
& $taskPython -m backend
exit $LASTEXITCODE
