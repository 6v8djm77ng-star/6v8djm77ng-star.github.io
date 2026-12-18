# Moves the inventory-count instances (oig :8081, uniko :8082) from the laptop LT-Izik-office to Server2025.
# ASCII only (PowerShell 5.1 reads a BOM-less file as ANSI). Run in an elevated PowerShell.
#
#   Server2025:      -Step prepare  -Ref <commit>   app files + Windows services (installed, NOT started). Touches nothing that runs.
#   LT-Izik-office:  -Step export                    stops both laptop instances and their logon start, packs data + .env
#                                                    to the deploy share. The laptop copy stays as it was (rollback).
#   Server2025:      -Step import                    unpacks, points .env at the server, locks .env, starts the services,
#                                                    publishes on the tailnet (tailnet only, never Funnel).
#   Server2025:      -Step rollback                  stops the server services and unpublishes. Then on the laptop:
#                                                    instance-windows.ps1 -Slug oig -Step start ; ... -Slug uniko -Step start
#   Server2025:      -Step status
#
# Old folders C:\apps\inventory-count and C:\apps\inventory-count-app on the server are never touched.
param(
  [Parameter(Mandatory = $true)][ValidateSet('prepare', 'export', 'import', 'rollback', 'status')][string]$Step,
  [string]$Ref = ''
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$inst = [ordered]@{
  oig   = @{ Port = 8081; Serve = 18081; OldServe = 443 }
  uniko = @{ Port = 8082; Serve = 18082; OldServe = 10000 }
}
$handoff = '\\192.168.0.220\OIG-Deploy\_handoff'
$node = 'C:\apps\runtime\node\node.exe'
$winsw = 'C:\apps\_services\winsw.exe'
$tsHost = 'server2025.tailbe99fc.ts.net'

function Say($s, $c = 'Gray') { Write-Host $s -ForegroundColor $c }
function Fail($s) { Write-Host $s -ForegroundColor Red; exit 1 }
function Need($machine) { if ((hostname) -ne $machine) { Fail "WRONG MACHINE - this step runs on $machine - nothing done" } }
function Admin { $p = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent()); if (-not $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { Fail 'Run PowerShell as Administrator - nothing done' } }
function Health($port) { try { Invoke-RestMethod "http://127.0.0.1:$port/api/health" -TimeoutSec 5 } catch { $null } }
function Svc($slug) { "inventory-count-$slug" }
# -CommandType Application: a plain Get-Command tailscale finds this very function (empty .Source) - the 18.12 import bug
function Tailscale { $t = @(Get-Command tailscale.exe -CommandType Application -ErrorAction SilentlyContinue)[0]; if ($t) { return $t.Source }; $f = 'C:\Program Files\Tailscale\tailscale.exe'; if (Test-Path $f) { return $f }; Fail 'tailscale.exe not found' }
function SetKey([string]$text, [string]$key, [string]$value) {
  if ($text -match "(?m)^$key=.*$") { return [regex]::Replace($text, "(?m)^$key=.*$", "$key=$value") }
  return $text.TrimEnd("`r", "`n") + "`r`n$key=$value`r`n"
}

switch ($Step) {
  'prepare' {
    Need 'Server2025'; Admin
    if ($Ref -notmatch '^[0-9a-f]{40}$') { Fail 'Give -Ref <full commit id>' }
    if (-not (Test-Path $node)) { Fail "node missing: $node" }
    if (-not (Test-Path $winsw)) { Fail "service wrapper missing: $winsw" }
    foreach ($s in $inst.Keys) {
      if (Test-Path "C:\apps\inventory-count-$s\server\.env") { Fail "C:\apps\inventory-count-$s already has a .env - prepare runs only once - nothing done" }
      if (Get-Service (Svc $s) -ErrorAction SilentlyContinue) { Fail "service $(Svc $s) already exists - nothing done" }
      if (Get-NetTCPConnection -LocalPort $inst[$s].Port -State Listen -ErrorAction SilentlyContinue) { Fail "port $($inst[$s].Port) is in use - nothing done" }
    }
    $t = "$env:TEMP\ic-prepare-$(Get-Date -f yyyyMMddHHmm)"; New-Item -ItemType Directory -Force $t | Out-Null
    Say 'Downloading...'
    Invoke-WebRequest "https://raw.githubusercontent.com/6v8djm77ng-star/6v8djm77ng-star.github.io/$Ref/inventory-count/release/inventory-count-win.zip" -OutFile "$t\app.zip" -UseBasicParsing
    Expand-Archive "$t\app.zip" "$t\x" -Force
    $src = "$t\x\inventory-count"
    if (-not (Test-Path "$src\server\dist\index.js") -or -not (Test-Path "$src\web\dist\index.html")) { Fail 'DOWNLOAD BAD - nothing changed' }
    Push-Location "$src\server"
    $r = try { & $node -e "const D=require('better-sqlite3');new D(':memory:').exec('create table t(a)');console.log('ok')" 2>&1 } catch { $_.ToString() }
    Pop-Location
    if (($r -join '') -ne 'ok') { Fail "package does not load on $node : $r" }
    foreach ($s in $inst.Keys) {
      $app = "C:\apps\inventory-count-$s"; $svc = Svc $s; $sd = "C:\apps\_services\$svc"
      robocopy $src $app /E /R:2 /W:2 /NFL /NDL /NJH /NJS | Out-Null
      if ($LASTEXITCODE -ge 8) { Fail "COPY FAILED to $app" }
      New-Item -ItemType Directory -Force "$app\server\logs", "$app\server\data", $sd | Out-Null
      @(
        '@echo off',
        "cd /d `"$app\server`"",
        ':loop',
        "`"$node`" dist\index.js >> logs\out.log 2>&1",
        'timeout /t 10 /nobreak >nul',
        'goto loop'
      ) | Set-Content "$app\run-server.cmd" -Encoding Ascii
      Copy-Item $winsw "$sd\$svc.exe" -Force
      @"
<service>
  <id>$svc</id>
  <name>Inventory Count ($s)</name>
  <description>Inventory count app - $s - port $($inst[$s].Port)</description>
  <executable>%SystemRoot%\System32\cmd.exe</executable>
  <arguments>/c "$app\run-server.cmd"</arguments>
  <workingdirectory>$app\server</workingdirectory>
  <startmode>Manual</startmode>
  <onfailure action="restart" delay="10 sec"/>
  <onfailure action="restart" delay="60 sec"/>
  <log mode="roll-by-size"><sizeThreshold>10240</sizeThreshold><keepFiles>5</keepFiles></log>
  <logpath>$sd\logs</logpath>
</service>
"@ | Set-Content "$sd\$svc.xml" -Encoding Ascii
      & "$sd\$svc.exe" install | Out-Null
      if (-not (Get-Service $svc -ErrorAction SilentlyContinue)) { Fail "service $svc was not created" }
      Say "$s : files in $app, service $svc installed (Manual, not started)" Green
    }
    if (-not (Get-NetFirewallRule -DisplayName 'Inventory Count 8081-8082 (office LAN)' -ErrorAction SilentlyContinue)) {
      New-NetFirewallRule -DisplayName 'Inventory Count 8081-8082 (office LAN)' -Direction Inbound -Protocol TCP -LocalPort 8081, 8082 -Profile Domain, Private -Action Allow | Out-Null
    }
    Remove-Item $t -Recurse -Force -ErrorAction SilentlyContinue
    Say 'PREPARED. Nothing was started. Next (at the agreed time): laptop -Step export, then server -Step import.' Green
  }

  'export' {
    Need 'LT-Izik-office'; Admin
    if (-not (Test-Path $handoff)) { Fail "share not reachable: $handoff" }
    $t = "$env:TEMP\ic-export-$(Get-Date -f yyyyMMddHHmm)"; New-Item -ItemType Directory -Force $t | Out-Null
    foreach ($s in $inst.Keys) {
      $app = "C:\apps\inventory-count-$s"; $server = "$app\server"; $port = $inst[$s].Port
      if (-not (Test-Path "$server\.env")) { Say "$s : not installed on the laptop - skipped" Yellow; continue }
      # stop: logon start, the cmd loop, then node on the port (same as instance-windows.ps1 -Step stop)
      foreach ($f in @((Join-Path ([Environment]::GetFolderPath('Startup')) "Inventory Count $s.vbs"), (Join-Path ([Environment]::GetFolderPath('CommonStartup')) "Inventory Count $s.vbs"))) { Remove-Item $f -ErrorAction SilentlyContinue }
      Get-CimInstance Win32_Process -Filter "Name='cmd.exe'" | Where-Object { $_.CommandLine -like "*$app\run-server.cmd*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
      $c = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($c) { $p = Get-Process -Id $c.OwningProcess; if ($p.ProcessName -eq 'node') { Stop-Process -Id $p.Id -Force } else { Fail "port $port is used by $($p.ProcessName) - stopped nothing more" } }
      for ($i = 0; $i -lt 15 -and (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue); $i++) { Start-Sleep 1 }
      if (Health $port) { Fail "$s still answers on $port - export stopped" }
      $pack = "$t\$s"; New-Item -ItemType Directory -Force "$pack\data" | Out-Null
      robocopy "$server\data" "$pack\data" /E /R:2 /W:2 /NFL /NDL /NJH /NJS | Out-Null
      if ($LASTEXITCODE -ge 8) { Fail "copy of $s data failed" }
      Copy-Item "$server\.env" "$pack\.env"
      Compress-Archive "$pack\*" "$handoff\ic-move-$s.zip" -Force
      $db = Get-Item "$server\data\inventory.db"
      Say ("$s : STOPPED on the laptop, packed  db {0:N0} KB  changed {1:HH:mm:ss}" -f ($db.Length / 1KB), $db.LastWriteTime) Green
    }
    Remove-Item $t -Recurse -Force -ErrorAction SilentlyContinue
    Say 'EXPORTED. The laptop instances are stopped and will not start at logon. Their data is unchanged on the laptop.' Green
    Say 'Next: on Server2025 -Step import. To undo now: instance-windows.ps1 -Slug oig -Step start (and uniko).' Yellow
  }

  'import' {
    Need 'Server2025'; Admin
    $ts = Tailscale
    foreach ($s in $inst.Keys) {
      $app = "C:\apps\inventory-count-$s"; $server = "$app\server"; $svc = Svc $s; $port = $inst[$s].Port; $serve = $inst[$s].Serve
      $zip = "$handoff\ic-move-$s.zip"
      if (-not (Get-Service $svc -ErrorAction SilentlyContinue)) { Fail "$s : run -Step prepare first" }
      if (-not (Test-Path $zip)) { Say "$s : no export on the share - skipped" Yellow; continue }
      if ((Get-Service $svc).Status -ne 'Stopped') { Fail "$s : service already running - nothing done" }
      if (Test-Path "$server\data\inventory.db") { Fail "$s : $server\data already has a database - nothing done" }
      $x = "$env:TEMP\ic-import-$s"; Remove-Item $x -Recurse -Force -ErrorAction SilentlyContinue
      Expand-Archive $zip $x -Force
      if (-not (Test-Path "$x\data\inventory.db") -or -not (Test-Path "$x\.env")) { Fail "$s : export is incomplete - nothing done" }
      robocopy "$x\data" "$server\data" /E /R:2 /W:2 /NFL /NDL /NJH /NJS | Out-Null
      if ($LASTEXITCODE -ge 8) { Fail "$s : copy of data failed" }
      # .env: same settings, pointed at this server
      $e = [IO.File]::ReadAllText("$x\.env")
      $e = SetKey $e 'LABEL_PRINT_URL' 'http://127.0.0.1:4950'
      $e = SetKey $e 'APP_URL' "https://$($tsHost):$serve"
      if ($e -match '(?m)^COMPANY_LINKS=(.*)$') {
        $l = $Matches[1]
        foreach ($k in $inst.Keys) {
          $old = if ($inst[$k].OldServe -eq 443) { 'https://lt-izik-office\.tailbe99fc\.ts\.net(?![:\w.])' } else { "https://lt-izik-office\.tailbe99fc\.ts\.net:$($inst[$k].OldServe)" }
          $l = [regex]::Replace($l, "(?i)$old", "https://$($tsHost):$($inst[$k].Serve)")
        }
        $l = [regex]::Replace($l, '(?i)lt-izik-office(\.tailbe99fc\.ts\.net)?', 'server2025')
        $l = $l -replace '192\.168\.0\.85', '192.168.0.19'
        $e = SetKey $e 'COMPANY_LINKS' $l
      }
      [IO.File]::WriteAllText("$server\.env", $e, (New-Object Text.UTF8Encoding($false)))
      icacls "$server\.env" /inheritance:r /grant:r 'SYSTEM:(F)' '*S-1-5-32-544:(F)' | Out-Null
      Remove-Item $x -Recurse -Force; Remove-Item $zip -Force
      Set-Service $svc -StartupType Automatic
      Start-Service $svc
      $h = $null; for ($i = 0; $i -lt 40 -and -not $h; $i++) { Start-Sleep 2; $h = Health $port }
      if (-not $h) { Say "$s : NOT UP - see $server\logs\out.log" Red; Get-Content "$server\logs\out.log" -Tail 15 -ErrorAction SilentlyContinue; continue }
      try { & $ts serve --bg --https=$serve "http://127.0.0.1:$port" 2>&1 | Out-Null } catch { Say "$s : tailscale serve said: $_" Yellow }
      Say "$s : UP sapMode=$($h.sapMode)  https://$($tsHost):$serve" Green
      Say ("    " + (([IO.File]::ReadAllLines("$server\.env") | Where-Object { $_ -match '^(COMPANY_LINKS|APP_URL|LABEL_PRINT_URL)=' }) -join "`r`n    "))
    }
    Say 'Funnel must stay OFF for these ports:' Yellow
    & $ts serve status | Select-String -Pattern '1808[12]'
  }

  'rollback' {
    Need 'Server2025'; Admin
    $ts = Tailscale
    foreach ($s in $inst.Keys) {
      $svc = Svc $s
      if (Get-Service $svc -ErrorAction SilentlyContinue) { Stop-Service $svc -Force -ErrorAction SilentlyContinue; Set-Service $svc -StartupType Manual }
      try { & $ts serve --https=$($inst[$s].Serve) off 2>&1 | Out-Null } catch { }
      Say "$s : stopped on the server, unpublished (data kept in C:\apps\inventory-count-$s\server\data)" Green
    }
    Say 'Now on the laptop: instance-windows.ps1 -Slug oig -Step start ; then -Slug uniko -Step start ; then -Step publish for each' Yellow
  }

  'status' {
    Need 'Server2025'
    foreach ($s in $inst.Keys) {
      $g = Get-Service (Svc $s) -ErrorAction SilentlyContinue
      $h = Health $inst[$s].Port
      Say ("{0,-6} service={1} {2}  health={3}" -f $s, $(if ($g) { $g.Status } else { 'none' }), $(if ($g) { $g.StartType } else { '' }), $(if ($h) { "UP sapMode=$($h.sapMode)" } else { 'DOWN' }))
    }
  }
}
