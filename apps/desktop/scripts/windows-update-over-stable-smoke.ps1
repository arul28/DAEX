[CmdletBinding()]
param(
  # The installer this release built. It is installed over the last stable.
  [Parameter(Mandatory = $true)]
  [string]$InstallerPath,
  # The release to update from. Default: the latest public stable on GitHub.
  [string]$FromTag = "",
  [string]$Repository = $(if ($env:GITHUB_REPOSITORY) { $env:GITHUB_REPOSITORY } else { "arul28/DAEX" }),
  # A folder that does not exist yet, for the download and the test project.
  # It is deleted at the end. Default: a new folder in the temp folder.
  [string]$WorkDir = ""
)

# Updates the last public stable to this build the way a person's machine does,
# twice (the stable to this build, then this build to itself, which is the next
# release's update), and fails when an update is refused or loses data. See
# the step in release-core.yml for what each run checks.
#
# The app updates in two halves. First it stops its background service with
# `uninstallRuntimeService` (installWindows.ts). Then electron-updater starts
# the new installer with `--updated /S --force-run` and quits. This runs the
# first half through the CLI (`daex runtime uninstall-service`, the same
# function) with the app closed, because an open app starts the service again.
# The CLI records the stop as `stop_for_good`, not the app's `accepted_update`,
# so a chat resume after an update is not tested here.
#
# Only the Stable product: a beta tag builds the same app (apply-build-track.mjs
# never changes productName), so it updates the same install. It refuses to run
# where DAEX is installed. On a GitHub runner it deletes DAEX data left by the
# smoke before it; anywhere else it refuses to run when DAEX data exists.

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
. (Join-Path $PSScriptRoot "windows-smoke-helpers.ps1")

# A smoke launch is not a person: no analytics, no Sentry events. Everything
# this script starts inherits it, the reopened app included.
$env:DO_NOT_TRACK = "1"

$clock = [Diagnostics.Stopwatch]::StartNew()
# Write-Host, not Write-Output: a function's output is its return value.
function Write-Step([string]$Message) {
  Write-Host ("[update-smoke {0,6:N1}s] {1}" -f $clock.Elapsed.TotalSeconds, $Message)
}

function Fail([string]$Message) {
  if ($env:GITHUB_ACTIONS -eq "true") {
    $annotation = $Message -replace "%", "%25" -replace "`r", "" -replace "`n", "%0A"
    Write-Host "::error title=Windows update over the last stable::$annotation"
  }
  throw "Windows update-over-stable smoke failed: $Message"
}

$newInstaller = [IO.Path]::GetFullPath($InstallerPath)
if (-not (Test-Path -LiteralPath $newInstaller -PathType Leaf)) { Fail "the installer is missing: $newInstaller" }
$versionMatch = [regex]::Match([IO.Path]::GetFileName($newInstaller), '^DAEX-(?<version>.+)-win-x64\.exe$')
if (-not $versionMatch.Success) { Fail "cannot read a version from the installer name $([IO.Path]::GetFileName($newInstaller)); expected DAEX-<version>-win-x64.exe." }
$newVersion = $versionMatch.Groups["version"].Value
if ([string]::IsNullOrWhiteSpace($env:LOCALAPPDATA) -or [string]::IsNullOrWhiteSpace($env:APPDATA)) {
  Fail "LOCALAPPDATA and APPDATA are required for the per-user install."
}

$installDir = Join-Path $env:LOCALAPPDATA "Programs\ADE"
$appExe = Join-Path $installDir "ADE.exe"
$normalizedAppExe = [IO.Path]::GetFullPath($appExe)
$uninstaller = Join-Path $installDir "Uninstall ADE.exe"
$cliWrapper = Join-Path $installDir "resources\ade-cli\bin\ade.cmd"
$brainTimeoutSeconds = 180
# The app gives its whole update preparation, this check included, this long
# before it gives up on the update: WINDOWS_PREPARE_WATCHDOG_MS in
# autoUpdateService.ts (2 x RUNTIME_SERVICE_INSTALL_LOCK_WAIT_MS). A slower
# check passes here but refuses every real update.
$prepareBudgetSeconds = 90

