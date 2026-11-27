# Registers the Windows scheduled task "FunnyCollector": runs the collector every N minutes, no console window.
# Usage: pwsh -File scripts/install-task.ps1 [-Minutes 15]      Remove: Unregister-ScheduledTask FunnyCollector
param([int]$Minutes = 15)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$node = (Get-Command node).Source
$action = New-ScheduledTaskAction -Execute "$env:WINDIR\System32\conhost.exe" `
  -Argument "--headless `"$node`" `"$repo\src\collector\run.js`"" -WorkingDirectory $repo
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes $Minutes)
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable `
  -ExecutionTimeLimit (New-TimeSpan -Hours 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName 'FunnyCollector' -Action $action -Trigger $trigger -Settings $settings `
  -Description 'funnyCollector: collect -> LLM judge -> push to nasbridge.online/fun' -Force | Out-Null
Write-Output "Registered task FunnyCollector (every $Minutes min). Run now: Start-ScheduledTask FunnyCollector"
