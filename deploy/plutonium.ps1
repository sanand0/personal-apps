# Run with -Mode Stage before Install. Install replaces the live release and restarts the AIChatViewer task.
param([ValidateSet('Stage','Install','Rollback')][string]$Mode = 'Stage', [string]$Backup, [switch]$KeepBackups)
$ErrorActionPreference = 'Stop'
$code = 'C:\code'
$staged = Join-Path $code 'personal-apps.new'
$live = Join-Path $code 'personal-apps.live'
$backups = Join-Path $code 'personal-apps.backups'
$task = 'AIChatViewer'
$config = "$env:USERPROFILE\.config\ai-chat-viewer\config.json"
$uv = "$env:USERPROFILE\.local\bin\uv.exe"
$utf8 = New-Object System.Text.UTF8Encoding($false)
$hostName = 'plutonium.tail87dc61.ts.net'
$appHost = "${hostName}:8443"
$login = 'root.node@gmail.com'
$port = 8768
$appProxy = "http://127.0.0.1:$port"

function Release-Fingerprint {
  return (Get-ChildItem $staged -Recurse -File -Force | Where-Object { $_.Name -ne '.stage-ok' -and $_.Extension -ne '.pyc' } |
    Sort-Object FullName | ForEach-Object { $_.FullName.Substring($staged.Length) + ' ' + (Get-FileHash $_.FullName).Hash }) -join "`n"
}

function Run-Tailscale {
  & tailscale @args
  if ($LASTEXITCODE -ne 0) { throw "tailscale $args returned $LASTEXITCODE" }
}

function Serve-Status {
  $output = Run-Tailscale serve status --json
  return ($output -join "`n") | ConvertFrom-Json
}

function Load-Config {
  return Get-Content $config -Raw | ConvertFrom-Json
}

function Write-Config($path, $settings) {
  $temp = "$path.new"
  [IO.File]::WriteAllText($temp, ($settings | ConvertTo-Json -Depth 12), $utf8)
  if (Test-Path $path) { [IO.File]::Replace($temp, $path, "$path.previous") } else { Move-Item $temp $path }
}

