param(
    [string]$StateDir = (Join-Path $env:USERPROFILE '.workbuddy-connect'),
    # Read-only local git clone of the upstream dsh plugin; never checked out,
    # merged, built, or executed here. When empty, auto-detects common locations
    # or uses $env:WORKBUDDY_UPSTREAM_CLONE.
    [string]$UpstreamClone = '',
    # Files whose changes we actually mirror into this ZCode bridge.
    [string[]]$WatchedPaths = @(
        'src/upstream.ts', 'src/auth.ts', 'src/probe.ts', 'src/cn-gateway.ts',
        'src/cn-gateway-probe.ts', 'src/cascade-guard.ts', 'src/cascade-policy.ts',
        'src/dsh-vault.ts', 'src/checkin.ts', 'src/server.ts', 'src/pool.ts',
        'src/pool-store.ts', 'src/account-pool.ts', 'src/account-pool-run.ts',
        'src/auto-checkin.ts'
    ),
    # Advance the audited baseline (call only after manually reviewing/porting).
    [switch]$Acknowledge,
    [switch]$NoFetch
)
$ErrorActionPreference = 'Continue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$OutputEncoding = [Text.Encoding]::UTF8
$resolvedState = [IO.Path]::GetFullPath($StateDir)
$reportPath = Join-Path $resolvedState 'upstream-watch.json'
$baselinePath = Join-Path $resolvedState 'upstream-watch-baseline.json'
New-Item -ItemType Directory -Force -Path $resolvedState | Out-Null

function Write-WatchResult([object]$Result) {
    Set-Content -LiteralPath $reportPath -Value ($Result | ConvertTo-Json -Depth 6) -Encoding UTF8
}

function New-Result([string]$Status) {
    return [ordered]@{
        checkedAt = [DateTime]::UtcNow.ToString('O')
        status = $Status
        upstream = 'dingminhua/dsh-connect-workbuddy'
        clone = $UpstreamClone
        watchedPaths = @($WatchedPaths)
        baselineCommit = ''
        tipCommit = ''
        newCommits = 0
        changedWatchedFiles = @()
        relevantCommits = @()
        hint = ''
    }
}

if ([string]::IsNullOrWhiteSpace($UpstreamClone)) {
    $candidates = @()
    if (![string]::IsNullOrWhiteSpace($env:WORKBUDDY_UPSTREAM_CLONE)) { $candidates += $env:WORKBUDDY_UPSTREAM_CLONE }
    # Build the Chinese folder name from code points: Windows PowerShell 5.1
    # reads BOM-less UTF-8 scripts as GBK and would corrupt a literal '日常'.
    $daily = [string][char]0x65E5 + [char]0x5E38
    foreach ($drive in @('D', 'C')) {
        $candidates += "${drive}:\${daily}\wb-plugin-dev\repo"
    }
    $candidates += (Join-Path $env:USERPROFILE "..\..\${daily}\wb-plugin-dev\repo")
    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath (Join-Path $candidate '.git')) { $UpstreamClone = $candidate; break }
    }
}
$resolvedClone = if ([string]::IsNullOrWhiteSpace($UpstreamClone)) { '' } else { [IO.Path]::GetFullPath($UpstreamClone) }

if (!(Test-Path -LiteralPath (Join-Path $resolvedClone '.git'))) {
    $missing = New-Result 'clone-missing'
    $missing.clone = $resolvedClone
    $missing.hint = 'Set WORKBUDDY_UPSTREAM_CLONE or pass -UpstreamClone to a read-only local clone of dingminhua/dsh-connect-workbuddy.'
    Write-WatchResult $missing
    exit 0
}
$git = Get-Command git.exe -ErrorAction SilentlyContinue
if ($null -eq $git) {
    Write-WatchResult (New-Result 'git-missing')
    exit 0
}

# Read-only fetch; never checks out, merges, or runs upstream code.
if (!$NoFetch) {
    & $git.Source -C $resolvedClone fetch origin --quiet 2>$null
}
$tip = (& $git.Source -C $resolvedClone rev-parse 'origin/main' 2>$null).Trim()
if (!$tip) {
    Write-WatchResult (New-Result 'git-error')
    exit 0
}

$baseline = ''
if (Test-Path -LiteralPath $baselinePath) {
    try { $baseline = [string](Get-Content -LiteralPath $baselinePath -Raw | ConvertFrom-Json).commit } catch { }
}
if ($Acknowledge -or !$baseline) {
    [ordered]@{ commit = $tip; acknowledgedAt = [DateTime]::UtcNow.ToString('O') } | ConvertTo-Json | Set-Content -LiteralPath $baselinePath -Encoding UTF8
    $result = New-Result $(if ($Acknowledge) { 'acknowledged' } else { 'initialized' })
    $result.baselineCommit = $tip.Substring(0, [Math]::Min(7, $tip.Length))
    $result.tipCommit = $result.baselineCommit
    $result.hint = $(if ($Acknowledge) { 'Baseline advanced to the current upstream tip after manual review.' } else { 'Baseline initialized to the current upstream tip; future changes will be reported here.' })
    Write-WatchResult $result
    exit 0
}

$result = New-Result 'ok'
$result.baselineCommit = $baseline.Substring(0, [Math]::Min(7, $baseline.Length))
$result.tipCommit = $tip.Substring(0, [Math]::Min(7, $tip.Length))
$result.newCommits = [int](@(& $git.Source -C $resolvedClone rev-list --count "${baseline}..${tip}" 2>$null)[0])

$pathArgs = @()
foreach ($w in $WatchedPaths) { $pathArgs += "--"; $pathArgs += $w }
$changed = @(& $git.Source -C $resolvedClone diff --name-only "${baseline}..${tip}" @pathArgs 2>$null | Where-Object { $_ -and $_.Trim() -ne '' })
$result.changedWatchedFiles = @($changed | Select-Object -Unique)

# Subject lines only (no diffs, no credentials, no upstream code executed).
$subjects = @(& $git.Source -C $resolvedClone log --format='%h %s' "${baseline}..${tip}" @pathArgs 2>$null | Where-Object { $_ -and $_.Trim() -ne '' })
$result.relevantCommits = @($subjects | Select-Object -First 20)

if ($result.changedWatchedFiles.Count -gt 0) {
    $result.hint = 'Upstream files we mirror changed. Review the commit subjects and decide whether to port; do not auto-merge.'
} elseif ($result.newCommits -gt 0) {
    $result.hint = 'Upstream has new commits, but none touched the files we mirror. No action needed.'
} else {
    $result.hint = 'Up to date with the audited upstream baseline.'
}
Write-WatchResult $result