if ((Test-Path -LiteralPath $appExe) -or (Test-Path -LiteralPath $uninstaller)) {
  Fail "DAEX is already installed in $installDir. This smoke installs an older DAEX and removes it at the end; run it only where DAEX is not installed."
}

# The last stable must start on data it made itself. Each data folder of the
# Stable app: its homes and its Electron profile (%APPDATA%\ADE).
$dataFolders = @(@(Get-ChannelHomeSpellings "stable") + @(Join-Path $env:APPDATA "ADE") | Select-Object -Unique)
$existingData = @($dataFolders | Where-Object { Test-Path -LiteralPath $_ })
if ($existingData.Count -gt 0) {
  if ($env:GITHUB_ACTIONS -ne "true") {
    Fail "DAEX data exists in $($existingData -join ', '). This smoke deletes DAEX data; run it only on a machine without it, or on a GitHub runner."
  }
  # The fresh-install smoke before this one left this build's data behind.
  foreach ($folder in $existingData) { Remove-Item -LiteralPath $folder -Recurse -Force }
}

if ([string]::IsNullOrWhiteSpace($WorkDir)) {
  $tempRoot = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
  $WorkDir = Join-Path $tempRoot ("daex-update-smoke-" + [Guid]::NewGuid().ToString("N").Substring(0, 8))
}
$WorkDir = [IO.Path]::GetFullPath($WorkDir)
# The folder goes through cmd.exe as a CLI argument, where % and " are not data.
if ($WorkDir -match '[%"]') { Fail "the work folder may not contain % or a quote: $WorkDir" }
if (Test-Path -LiteralPath $WorkDir) { Fail "the work folder already exists: $WorkDir. Give a new one; it is deleted at the end." }
$downloadDir = Join-Path $WorkDir "stable"
$project = Join-Path $WorkDir "project"
New-Item -ItemType Directory -Force -Path $downloadDir, $project | Out-Null

# ---------------------------------------------------------------- processes

# Runs the installed CLI (resources\ade-cli\bin\ade.cmd, what the terminal
# shim runs) through cmd.exe with each argument quoted, and returns its exit
# code and output. A nonzero exit never throws: each caller says what a failure
# means. A run past the time limit is stopped and returns TimedOut.
function Invoke-Cli([string[]]$Arguments, [int]$TimeoutSeconds = 120) {
  $command = "daex $($Arguments -join ' ')"
  $info = New-Object Diagnostics.ProcessStartInfo
  $info.FileName = $env:ComSpec
  $quoted = @($Arguments | ForEach-Object { '"' + $_ + '"' }) -join " "
  $info.Arguments = '/d /s /c ""' + $cliWrapper + '" ' + $quoted + '"'
  $info.UseShellExecute = $false
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  $info.CreateNoWindow = $true
  $process = [Diagnostics.Process]::Start($info)
  $stdout = $process.StandardOutput.ReadToEndAsync()
  $stderr = $process.StandardError.ReadToEndAsync()
  $timedOut = -not $process.WaitForExit($TimeoutSeconds * 1000)
  if ($timedOut) {
    [void](Invoke-TaskKill ([string]$process.Id))
  } else {
    $process.WaitForExit()
  }
  # A child that kept the pipes open must not hang the smoke.
  [void][Threading.Tasks.Task]::WaitAll(@($stdout, $stderr), 10000)
  $outText = if ($stdout.IsCompleted) { $stdout.Result } else { "" }
  $errText = if ($stderr.IsCompleted) { $stderr.Result } else { "" }
  $json = $null
  $start = $outText.IndexOfAny([char[]]"{[")
  if ($start -ge 0) {
    try { $json = $outText.Substring($start) | ConvertFrom-Json } catch { $json = $null }
  }
  $exitCode = if ($timedOut) { $null } else { $process.ExitCode }
  return [pscustomobject]@{ Command = $command; TimedOut = $timedOut; ExitCode = $exitCode; Stdout = $outText; Stderr = $errText; Json = $json }
}

