# Registers the Windows scheduled task "FunnyCollector": runs the collector every N minutes, no console window.
# Usage: pwsh -File scripts/install-task.ps1 [-Minutes 5] [-NodePath path]
param(
  [int]$Minutes = 5,
  [string]$NodePath = ''
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
if ($NodePath -and (Test-Path $NodePath)) {
  $node = (Resolve-Path $NodePath).Path
} elseif (Test-Path (Join-Path $repo 'node.exe')) {
  $node = Join-Path $repo 'node.exe'
} else {
  $node = (Get-Command node -ErrorAction Stop).Source
}
$action = New-ScheduledTaskAction -Execute "$env:WINDIR\System32\conhost.exe" `
  -Argument "--headless `"$node`" `"$repo\src\collector\run.js`"" -WorkingDirectory $repo
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes $Minutes)
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable `
  -ExecutionTimeLimit (New-TimeSpan -Hours 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName 'FunnyCollector' -Action $action -Trigger $trigger -Settings $settings `
  -Description 'funnyCollector: collect -> LLM judge -> push to nasbridge.online/fun' -Force | Out-Null
Write-Output "Registered task FunnyCollector (every $Minutes min, node=$node). Run now: Start-ScheduledTask FunnyCollector"
