param(
    [string]$StateDir = (Join-Path $env:USERPROFILE '.workbuddy-connect'),
    [ValidateSet('auto', 'cn', 'global', 'both')][string]$Region = 'both',
    [ValidateRange(0, 23)][int]$Hour = 9,
    [ValidateRange(0, 59)][int]$Minute = 30,
    [string]$NodePath,
    [switch]$Uninstall
)
$ErrorActionPreference = 'Stop'
$sourceRoot = Split-Path -Parent $PSScriptRoot
$runScript = Join-Path $PSScriptRoot 'Daily-Refresh.ps1'
$resolvedState = [IO.Path]::GetFullPath($StateDir)
$taskMetadata = Join-Path $resolvedState 'daily-refresh-task.json'
New-Item -ItemType Directory -Force -Path $resolvedState | Out-Null

function Get-RefreshTaskName([string]$Path) {
    $bytes = [Text.Encoding]::UTF8.GetBytes($Path.ToLowerInvariant())
    $hash = [Security.Cryptography.SHA256]::Create().ComputeHash($bytes)
    $hex = -join ($hash[0..7] | ForEach-Object { $_.ToString('x2') })
    return "WorkBuddy Daily Refresh-$hex"
}

function Quote-TaskArgument([string]$Value) {
    return '"' + $Value.Replace('"', '\"') + '"'
}

$taskName = Get-RefreshTaskName $resolvedState
$powerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'

# We identify our own tasks by running powershell.exe on this installation's
# Daily-Refresh.ps1 with this exact state directory. Nothing else is touched.
function Test-OwnTask($task) {
    if ($null -eq $task) { return $false }
    $action = @($task.Actions)[0]
    if ($null -eq $action) { return $false }
    if ($action.Execute -ne $powerShell) { return $false }
    return $action.Arguments.Contains((Quote-TaskArgument $runScript)) -and $action.Arguments.Contains((Quote-TaskArgument $resolvedState))
}

$existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($null -ne $existing -and !(Test-OwnTask $existing)) {
    throw "Scheduled Task '$taskName' exists with an action this script did not create. It was not changed."
}

if ($Uninstall) {
    if ($null -ne $existing) {
        Disable-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue | Out-Null
        Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    }
    if (Test-Path -LiteralPath $taskMetadata) { Remove-Item -LiteralPath $taskMetadata -Force }
    Write-Output "Daily refresh Scheduled Task removed: $taskName"
    return
}

. (Join-Path $PSScriptRoot 'Resolve-NodePath.ps1')
$resolvedNode = Resolve-BridgeNodePath -Explicit $NodePath

$arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File ' + `
    (Quote-TaskArgument $runScript) + ' -StateDir ' + (Quote-TaskArgument $resolvedState) + `
    ' -Region ' + $Region + ' -NodePath ' + (Quote-TaskArgument $resolvedNode)
$identity = if ($env:USERDOMAIN) { "$env:USERDOMAIN\$env:USERNAME" } else { $env:USERNAME }

$action = New-ScheduledTaskAction -Execute $powerShell -Argument $arguments -WorkingDirectory $sourceRoot
$principal = New-ScheduledTaskPrincipal -UserId $identity -LogonType Interactive -RunLevel Limited
# StartWhenAvailable catches up a run missed while the machine was asleep/off.
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 15) -MultipleInstances IgnoreNew -RestartCount 1 -RestartInterval (New-TimeSpan -Minutes 10)
$trigger = New-ScheduledTaskTrigger -Daily -At ([DateTime]::Today.AddHours($Hour).AddMinutes($Minute))

$definition = New-ScheduledTask -Action $action -Principal $principal -Settings $settings -Trigger $trigger
Register-ScheduledTask -TaskName $taskName -InputObject $definition -Force | Out-Null

$metadata = [ordered]@{
    version = 1; taskName = $taskName; stateDir = $resolvedState
    hour = $Hour; minute = $Minute; region = $Region
    updatedAt = [DateTime]::UtcNow.ToString('O')
}
$metadata | ConvertTo-Json | Set-Content -LiteralPath $taskMetadata -Encoding UTF8
Write-Output "Daily refresh Scheduled Task registered: $taskName (every day at $Hour`:$('{0:D2}' -f $Minute), region=$Region)"