function Format-CliResult($Result) {
  $outcome = if ($Result.TimedOut) { "did not finish in time" } else { "exited $($Result.ExitCode)" }
  return "$($Result.Command) $outcome.`nstdout: $($Result.Stdout.Trim())`nstderr: $($Result.Stderr.Trim())"
}

# Runs the CLI and fails on any error but one: a brain connection that dropped
# because the app or the service was restarting the brain. That call is tried
# again, up to three times in all.
function Invoke-CliOk([string[]]$Arguments, [int]$TimeoutSeconds = 120) {
  for ($attempt = 1; ; $attempt++) {
    $result = Invoke-Cli $Arguments $TimeoutSeconds
    if (-not $result.TimedOut -and $result.ExitCode -eq 0) { return $result }
    $dropped = "$($result.Stdout) $($result.Stderr)" -match 'brain_connection_lost'
    if (-not $dropped -or $attempt -ge 3) { Fail (Format-CliResult $result) }
    Write-Step "$($result.Command): the brain connection dropped; trying again."
    Start-Sleep -Seconds 5
  }
}

# The app's own processes (the Electron main process and its helpers): the
# installed exe, not the brain (`ADE.exe ...\cli.cjs serve`) and not a process
# the brain started. -MainOnly leaves out the helpers.
function Get-AppProcesses([switch]$MainOnly) {
  $imageProcesses = @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object { Test-IsInstalledAppProcess $_ $normalizedAppExe })
  $brainPids = @($imageProcesses | Where-Object { [string]$_.CommandLine -match 'cli\.cjs' } | ForEach-Object { [int]$_.ProcessId })
  $imagePids = @($imageProcesses | ForEach-Object { [int]$_.ProcessId })
  return @($imageProcesses | Where-Object {
    $commandLine = [string]$_.CommandLine
    $parent = [int]$_.ParentProcessId
    $isApp = $commandLine -notmatch 'cli\.cjs' -and $brainPids -notcontains $parent
    $isMain = $commandLine -notmatch '--type=' -and $imagePids -notcontains $parent
    $isApp -and (-not $MainOnly -or $isMain)
  })
}

function Get-AppMainProcesses { return @(Get-AppProcesses -MainOnly) }

# Stands in for the app quitting after it started the installer. It stops each
# app process by its own pid, never with `taskkill /T`: /T follows parent pids,
# and Windows reuses a pid, so a supervisor whose parent pid the app now holds
# would go too. -BestEffort is for cleanup: it throws without an annotation on
# a run that may have passed.
function Stop-App([switch]$BestEffort) {
  foreach ($process in @(Get-AppProcesses)) { Stop-Process -Id ([int]$process.ProcessId) -Force -ErrorAction SilentlyContinue }
  $deadline = [DateTime]::UtcNow.AddSeconds(20)
  while ([DateTime]::UtcNow -lt $deadline) {
    if (@(Get-AppMainProcesses).Count -eq 0) { return }
    Start-Sleep -Milliseconds 500
  }
  if ($BestEffort) { throw "DAEX did not close within 20 s." }
  Fail "DAEX did not close within 20 s."
}

function Wait-AppRunning([string]$Phase) {
  $deadline = [DateTime]::UtcNow.AddSeconds(90)
  while ([DateTime]::UtcNow -lt $deadline) {
    if (@(Get-AppMainProcesses).Count -gt 0) { return }
    Start-Sleep -Seconds 1
  }
  Fail "${Phase}: the installer did not reopen DAEX within 90 s (it runs with --force-run, as the updater starts it)."
}

function Get-ChannelSupervisors {
  $prefixes = @(Get-ChannelLauncherPrefixes "stable")
  return @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object { Test-IsChannelSupervisorProcess $_ $prefixes })
}

