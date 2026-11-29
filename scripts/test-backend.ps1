param([Parameter(ValueFromRemainingArguments=$true)][string[]]$PytestArgs)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'dev-paths.ps1')
if (-not (Test-Path -LiteralPath $taskPython)) { throw 'Run scripts\setup.ps1 first.' }
Set-Location -LiteralPath $taskSourceRoot
& $taskPython -m pytest -o "cache_dir=$taskDevHome\cache\pytest" "--basetemp=$taskDevHome\test-tmp" @PytestArgs
exit $LASTEXITCODE
