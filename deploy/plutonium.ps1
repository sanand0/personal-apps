# Run with -Mode Stage before Install. Install only changes the existing Chats task.
# Apply Tailrun and Routes after verifying Chats at its existing tailnet URL.
param([ValidateSet('Stage','Install','Tailrun','Routes','Rollback')][string]$Mode = 'Stage', [string]$Backup)
$ErrorActionPreference = 'Stop'
$code = 'C:\code'
$staged = Join-Path $code 'personal-apps.new'
$live = Join-Path $code 'personal-apps.live'
$backups = Join-Path $code 'personal-apps.backups'
$oldLive = Join-Path $code 'ai-chat-viewer.live'
$task = 'AIChatViewer'
$config = "$env:USERPROFILE\.config\ai-chat-viewer\config.json"
$homeIndex = "$env:USERPROFILE\.config\personal-apps\home\index.html"
$uv = "$env:USERPROFILE\.local\bin\uv.exe"
$utf8 = New-Object System.Text.UTF8Encoding($false)
$hostName = 'plutonium.tail87dc61.ts.net'
$appHost = "${hostName}:8443"
$login = 'root.node@gmail.com'
$port = 8768
$legacyProxy = 'http://127.0.0.1:8767'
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

function Probe($port, $hostHeader, $route, $status) {
  $actual = & curl.exe -sS --max-time 3 -o NUL -w '%{http_code}' `
    -H "Host: $hostHeader" -H "Tailscale-User-Login: $login" "http://127.0.0.1:$port$route"
  if ($LASTEXITCODE -ne 0 -or $actual -ne "$status") {
    throw "Expected $status for $hostHeader$route, got $actual"
  }
}

function Wait-App($port) {
  for ($i = 0; $i -lt 35; $i++) {
    try { Probe $port $appHost '/chats/' 200; return } catch { Start-Sleep -Seconds 1 }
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
    if ($owner.CommandLine -notlike "*$live*acv.py*serve*" -and
        $owner.CommandLine -notlike "*$oldLive*acv.py*serve*") {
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
  Stop-App
  if ((Test-Path "$dir\previous-live") -and (Test-Path $live)) {
    Move-Release $live (Join-Path $dir ("failed-live-" + [guid]::NewGuid().ToString('N')))
  }
  if (Test-Path "$dir\previous-live") { Move-Release "$dir\previous-live" $live }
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
  Write-Config "$tmp\stage.json" @{
    host='staging'; docs=$tmp; cache="$tmp\cache"; db="$tmp\state.sqlite"; swipe="$tmp\swipe";
    users=@($login); port=$stagePort; origin="https://$appHost"; home_origin="https://$hostName";
    tailrun_origin="https://${hostName}:10000"
  }
  $python = & $uv python find --no-project 3.13
  if ($LASTEXITCODE) { throw 'Windows Python 3.13 unavailable' }
  $process = Start-Process -FilePath $python -ArgumentList @('-u',"`"$staged\acv.py`"",'serve','--config',"`"$tmp\stage.json`"") `
    -PassThru -RedirectStandardError "$tmp\stderr.log" -RedirectStandardOutput "$tmp\stdout.log"
  try {
    Wait-App $stagePort
    Probe $stagePort $appHost '/api/state' 200
    Probe $stagePort $appHost '/chats/api/state' 200
    Probe $stagePort $appHost '/swipe/api/deck' 200
    Probe $stagePort $appHost '/swipe/sw.js' 200
    Probe $stagePort $hostName '/' 200
    Probe $stagePort $hostName '/chats/listen.html?id=test' 302
    Probe $stagePort $hostName '/swipe/api/events' 404
    Probe $stagePort $hostName '/~/' 404
    Probe $stagePort "${hostName}:10000" '/chats/api/state' 403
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
  if (-not ((Test-Path $live) -or (Test-Path $oldLive))) { throw 'Cannot locate the existing live Chats deployment' }
  $settings = Load-Config
  $db = $settings.db -replace '^~', $env:USERPROFILE
  $backupDir = Join-Path $backups (Get-Date -Format 'yyyyMMdd-HHmmss-fff')
  New-Item -ItemType Directory $backupDir -Force | Out-Null
  Copy-Item $config "$backupDir\config.json"
  Export-ScheduledTask -TaskName $task | Set-Content "$backupDir\AIChatViewer.xml" -Encoding Unicode
  Export-ScheduledTask -TaskName Tailrun | Set-Content "$backupDir\Tailrun.xml" -Encoding Unicode
  Run-Tailscale serve status --json | Set-Content "$backupDir\serve-status.json" -Encoding UTF8
  Run-Tailscale serve get-config --all "$backupDir\serve-services.json"
  & $uv run --script "$staged\deploy\backup_state.py" $db "$backupDir\state.sqlite"
  if ($LASTEXITCODE -ne 0) { throw 'SQLite backup failed' }
  New-Item -ItemType Directory (Split-Path -Parent $homeIndex) -Force | Out-Null
  if (Test-Path $homeIndex) { Copy-Item $homeIndex "$backupDir\home-index.html" }
  if (-not (Test-Path $homeIndex)) { Copy-Item "$staged\home\index.html" $homeIndex }
  foreach ($key in @{
    home_index=$homeIndex; home_origin="https://$hostName"; tailrun_origin="https://${hostName}:10000";
    swipe='~/Dropbox/Apps/swipe'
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
    $action = New-ScheduledTaskAction -Execute "$live\deploy\serve.cmd" -WorkingDirectory $live
    Set-ScheduledTask -TaskName $task -Action $action | Out-Null
    Start-ScheduledTask -TaskName $task
    Wait-App $port
    Probe $port $appHost '/swipe/api/deck' 200
    Probe $port $hostName '/' 200
    Write-Host 'Application installed. Verify the existing 8443 origin before cutting over routes.'
  } catch {
    Write-Warning "Install failed. Restoring the prior task and code from $backupDir."
    Restore-App $backupDir
    throw
  }
  exit
}

if ($Mode -in ('Tailrun','Routes')) {
  Probe $port $appHost '/chats/' 200
  Probe $port $hostName '/' 200
  $status = Serve-Status
  if ($status.AllowFunnel) { throw 'Unexpected Funnel configuration: review before routing' }
  $handlers = $status.Web."${hostName}:443".Handlers
  if (-not $handlers.'/~/'.Path) { throw 'Direct home mount missing' }
  if ($handlers.'/' -and $handlers.'/'.Proxy -ne $appProxy) { throw 'Unrelated port 443 root handler' }
  if ($handlers.'/tailrun' -and $handlers.'/tailrun'.Proxy -ne $legacyProxy) { throw 'Unrelated Tailrun mount' }
  $isolated = $status.Web."${hostName}:10000".Handlers
  if ($status.TCP.'10000' -and $isolated.'/tailrun'.Proxy -ne $legacyProxy) { throw 'Port 10000 already configured' }
  if ($Mode -eq 'Tailrun') {
    Run-Tailscale serve --bg --https=10000 --set-path=/tailrun $legacyProxy
    exit
  }
  if ($isolated.'/tailrun'.Proxy -ne $legacyProxy) { throw 'Stage and check Tailrun on port 10000 first' }
  Run-Tailscale serve --bg --https=443 $appProxy
  if ($handlers.'/tailrun') { Run-Tailscale serve --bg --https=443 --set-path=/tailrun off }
  $after = Serve-Status
  if ($after.Web."${hostName}:443".Handlers.'/~/'.Path -ne $handlers.'/~/'.Path) { throw 'Unexpected change to direct file mount' }
  $after | ConvertTo-Json -Depth 12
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
