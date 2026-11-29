$ErrorActionPreference = 'Stop'
$taskTokenPath = Join-Path $env:LOCALAPPDATA 'MuseAgent\auth-token'
$taskToken = (Get-Content -LiteralPath $taskTokenPath -Raw).Trim()
Invoke-RestMethod -Uri 'http://127.0.0.1:8766/api/admin/shutdown' -Method Post -Headers @{Authorization="Bearer $taskToken"} | Out-Null
Write-Host 'Đã yêu cầu backend dừng an toàn. Nếu đang có tác vụ, backend sẽ từ chối.'
