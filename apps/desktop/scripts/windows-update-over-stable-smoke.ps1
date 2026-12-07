[CmdletBinding()]
param(
  # The installer this release built. It is installed over the last stable.
  [Parameter(Mandatory = $true)]
  [string]$InstallerPath,
  # The release to update from. Default: the latest public stable on GitHub.
  [string]$FromTag = "",
  [string]$Repository = $(if ($env:GITHUB_REPOSITORY) { $env:GITHUB_REPOSITORY } else { "arul28/DAEX" }),
  # Where the downloaded installer and the test project go. Default: a new temp folder.
  [string]$WorkDir = ""
)

# Updates the last public stable to this build the way a person's machine does,
# and fails when the update is refused or loses anything.
#
# A person updates in place: the running app stops its background service with
# `uninstallRuntimeService` (installWindows.ts), then electron-updater starts
# the new installer with `--updated /S --force-run` and quits. The installer
# runs the OLD uninstaller with `--updated` (customUnInstall: only the service
# stops), installs, and reopens DAEX, which starts the brain again. The fresh
# install smoke never ran that path, and a pre-update check that refused every
# update on slow PCs reached a beta.
#
# 1. Installs the last stable from its GitHub release (sha512 from its
#    latest.yml, the check the updater makes, and a valid Authenticode
#    signature), opens it, and adds a project and a chat with its CLI.
# 2. Update 1, stable to this build: closes the app, runs the stable's own
#    pre-update check (`daex runtime uninstall-service`, the same
#    `uninstallRuntimeService` the app runs before the installer), then this
#    installer with the updater's arguments.
# 3. Update 2, this build to this build: the same with this build's own check
#    and uninstaller, which the next release's update runs.
# After each update: the check did not refuse, the old brain and its
# supervisor stopped, the installer exited 0 and reopened DAEX, a new brain
# answers with this version, the installed version is this version, and the
# project and the chat are still there.
#
# Only the Stable product: a beta tag builds the same app (apply-build-track.mjs
# never changes productName), so it updates the same install. It refuses to run
# where DAEX is installed, and it moves existing DAEX data aside and puts it
# back at the end, so the last stable starts the way it does for a new user.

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
$runKey = "Registry::HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Run"
$uninstallRoot = "Registry::HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Uninstall"
$installerTimeoutSeconds = 600
$brainTimeoutSeconds = 180

if ((Test-Path -LiteralPath $appExe) -or (Test-Path -LiteralPath $uninstaller)) {
  Fail "DAEX is already installed in $installDir. This smoke installs an older DAEX and removes it at the end; run it only where DAEX is not installed."
}

if ([string]::IsNullOrWhiteSpace($WorkDir)) {
  $tempRoot = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
  $WorkDir = Join-Path $tempRoot ("daex-update-smoke-" + [Guid]::NewGuid().ToString("N").Substring(0, 8))
}
$WorkDir = [IO.Path]::GetFullPath($WorkDir)
$downloadDir = Join-Path $WorkDir "stable"
$project = Join-Path $WorkDir "project"
New-Item -ItemType Directory -Force -Path $downloadDir, $project | Out-Null

# ---------------------------------------------------------------- processes

function ConvertTo-ProcessArgument([string]$Value) {
  if ($Value -notmatch '[\s"]') { return $Value }
  return '"' + ($Value -replace '"', '\"') + '"'
}

# Runs the installed CLI (resources\ade-cli\bin\ade.cmd, what the terminal
# shim runs) and returns its exit code and output. It never throws on a
# nonzero exit: each caller says what a failure means.
function Invoke-Cli([string[]]$Arguments, [int]$TimeoutSeconds = 120) {
  $info = New-Object Diagnostics.ProcessStartInfo
  $info.FileName = $cliWrapper
  $info.Arguments = (@($Arguments | ForEach-Object { ConvertTo-ProcessArgument $_ })) -join " "
  $info.UseShellExecute = $false
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  $info.CreateNoWindow = $true
  $process = [Diagnostics.Process]::Start($info)
  $stdout = $process.StandardOutput.ReadToEndAsync()
  $stderr = $process.StandardError.ReadToEndAsync()
  $command = "daex $($Arguments -join ' ')"
  if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
    [void](Invoke-TaskKill ([string]$process.Id))
    Fail "$command did not finish within $TimeoutSeconds s."
  }
  $process.WaitForExit()
  # A child that kept the pipes open must not hang the smoke.
  [void][Threading.Tasks.Task]::WaitAll(@($stdout, $stderr), 10000)
  $outText = if ($stdout.IsCompleted) { $stdout.Result } else { "" }
  $errText = if ($stderr.IsCompleted) { $stderr.Result } else { "" }
  $json = $null
  $start = $outText.IndexOfAny([char[]]"{[")
  if ($start -ge 0) {
    try { $json = $outText.Substring($start) | ConvertFrom-Json } catch { $json = $null }
  }
  return [pscustomobject]@{ Command = $command; ExitCode = $process.ExitCode; Stdout = $outText; Stderr = $errText; Json = $json }
}

