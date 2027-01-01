<#
.SYNOPSIS
  Registers (or removes) the scheduled task that starts the agent-bus broker
  when you log on.

.DESCRIPTION
  Task "agent-bus broker", for the current user only (no admin rights):
    - trigger: at your logon
    - action: hidden Windows PowerShell running scripts\run-broker.ps1, which
      starts the broker with file logging and restarts it after a crash
    - one instance at a time, no time limit, runs on battery
    - normal CPU and disk priority, not Task Scheduler's lower default
  It reads SLACK_*, AGENT_BUS_TOKEN_* etc. from your user environment when it
  starts. Logs: %LOCALAPPDATA%\agent-bus\logs (or AGENT_BUS_DATA_DIR\logs).

  Stop any broker you started by hand before -StartNow; only one can hold
  the port.

.PARAMETER StartNow
  Start the task right after registering it.

.PARAMETER Restart
  Stop the task and the broker it started, then start it again: picks up new
  code and changed environment variables. Doesn't touch a broker you started
  by hand with npm run broker.

.PARAMETER Uninstall
  Stop the task and its broker, and remove the task.

.PARAMETER Update
  Update the running broker to the newest commit on the default branch: check
  the checkout, download the new commit, stop the broker and remove the task,
  back up the database, move to the new commit, install the packages the
  lockfile lists, check them, then register and start the task again. The
  first failure stops it and says what state the broker is in. Keeps the last
  three backups it made. README "Updating a running broker" has the details.

.EXAMPLE
  .\scripts\install-task.ps1 -WhatIf
  .\scripts\install-task.ps1 -StartNow
  .\scripts\install-task.ps1 -Restart
  .\scripts\install-task.ps1 -Uninstall
  .\scripts\install-task.ps1 -Update -WhatIf
  .\scripts\install-task.ps1 -Update
#>
[CmdletBinding(SupportsShouldProcess)]
param([switch]$StartNow, [switch]$Restart, [switch]$Uninstall, [switch]$Update)

# Commands that are module functions (the ScheduledTasks ones, Get-FileHash)
# don't see this, so they also get -ErrorAction Stop where a failure matters.
$ErrorActionPreference = 'Stop'

$TaskName = 'agent-bus broker'
$Repo     = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$Runner   = Join-Path $Repo 'scripts\run-broker.ps1'
# Windows PowerShell even when this script runs in pwsh: it's always installed.
$Shell    = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$User     = "$env:USERDOMAIN\$env:USERNAME"
$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue -ErrorVariable lookup

# The broker the task started: run-broker.ps1 passes the absolute path of
# main.ts, unlike npm run broker (relative), so hand-started brokers don't match.
function Get-TaskBroker {
    $main = (Join-Path $Repo 'src\broker\main.ts').ToLowerInvariant()
    @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
        Where-Object { $_.CommandLine -and $_.CommandLine.ToLowerInvariant().Contains($main) })
}

# The hidden launcher(s) running run-broker.ps1.
function Get-TaskLauncher {
    $runner = $Runner.ToLowerInvariant()
    @(Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" |
        Where-Object { $_.CommandLine -and $_.CommandLine.ToLowerInvariant().Contains($runner) })
}

# Stops the launcher first (it would otherwise restart node), waits for it to
# exit, then stops the broker and waits for the port to be free.
# Stop-ScheduledTask returns before Windows has ended the launcher, so the
# launcher is also stopped by process ID.
function Stop-TaskBroker {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    foreach ($process in Get-TaskLauncher) {
        Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue
        Wait-Process -Id $process.ProcessId -Timeout 10 -ErrorAction SilentlyContinue
        Write-Host "stopped  launcher (powershell pid $($process.ProcessId))"
    }
    foreach ($process in Get-TaskBroker) {
        Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue
        Wait-Process -Id $process.ProcessId -Timeout 10 -ErrorAction SilentlyContinue
        Write-Host "stopped  broker (node pid $($process.ProcessId))"
    }
}

