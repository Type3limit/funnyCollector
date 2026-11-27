# Registers the Windows scheduled task "FunnyCollectorPeer": media peer daemon, always on.
# Same pattern as install-task.ps1 (proven to register without elevation): re-trigger every 5 min,
# IgnoreNew means a running daemon is left alone; a dead one restarts within 5 minutes.
# Usage: pwsh -File scripts/install-peer-task.ps1 [-NodePath path]
param(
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
  -Argument "--headless `"$node`" `"$repo\src\media-peer\index.js`"" -WorkingDirectory $repo
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName 'FunnyCollectorPeer' -Action $action -Trigger $trigger -Settings $settings `
  -Description 'funnyCollector media peer: serves big media files over WebRTC P2P (always-on)' -Force | Out-Null
Write-Output "Registered task FunnyCollectorPeer (node=$node). Run now: Start-ScheduledTask FunnyCollectorPeer"
