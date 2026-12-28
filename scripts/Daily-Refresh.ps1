param(
    [string]$StateDir = (Join-Path $env:USERPROFILE '.workbuddy-connect'),
    [ValidateSet('auto', 'cn', 'global', 'both')][string]$Region = 'both',
    [switch]$SkipCheckin,
    [string]$NodePath
)
$ErrorActionPreference = 'Continue'
# Node prints UTF-8 JSON; Windows PowerShell 5.1 defaults to GBK on this locale
# and would corrupt non-ASCII nicknames (breaking JSON quoting). Force UTF-8.
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$OutputEncoding = [Text.Encoding]::UTF8
$sourceRoot = Split-Path -Parent $PSScriptRoot
$resolvedState = [IO.Path]::GetFullPath($StateDir)
New-Item -ItemType Directory -Force -Path $resolvedState | Out-Null
$logFile = Join-Path $resolvedState 'daily-refresh.log'
$lockPath = Join-Path $resolvedState 'daily-refresh.lock'

. (Join-Path $PSScriptRoot 'Resolve-NodePath.ps1')
try { $resolvedNode = Resolve-BridgeNodePath -Explicit $NodePath }
catch { $resolvedNode = $null }

function Write-RefreshLog([string]$Line) {
    $stamp = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')
    # Append ASCII so the log stays plain UTF-8 without mixed BOMs from PS 5.1.
    Add-Content -LiteralPath $logFile -Value "[$stamp] $Line" -Encoding ASCII
}

# Guard against overlapping runs (e.g. a catch-up run while a manual run is active).
$lockStream = $null
try { $lockStream = [IO.File]::Open($lockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None) }
catch { Write-RefreshLog 'skipped: another daily refresh is running'; exit 0 }