# Runs a native program and throws if it fails: $ErrorActionPreference doesn't
# cover exit codes. 'Continue' here keeps progress on stderr from counting as
# an error when the caller redirects this script's output.
function Invoke-Native([string]$Program, [string[]]$Arguments) {
    $ErrorActionPreference = 'Continue'
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Program $($Arguments -join ' ') exited with code $LASTEXITCODE" }
}

function Invoke-Git { Invoke-Native 'git' (@('-C', $Repo) + $args) }

# Any broker, including one started by hand (npm run broker uses a relative path).
function Get-AnyBroker {
    @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
        Where-Object { $_.CommandLine -match 'broker[\\/]main\.ts' })
}

function Get-DatabaseFile([string]$Folder) {
    @(Get-ChildItem -LiteralPath $Folder -Filter 'bus.db*' -File -Force | Sort-Object Name)
}

# One line per database file with its hash, to compare two folders.
function Get-DatabaseHash([string]$Folder) {
    (Get-DatabaseFile $Folder | ForEach-Object {
        "$($_.Name) $((Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256 -ErrorAction Stop).Hash)"
    }) -join "`n"
}

# The backups -Update made, newest first. They're recognised by name and by
# holding only what a backup holds, so backups made by hand, replaced-* folders
# and anything with other files in it are never listed.
function Get-UpdateBackup([string]$Folder) {
    if (-not (Test-Path -LiteralPath $Folder)) { return }
    Get-ChildItem -LiteralPath $Folder -Directory -Force |
        Where-Object {
            if ($_.Name -notmatch '^update-\d{4}-\d{2}-\d{2}-\d{6}$') { return $false }
            if ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) { return $false }
            $items = @(Get-ChildItem -LiteralPath $_.FullName -Force)
            $names = @($items | ForEach-Object { $_.Name })
            $other = @($items | Where-Object {
                $_.PSIsContainer -or ($_.Name -ne 'commit.txt' -and $_.Name -notlike 'bus.db*')
            })
            $other.Count -eq 0 -and $names -contains 'bus.db' -and $names -contains 'commit.txt'
        } |
        Sort-Object Name -Descending
}

# After an update that failed, the last backup still matches the database.
function Get-MatchingBackup([string]$Data, [string]$Backups) {
    if (@(Get-TaskBroker).Count -gt 0) { return }
    $last = @(Get-UpdateBackup $Backups)[0]
    if ($last -and (Get-DatabaseHash $last.FullName) -eq (Get-DatabaseHash $Data)) { $last.FullName }
}

# The commit the last broker ran, which is older than HEAD if someone pulled
# since. The reflog says what HEAD was when the broker started or, if none is
# running, when the database was last written.
function Get-BrokerCommit([string]$Data, [string]$Matching) {
    $running = @(Get-TaskBroker | Sort-Object CreationDate)
    if ($running.Count -gt 0) {
        $when = $running[0].CreationDate
    } else {
        # A backup that matches the database already names the right commit.
        if ($Matching) { return (Get-Content -LiteralPath (Join-Path $Matching 'commit.txt') -TotalCount 1) }
        $when = (Get-DatabaseFile $Data | Sort-Object LastWriteTime -Descending)[0].LastWriteTime
    }
    $stamp = $when.ToString('yyyy-MM-ddTHH:mm:sszzz', [cultureinfo]::InvariantCulture)
    Invoke-Git rev-parse --verify "HEAD@{$stamp}"
}

# The value the task's broker gets: from the user environment, or else the
# machine's. Either may have changed since this window opened.
function Get-WindowsVariable([string]$Name) {
    'HKCU:\Environment', 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Environment' |
        ForEach-Object { (Get-ItemProperty -LiteralPath $_ -Name $Name -ErrorAction SilentlyContinue).$Name } |
        Where-Object { $_ } | Select-Object -First 1
}