function Get-InstalledDisplayVersion {
  $entries = @(Get-InstalledProductEntries "DAEX")
  if ($entries.Count -ne 1) { Fail "expected one installed DAEX in Apps, found $($entries.Count)." }
  return [string]$entries[0].DisplayVersion
}

function Invoke-Installer([string]$Path, [string[]]$Arguments, [string]$Label) {
  try {
    Invoke-SilentInstaller $Path $Arguments -InstallerOnly
  } catch {
    Fail "$Label ($([IO.Path]::GetFileName($Path)) $($Arguments -join ' ')): $($_.Exception.Message) An installer that refuses an update exits nonzero: the old uninstaller could not stop the background service, or the setup step failed."
  }
}

# ---------------------------------------------------------------- the brain

# Waits for a settled brain of $Version that is not $PreviousPid: the same
# pid answers for 10 s, under a supervisor, with a startup entry. The app can
# replace the brain soon after it opens, and a brain mid-replace drops the
# CLI's connection. `runtime status` only asks; it never starts or repairs the
# service, so the brain it finds is the one the app or the service started. A
# status call that hangs or misses a busy brain counts as "not up yet".
function Wait-SettledBrain([string]$Version, [int]$PreviousPid, [string]$Phase) {
  $deadline = [DateTime]::UtcNow.AddSeconds($brainTimeoutSeconds)
  $candidatePid = 0
  $candidateSince = $null
  $last = $null
  $supervisors = 0
  $entries = 0
  while ([DateTime]::UtcNow -lt $deadline) {
    $last = Invoke-Cli @("runtime", "status", "--json") 60
    $status = $last.Json
    $supervisors = @(Get-ChannelSupervisors).Count
    $entries = @(Get-ChannelStartupEntryNames "stable").Count
    $answered = $status -and $status.running -eq $true -and [string]$status.version -eq $Version -and [int]$status.pid -ne $PreviousPid
    if ($answered -and $supervisors -gt 0 -and $entries -gt 0) {
      if ($candidatePid -ne [int]$status.pid) {
        $candidatePid = [int]$status.pid
        $candidateSince = [DateTime]::UtcNow
      } elseif (([DateTime]::UtcNow - $candidateSince).TotalSeconds -ge 10) {
        return $status
      }
    } else {
      $candidatePid = 0
    }
    Start-Sleep -Seconds 2
  }
  Fail "${Phase}: no $Version brain settled under its background service within $brainTimeoutSeconds s (supervisors $supervisors, startup entries $entries). Last status:`n$(Format-CliResult $last)"
}

# Every brain of this install (`ADE.exe ...\cli.cjs serve`), whichever pid a
# record or `runtime status` names.
function Get-BrainProcesses {
  return @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
    (Test-IsInstalledAppProcess $_ $normalizedAppExe) -and ([string]$_.CommandLine -match 'cli\.cjs')
  })
}