function Format-CliResult($Result) {
  return "$($Result.Command) exited $($Result.ExitCode).`nstdout: $($Result.Stdout.Trim())`nstderr: $($Result.Stderr.Trim())"
}

function Invoke-CliOk([string[]]$Arguments, [int]$TimeoutSeconds = 120) {
  $result = Invoke-Cli $Arguments $TimeoutSeconds
  if ($result.ExitCode -ne 0) { Fail (Format-CliResult $result) }
  return $result
}

# Starts an installer with the given arguments and waits for that process
# only: with --force-run it starts DAEX, which keeps running. Retries the one
# known first-install crash once, as the fresh install smoke does.
function Invoke-SilentInstaller([string]$Path, [string[]]$Arguments, [string]$Label) {
  for ($attempt = 1; ; $attempt++) {
    $startedAt = Get-Date
    $process = Start-Process -FilePath $Path -ArgumentList $Arguments -PassThru -WindowStyle Hidden
    # Reading the handle now keeps ExitCode readable after the process exits.
    $null = $process.Handle
    if (-not $process.WaitForExit($installerTimeoutSeconds * 1000)) {
      [void](Invoke-TaskKill ([string]$process.Id))
      Fail "$Label did not finish within $installerTimeoutSeconds s."
    }
    $code = $process.ExitCode
    if ($code -eq 0) { return }
    if ($code -eq $installerAccessViolation) { Write-InstallerCrashReport $startedAt }
    if ($code -ne $installerAccessViolation -or $attempt -ge 2) {
      Fail "$Label ($([IO.Path]::GetFileName($Path)) $($Arguments -join ' ')) exited with code $code. The installer exits nonzero when it refuses the update: the old uninstaller could not stop the background service, or the setup step failed."
    }
    Write-Warning "$Label crashed with an access violation; retrying once."
    Start-Sleep -Seconds 5
  }
}

# The app's own processes: the installed exe, not the brain (`ADE.exe
# ...\cli.cjs serve`) and not a process the brain started.
function Get-AppMainProcesses {
  $imageProcesses = @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object { Test-IsInstalledAppProcess $_ $normalizedAppExe })
  $imagePids = @($imageProcesses | ForEach-Object { [int]$_.ProcessId })
  return @($imageProcesses | Where-Object {
    $commandLine = [string]$_.CommandLine
    $commandLine -notmatch 'cli\.cjs' -and $commandLine -notmatch '--type=' -and $imagePids -notcontains [int]$_.ParentProcessId
  })
}

# Stands in for the app quitting after it started the installer. The brain
# lives under a supervisor that WMI created, outside the app's process tree,
# so /T on the app stops only the app and its own children.
function Stop-App {
  $mains = @(Get-AppMainProcesses)
  foreach ($main in $mains) { [void](Invoke-TaskKill ([string]$main.ProcessId)) }
  $deadline = [DateTime]::UtcNow.AddSeconds(20)
  while ([DateTime]::UtcNow -lt $deadline) {
    if (@(Get-AppMainProcesses).Count -eq 0) { return }
    Start-Sleep -Milliseconds 500
  }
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
  $prefixes = @(Get-ChannelHomeSpellings "stable" | ForEach-Object { Join-Path $_ "runtime\brain-service-" })
  return @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object { Test-IsChannelSupervisorProcess $_ $prefixes })
}

function Get-ChannelStartupEntries {
  if (-not (Test-Path -LiteralPath $runKey)) { return @() }
  $key = Get-Item -LiteralPath $runKey
  $globs = @(Get-ChannelHomeSpellings "stable" | ForEach-Object {
    "$([Management.Automation.WildcardPattern]::Escape((Join-Path $_ 'runtime\brain-service-')))*.ps1"
  })
  return @($key.GetValueNames() | Where-Object {
    $value = [string]$key.GetValue($_)
    [bool]($globs | Where-Object { $value -like "*$_*" })
  })
}

function Get-InstalledDisplayVersion {
  $entries = @(Get-ChildItem -LiteralPath $uninstallRoot -ErrorAction SilentlyContinue | ForEach-Object {
    Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue
  } | Where-Object { $_.DisplayName -eq "DAEX" })
  if ($entries.Count -ne 1) { Fail "expected one installed DAEX in Apps, found $($entries.Count)." }
  return [string]$entries[0].DisplayVersion
}

# ---------------------------------------------------------------- the brain

function Get-BrainStatus {
  return (Invoke-Cli @("runtime", "status", "--json") 60).Json
}