try {
    Write-RefreshLog 'start'
    if ($null -eq $resolvedNode) {
        Write-RefreshLog 'error: Node.js 22.18+ not found'
        exit 2
    }

    # 1. Ensure the bridge is running. If not, run the bridge task or start it directly
    #    (without modifying its persistent task registration) and wait for health.
    $healthy = $false
    $stateFile = Join-Path $resolvedState 'bridge.json'
    $token = ''
    $port = 10108
    if (Test-Path -LiteralPath $stateFile) {
        try {
            $stateObj = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
            $token = [string]$stateObj.token
            $port = [int]$stateObj.port
        } catch { }
    }
    if ($token.Length -ge 24) {
        try {
            $health = Invoke-RestMethod -Uri "http://127.0.0.1:$port/healthz" -Headers @{ Authorization = "Bearer $token" } -TimeoutSec 5
            if ($health.service -eq 'workbuddy-connect') { $healthy = $true }
        } catch { }

        if (!$healthy) {
            Write-RefreshLog 'bridge not responding; starting bridge task'
            $taskMetaPath = Join-Path $resolvedState 'bridge-task.json'
            $started = $false
            if (Test-Path -LiteralPath $taskMetaPath) {
                try {
                    $meta = Get-Content -LiteralPath $taskMetaPath -Raw | ConvertFrom-Json
                    if ($meta.taskName) {
                        Start-ScheduledTask -TaskName $meta.taskName -ErrorAction Stop
                        $started = $true
                    }
                } catch { }
            }
            if (!$started) {
                & (Join-Path $PSScriptRoot 'Start-Bridge.ps1') -StateDir $resolvedState -Port $port 2>&1 | ForEach-Object { Write-RefreshLog ("start-bridge: " + $_) }
            }
            for ($i = 0; $i -lt 30; $i++) {
                Start-Sleep -Seconds 1
                try {
                    $health = Invoke-RestMethod -Uri "http://127.0.0.1:$port/healthz" -Headers @{ Authorization = "Bearer $token" } -TimeoutSec 3
                    if ($health.service -eq 'workbuddy-connect') { $healthy = $true; break }
                } catch { }
            }
        }
    }
    if (!$healthy) {
        Write-RefreshLog 'error: bridge is not healthy; refresh aborted'
        exit 3
    }

    # 2. Refresh model catalog + display-label aliases. Each region is refreshed
    #    independently so one region's outage never blocks the other. A failed
    #    region leaves its existing ZCode entries untouched (install validates
    #    the full catalog fetch before writing).
    $cliPath = Join-Path $sourceRoot 'src\cli.ts'
    $targets = if ($Region -eq 'both') { @('cn', 'global') } else { @($Region) }
    $failures = 0
    foreach ($r in $targets) {
        $output = & $resolvedNode $cliPath install --state-dir $resolvedState --region $r 2>&1
        if ($LASTEXITCODE -eq 0) {
            $modelsText = ($output | Where-Object { $_ -match '"models":' } | Select-Object -First 1)
            Write-RefreshLog "install ${r}: ok ($($modelsText.ToString().Trim()))"
        } else {
            $failures++
            $summary = ($output -join ' ' -replace '\s+', ' ')
            if ($summary.Length -gt 240) { $summary = $summary.Substring(0, 240) }
            Write-RefreshLog "install ${r}: failed ($summary)"
        }
    }

    # 3. Optional check-in pass: respects `checkin on` (or WORKBUDDY_AUTO_CHECKIN=1).
    if (!$SkipCheckin) {
        $checkinCfg = Join-Path $resolvedState 'checkin.json'
        $checkinOn = $false
        if (Test-Path -LiteralPath $checkinCfg) {
            try { $checkinOn = [bool](Get-Content -LiteralPath $checkinCfg -Raw | ConvertFrom-Json).enabled } catch { }
        }
        if ($checkinOn -or $env:WORKBUDDY_AUTO_CHECKIN -eq '1') {
            $ciLines = @(& $resolvedNode $cliPath checkin claim --state-dir $resolvedState 2>$null)
            $ciCode = $LASTEXITCODE
            $ciRaw = (($ciLines | ForEach-Object { [string]$_ }) -join [Environment]::NewLine).Trim()
            $startBrace = $ciRaw.IndexOf('{')
            $endBrace = $ciRaw.LastIndexOf('}')
            if ($ciCode -eq 0 -and $startBrace -ge 0 -and $endBrace -gt $startBrace) {
                $ciJson = $ciRaw.Substring($startBrace, $endBrace - $startBrace + 1) | ConvertFrom-Json
                $list = @($ciJson.accounts)
                $claimed = @($list | Where-Object { $_.status -eq 'claimed' }).Count
                $already = @($list | Where-Object { $_.status -eq 'already' }).Count
                $errors = @($list | Where-Object { $_.status -eq 'error' -or $_.status -eq 'expired' }).Count
                Write-RefreshLog "checkin: claimed=$claimed already=$already skippedOrError=$errors"
            } else {
                Write-RefreshLog "checkin: command failed (exit=$ciCode)"
            }
        } else {
            Write-RefreshLog 'checkin: auto-checkin disabled, skipped'
        }
    }

    # 4. Read-only upstream code watch: report mirroring candidates, never merge
    #    or deploy third-party code automatically. Failures are non-fatal.
    $watchScript = Join-Path $PSScriptRoot 'Watch-Upstream.ps1'
    if (Test-Path -LiteralPath $watchScript -PathType Leaf) {
        & $watchScript -StateDir $resolvedState 2>$null | Out-Null
        try {
            $watch = Get-Content -LiteralPath (Join-Path $resolvedState 'upstream-watch.json') -Raw | ConvertFrom-Json
            Write-RefreshLog "upstream-watch: status=$($watch.status) newCommits=$($watch.newCommits) watchedFilesChanged=$(@($watch.changedWatchedFiles).Count)"
            if ($watch.status -eq 'ok' -and @($watch.changedWatchedFiles).Count -gt 0) {
                Write-RefreshLog "upstream-watch: review $(Join-Path $resolvedState 'upstream-watch.json')"
            }
        } catch { Write-RefreshLog 'upstream-watch: report unreadable' }
    }

    Write-RefreshLog ("done failures=" + $failures)
    exit ([int]([Math]::Min($failures, 1)))
} finally {
    if ($null -ne $lockStream) { $lockStream.Close() }
}
