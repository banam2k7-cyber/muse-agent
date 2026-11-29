$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'dev-paths.ps1')
$vsix = $taskVsix
if (-not (Test-Path -LiteralPath $vsix)) { throw 'Chưa có VSIX; chạy scripts\setup.ps1 trước.' }
$dataDir = if ($env:MUSE_AGENT_DATA_DIR) { $env:MUSE_AGENT_DATA_DIR } else { Join-Path $env:LOCALAPPDATA 'MuseAgent' }
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
@{ sourceRoot = $taskSourceRoot; python = $taskPython; devHome = $taskDevHome } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $dataDir 'backend-launch.json') -Encoding UTF8
code.cmd --install-extension $vsix --force
if ($LASTEXITCODE -ne 0) { throw 'Cài extension thất bại.' }
Write-Host 'Mở một thư mục dự án trong VS Code, Ctrl+Shift+P -> Muse Agent: Mở chat.'