# The check the app runs before it starts the installer. A refusal, or a check
# slower than the app's budget, is a refused update: the app keeps the old
# version and says it could not update.
function Invoke-PreUpdateCheck([string]$FromVersion, [string]$Phase) {
  $brainPid = [int](Wait-SettledBrain $FromVersion 0 "${Phase}, before the update").pid
  $supervisorPids = @(Get-ChannelSupervisors | ForEach-Object { [int]$_.ProcessId })
  $timer = [Diagnostics.Stopwatch]::StartNew()
  $result = Invoke-Cli @("runtime", "uninstall-service", "--json") $prepareBudgetSeconds
  $elapsed = "{0:N1}" -f $timer.Elapsed.TotalSeconds
  if ($result.TimedOut) {
    Fail "${Phase}: the pre-update brain check (uninstallRuntimeService) took longer than the app's $prepareBudgetSeconds s update budget, so the app would refuse the update."
  }
  if ($result.ExitCode -ne 0 -or -not $result.Json -or $result.Json.ok -ne $true) {
    $message = if ($result.Json -and $result.Json.message) { [string]$result.Json.message } else { Format-CliResult $result }
    Fail "${Phase}: the pre-update brain check refused the update after $elapsed s (uninstallRuntimeService, which the app runs before it starts the installer): $message"
  }
  $deadline = [DateTime]::UtcNow.AddSeconds(30)
  while ($true) {
    $brainsLeft = @(Get-BrainProcesses)
    $supervisorsLeft = @(Get-ChannelSupervisors | Where-Object { $supervisorPids -contains [int]$_.ProcessId })
    $entriesLeft = @(Get-ChannelStartupEntryNames "stable")
    if ($brainsLeft.Count -eq 0 -and $supervisorsLeft.Count -eq 0 -and $entriesLeft.Count -eq 0) { break }
    if ([DateTime]::UtcNow -gt $deadline) {
      Fail "${Phase}: the pre-update check answered ok, but 30 s later brains left=$($brainsLeft.Count) (pids $(@($brainsLeft | ForEach-Object { $_.ProcessId }) -join ', ')), supervisors left=$($supervisorsLeft.Count), startup entries left=$($entriesLeft.Count)."
    }
    Start-Sleep -Milliseconds 500
  }
  Write-Step "${Phase}: pre-update check stopped the brain ($brainPid answered before it), its supervisor and its startup entry in $elapsed s."
  return $brainPid
}

# ---------------------------------------------------------------- the data

function Assert-SeededData([string]$Phase) {
  $projects = Invoke-CliOk @("projects", "list", "--json")
  if (-not (@($projects.Json) | Where-Object { [string]$_.projectId -eq $script:projectId })) {
    Fail "${Phase}: project $script:projectId ($project) is no longer in the project list:`n$($projects.Stdout.Trim())"
  }
  $chats = Invoke-CliOk @("chat", "list", "--project-root", $project, "--json")
  if (-not (@($chats.Json) | Where-Object { [string]$_.sessionId -eq $script:chatId })) {
    Fail "${Phase}: chat $script:chatId is no longer in the project's chat list:`n$($chats.Stdout.Trim())"
  }
}