function Probe($port, $hostHeader, $route, $status, [switch]$Quiet) {
  # Quiet: Wait-App polls until the server is up, so refused connections are expected there.
  $show = if ($Quiet) { '-s' } else { '-sS' }
  $actual = & curl.exe $show --max-time 3 -o NUL -w '%{http_code}' `
    -H "Host: $hostHeader" -H "Tailscale-User-Login: $login" "http://127.0.0.1:$port$route"
  if ($LASTEXITCODE -ne 0 -or $actual -ne "$status") {
    throw "Expected $status for $hostHeader$route, got $actual"
  }
}

function Wait-App($port) {
  for ($i = 0; $i -lt 35; $i++) {
    try { Probe $port $appHost '/chats/' 200 -Quiet; return } catch { Start-Sleep -Seconds 1 }
  }
  throw "Personal Apps never served Chats on port $port"
}

function Stop-App {
  Stop-ScheduledTask -TaskName $task
  for ($i = 0; $i -lt 30; $i++) {
    $listener = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
    if (-not $listener) { return }
    Start-Sleep -Milliseconds 500
  }
  foreach ($socket in $listener) {
    $owner = Get-CimInstance Win32_Process -Filter "ProcessId=$($socket.OwningProcess)"
    if ($owner.CommandLine -notlike "*$live*acv.py*serve*") {
      throw 'Unexpected process on port 8768. Refusing to stop it.'
    }
    Stop-Process -Id $socket.OwningProcess
  }
}

function Move-Release($source, $destination) {
  # Windows can release the Python listener before cmd.exe finishes releasing its working directory.
  for ($attempt = 0; $attempt -lt 20; $attempt++) {
    try {
      Move-Item -LiteralPath $source -Destination $destination -ErrorAction Stop
      return
    } catch [System.IO.IOException] {
      if ($attempt -eq 19 -or (Test-Path $destination)) { throw }
      Start-Sleep -Milliseconds 500
    }
  }
}

function Restore-App($dir) {
  $expectedRoot = (Resolve-Path $backups).Path
  $dir = (Resolve-Path $dir).Path
  if ((Split-Path -Parent $dir) -ne $expectedRoot -or -not (Test-Path "$dir\AIChatViewer.xml")) {
    throw 'Specify a deployment backup directory directly under personal-apps.backups'
  }
  # The live release knows how to move TODO's data back to Dropbox for a release from before it left.
  $mover = Join-Path $env:TEMP 'personal-apps-move_todo_data.py'
  if (Test-Path "$live\deploy\move_todo_data.py") { Copy-Item "$live\deploy\move_todo_data.py" $mover -Force }
  Stop-App
  if ((Test-Path "$dir\previous-live") -and (Test-Path $live)) {
    Move-Release $live (Join-Path $dir ("failed-live-" + [guid]::NewGuid().ToString('N')))
  }
  if (Test-Path "$dir\previous-live") { Move-Release "$dir\previous-live" $live }
  # A release from before TODO's data left Dropbox looks for it there: move it back before that release starts.
  if ((Test-Path $mover) -and
      -not (Select-String -LiteralPath "$live\todo_store.py" -Pattern '.local/share/ai-chat-viewer/todo' -SimpleMatch -Quiet)) {
    & $uv run --script $mover back
    if ($LASTEXITCODE -ne 0) { throw 'Could not move TODO data back to Dropbox' }
  }
  Copy-Item "$dir\config.json" $config -Force
  $xml = Get-Content "$dir\AIChatViewer.xml" -Raw
  Register-ScheduledTask -TaskName $task -Xml $xml -Force | Out-Null
  Start-ScheduledTask -TaskName $task
  Wait-App $port
}

if ($Mode -eq 'Stage') {
  if (-not (Test-Path "$staged\acv.py")) { throw 'Stage the checkout at C:\code\personal-apps.new first' }
  $stagePort = 8769
  if (Get-NetTCPConnection -LocalPort $stagePort -State Listen -ErrorAction SilentlyContinue) { throw 'Staging port is occupied' }
  $tmp = Join-Path $env:TEMP ("personal-apps-" + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory "$tmp\swipe" -Force | Out-Null
  [IO.File]::WriteAllText("$tmp\swipe\pending.jsonl", "{`"id`":`"stage`",`"question`":`"Staging?`",`"a`":`"A`",`"b`":`"B`"}`n", $utf8)
  New-Item -ItemType Directory "$tmp\notes" -Force | Out-Null
  Copy-Item "$env:USERPROFILE\Dropbox\notes\@todo.md" "$tmp\notes\@todo.md"
  Write-Config "$tmp\stage.json" @{
    host='plutonium'; docs=$tmp; cache="$tmp\cache"; db="$tmp\state.sqlite"; swipe="$tmp\swipe";
    chats_data="$tmp\chats";
    # TODO stages against a copy of @todo.md and a private journal: never the real file or the shared data folder.
    todo=@{file="$tmp\notes\@todo.md"; data="$tmp\todo-data"; private="$tmp\todo-private"; writes=$true};
    users=@($login); port=$stagePort; origin="https://$appHost"; home_origin="https://$hostName";
    tailrun_origin="https://${hostName}:10000"
  }
  $python = & $uv python find --no-project 3.13
  if ($LASTEXITCODE) { throw 'Windows Python 3.13 unavailable' }
  $process = Start-Process -FilePath $python -ArgumentList @('-u',"`"$staged\acv.py`"",'serve','--config',"`"$tmp\stage.json`"") `
    -PassThru -RedirectStandardError "$tmp\stderr.log" -RedirectStandardOutput "$tmp\stdout.log"
  try {
    Wait-App $stagePort
    Probe $stagePort $appHost '/api/state' 404
    Probe $stagePort $appHost '/chats/api/state' 200
    Probe $stagePort $appHost '/swipe/api/deck' 200
    Probe $stagePort $appHost '/swipe/sw.js' 200
    Probe $stagePort $hostName '/' 200
    Probe $stagePort $hostName '/chats/listen.html?id=test' 302
    Probe $stagePort $hostName '/swipe/api/events' 404
    Probe $stagePort $hostName '/~/' 404
    Probe $stagePort "${hostName}:10000" '/chats/api/state' 403
    Probe $stagePort $appHost '/todo/' 200
    Probe $stagePort $appHost '/todo/sw.js' 200
    Probe $stagePort $appHost '/todo/api/state' 200
    Probe $stagePort $hostName '/todo/api/state' 404
    # A real Windows write on the copy: add to Inbox, then check the file and the journal.
    $before = [IO.File]::ReadAllBytes("$tmp\notes\@todo.md").Length
    $op = @{ops=@(@{id='stage-add'; type='add'; time=(Get-Date).ToString('o'); new=@{text='Staging write check'; section='inbox'}})}
    [IO.File]::WriteAllText("$tmp\todo-op.json", ($op | ConvertTo-Json -Depth 5 -Compress), $utf8)
    $result = & curl.exe -fsS --max-time 10 -H "Host: $appHost" -H "Tailscale-User-Login: $login" `
      -H "Origin: https://$appHost" -H 'Content-Type: application/json' --data-binary "@$tmp\todo-op.json" `
      "http://127.0.0.1:$stagePort/todo/api/ops"
    if ($LASTEXITCODE -ne 0 -or ($result | ConvertFrom-Json).results[0].status -ne 'applied') { throw "TODO stage write failed: $result" }
    $text = [IO.File]::ReadAllText("$tmp\notes\@todo.md")
    $after = [IO.File]::ReadAllBytes("$tmp\notes\@todo.md").Length
    if ($text -notmatch 'Staging write check' -or $after -le $before) { throw "TODO stage write did not reach the file ($before -> $after bytes)" }
    if (-not (Get-ChildItem "$tmp\todo-data" -Filter 'journal-*.jsonl')) { throw 'TODO journal missing' }
    # Verify an actual Windows flush across overwrites, using only the stage data paths.
    $edit = Join-Path $tmp 'chat-edit.json'
    $stamp = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    foreach ($value in @('scan', 'read')) {
      $stamp++
      $body = @{device='staging-browser'; changes=@(@{c='staging-chat'; f='mode'; v=$value; t=$stamp})}
      [IO.File]::WriteAllText($edit, ($body | ConvertTo-Json -Depth 4 -Compress), $utf8)
      $result = & curl.exe -fsS --max-time 5 -H "Host: $appHost" -H "Tailscale-User-Login: $login" `
        -H "Origin: https://$appHost" -H 'Content-Type: application/json' --data-binary "@$edit" `
        "http://127.0.0.1:$stagePort/chats/api/state"
      if ($LASTEXITCODE -ne 0 -or ($result | ConvertFrom-Json).applied -ne 1) { throw 'Chats stage write failed' }
    }
    $journal = Get-ChildItem -LiteralPath "$tmp\chats" -Filter 'events-*.jsonl' | Sort-Object Name
    $values = @($journal | ForEach-Object { Get-Content $_.FullName } | ForEach-Object { ($_ | ConvertFrom-Json).value })
    if (($values -join ',') -ne 'scan,read') { throw 'Chats journal lost an overwritten edit' }
    [IO.File]::WriteAllText("$staged\.stage-ok", (Release-Fingerprint), $utf8)
    Write-Host "Windows staging passed. Logs: $tmp"
  } finally {
    if (-not $process.HasExited) { Stop-Process -Id $process.Id }
  }
  exit
}