function Update-Broker {
    $data    = if ($env:AGENT_BUS_DATA_DIR) { $env:AGENT_BUS_DATA_DIR } else { Join-Path $env:LOCALAPPDATA 'agent-bus' }
    $backups = Join-Path $data 'backups'
    $workers = Join-Path $Repo 'workers\claude-acp'
    $keep    = 3
    $backup  = $null

    $step  = 'check the checkout'
    $state = 'The broker was not touched, and neither were the code, packages and database.'
    try {
        $state += if (@(Get-TaskBroker).Count -gt 0) {
            " The task's broker is running."
        } else {
            " The task's broker is not running. If an earlier -Update failed, what it said still applies."
        }
        $remoteHead = @(Invoke-Git ls-remote --symref origin HEAD)[0]
        if ($remoteHead -notmatch '^ref: refs/heads/(\S+)\s+HEAD$') { throw "can't tell the default branch of origin" }
        $default = $Matches[1]
        $branch  = Invoke-Git rev-parse --abbrev-ref HEAD
        if ($branch -ne $default) { throw "the checkout is on '$branch', not on '$default'" }
        $dirty = @(Invoke-Git status --porcelain --untracked-files=normal)
        if ($dirty.Count -gt 0) { throw "the checkout has uncommitted changes:`n$($dirty -join "`n")" }

        $step = 'check the broker and its database'
        $lookup = @($lookup | Where-Object { $_ -and $_.CategoryInfo.Category -ne 'ObjectNotFound' })
        if ($lookup.Count -gt 0) { throw "can't look up the scheduled task: $($lookup[0])" }
        $byHand = @(Get-AnyBroker | Where-Object { @(Get-TaskBroker | ForEach-Object { $_.ProcessId }) -notcontains $_.ProcessId })
        if ($byHand.Count -gt 0) {
            throw "a broker the task didn't start is running (node pid $(@($byHand | ForEach-Object { $_.ProcessId }) -join ', ')); stop it with Ctrl+C first"
        }
        if (-not (Test-Path -LiteralPath (Join-Path $data 'bus.db'))) { throw "no bus.db in $data" }
        $userData = Get-WindowsVariable AGENT_BUS_DATA_DIR
        if (-not $userData) { $userData = Join-Path $env:LOCALAPPDATA 'agent-bus' }
        if ($userData.TrimEnd('\', '/') -ne $data.TrimEnd('\', '/')) {
            throw "this window uses the data folder $data, but your Windows environment settings say $userData; fix AGENT_BUS_DATA_DIR or open a new window"
        }
        $matching  = Get-MatchingBackup $data $backups
        $oldCommit = Get-BrokerCommit $data $matching
        if ($oldCommit -notmatch '^[0-9a-f]{40,64}$') { throw "can't tell which commit the broker ran" }

        $step = 'download the new commit'
        Invoke-Git fetch origin $default | Out-Host
        $target = Invoke-Git rev-parse --verify "refs/remotes/origin/$default"
        $ahead = @(Invoke-Git rev-list "$target..HEAD")
        if ($ahead.Count -gt 0) { throw "'$default' has $($ahead.Count) commit(s) that origin doesn't" }
        $head = Invoke-Git rev-parse HEAD

        Write-Host "from     $oldCommit"
        Write-Host "to       $target"
        if (-not $PSCmdlet.ShouldProcess($TaskName, 'Stop, back up the database, update code and packages, start again')) { return }
        # -Confirm asked once, above; don't ask again for each file.
        $ConfirmPreference = 'None'

        # Starting again is only safe on the code that last ran: newer code
        # would migrate the database.
        $again = if ($head -eq $oldCommit) {
            'To run the old version again: .\scripts\install-task.ps1 -StartNow'
        } elseif ($matching) {
            "Don't start it yet: the checkout is already newer than the commit the broker ran. The backup $matching matches the database."
        } else {
            "Don't start it yet: the checkout is already newer than the commit the broker ran, and there's no backup."
        }

        $step  = 'stop the broker'
        $state = "The broker may be stopped and its task removed. Code, packages and database are unchanged. $again"
        Stop-TaskBroker
        if ($existing) { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction Stop }
        $left = @(Get-AnyBroker) + @(Get-TaskLauncher)
        if ($left.Count -gt 0) {
            throw "a broker or its launcher is still running (pid $(@($left | ForEach-Object { $_.ProcessId }) -join ', '))"
        }
        # Windows hides the command line of an elevated process, so also check
        # that nothing has the database open: this fails if anything does.
        foreach ($file in Get-DatabaseFile $data) { [IO.File]::Open($file.FullName, 'Open', 'Read', 'None').Dispose() }
        Write-Host "stopped  $TaskName"

        $step  = 'back up the database'
        $state = "The broker is stopped and its task removed. Code, packages and database are unchanged. $again"
        $name    = 'update-' + (Get-Date).ToString('yyyy-MM-dd-HHmmss', [cultureinfo]::InvariantCulture)
        $partial = Join-Path $backups "$name.partial"
        New-Item -ItemType Directory -Path $partial | Out-Null
        foreach ($file in Get-DatabaseFile $data) { Copy-Item -LiteralPath $file.FullName -Destination $partial }
        Set-Content -LiteralPath (Join-Path $partial 'commit.txt') -Value $oldCommit -Encoding ASCII
        if (-not (Test-Path -LiteralPath (Join-Path $partial 'bus.db'))) { throw "no bus.db in $partial" }
        if ((Get-DatabaseHash $partial) -ne (Get-DatabaseHash $data)) { throw "the copy in $partial differs from the database" }
        if ((Get-Content -LiteralPath (Join-Path $partial 'commit.txt') -TotalCount 1) -ne $oldCommit) { throw "commit.txt in $partial is wrong" }
        # Only a verified backup gets the final name.
        Rename-Item -LiteralPath $partial -NewName $name
        $backup = Join-Path $backups $name
        Write-Host "backup   $backup"

        $stopped = "The broker is stopped and its task removed. The database is unchanged, with a verified backup in $backup. " +
            'Fix the problem and run -Update again, or see README "Going back to a backup".'

        $step  = 'update the code'
        $state = "$stopped Don't start the broker by hand: the code may be new and the packages old."
        Invoke-Git merge --ff-only $target | Out-Host
        if ((Invoke-Git rev-parse HEAD) -ne $target) { throw "the checkout isn't at $target" }

        $step  = 'install packages'
        $state = "$stopped Don't start the broker by hand: the code is new and the packages may not match it."
        Push-Location -LiteralPath $Repo
        try {
            Invoke-Native 'npm.cmd' @('ci') | Out-Host
            $folders = @($Repo)
            if (Test-Path -LiteralPath (Join-Path $workers 'node_modules')) {
                $step = 'install worker packages (if it keeps failing, run npm run workers:install before the next -Update)'
                Invoke-Native 'npm.cmd' @('run', 'workers:install') | Out-Host
                $folders += $workers
            } else {
                Write-Host 'skipped  worker packages: not installed here (npm run workers:install adds them)'
            }

            $step = 'check the packages against the lockfile'
            Invoke-Native 'node' (@('scripts\check-packages.ts') + $folders) | Out-Host
            $dirty = @(Invoke-Git status --porcelain --untracked-files=normal)
            if ($dirty.Count -gt 0) { throw "installing changed the checkout:`n$($dirty -join "`n")" }
        } finally {
            Pop-Location
        }

        $step  = 'start the broker'
        $state = "The broker may not be running. Code and packages are up to date, with a verified backup in $backup. " +
            'Try .\scripts\install-task.ps1 -StartNow'
        # The new commit's own script, in case it registers the task differently.
        & (Join-Path $Repo 'scripts\install-task.ps1') -StartNow

        $step  = 'delete old backups'
        $state = "The update itself is done and the broker was started; check it as in README ""Updating a running broker"". The new backup is $backup."
        $old = @(Get-UpdateBackup $backups | Where-Object { $_.Name -ne $name } | Select-Object -Skip ($keep - 1))
        foreach ($folder in $old) {
            Remove-Item -LiteralPath $folder.FullName -Recurse -Force
            Write-Host "deleted  old backup $($folder.Name)"
        }
    } catch {
        throw "Update stopped at: $step.`n$($_.Exception.Message)`n$state"
    }

    $log = Join-Path $data "logs\broker-$((Get-Date).ToString('yyyy-MM-dd', [cultureinfo]::InvariantCulture)).log"
    $port = Get-WindowsVariable AGENT_BUS_PORT
    if (-not $port) { $port = 47823 }
    Write-Host ''
    Write-Host 'The task was started, but nothing has checked the broker yet. Within a minute:'
    Write-Host '  Health: this PowerShell command (not a Slack one) shows ok True and slack connected:'
    Write-Host "         Invoke-RestMethod `"http://127.0.0.1:$port/health`" -Headers @{ Authorization = `"Bearer `$env:AGENT_BUS_TOKEN_CLAUDE`" }"
    Write-Host "  Log:   a new 'agent-bus broker listening' line and no errors after it, in"
    Write-Host "         $log"
    Write-Host "         No new line? See launcher.log in the same folder."
    Write-Host "  Backup of the old database (private: it holds every message): $backup"
}

