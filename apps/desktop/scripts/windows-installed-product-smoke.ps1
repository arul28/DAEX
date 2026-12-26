[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$InstallerPath,
  [ValidateSet("stable", "beta", "alpha")]
  [string]$PackageChannel = "stable",
  [string]$ProductName = $(if ($PackageChannel -eq "stable") { "ADE" } else { "ADE " + (Get-Culture).TextInfo.ToTitleCase($PackageChannel) }),
  # The Start menu shortcut and installed apps name (nsis.shortcutName and
  # uninstallDisplayName from run-electron-builder.mjs). ProductName stays ADE.
  [string]$DisplayName = $(if ($PackageChannel -eq "stable") { "DAEX" } else { "DAEX " + (Get-Culture).TextInfo.ToTitleCase($PackageChannel) }),
  [string]$CompanionInstallerPath = "",
  # Proof runs only: install and uninstall this many times first, counting
  # installer crashes without retrying, to measure the installer's crash rate.
  [ValidateRange(0, 50)]
  [int]$FreshInstallRepeat = 0
)

$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "windows-smoke-helpers.ps1")
$installer = [IO.Path]::GetFullPath($InstallerPath)
if (-not (Test-Path -LiteralPath $installer -PathType Leaf)) {
  throw "Windows installed-product smoke is missing installer: $installer"
}
if ([string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
  throw "LOCALAPPDATA is required for the per-user installed-product smoke."
}
if (-not [string]::IsNullOrWhiteSpace($CompanionInstallerPath) -and $PackageChannel -ne "stable") {
  throw "A companion installer may only be tested from the Stable lifecycle."
}

$installDir = Join-Path $env:LOCALAPPDATA "Programs\$ProductName"
$appExe = Join-Path $installDir "$ProductName.exe"
$uninstaller = Join-Path $installDir "Uninstall $ProductName.exe"
$cliName = if ($PackageChannel -eq "stable") { "ade.cmd" } else { "ade-$PackageChannel.cmd" }
$cliStem = [IO.Path]::GetFileNameWithoutExtension($cliName)
$daexStem = "daex" + $cliStem.Substring(3)
$cliShim = Join-Path $env:LOCALAPPDATA "ADE\bin\$cliName"
$cliPathDir = Split-Path $cliShim -Parent

function Invoke-Installer {
  Invoke-SilentInstaller $installer @("/S")
}

function Invoke-Uninstaller([bool]$BestEffort = $false) {
  if (-not (Test-Path -LiteralPath $uninstaller -PathType Leaf)) {
    if ($BestEffort) { return }
    throw "Installed product is missing its uninstaller: $uninstaller"
  }
  try {
    $process = Start-Process -FilePath $uninstaller -ArgumentList @("/S") -Wait -PassThru -WindowStyle Hidden
    if ($process.ExitCode -ne 0) { throw "Uninstaller exited with code $($process.ExitCode)." }
  } catch {
    if (-not $BestEffort) { throw }
    Write-Warning "Best-effort installed-product cleanup failed: $($_.Exception.Message)"
  }
}

function Stop-LaunchedApp {
  if ($launchedApp -and -not $launchedApp.HasExited) {
    # Cleanup only: the intent is "it is not running", so a kill that fails
    # because the process (or a child in its tree) already exited is success.
    [void](Invoke-TaskKill ([string]$launchedApp.Id))
  }
  $script:launchedApp = $null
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

function Stop-InstalledProductProcesses {
  $normalizedAppExe = [IO.Path]::GetFullPath($appExe)
  $launcherPrefixes = @(Get-ChannelLauncherPrefixes $PackageChannel)
  $allProcesses = @(Get-CimInstance Win32_Process -ErrorAction Stop)
  $supervisors = @($allProcesses | Where-Object { Test-IsChannelSupervisorProcess $_ $launcherPrefixes })
  foreach ($supervisor in $supervisors) {
    if ((Invoke-TaskKill ([string]$supervisor.ProcessId)) -ne 0) {
      # The process list is a snapshot, so a supervisor can exit on its own
      # between the snapshot and the kill - which is the state we wanted. Only
      # a PID that is still there AND still the channel-owned supervisor is a
      # real failure.
      $after = Get-ProcessAfterKill ([string]$supervisor.ProcessId)
      if (-not $after.Readable) {
        throw "Could not verify that ADE supervisor $($supervisor.ProcessId) stopped before repair."
      }
      if ($after.Process -and (Test-IsChannelSupervisorProcess $after.Process $launcherPrefixes)) {
        throw "Could not stop channel-owned ADE supervisor $($supervisor.ProcessId) before repair."
      }
    }
  }
  $processes = @($allProcesses | Where-Object { Test-IsInstalledAppProcess $_ $normalizedAppExe })
  foreach ($process in $processes) {
    if ((Invoke-TaskKill ([string]$process.ProcessId)) -ne 0) {
      # Same snapshot race, and the same rule as the loop above: "some process
      # has this PID" is not "our process is still running", because the PID may
      # have been recycled the moment it exited. Only the installed product's
      # own executable is a real failure here.
      $after = Get-ProcessAfterKill ([string]$process.ProcessId)
      if (-not $after.Readable) {
        throw "Could not verify that ADE process $($process.ProcessId) stopped before repair."
      }
      if ($after.Process -and (Test-IsInstalledAppProcess $after.Process $normalizedAppExe)) {
        throw "Could not stop channel-owned ADE process $($process.ProcessId) before repair."
      }
    }
  }
}

function Assert-InstalledProduct([string]$Phase) {
  foreach ($required in @(
    $appExe,
    $uninstaller,
    $cliShim,
    (Join-Path $installDir "resources\ade-cli\cli.cjs"),
    (Join-Path $installDir "resources\ade-cli\windows-cli-launcher-install.ps1"),
    (Join-Path $installDir "resources\ade-cli\windows-install-setup.ps1"),
    (Join-Path $installDir "resources\ade-cli\windows-uninstall-cleanup.ps1")
  )) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
      throw "$Phase is missing installed product file: $required"
    }
  }
  if (Test-Path -LiteralPath (Join-Path $installDir "resources\native\ade-cli-launcher.exe") -PathType Leaf) {
    foreach ($launcherFile in @(
      (Join-Path $cliPathDir "$cliStem.exe"),
      (Join-Path $cliPathDir "$cliStem.launch"),
      (Join-Path $cliPathDir "$daexStem.exe"),
      (Join-Path $cliPathDir "$daexStem.launch")
    )) {
      if (-not (Test-Path -LiteralPath $launcherFile -PathType Leaf)) {
        throw "$Phase is missing installed native CLI launcher file: $launcherFile"
      }
    }
  }
  $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
  $pathEntries = @($userPath -split ";" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
  if (-not ($pathEntries | Where-Object {
    try { [IO.Path]::GetFullPath($_).TrimEnd("\") -eq [IO.Path]::GetFullPath($cliPathDir).TrimEnd("\") } catch { $false }
  })) {
    throw "$Phase did not add the ADE terminal directory to the user PATH."
  }
  $expectedHome = Resolve-ChannelAdeHome $PackageChannel
  $expectedLauncherGlob = "$([Management.Automation.WildcardPattern]::Escape((Join-Path $expectedHome 'runtime\brain-service-')))*.ps1"
  $channelStartup = @(Get-ChannelStartupEntryNames $PackageChannel | Where-Object { $_ -like "ADE Runtime (*" })
  $ownedStartup = @($channelStartup | Where-Object {
    [string](Get-Item -LiteralPath $windowsRunKey).GetValue($_) -like "*$expectedLauncherGlob*"
  })
  if ($ownedStartup.Count -ne 1 -or $channelStartup.Count -ne 1) {
    throw "$Phase expected one channel-owned ADE startup entry under $expectedHome, found $($ownedStartup.Count) matching and $($channelStartup.Count) total for channel."
  }
  $displayEntries = @(Get-InstalledProductEntries $DisplayName)
  if ($displayEntries.Count -ne 1 -or $displayEntries[0].DisplayVersion -notmatch '^\d+\.\d+\.\d+') {
    throw "$Phase did not register exactly one installed $DisplayName product with a version."
  }
  $startMenuLink = Join-Path ([Environment]::GetFolderPath("Programs")) "$DisplayName.lnk"
  if (-not (Test-Path -LiteralPath $startMenuLink -PathType Leaf)) {
    throw "$Phase did not create the $DisplayName Start menu shortcut."
  }
  $mdAssociation = Get-Item -LiteralPath "Registry::HKEY_CURRENT_USER\Software\Classes\.md\OpenWithProgids" -ErrorAction SilentlyContinue
  $associationNames = if ($mdAssociation) { @($mdAssociation.GetValueNames()) } else { @() }
  if (-not ($associationNames | Where-Object { $_ -eq $fileClass })) {
    throw "$Phase did not register the .md file association."
  }
}

function Assert-UninstalledProduct {
  if (Test-Path -LiteralPath $appExe -PathType Leaf) { throw "Uninstall left the ADE executable behind." }
  if (Test-Path -LiteralPath $cliShim -PathType Leaf) { throw "Uninstall left its owned ADE terminal shim behind." }
  foreach ($ownedLauncherFile in @(
    (Join-Path $cliPathDir "$cliStem.exe"),
    (Join-Path $cliPathDir "$cliStem.launch"),
    (Join-Path $cliPathDir "$daexStem.exe"),
    (Join-Path $cliPathDir "$daexStem.launch")
  )) {
    if (Test-Path -LiteralPath $ownedLauncherFile -PathType Leaf) {
      throw "Uninstall left its owned native CLI launcher file behind: $ownedLauncherFile"
    }
  }
  $remainingLeftovers = @(
    @("$cliStem.exe.old.*", "$daexStem.exe.old.*", "$cliStem.launch.old.*", "$daexStem.launch.old.*") |
      ForEach-Object { Get-ChildItem -LiteralPath $cliPathDir -Filter $_ -File -ErrorAction SilentlyContinue }
  )
  if ($remainingLeftovers.Count -gt 0) {
    throw "Uninstall left renamed-aside CLI launcher leftovers behind: $(($remainingLeftovers | ForEach-Object { $_.Name }) -join ', ')"
  }

  $remainingShims = @(
    @("ade*.cmd", "daex*.cmd", "ade*.exe", "daex*.exe") |
      ForEach-Object { Get-ChildItem -LiteralPath $cliPathDir -Filter $_ -File -ErrorAction SilentlyContinue }
  )
  $remainingPath = [Environment]::GetEnvironmentVariable("Path", "User")
  $pathStillRegistered = [bool](@($remainingPath -split ";") | Where-Object {
    try { [IO.Path]::GetFullPath($_).TrimEnd("\") -eq [IO.Path]::GetFullPath($cliPathDir).TrimEnd("\") } catch { $false }
  })
  if ($remainingShims.Count -gt 0 -and -not $pathStillRegistered) {
    throw "Uninstall removed the shared ADE terminal PATH entry while another channel shim remains."
  }
  if ($remainingShims.Count -eq 0 -and $pathStillRegistered) {
    throw "Uninstall left an unowned ADE terminal PATH entry behind."
  }

  $remainingStartup = @(Get-ChannelStartupEntryNames $PackageChannel)
  if ($remainingStartup.Count -ne 0) { throw "Uninstall left its ADE brain startup entry behind." }
  if ($PackageChannel -eq "stable" -and (Test-Path -LiteralPath "Registry::HKEY_CURRENT_USER\Software\Classes\ade")) {
    throw "Uninstall left its owned ade:// protocol registration behind."
  }
  $remainingMdAssociation = Get-Item -LiteralPath "Registry::HKEY_CURRENT_USER\Software\Classes\.md\OpenWithProgids" -ErrorAction SilentlyContinue
  if ($remainingMdAssociation -and @($remainingMdAssociation.GetValueNames()) -contains $fileClass) {
    throw "Uninstall left its owned .md file association behind."
  }
}

$fileClass = if ($PackageChannel -eq "stable") { "com.ade.desktop.files" } else { "com.ade.desktop.$PackageChannel.files" }
$launchedApp = $null
$uninstallVerified = $false
try {
  if ($FreshInstallRepeat -gt 0) {
    $crashes = 0
    for ($cycle = 1; $cycle -le $FreshInstallRepeat; $cycle++) {
      $startedAt = Get-Date
      $process = Start-Process -FilePath $installer -ArgumentList @("/S") -Wait -PassThru -WindowStyle Hidden
      if ($process.ExitCode -ne 0) {
        $crashes++
        Write-Warning "Fresh install $cycle/$FreshInstallRepeat exited with code $($process.ExitCode)."
        if ($process.ExitCode -eq $installerAccessViolation) { Write-InstallerCrashReport $startedAt }
        # A failed install may still have left files or registration behind.
        # Clear them so the next cycle is a fresh install, not a repair, and
        # stop counting if that clean state cannot be restored.
        Stop-InstalledProductProcesses
        Invoke-Uninstaller -BestEffort $true
        if ((Test-Path -LiteralPath $appExe) -or (Test-Path -LiteralPath $uninstaller)) {
          throw "Fresh install $cycle/$FreshInstallRepeat failed and left a partial install that could not be removed."
        }
        continue
      }
      Assert-InstalledProduct "fresh install $cycle/$FreshInstallRepeat"
      Stop-InstalledProductProcesses
      Invoke-Uninstaller
      Assert-UninstalledProduct
      Write-Output "Fresh install $cycle/$FreshInstallRepeat installed and uninstalled cleanly."
    }
    Write-Output "Fresh install repeat: $FreshInstallRepeat cycles, $crashes installer failure(s)."
    if ($crashes -gt 0) { throw "$crashes of $FreshInstallRepeat fresh installs failed." }
  }

  Invoke-Installer
  Assert-InstalledProduct "fresh install"

  Remove-Item -LiteralPath $cliShim -Force
  Invoke-Installer
  Assert-InstalledProduct "repair reinstall"

  Stop-InstalledProductProcesses
  Remove-Item -LiteralPath $appExe -Force
  Invoke-Installer
  Assert-InstalledProduct "missing-executable repair"

  Invoke-Installer
  Assert-InstalledProduct "idempotent reinstall"

  if ($PackageChannel -eq "stable") {
    $launchedApp = Start-Process -FilePath $appExe -ArgumentList @("ade://work") -PassThru
    $protocolCommand = $null
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    while ([DateTime]::UtcNow -lt $deadline) {
      try {
        $protocolCommand = [string](Get-Item -LiteralPath "Registry::HKEY_CURRENT_USER\Software\Classes\ade\shell\open\command" -ErrorAction Stop).GetValue("")
      } catch {}
      if ($protocolCommand -like "*$appExe*") { break }
      Start-Sleep -Milliseconds 250
    }
    if ($protocolCommand -notlike "*$appExe*") {
      throw "Installed Stable ADE did not claim the ade:// deep-link protocol."
    }
  }

  if (-not [string]::IsNullOrWhiteSpace($CompanionInstallerPath)) {
    $companion = [IO.Path]::GetFullPath($CompanionInstallerPath)
    if (-not (Test-Path -LiteralPath $companion -PathType Leaf)) {
      throw "Windows side-by-side smoke is missing the Beta installer: $companion"
    }
    & $PSCommandPath -InstallerPath $companion -PackageChannel beta -ProductName "ADE Beta" -DisplayName "DAEX Beta"
    Assert-InstalledProduct "Stable after Beta side-by-side lifecycle"
    $mdDefault = [string](Get-Item -LiteralPath "Registry::HKEY_CURRENT_USER\Software\Classes\.md" -ErrorAction Stop).GetValue("")
    if ($mdDefault -ne $fileClass) {
      throw "Beta uninstall did not restore Stable as the .md default association."
    }
  }

  Stop-LaunchedApp
  Invoke-Uninstaller
  Assert-UninstalledProduct
  $uninstallVerified = $true
} finally {
  Stop-LaunchedApp
  if (-not $uninstallVerified) {
    Invoke-Uninstaller -BestEffort $true
  }
}

$sideBySideResult = if ([string]::IsNullOrWhiteSpace($CompanionInstallerPath)) { "" } else { ", Stable/Beta side-by-side ownership" }
Write-Output "Windows installed-product smoke passed: install, repair, reinstall, PATH, startup, deep links, file association$sideBySideResult, uninstall."