if ($Mode -eq 'Install') {
  if (-not (Test-Path "$staged\.stage-ok") -or
      (Get-Content "$staged\.stage-ok" -Raw) -ne (Release-Fingerprint)) { throw 'Stage checks required' }
  if (-not (Test-Path $live)) { throw 'Cannot locate the live deployment' }
  $settings = Load-Config
  $db = $settings.db -replace '^~', $env:USERPROFILE
  $backupDir = Join-Path $backups (Get-Date -Format 'yyyyMMdd-HHmmss-fff')
  New-Item -ItemType Directory $backupDir -Force | Out-Null
  Copy-Item $config "$backupDir\config.json"
  Export-ScheduledTask -TaskName $task | Set-Content "$backupDir\AIChatViewer.xml" -Encoding Unicode
  Export-ScheduledTask -TaskName Tailrun | Set-Content "$backupDir\Tailrun.xml" -Encoding Unicode
  Run-Tailscale serve status --json | Set-Content "$backupDir\serve-status.json" -Encoding UTF8
  # get-config ignores its file argument and prints the config, so capture stdout.
  Run-Tailscale serve get-config --all | Set-Content "$backupDir\serve-services.json" -Encoding UTF8
  & $uv run --script "$staged\deploy\backup_state.py" $db "$backupDir\state.sqlite"
  $todoFile = "$env:USERPROFILE\Dropbox\notes\@todo.md"
  if (Test-Path $todoFile) { Copy-Item $todoFile "$backupDir\@todo.md" }
  if ($LASTEXITCODE -ne 0) { throw 'SQLite backup failed' }
  foreach ($key in @{
    home_origin="https://$hostName"; tailrun_origin="https://${hostName}:10000"; swipe='~/Dropbox/Apps/swipe';
    todo=@{writes=$true}
  }.GetEnumerator()) {
    if (-not $settings.PSObject.Properties[$key.Key]) {
      Add-Member -InputObject $settings -MemberType NoteProperty -Name $key.Key -Value $key.Value
    }
  }
  Write-Host "Rollback backup: $backupDir"
  Stop-App
  try {
    if (Test-Path $live) { Move-Release $live "$backupDir\previous-live" }
    Move-Release $staged $live
    Write-Config $config $settings
    # TODO's journal, snapshots and results live on Plutonium, not in Dropbox. Moved once, while the server is down.
    & $uv run --script "$live\deploy\move_todo_data.py" forward
    if ($LASTEXITCODE -ne 0) { throw 'Could not move TODO data out of Dropbox' }
    $action = New-ScheduledTaskAction -Execute "$live\deploy\serve.cmd" -WorkingDirectory $live
    Set-ScheduledTask -TaskName $task -Action $action | Out-Null
    Start-ScheduledTask -TaskName $task
    Wait-App $port
    Probe $port $appHost '/swipe/api/deck' 200
    Probe $port $appHost '/todo/api/state' 200
    Probe $port $hostName '/' 200
    Write-Host 'Application installed.'
    # Keep the newest five rollback points; older releases predate journal changes they cannot replay anyway.
    if (-not $KeepBackups) {
      Get-ChildItem $backups -Directory | Sort-Object Name -Descending | Select-Object -Skip 5 |
        ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }
    }
  } catch {
    Write-Warning "Install failed. Restoring the prior task and code from $backupDir."
    Restore-App $backupDir
    throw
  }
  exit
}

if (-not $Backup) { throw 'Supply -Backup C:\code\personal-apps.backups\<timestamp>' }
Restore-App $Backup
# If that backup is from before the launcher, remove only our root mount. Keep Tailrun isolated.
$previous = Get-Content "$Backup\serve-status.json" -Raw | ConvertFrom-Json
$status = Serve-Status
if (-not $previous.Web."${hostName}:443".Handlers.'/' -and $status.Web."${hostName}:443".Handlers.'/'.Proxy -eq $appProxy) {
  Run-Tailscale serve --bg --https=443 --set-path=/ off
}
Write-Host 'Previous Chats task and config restored. Tailrun remains on port 10000.'
