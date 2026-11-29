$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'dev-paths.ps1')
$existing = Get-NetTCPConnection -LocalPort 8766 -State Listen -ErrorAction SilentlyContinue
if (-not $existing) {
    $python = $taskPython
    if (-not (Test-Path -LiteralPath $python)) { throw 'Chạy scripts\setup.ps1 trước.' }
    $logDir = $taskArtifacts
    New-Item -ItemType Directory -Force -Path $logDir | Out-Null
    $server = Start-Process -FilePath $python -ArgumentList @('-m', 'backend') -WorkingDirectory $taskSourceRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $logDir 'backend.stdout.log') -RedirectStandardError (Join-Path $logDir 'backend.stderr.log')
    $server.Id | Set-Content -LiteralPath (Join-Path $logDir 'backend.pid')
}
for ($attempt = 0; $attempt -lt 30; $attempt++) {
    try { $health = Invoke-RestMethod -Uri 'http://127.0.0.1:8766/health' -TimeoutSec 1; break } catch { Start-Sleep -Milliseconds 300 }
}
if ($health.app -ne 'muse-agent-trial') { throw "Backend không khởi động được. Kiểm tra $taskArtifacts\backend.stderr.log." }
if ($health.version -ne $taskVersion) { throw 'Backend cũ đang chạy. Dừng terminal backend cũ rồi mở lại bằng script này.' }
New-Item -ItemType Directory -Force -Path $taskDemo | Out-Null
code.cmd --new-window $taskDemo