# Waits for a brain of $Version that is not $PreviousPid. `runtime status`
# only asks; it never starts or repairs the service, so the brain it finds is
# the one the app started.
function Wait-Brain([string]$Version, [int]$PreviousPid, [string]$Phase) {
  $deadline = [DateTime]::UtcNow.AddSeconds($brainTimeoutSeconds)
  $last = $null
  while ([DateTime]::UtcNow -lt $deadline) {
    $last = Invoke-Cli @("runtime", "status", "--json") 60
    $status = $last.Json
    if ($status -and $status.running -eq $true -and [string]$status.version -eq $Version -and [int]$status.pid -ne $PreviousPid) {
      return $status
    }
    Start-Sleep -Seconds 2
  }
  Fail "${Phase}: no $Version brain came back within $brainTimeoutSeconds s. Last status:`n$(Format-CliResult $last)"
}

function Test-ProcessIsBrain([int]$ProcessId) {
  $process = Get-CimInstance Win32_Process -Filter "ProcessId = $ProcessId" -ErrorAction Stop | Select-Object -First 1
  return [bool]($process -and (Test-IsInstalledAppProcess $process $normalizedAppExe) -and ([string]$process.CommandLine -match 'cli\.cjs'))
}

# The check the app runs before it starts the installer. A refusal here is a
# refused update: the app keeps the old version and says it could not update.
function Invoke-PreUpdateCheck([string]$Phase) {
  $before = Get-BrainStatus
  if (-not $before -or $before.running -ne $true) { Fail "${Phase}: no brain was running before the update." }
  $brainPid = [int]$before.pid
  $supervisorPids = @(Get-ChannelSupervisors | ForEach-Object { [int]$_.ProcessId })
  if ($supervisorPids.Count -eq 0 -or @(Get-ChannelStartupEntries).Count -eq 0) {
    Fail "${Phase}: the brain was not running as the background service (no supervisor or startup entry), so the update path cannot be tested."
  }
  $timer = [Diagnostics.Stopwatch]::StartNew()
  $result = Invoke-Cli @("runtime", "uninstall-service", "--json") 300
  $elapsed = "{0:N1}" -f $timer.Elapsed.TotalSeconds
  if ($result.ExitCode -ne 0 -or -not $result.Json -or $result.Json.ok -ne $true) {
    $message = if ($result.Json -and $result.Json.message) { [string]$result.Json.message } else { Format-CliResult $result }
    Fail "${Phase}: the pre-update brain check refused the update after $elapsed s (uninstallRuntimeService, which the app runs before it starts the installer): $message"
  }
  $deadline = [DateTime]::UtcNow.AddSeconds(30)
  while ($true) {
    $brainLeft = Test-ProcessIsBrain $brainPid
    $supervisorsLeft = @(Get-ChannelSupervisors | Where-Object { $supervisorPids -contains [int]$_.ProcessId })
    $entriesLeft = @(Get-ChannelStartupEntries)
    if (-not $brainLeft -and $supervisorsLeft.Count -eq 0 -and $entriesLeft.Count -eq 0) { break }
    if ([DateTime]::UtcNow -gt $deadline) {
      Fail "${Phase}: the pre-update check answered ok, but 30 s later brain $brainPid running=$brainLeft, supervisors left=$($supervisorsLeft.Count), startup entries left=$($entriesLeft.Count)."
    }
    Start-Sleep -Milliseconds 500
  }
  Write-Step "${Phase}: pre-update check stopped brain $brainPid and its supervisor in $elapsed s."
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

  $lanes = Invoke-CliOk @("lanes", "list", "--project-root", $project, "--text")
  $laneMatch = [regex]::Match($lanes.Stdout, '\(id: ([0-9a-f-]{36})\)')
  if (-not $laneMatch.Success) { Fail "the stable listed no lane for the project:`n$($lanes.Stdout.Trim())" }
  $laneId = $laneMatch.Groups[1].Value

  # The stable's own model list, so no model name is fixed here. Making a
  # chat without a prompt starts nothing and needs no sign-in.
  $models = @((Invoke-CliOk @("chat", "models", "--provider", "claude", "--json")).Json)
  $model = @($models | Where-Object { $_.isDefault -eq $true }) + $models | Select-Object -First 1
  if (-not $model -or [string]::IsNullOrWhiteSpace([string]$model.modelId)) { Fail "the stable listed no Claude model to make a chat with." }
  $chat = Invoke-CliOk @("chat", "create", "--project-root", $project, "--lane", $laneId, "--provider", "claude", "--model", [string]$model.modelId, "--json")
  $script:chatId = [string]$chat.Json.id
  if ([string]::IsNullOrWhiteSpace($script:chatId)) { Fail "the stable made no chat:`n$($chat.Stdout.Trim())" }
}

# ---------------------------------------------------------------- old data

