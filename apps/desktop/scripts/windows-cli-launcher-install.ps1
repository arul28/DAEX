[CmdletBinding()]
param(
  [string]$ScriptDir = $env:ADE_LAUNCHER_SCRIPT_DIR,
  [string]$TargetPath = $env:ADE_LAUNCHER_TARGET_PATH,
  [string]$AliasPath = $env:ADE_LAUNCHER_ALIAS_PATH,
  [string]$AdeBin = $env:ADE_LAUNCHER_ADE_BIN
)

# Installs the native `ade.exe` / `daex.exe` (or channel-suffixed) launcher
# beside the Terminal `.cmd` shims (`%LOCALAPPDATA%\ADE\bin`), with matching
# `<name>.launch` sidecars.
#
# PATHEXT resolves `.EXE` before `.CMD`, so people typing `daex` or `ade` in
# PowerShell or cmd run the native launcher directly (skipping cmd.exe and
# keeping multi-line arguments intact). The `.cmd` shims stay beside them as
# the fallback, so any missing binary or copy error here writes a clear reason
# to stderr and exits 0 without failing the Terminal install.

$ErrorActionPreference = "Stop"

function Write-LauncherFallback([string]$Message) {
  [Console]::Error.WriteLine("ade install: $Message")
}

function Test-LaunchSafe([string]$Value) {
  if ([string]::IsNullOrEmpty($Value)) { return $false }
  return $Value.IndexOfAny([char[]]@([char]13, [char]10, [char]0)) -lt 0
}

