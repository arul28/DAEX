# Helpers shared by the Windows release smokes (windows-installed-product-smoke.ps1
# and windows-update-over-stable-smoke.ps1). Dot-source this file. It only
# defines functions and constants, and runs nothing.

$windowsRunKey = "Registry::HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Run"
$windowsUninstallRoot = "Registry::HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Uninstall"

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

# Runs a silent installer until it exits 0, and throws otherwise. It retries
# the access violation above once. -InstallerOnly waits for the installer
# process alone, with a time limit: with --force-run the installer starts DAEX,
# which keeps running, and Start-Process -Wait would wait for it too.
function Invoke-SilentInstaller([string]$Path, [string[]]$Arguments, [switch]$InstallerOnly, [int]$TimeoutSeconds = 600) {
  for ($attempt = 1; ; $attempt++) {
    $startedAt = Get-Date
    if ($InstallerOnly) {
      $process = Start-Process -FilePath $Path -ArgumentList $Arguments -PassThru -WindowStyle Hidden
      # Reading the handle now keeps ExitCode readable after the process exits.
      $null = $process.Handle
      if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
        [void](Invoke-TaskKill ([string]$process.Id))
        throw "Installer did not finish within $TimeoutSeconds s."
      }
    } else {
      $process = Start-Process -FilePath $Path -ArgumentList $Arguments -Wait -PassThru -WindowStyle Hidden
    }
    if ($process.ExitCode -eq 0) { return }
    if ($process.ExitCode -eq $installerAccessViolation) { Write-InstallerCrashReport $startedAt }
    if ($process.ExitCode -ne $installerAccessViolation -or $attempt -ge 2) {
      throw "Installer exited with code $($process.ExitCode)."
    }
    Write-Warning "Installer crashed with an access violation; retrying once."
    Start-Sleep -Seconds 5
  }
}

# Native executables set `$LASTEXITCODE`, and a `pwsh` GitHub Actions step ends
# with `exit $LASTEXITCODE` - so whichever native command a smoke happened to
# run last decides the step result, no matter what the smoke itself concluded.
# `taskkill.exe` exits nonzero for the benign "there is no running instance of
# the task" case, which is exactly the state a cleanup kill wants. Every call
# therefore goes through this helper: it hands the exit code to the caller that
# cares and always leaves `$LASTEXITCODE` at 0, so a passing smoke cannot be
# failed by its own teardown. A smoke that runs another native command resets
# `$LASTEXITCODE` itself.
function Invoke-TaskKill([string]$TargetProcessId) {
  & taskkill.exe /PID $TargetProcessId /T /F | Out-Null
  $exitCode = $LASTEXITCODE
  $global:LASTEXITCODE = 0
  return $exitCode
}

# Is this process the installed product's own executable?
#
# One function for every caller: the installed-product smoke asks it twice
# about the same PID (to choose what to kill, then to check what a failed kill
# left), and two spellings of "is this ours" is how the second one drifts into
# accepting anything.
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

# The path prefix of each brain launcher script this channel may own, one per
# home spelling. The launcher is what identifies a channel's supervisor.
function Get-ChannelLauncherPrefixes([string]$Channel) {
  return @(Get-ChannelHomeSpellings $Channel | ForEach-Object { Join-Path $_ "runtime\brain-service-" })
}

# The names of the per-user Run values that start one of this channel's brain
# launchers.
function Get-ChannelStartupEntryNames([string]$Channel) {
  if (-not (Test-Path -LiteralPath $windowsRunKey)) { return @() }
  $key = Get-Item -LiteralPath $windowsRunKey
  $globs = @(Get-ChannelLauncherPrefixes $Channel | ForEach-Object {
    "$([Management.Automation.WildcardPattern]::Escape($_))*.ps1"
  })
  return @($key.GetValueNames() | Where-Object {
    $value = [string]$key.GetValue($_)
    [bool]($globs | Where-Object { $value -like "*$_*" })
  })
}

# The Apps entries (per-user uninstall keys) with this display name.
function Get-InstalledProductEntries([string]$DisplayName) {
  return @(Get-ChildItem -LiteralPath $windowsUninstallRoot -ErrorAction SilentlyContinue | ForEach-Object {
    Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue
  } | Where-Object { $_.DisplayName -eq $DisplayName })
}