function Add-SeedData {
  & git -C $project init -q
  & git -C $project -c user.email=ci@daex.invalid -c user.name="DAEX CI" commit -q --allow-empty -m init
  $gitExit = $LASTEXITCODE
  $global:LASTEXITCODE = 0
  if ($gitExit -ne 0) { Fail "could not create the test git project in $project." }

  [void](Invoke-CliOk @("init", $project, "--json"))
  $projects = Invoke-CliOk @("projects", "list", "--json")
  $normalizedProject = $project.TrimEnd("\")
  $entry = @($projects.Json) | Where-Object {
    try { [string]::Equals([IO.Path]::GetFullPath([string]$_.rootPath).TrimEnd("\"), $normalizedProject, [StringComparison]::OrdinalIgnoreCase) } catch { $false }
  } | Select-Object -First 1
  if (-not $entry) { Fail "the stable did not list the project it added:`n$($projects.Stdout.Trim())" }
  $script:projectId = [string]$entry.projectId

  $lanes = Invoke-CliOk @("lanes", "list", "--project-root", $project, "--json")
  $laneId = [string](@($lanes.Json.lanes) | Select-Object -First 1).id
  if ([string]::IsNullOrWhiteSpace($laneId)) { Fail "the stable listed no lane for the project:`n$($lanes.Stdout.Trim())" }

  # The stable's own model list, so no model name is fixed here. Making a
  # chat without a prompt starts nothing and needs no sign-in.
  $models = @((Invoke-CliOk @("chat", "models", "--project-root", $project, "--provider", "claude", "--json")).Json)
  $model = @($models | Where-Object { $_.isDefault -eq $true }) + $models | Select-Object -First 1
  if (-not $model -or [string]::IsNullOrWhiteSpace([string]$model.modelId)) { Fail "the stable listed no Claude model to make a chat with." }
  $chat = Invoke-CliOk @("chat", "create", "--project-root", $project, "--lane", $laneId, "--provider", "claude", "--model", [string]$model.modelId, "--json")
  $script:chatId = [string]$chat.Json.id
  if ([string]::IsNullOrWhiteSpace($script:chatId)) { Fail "the stable made no chat:`n$($chat.Stdout.Trim())" }
}

function Write-FailureDiagnostics {
  foreach ($dataHome in @(Get-ChannelHomeSpellings "stable")) {
    if (-not (Test-Path -LiteralPath $dataHome)) { continue }
    $logs = @(Get-ChildItem -LiteralPath $dataHome -Recurse -File -Include "*.log", "*.jsonl" -ErrorAction SilentlyContinue |
      Sort-Object LastWriteTime -Descending | Select-Object -First 3)
    foreach ($log in $logs) {
      Write-Host "----- last lines of $($log.FullName)"
      Get-Content -LiteralPath $log.FullName -Tail 40 -ErrorAction SilentlyContinue | ForEach-Object { Write-Host $_ }
    }
  }
}

try {
  # ------------------------------------------------------------ the stable
  $releaseUrl = if ($FromTag) { "https://api.github.com/repos/$Repository/releases/tags/$FromTag" } else { "https://api.github.com/repos/$Repository/releases/latest" }
  $headers = @{ "User-Agent" = "daex-release-smoke"; Accept = "application/vnd.github+json" }
  $token = if ($env:GH_TOKEN) { $env:GH_TOKEN } else { $env:GITHUB_TOKEN }
  if ($token) { $headers.Authorization = "Bearer $token" }
  $release = Invoke-RestMethod -Uri $releaseUrl -Headers $headers
  $installerAsset = @($release.assets | Where-Object { $_.name -match '^DAEX-.+-win-x64\.exe$' })
  $feedAsset = @($release.assets | Where-Object { $_.name -eq "latest.yml" })
  if ($installerAsset.Count -ne 1 -or $feedAsset.Count -ne 1) {
    Fail "release $($release.tag_name) has $($installerAsset.Count) Windows installers and $($feedAsset.Count) latest.yml; expected one of each."
  }
  $stableInstaller = Join-Path $downloadDir $installerAsset[0].name
  $feedPath = Join-Path $downloadDir "latest.yml"
  # Release files are public; the token is only for the API.
  Invoke-WebRequest -Uri $feedAsset[0].browser_download_url -OutFile $feedPath -UseBasicParsing
  Invoke-WebRequest -Uri $installerAsset[0].browser_download_url -OutFile $stableInstaller -UseBasicParsing
  $feed = Get-Content -LiteralPath $feedPath -Raw
  $stableVersion = [regex]::Match($feed, '(?m)^version:\s*(\S+)\s*$').Groups[1].Value
  $feedPathName = [regex]::Match($feed, '(?m)^path:\s*(\S+)\s*$').Groups[1].Value
  $feedSha512 = [regex]::Match($feed, '(?m)^sha512:\s*(\S+)\s*$').Groups[1].Value
  if ($feedPathName -ne $installerAsset[0].name -or [string]::IsNullOrWhiteSpace($feedSha512) -or [string]::IsNullOrWhiteSpace($stableVersion)) {
    Fail "latest.yml of $($release.tag_name) does not describe $($installerAsset[0].name)."
  }
  $stream = [IO.File]::OpenRead($stableInstaller)
  try { $actualSha512 = [Convert]::ToBase64String([Security.Cryptography.SHA512]::Create().ComputeHash($stream)) } finally { $stream.Dispose() }
  if ($actualSha512 -ne $feedSha512) { Fail "$($installerAsset[0].name) does not match the sha512 in its latest.yml." }
  $signature = Get-AuthenticodeSignature -LiteralPath $stableInstaller
  if ($signature.Status -ne "Valid") { Fail "$($installerAsset[0].name) is not validly signed: $($signature.Status) $($signature.StatusMessage)" }
  Write-Step "Updating $($release.tag_name) ($stableVersion) to $newVersion; downloaded and verified $($installerAsset[0].name)."

  Invoke-Installer $stableInstaller @("/S") "The $stableVersion installer"
  $installedVersion = Get-InstalledDisplayVersion
  if ($installedVersion -ne $stableVersion) { Fail "the $stableVersion installer registered version $installedVersion." }
  Start-Process -FilePath $appExe
  Wait-AppRunning "Opening $stableVersion"
  $status = Wait-SettledBrain $stableVersion 0 "Opening $stableVersion"
  Write-Step "Installed and opened $stableVersion; its brain $($status.pid) is running."

  Add-SeedData
  Assert-SeededData "Before the update"
  Write-Step "Added project $script:projectId and chat $script:chatId with the $stableVersion CLI."

  # ------------------------------------------------------------ the updates
  $updates = @(
    @{ From = $stableVersion; Name = "Update 1 ($stableVersion to $newVersion)" },
    @{ From = $newVersion; Name = "Update 2 ($newVersion to $newVersion)" }
  )
  foreach ($update in $updates) {
    $updateName = $update.Name
    $phaseTimer = [Diagnostics.Stopwatch]::StartNew()
    Stop-App
    $oldBrainPid = Invoke-PreUpdateCheck $update.From $updateName
    Invoke-Installer $newInstaller @("--updated", "/S", "--force-run") "${updateName}: the update installer"
    Write-Step "${updateName}: the installer finished."
    Wait-AppRunning $updateName
    $status = Wait-SettledBrain $newVersion $oldBrainPid $updateName
    $installedVersion = Get-InstalledDisplayVersion
    if ($installedVersion -ne $newVersion) { Fail "${updateName}: Apps lists DAEX $installedVersion, not $newVersion." }
    if ($status.desktopAppVersion -and [string]$status.desktopAppVersion -ne $newVersion) {
      Fail "${updateName}: the brain reports the installed app as $($status.desktopAppVersion), not $newVersion."
    }
    $startupEntries = @(Get-ChannelStartupEntryNames "stable")
    if ($startupEntries.Count -ne 1) { Fail "${updateName}: expected one background service startup entry after the update, found $($startupEntries.Count)." }
    Assert-SeededData $updateName
    Write-Step ("{0}: passed in {1:N1} s; brain {2} runs {3}, the project and the chat are there." -f $updateName, $phaseTimer.Elapsed.TotalSeconds, $status.pid, $newVersion)
  }
} catch {
  Write-FailureDiagnostics
  throw
} finally {
  try { Stop-App -BestEffort } catch { Write-Warning "Could not close DAEX for cleanup: $($_.Exception.Message)" }
  if (Test-Path -LiteralPath $uninstaller -PathType Leaf) {
    try {
      $process = Start-Process -FilePath $uninstaller -ArgumentList @("/S") -Wait -PassThru -WindowStyle Hidden
      if ($process.ExitCode -ne 0) { Write-Warning "Cleanup uninstall exited with code $($process.ExitCode)." }
    } catch {
      Write-Warning "Cleanup uninstall failed: $($_.Exception.Message)"
    }
  }
  # Every data folder now holds only this smoke's data.
  foreach ($folder in $dataFolders) {
    if (Test-Path -LiteralPath $folder) {
      try { Remove-Item -LiteralPath $folder -Recurse -Force } catch { Write-Warning "Could not remove the smoke's DAEX data in ${folder}: $($_.Exception.Message)" }
    }
  }
  Remove-Item -LiteralPath $WorkDir -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Step "Windows update-over-stable smoke passed: $stableVersion to $newVersion and $newVersion to itself, with the app's pre-update check, the updater's installer arguments, the brain back on $newVersion, and the project and chat kept."
$global:LASTEXITCODE = 0
