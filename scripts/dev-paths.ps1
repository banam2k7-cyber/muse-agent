$taskSourceRoot = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$taskDevHome = if ($env:MUSE_AGENT_DEV_HOME) { [IO.Path]::GetFullPath($env:MUSE_AGENT_DEV_HOME) } else { Join-Path (Split-Path -Parent $taskSourceRoot) ((Split-Path -Leaf $taskSourceRoot) + '-runtime') }
$taskSourcePrefix = $taskSourceRoot.TrimEnd('\') + '\'
if ($taskDevHome -eq $taskSourceRoot -or $taskDevHome.StartsWith($taskSourcePrefix, [StringComparison]::OrdinalIgnoreCase)) { throw 'Development home must be outside source workspace.' }
$taskPython = Join-Path $taskDevHome '.venv\Scripts\python.exe'
$taskArtifacts = Join-Path $taskDevHome 'artifacts'
$taskDemo = Join-Path $taskDevHome 'demo-workspace'
$env:MUSE_AGENT_DEV_HOME = $taskDevHome
$env:PYTHONPYCACHEPREFIX = Join-Path $taskDevHome 'cache\pycache'
$taskPkg = Get-Content -LiteralPath (Join-Path $taskSourceRoot 'extension\package.json') -Raw | ConvertFrom-Json
$taskVersion = [string]$taskPkg.version
$taskVsix = Join-Path $taskArtifacts "$($taskPkg.name)-$taskVersion.vsix"
