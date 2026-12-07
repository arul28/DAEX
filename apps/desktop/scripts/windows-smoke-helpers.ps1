# Helpers shared by the Windows release smokes (windows-installed-product-smoke.ps1
# and windows-update-over-stable-smoke.ps1). Dot-source this file; it only
# defines functions and one constant, and runs nothing.

# 0xC0000005 (access violation). On GitHub's Windows runners the very first
# silent install crashes with it within seconds in roughly a third of releases,
# before it writes anything, and a rerun of the same job passes. It predates the
# custom NSIS hooks, so the cause is not known yet. Retry that one code once,
# and print the Windows Error Reporting record so the faulting module is in the
# log the next time it happens.
$installerAccessViolation = -1073741819

function Write-InstallerCrashReport([datetime]$Since) {
  try {
    $events = @(Get-WinEvent -FilterHashtable @{ LogName = "Application"; Id = @(1000, 1001, 1026); StartTime = $Since } -ErrorAction Stop)
    if ($events.Count -eq 0) {
      Write-Warning "No Application crash events were recorded for the installer."
      return
    }
    foreach ($crashEvent in $events) {
      Write-Warning "Crash event $($crashEvent.Id) from $($crashEvent.ProviderName):`n$($crashEvent.Message)"
    }
  } catch {
    Write-Warning "Could not read Application crash events: $($_.Exception.Message)"
  }
}

# Native executables set `$LASTEXITCODE`, and a `pwsh` GitHub Actions step ends
# with `exit $LASTEXITCODE` - so whichever native command this script happened to
# run last decides the step result, no matter what the script itself concluded.
# `taskkill.exe` is the only native command here, and it exits nonzero for the
# benign "there is no running instance of the task" case, which is exactly the
# state a cleanup kill wants. Every call therefore goes through this helper: it
# hands the exit code to the caller that cares and always leaves `$LASTEXITCODE`
# at 0, so a passing smoke cannot be failed by its own teardown.
function Invoke-TaskKill([string]$TargetProcessId) {
  & taskkill.exe /PID $TargetProcessId /T /F | Out-Null
  $exitCode = $LASTEXITCODE
  $global:LASTEXITCODE = 0
  return $exitCode
}

# Is this process the installed product's own executable?
#
# A function rather than an inline filter because the question is asked TWICE
# about the same PID - once to decide what to kill, and again to decide whether
# a failed kill actually left something behind - and two spellings of "is this
# ours" is how the second one drifts into accepting anything.
function Test-IsInstalledAppProcess($Process, [string]$NormalizedAppExe) {
  $executablePath = [string]$Process.ExecutablePath
  if ([string]::IsNullOrWhiteSpace($executablePath)) { return $false }
  try {
    return [string]::Equals(
      [IO.Path]::GetFullPath($executablePath),
      $NormalizedAppExe,
      [StringComparison]::OrdinalIgnoreCase
    )
  } catch {
    # A path this cannot even normalize is not the one we installed.
    return $false
  }
}

# Same question for the channel's brain supervisor, which is identified by the
# launcher it was started with rather than by its image path.
function Test-IsChannelSupervisorProcess($Process, [string[]]$LauncherPrefixes) {
  if (([string]$Process.Name) -notmatch '^powershell(?:\.exe)?$') { return $false }
  $commandLine = [string]$Process.CommandLine
  foreach ($prefix in $LauncherPrefixes) {
    if ($commandLine.IndexOf($prefix, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
      return $true
    }
  }
  return $false
}

# Re-reads one PID after a `taskkill` that reported failure.
#
# `Readable` is the part that matters: an empty answer and an unreadable process
# table are the same value out of `Get-CimInstance`, and treating "we could not
# look" as "it is gone" would let a kill this script never verified pass as a
# success. So the two are reported apart, and the caller fails closed on the
# second. The process itself comes back rather than a verdict because Windows
# hands a freed PID to whoever asks next: only the caller's own ownership test
# can say whether the thing wearing the number is the thing it tried to kill.
function Get-ProcessAfterKill([string]$TargetProcessId) {
  try {
    $found = @(Get-CimInstance Win32_Process -Filter "ProcessId = $TargetProcessId" -ErrorAction Stop)
  } catch {
    return @{ Readable = $false; Process = $null }
  }
  return @{ Readable = $true; Process = $(if ($found.Count -gt 0) { $found[0] } else { $null }) }
}

function Resolve-ChannelAdeHome([string]$Channel) {
  $userProfile = [Environment]::GetFolderPath("UserProfile")
  if ($Channel -eq "beta") {
    $daexBeta = Join-Path $userProfile ".daex-beta"
    if (Test-Path -LiteralPath $daexBeta -PathType Container) {
      $betaItem = Get-Item -LiteralPath $daexBeta -Force -ErrorAction SilentlyContinue
      if ($betaItem -and -not ($betaItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        return $daexBeta
      }
    }
    return Join-Path $userProfile ".ade-beta"
  }
  $primaryName = if ($Channel -eq "stable") { ".daex" } else { ".daex-$Channel" }
  $legacyName = if ($Channel -eq "stable") { ".ade" } else { ".ade-$Channel" }
  $primaryPath = Join-Path $userProfile $primaryName
  $legacyPath = Join-Path $userProfile $legacyName
  $holdsState = {
    param([string]$Dir)
    (Test-Path -LiteralPath (Join-Path $Dir "projects.json")) -or (Test-Path -LiteralPath (Join-Path $Dir "secrets"))
  }
  $primaryExists = Test-Path -LiteralPath $primaryPath -PathType Container
  $legacyExists = Test-Path -LiteralPath $legacyPath -PathType Container
  if ($primaryExists) {
    $primaryItem = Get-Item -LiteralPath $primaryPath -Force -ErrorAction SilentlyContinue
    $legacyItem = if ($legacyExists) { Get-Item -LiteralPath $legacyPath -Force -ErrorAction SilentlyContinue } else { $null }
    $primaryIsReal = $primaryItem -and -not ($primaryItem.Attributes -band [IO.FileAttributes]::ReparsePoint)
    $legacyIsReal = $legacyItem -and -not ($legacyItem.Attributes -band [IO.FileAttributes]::ReparsePoint)
    if ($primaryIsReal -and $legacyIsReal -and -not (& $holdsState $primaryPath) -and (& $holdsState $legacyPath)) {
      return $legacyPath
    }
    if ($primaryIsReal -or -not $legacyIsReal) {
      return $primaryPath
    }
  }
  if ($legacyExists) {
    return $legacyPath
  }
  return $primaryPath
}

function Get-ChannelHomeSpellings([string]$Channel) {
  $resolved = Resolve-ChannelAdeHome $Channel
  $homes = [System.Collections.Generic.List[string]]::new()
  $homes.Add($resolved)
  if ($Channel -ne "beta") {
    $userProfile = [Environment]::GetFolderPath("UserProfile")
    foreach ($name in @(
      $(if ($Channel -eq "stable") { ".daex" } else { ".daex-$Channel" }),
      $(if ($Channel -eq "stable") { ".ade" } else { ".ade-$Channel" })
    )) {
      $candidate = Join-Path $userProfile $name
      if (-not ($homes | Where-Object { [string]::Equals($_, $candidate, [StringComparison]::OrdinalIgnoreCase) })) {
        $homes.Add($candidate)
      }
    }
  }
  return @($homes)
}