# The fresh install smoke that runs before this one leaves this build's data
# behind. The last stable must start on the data it made itself, so every DAEX
# data folder is moved aside and put back at the end.
$dataFolders = @(@(Get-ChannelHomeSpellings "stable") + @(Join-Path $env:APPDATA "ADE") | Select-Object -Unique)
$movedAside = [System.Collections.Generic.List[object]]::new()
$stamp = Get-Date -Format "yyyyMMddHHmmss"

function Restore-DataFolders {
  foreach ($moved in $movedAside) {
    if (Test-Path -LiteralPath $moved.Original) {
      $removed = $false
      for ($try = 1; $try -le 5 -and -not $removed; $try++) {
        try {
          Remove-Item -LiteralPath $moved.Original -Recurse -Force -ErrorAction Stop
          $removed = $true
        } catch {
          Start-Sleep -Seconds 2
        }
      }
      if (-not $removed) {
        Write-Warning "Could not remove the smoke's $($moved.Original); the earlier one is kept at $($moved.Backup)."
        continue
      }
    }
    Move-Item -LiteralPath $moved.Backup -Destination $moved.Original
  }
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
  foreach ($folder in $dataFolders) {
    if (Test-Path -LiteralPath $folder) {
      $backup = "$folder.update-smoke-$stamp"
      Move-Item -LiteralPath $folder -Destination $backup
      $movedAside.Add([pscustomobject]@{ Original = $folder; Backup = $backup })
    }
  }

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

  Invoke-SilentInstaller $stableInstaller @("/S") "The $stableVersion installer"
  $installedVersion = Get-InstalledDisplayVersion
  if ($installedVersion -ne $stableVersion) { Fail "the $stableVersion installer registered version $installedVersion." }
  [void](Start-Process -FilePath $appExe -PassThru)
  Wait-AppRunning "Opening $stableVersion"
  $status = Wait-Brain $stableVersion 0 "Opening $stableVersion"
  Write-Step "Installed and opened $stableVersion; its brain $($status.pid) is running."

  Add-SeedData
  Assert-SeededData "Before the update"
  Write-Step "Added project $script:projectId and chat $script:chatId with the $stableVersion CLI."

  # ------------------------------------------------------------ the updates
  $updates = @(
    [pscustomobject]@{ Name = "Update 1 ($stableVersion to $newVersion)"; From = $stableVersion },
    [pscustomobject]@{ Name = "Update 2 ($newVersion to $newVersion)"; From = $newVersion }
  )
  foreach ($update in $updates) {
    $phaseTimer = [Diagnostics.Stopwatch]::StartNew()
    Stop-App
    $oldBrainPid = Invoke-PreUpdateCheck $update.Name
    Invoke-SilentInstaller $newInstaller @("--updated", "/S", "--force-run") "$($update.Name): the update installer"
    Write-Step "$($update.Name): the installer finished."
    Wait-AppRunning $update.Name
    $status = Wait-Brain $newVersion $oldBrainPid $update.Name
    $installedVersion = Get-InstalledDisplayVersion
    if ($installedVersion -ne $newVersion) { Fail "$($update.Name): Apps lists DAEX $installedVersion, not $newVersion." }
    if ($status.desktopAppVersion -and [string]$status.desktopAppVersion -ne $newVersion) {
      Fail "$($update.Name): the brain reports the installed app as $($status.desktopAppVersion), not $newVersion."
    }
    if (@(Get-ChannelStartupEntries).Count -ne 1) { Fail "$($update.Name): expected one background service startup entry after the update, found $(@(Get-ChannelStartupEntries).Count)." }
    Assert-SeededData $update.Name
    Write-Step ("{0}: passed in {1:N1} s; brain {2} runs {3}, the project and the chat are there." -f $update.Name, $phaseTimer.Elapsed.TotalSeconds, $status.pid, $newVersion)
  }
} catch {
  Write-FailureDiagnostics
  throw
} finally {
  try { Stop-App } catch { Write-Warning "Could not close DAEX for cleanup: $($_.Exception.Message)" }
  if (Test-Path -LiteralPath $uninstaller -PathType Leaf) {
    try {
      $process = Start-Process -FilePath $uninstaller -ArgumentList @("/S") -Wait -PassThru -WindowStyle Hidden
      if ($process.ExitCode -ne 0) { Write-Warning "Cleanup uninstall exited with code $($process.ExitCode)." }
    } catch {
      Write-Warning "Cleanup uninstall failed: $($_.Exception.Message)"
    }
  }
  try { Restore-DataFolders } catch { Write-Warning "Could not put the earlier DAEX data back: $($_.Exception.Message)" }
  Remove-Item -LiteralPath $WorkDir -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Step "Windows update-over-stable smoke passed: $stableVersion to $newVersion and $newVersion to itself, with the app's pre-update check, the updater's installer arguments, the brain back on $newVersion, and the project and chat kept."
$global:LASTEXITCODE = 0