if ($Update) {
    if ($StartNow -or $Restart -or $Uninstall) { throw "-Update can't be combined with -StartNow, -Restart or -Uninstall" }
    Update-Broker
    return
}

if ($Uninstall -or $Restart) {
    if (-not $existing) {
        Write-Host "not installed: $TaskName (run without -Uninstall/-Restart to register it)"
        return
    }
    if ($Uninstall) {
        if ($PSCmdlet.ShouldProcess($TaskName, 'Stop broker and remove scheduled task')) {
            Stop-TaskBroker
            Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction Stop
            Write-Host "removed  $TaskName"
        }
    } elseif ($PSCmdlet.ShouldProcess($TaskName, 'Stop broker and start the task again')) {
        Stop-TaskBroker
        Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop
        Write-Host "started  $TaskName (check the log: $env:LOCALAPPDATA\agent-bus\logs)"
    }
    return
}

$arguments = "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$Runner`""
$action    = New-ScheduledTaskAction -Execute $Shell -Argument $arguments -WorkingDirectory $Repo
$trigger   = New-ScheduledTaskTrigger -AtLogOn -User $User
# Without -Priority a task gets 7, a background one: on a busy computer the
# broker then answers hooks too late (#496). 5 is normal, and node inherits it.
$settings  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew `
    -Priority 5
$principal = New-ScheduledTaskPrincipal -UserId $User -LogonType Interactive -RunLevel Limited
$task      = New-ScheduledTask -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
    -Description 'Starts the agent-bus broker (Slack + local MCP endpoint) at logon. Installed by agent-bus scripts\install-task.ps1.'

$verb = if ($existing) { 'Update' } else { 'Register' }
$done = if ($existing) { 'updated' } else { 'registered' }
if ($PSCmdlet.ShouldProcess($TaskName, "$verb scheduled task")) {
    Register-ScheduledTask -TaskName $TaskName -InputObject $task -Force -ErrorAction Stop | Out-Null
    Write-Host "$done $TaskName"
} else {
    Write-Host "would $($verb.ToLower()) '$TaskName' for $User"
    Write-Host "  at logon: $Shell $arguments"
    Write-Host "  working directory: $Repo"
}

if ($StartNow -and $PSCmdlet.ShouldProcess($TaskName, 'Start scheduled task')) {
    Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop
    Write-Host "started  $TaskName (check the log: $env:LOCALAPPDATA\agent-bus\logs)"
}