function Test-AdeLaunchFile([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
  try {
    $info = Get-Item -LiteralPath $Path -ErrorAction Stop
    if ($info.Length -gt 65536) { return $false }
    $raw = [IO.File]::ReadAllText($Path, [Text.UTF8Encoding]::new($false))
    if ($raw.Length -gt 0 -and [int][char]$raw[0] -eq 0xFEFF) {
      $raw = $raw.Substring(1)
    }
    $firstLine = ($raw -split "`r?`n", 2)[0]
    return [string]::Equals($firstLine, "ade-launch 1", [StringComparison]::Ordinal)
  } catch {
    return $false
  }
}

function Test-SameFileBytes([string]$Left, [string]$Right) {
  if (-not (Test-Path -LiteralPath $Left -PathType Leaf)) { return $false }
  if (-not (Test-Path -LiteralPath $Right -PathType Leaf)) { return $false }
  try {
    $leftInfo = Get-Item -LiteralPath $Left -ErrorAction Stop
    $rightInfo = Get-Item -LiteralPath $Right -ErrorAction Stop
    if ($leftInfo.Length -ne $rightInfo.Length) { return $false }
    $leftBytes = [IO.File]::ReadAllBytes($Left)
    $rightBytes = [IO.File]::ReadAllBytes($Right)
    return [System.Linq.Enumerable]::SequenceEqual([byte[]]$leftBytes, [byte[]]$rightBytes)
  } catch {
    return $false
  }
}

function Clear-LauncherLeftovers([string]$Directory, [string]$Name) {
  if (-not (Test-Path -LiteralPath $Directory -PathType Container)) { return }
  $pattern = "^" + [Regex]::Escape($Name) + "\.(?:exe|launch)\.old\.[A-Za-z0-9._-]+$"
  try {
    foreach ($item in @(Get-ChildItem -LiteralPath $Directory -File -ErrorAction SilentlyContinue)) {
      if ($item.Name -match $pattern) {
        try { [IO.File]::Delete($item.FullName) } catch {}
      }
    }
  } catch {}
}

# Replaces $DestPath with $TempPath. If $DestPath is a running `.exe` (locked
# against overwrite on Windows), renames the running `.exe` aside in the same
# directory first so the new copy takes its name immediately; if the second
# move fails, puts the original back so PATH never points at nothing.
function Move-ReplaceWithAside([string]$TempPath, [string]$DestPath, [bool]$DestExistedBefore) {
  if (-not (Test-Path -LiteralPath $DestPath -PathType Leaf)) {
    [IO.File]::Move($TempPath, $DestPath)
    return
  }
  try {
    Move-Item -LiteralPath $TempPath -Destination $DestPath -Force -ErrorAction Stop
    return
  } catch {
    if (-not $DestExistedBefore -or -not (Test-Path -LiteralPath $DestPath -PathType Leaf)) {
      throw
    }
    $asidePath = "$DestPath.old.$PID.$([Guid]::NewGuid().ToString('N').Substring(0, 8))"
    [IO.File]::Move($DestPath, $asidePath)
    try {
      [IO.File]::Move($TempPath, $DestPath)
    } catch {
      try { [IO.File]::Move($asidePath, $DestPath) } catch {}
      throw
    }
    try { [IO.File]::Delete($asidePath) } catch {}
  }
}

function Resolve-ChannelAdeHome([string]$Channel, [string]$UserProfile) {
  if ($Channel -eq "beta") {
    $daexBeta = Join-Path $UserProfile ".daex-beta"
    if (Test-Path -LiteralPath $daexBeta -PathType Container) {
      $betaItem = Get-Item -LiteralPath $daexBeta -Force -ErrorAction SilentlyContinue
      if ($betaItem -and -not ($betaItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        return $daexBeta
      }
    }
    return Join-Path $UserProfile ".ade-beta"
  }
  $primaryName = if ($Channel -eq "stable") { ".daex" } else { ".daex-$Channel" }
  $legacyName = if ($Channel -eq "stable") { ".ade" } else { ".ade-$Channel" }
  $primaryPath = Join-Path $UserProfile $primaryName
  $legacyPath = Join-Path $UserProfile $legacyName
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
    $hasProjects = { param([string]$Dir) Test-Path -LiteralPath (Join-Path $Dir "projects.json") }
    $legacyHoldsMore = ((-not (& $holdsState $primaryPath)) -and (& $holdsState $legacyPath)) -or ((-not (& $hasProjects $primaryPath)) -and (& $hasProjects $legacyPath))
    if ($primaryIsReal -and $legacyIsReal -and $legacyHoldsMore) {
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

try {
  if ([string]::IsNullOrWhiteSpace($TargetPath)) {
    Write-LauncherFallback "no target path was provided for the native CLI launcher; keeping .cmd wrappers only."
    exit 0
  }

  $cliRoot = $null
  if (-not [string]::IsNullOrWhiteSpace($AdeBin)) {
    $adeBinDir = Split-Path -Path ([IO.Path]::GetFullPath($AdeBin)) -Parent
    if ($adeBinDir -and [string]::Equals([IO.Path]::GetFileName($adeBinDir), "bin", [StringComparison]::OrdinalIgnoreCase)) {
      $candidateRoot = Split-Path -Path $adeBinDir -Parent
      if ($candidateRoot -and (Test-Path -LiteralPath (Join-Path $candidateRoot "cli.cjs") -PathType Leaf)) {
        $cliRoot = $candidateRoot
      }
    }
  }
  if (-not $cliRoot) {
    if ([string]::IsNullOrWhiteSpace($ScriptDir)) {
      $cliRoot = $PSScriptRoot
    } else {
      $cliRoot = [IO.Path]::GetFullPath($ScriptDir).TrimEnd('\', '/')
    }
  }

  $resourcesDir = Split-Path -Path $cliRoot -Parent
  $installDir = Split-Path -Path $resourcesDir -Parent
  $cliJs = Join-Path $cliRoot "cli.cjs"
  $launcherSource = Join-Path $resourcesDir "native\ade-cli-launcher.exe"

  if (-not (Test-Path -LiteralPath $launcherSource -PathType Leaf)) {
    Write-LauncherFallback "ade-cli-launcher.exe is not in this build's resources\native; keeping .cmd wrappers only."
    exit 0
  }

  $channel = "stable"
  $channelFile = Join-Path $cliRoot "channel"
  if (Test-Path -LiteralPath $channelFile -PathType Leaf) {
    $rawChannel = ([IO.File]::ReadAllText($channelFile)).Trim().ToLowerInvariant()
    if ($rawChannel -eq "beta" -or $rawChannel -eq "alpha") {
      $channel = $rawChannel
    }
  }

  $appExeName = switch ($channel) {
    "beta" { "ADE Beta.exe" }
    "alpha" { "ADE Alpha.exe" }
    default { "ADE.exe" }
  }
  $appExe = Join-Path $installDir $appExeName
  if (-not (Test-Path -LiteralPath $appExe -PathType Leaf) -or -not (Test-Path -LiteralPath $cliJs -PathType Leaf)) {
    Write-LauncherFallback "packaged runtime ($appExeName / cli.cjs) not found beside installer; keeping .cmd wrappers only."
    exit 0
  }
  if (-not (Test-LaunchSafe $appExe) -or -not (Test-LaunchSafe $cliJs)) {
    Write-LauncherFallback "a path in the CLI command holds a line break, which ade.launch cannot carry; keeping .cmd wrappers only."
    exit 0
  }

  $userProfile = if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
    $env:USERPROFILE.Trim()
  } else {
    [Environment]::GetFolderPath("UserProfile")
  }
  $channelHome = Resolve-ChannelAdeHome $channel $userProfile
  $cacheHome = if (-not [string]::IsNullOrWhiteSpace($env:DAEX_HOME)) {
    $env:DAEX_HOME.Trim()
  } elseif (-not [string]::IsNullOrWhiteSpace($env:ADE_HOME)) {
    $env:ADE_HOME.Trim()
  } else {
    $channelHome
  }

  $nodeModulePaths = @(
    (Join-Path $resourcesDir "app.asar.unpacked\node_modules"),
    (Join-Path $resourcesDir "app.asar\node_modules")
  )
  $launchLines = [System.Collections.Generic.List[string]]::new()
  $launchLines.Add("ade-launch 1")
  $launchLines.Add("exe $appExe")
  $launchLines.Add("arg $cliJs")
  $launchLines.Add("env ELECTRON_RUN_AS_NODE=1")
  if ($channel -eq "beta" -or $channel -eq "alpha") {
    if (Test-LaunchSafe $channelHome) {
      $launchLines.Add("default ADE_HOME=$channelHome")
    }
  }
  $joinedNodePath = $nodeModulePaths -join ";"
  if (Test-LaunchSafe $joinedNodePath) {
    $launchLines.Add("prepend NODE_PATH=$joinedNodePath")
  }
  $launchLines.Add("unset ADE_CLI_VIA_CMD")
  $compileCacheDir = Join-Path $cacheHome "cache\node-compile"
  if (Test-LaunchSafe $compileCacheDir) {
    $launchLines.Add("ifnone NODE_COMPILE_CACHE,NODE_DISABLE_COMPILE_CACHE NODE_COMPILE_CACHE=$compileCacheDir")
  }
  if ($channel -eq "beta" -or $channel -eq "alpha") {
    $desktopAppName = if ($channel -eq "beta") { "ADE Beta" } else { "ADE Alpha" }
    $launchLines.Add("ifnone DAEX_PACKAGE_CHANNEL,ADE_PACKAGE_CHANNEL ADE_PACKAGE_CHANNEL=$channel")
    $launchLines.Add("ifnone DAEX_DESKTOP_APP_NAME,ADE_DESKTOP_APP_NAME ADE_DESKTOP_APP_NAME=$desktopAppName")
  }
  $skillsDir = Join-Path $resourcesDir "agent-skills"
  if ((Test-Path -LiteralPath $skillsDir -PathType Container) -and (Test-LaunchSafe $skillsDir)) {
    $launchLines.Add("ifnone ADE_AGENT_SKILLS_DIRS ADE_AGENT_SKILLS_DIRS=$skillsDir")
  }
  $launchLines.Add("ttynode 1")
  $launchBody = ($launchLines -join "`r`n") + "`r`n"

  $resolvedTargetPath = [IO.Path]::GetFullPath($TargetPath)
  $targetDir = Split-Path -Path $resolvedTargetPath -Parent
  New-Item -ItemType Directory -Path $targetDir -Force | Out-Null

  $names = [System.Collections.Generic.List[string]]::new()
  $primaryName = [IO.Path]::GetFileNameWithoutExtension($resolvedTargetPath)
  if ($primaryName -match '^[A-Za-z0-9][A-Za-z0-9._-]*$') {
    $names.Add($primaryName)
  }
  if (-not [string]::IsNullOrWhiteSpace($AliasPath)) {
    $aliasName = [IO.Path]::GetFileNameWithoutExtension([IO.Path]::GetFullPath($AliasPath))
    if ($aliasName -match '^[A-Za-z0-9][A-Za-z0-9._-]*$' -and -not ($names | Where-Object { [string]::Equals($_, $aliasName, [StringComparison]::OrdinalIgnoreCase) })) {
      $names.Add($aliasName)
    }
  }

  $utf8NoBom = [Text.UTF8Encoding]::new($false)
  $seq = 0
  foreach ($name in $names) {
    Clear-LauncherLeftovers $targetDir $name
    $exePath = Join-Path $targetDir "$name.exe"
    $launchPath = Join-Path $targetDir "$name.launch"
    $exeExistedBefore = Test-Path -LiteralPath $exePath -PathType Leaf
    $launchExistedBefore = Test-Path -LiteralPath $launchPath -PathType Leaf
    $launchIsOurs = $launchExistedBefore -and (Test-AdeLaunchFile $launchPath)
    $sameBytes = $exeExistedBefore -and (Test-SameFileBytes $launcherSource $exePath)

    if ($launchExistedBefore -and -not $launchIsOurs) {
      Write-LauncherFallback "left the existing $launchPath alone; it is not a DAEX launch file."
      continue
    }
    if ($exeExistedBefore -and -not $launchIsOurs -and -not $sameBytes) {
      Write-LauncherFallback "left the existing $exePath alone; it is not a DAEX launcher."
      continue
    }

    $exeTemp = $null
    $launchTemp = $null
    try {
      if (-not $sameBytes) {
        $seq++
        $exeTemp = "$exePath.$PID.$seq.tmp"
        [IO.File]::Copy($launcherSource, $exeTemp, $true)
      }

      $currentLaunch = $null
      if ($launchExistedBefore) {
        try { $currentLaunch = [IO.File]::ReadAllText($launchPath, $utf8NoBom) } catch { $currentLaunch = $null }
      }
      if (-not [string]::Equals($currentLaunch, $launchBody, [StringComparison]::Ordinal)) {
        $seq++
        $launchTemp = "$launchPath.$PID.$seq.tmp"
        [IO.File]::WriteAllText($launchTemp, $launchBody, $utf8NoBom)
        Move-ReplaceWithAside $launchTemp $launchPath $launchExistedBefore
        $launchTemp = $null
      }

      if ($exeTemp) {
        Move-ReplaceWithAside $exeTemp $exePath $exeExistedBefore
        $exeTemp = $null
      }
    } catch {
      if ($exeTemp) { try { [IO.File]::Delete($exeTemp) } catch {} }
      if ($launchTemp) { try { [IO.File]::Delete($launchTemp) } catch {} }
      if (-not $exeExistedBefore -and -not $launchExistedBefore) {
        try { [IO.File]::Delete($launchPath) } catch {}
      }
      Write-LauncherFallback "could not install native launcher $exePath ($($_.Exception.Message)); keeping $name.cmd."
    }
  }
} catch {
  Write-LauncherFallback "native CLI launcher setup skipped ($($_.Exception.Message)); keeping .cmd wrappers only."
}

exit 0
