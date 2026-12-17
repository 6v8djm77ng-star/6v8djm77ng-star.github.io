# Inventory Count - one production instance per SAP company on LT-Izik-office.
# No admin rights needed. The demo instance (C:\apps\inventory-count-app, port 8080) is not touched.
#
#   -Step install   download the app, create .env (asks for the SAP Service Layer user + admin PIN), run the check
#   -Step edit      open .env in Notepad (Hebrew SAP user names are safe there), then run the check
#   -Step leak      read-only report: units in TEST that never existed in this company (CSV, opens in Excel)
#   -Step list      list SAP companies on the SQL server (read-only)
#   -Step discover  find this slug's SAP company by name and list its warehouses with stock (read-only)
#   -Step check     read-only check of this instance's SAP settings (SQL + Service Layer login/logout)
#                   add -PostingSchema to show how SAP stores counting + stock posting documents (GET only)
#                   add -Find T12345 to look a serial up in the TEST company
#   -Step start     check, then start in the background and on every logon
#   -Step stop      stop it and remove the logon start (data and settings are kept)
#   -Step publish   HTTPS for phones via Tailscale serve (camera scanning)
#   -Step status    health of this instance
#
# ASCII only on purpose: Windows PowerShell 5.1 reads BOM-less scripts as ANSI. Hebrew is built from char codes.
param(
  [Parameter(Mandatory = $true)][ValidateSet('oig', 'uniko', 'test')][string]$Slug,
  [Parameter(Mandatory = $true)][ValidateSet('install', 'edit', 'list', 'discover', 'check', 'leak', 'start', 'stop', 'publish', 'status')][string]$Step,
  [string]$CompanyDb = '',
  [string]$Warehouses = '',
  [string]$LookupDb = '',
  [string]$Find = '',
  [switch]$Missing,
  [switch]$PostingSchema,
  # Git commit (or branch) to download the app from. A commit avoids GitHub's 5-minute cache of the branch.
  [string]$Ref = 'claude/busy-knuth-z8wbly'
)
$ErrorActionPreference = 'Stop'
# Hebrew from the check shows correctly instead of mojibake
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function He([int[]]$codes) { -join ($codes | ForEach-Object { [char]$_ }) }
$defs = @{
  oig   = @{ Port = 8081; Serve = 443;   Db = 'SAP_OIG'; Lookup = 'TEST_OIG'; Name = (He 0x5D0,0x5D5,0x2E,0x5D0,0x5D9,0x2E,0x5D2,0x27,0x5D9,0x2E) }
  uniko = @{ Port = 8082; Serve = 10000; Db = '';        Lookup = ''; Name = (He 0x5D9,0x5D5,0x5E0,0x5D9,0x5E7,0x5D5) }
  # Trial instance on the TEST company: never published, so only reachable on the laptop and office LAN
  test  = @{ Port = 8083; Serve = 0;     Db = 'TEST_OIG'; Lookup = ''; Name = 'TEST' }
}
$d = $defs[$Slug]
$app = "C:\apps\inventory-count-$Slug"
$server = "$app\server"
$envFile = "$server\.env"
$demoEnv = 'C:\apps\inventory-count-app\server\.env'
$zipUrl = "https://raw.githubusercontent.com/6v8djm77ng-star/6v8djm77ng-star.github.io/$Ref/inventory-count/release/inventory-count-win.zip"
$startup = Join-Path ([Environment]::GetFolderPath('Startup')) "Inventory Count $Slug.vbs"
$runCmd = "$app\run-server.cmd"

if ((hostname) -ne 'LT-Izik-office') { Write-Host 'WRONG MACHINE - nothing done' -ForegroundColor Red; exit 1 }

function ReadEnv($file) {
  $h = @{}
  if (Test-Path $file) {
    foreach ($l in [IO.File]::ReadAllLines($file)) {
      if ($l -match '^\s*([A-Z0-9_]+)\s*=(.*)$') { $h[$Matches[1]] = $Matches[2].Trim() }
    }
  }
  $h
}
function Plain([Security.SecureString]$s) {
  $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
  try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
}
function NodeExe {
  $c = Get-Command node -ErrorAction SilentlyContinue
  if ($c) { return $c.Source }
  $w = Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages" -Recurse -Filter node.exe -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($w) { return $w.FullName }
  throw 'node.exe not found'
}
function Check([string[]]$extra) {
  Push-Location $server
  # Out-Host: otherwise the check's output becomes this function's return value and is swallowed.
  try { & (NodeExe) dist\tools\check-sap.js @extra | Out-Host; return $LASTEXITCODE } finally { Pop-Location }
}
function Health {
  try { Invoke-RestMethod "http://127.0.0.1:$($d.Port)/api/health" -TimeoutSec 5 } catch { $null }
}

switch ($Step) {
  'install' {
    $tmp = "$env:TEMP\ic-$Slug-$(Get-Date -f yyyyMMddHHmmss)"
    New-Item -ItemType Directory -Force $tmp | Out-Null
    $ProgressPreference = 'SilentlyContinue'
    Write-Host "Downloading..."
    Invoke-WebRequest $zipUrl -OutFile "$tmp\app.zip" -UseBasicParsing
    Expand-Archive "$tmp\app.zip" "$tmp\x" -Force
    if (-not (Test-Path "$tmp\x\inventory-count\server\dist\tools\check-sap.js")) { Write-Host 'DOWNLOAD BAD - nothing changed' -ForegroundColor Red; exit 1 }
    New-Item -ItemType Directory -Force $app | Out-Null
    robocopy "$tmp\x\inventory-count" $app /E /XD data logs /XF .env /R:3 /W:5 /NFL /NDL /NJH /NJS /NP | Out-Null
    if ($LASTEXITCODE -ge 8) { Write-Host "COPY FAILED - a file is probably locked by the running instance. Run -Step stop, then -Step install again, then -Step start" -ForegroundColor Red; exit 1 }

    if (Test-Path $envFile) {
      Write-Host ".env already exists - kept as is: $envFile" -ForegroundColor Yellow
    } else {
      $demo = ReadEnv $demoEnv
      foreach ($k in 'SAP_SQL_SERVER', 'SAP_SQL_USER', 'SAP_SQL_PASSWORD') {
        if (-not $demo[$k]) { Write-Host "$k is missing in $demoEnv - add it to $envFile by hand" -ForegroundColor Yellow }
      }
      $db = if ($CompanyDb) { $CompanyDb } else { $d.Db }
      $lookup = if ($LookupDb) { $LookupDb } else { $d.Lookup }
      $wh = if ($Warehouses) { $Warehouses } elseif ($Slug -in 'oig','test' -and $demo['WAREHOUSES']) { $demo['WAREHOUSES'] } else { '' }
      $slUrl = if ($demo['SL_URL']) { $demo['SL_URL'] } else { 'https://192.168.0.220:50000/b1s/v1' }
      Write-Host ''
      Write-Host "SAP Service Layer user that will create the counting documents in $db" -ForegroundColor Cyan
      $slUser = Read-Host 'SAP user name'
      $slPass = Plain (Read-Host 'SAP password' -AsSecureString)
      $pin = Plain (Read-Host "New PIN for 'admin' in this instance (4-8 digits)" -AsSecureString)
      $lines = @(
        "PORT=$($d.Port)", 'HOST=0.0.0.0', 'DB_PATH=./data/inventory.db', 'COOKIE_SECURE=false',
        "SESSION_COOKIE=ic_session_$Slug", "COMPANY_NAME=$($d.Name)",
        'BOOTSTRAP_ADMIN_USERNAME=admin', "BOOTSTRAP_ADMIN_PIN=$pin",
        "WAREHOUSES=$wh",
        'SAP_MODE=live',
        "SAP_SQL_SERVER=$($demo['SAP_SQL_SERVER'])", "SAP_SQL_DATABASE=$db",
        "SAP_SQL_USER=$($demo['SAP_SQL_USER'])", "SAP_SQL_PASSWORD=$($demo['SAP_SQL_PASSWORD'])",
        "SAP_LOOKUP_DATABASE=$lookup", 'SAP_LOOKUP_LABEL=TEST',
        '# Creating item masters in SAP from TEST: OFF until Izik confirms twice',
        'SAP_ALLOW_ITEM_CREATE=false',
        '# Only these users may transfer a closed round to SAP; the stock update stays OFF until Izik confirms twice',
        'SAP_POSTERS=maly', 'SAP_ALLOW_POSTING=false',
        "SAP_SQL_ENCRYPT=$(if ($demo['SAP_SQL_ENCRYPT']) { $demo['SAP_SQL_ENCRYPT'] } else { 'false' })",
        "SL_URL=$slUrl", "SL_COMPANY_DB=$db", "SL_USER=$slUser", "SL_PASSWORD=$slPass",
        "SL_TLS_VERIFY=$(if ($demo['SL_TLS_VERIFY']) { $demo['SL_TLS_VERIFY'] } else { 'false' })",
        'RESTART_WATCH=true'
      )
      [IO.File]::WriteAllLines($envFile, $lines, (New-Object Text.UTF8Encoding $false))
      Write-Host "Created $envFile (passwords are only in this file)" -ForegroundColor Green
    }
    Write-Host ''
    Write-Host '== read-only SAP check' -ForegroundColor Cyan
    [void](Check @())
    Write-Host ''
    Write-Host "Next: fix any FAIL in $envFile (notepad), run -Step check again, then -Step start." -ForegroundColor Yellow
  }
  'edit' {
    if (-not (Test-Path $envFile)) { Write-Host 'NOT INSTALLED - run -Step install first' -ForegroundColor Red; exit 1 }
    Write-Host 'Fill SL_USER and SL_PASSWORD, save (Ctrl+S) and close Notepad.' -ForegroundColor Cyan
    Start-Process notepad.exe -ArgumentList "`"$envFile`"" -Wait
    Write-Host '== read-only SAP check' -ForegroundColor Cyan
    [void](Check @())
  }
  'leak' {
    Push-Location $server
    try {
      & (NodeExe) dist\tools\test-leak-report.js | Out-Host
      $r = Get-ChildItem logs\test-leak-*.csv -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
      if ($r) { Start-Process $r.FullName }
    } finally { Pop-Location }
  }
  'list' { [void](Check @('--list-companies')) }
  'discover' {
    # Read-only: find this instance's SAP company by name and list its warehouses.
    # Runs with the OIG instance's code and SQL login (same SQL server), so the new instance need not exist yet.
    $server = 'C:\apps\inventory-count-oig\server'
    if (-not (Test-Path "$server\dist\tools\check-sap.js")) { Write-Host 'Install the oig instance first' -ForegroundColor Red; exit 1 }
    $parts = @($Slug, $d.Name) + $(if ($Slug -eq 'uniko') { @('UNI', 'YUN', (He 0x5D9,0x5D5,0x5E0,0x5D9,0x5E7)) } else { @() })
    [void](Check @('--discover', ($parts -join ',')))
  }
  'check' {
    $a = @(); if ($Find) { $a = @('--find', $Find) }
    if ($Missing) { $a += '--missing' }
    if ($PostingSchema) { $a = @('--posting-schema') }
    if ((Check $a) -ne 0) { exit 1 }
  }
  'start' {
    if (Health) { Write-Host "Already running on port $($d.Port)" -ForegroundColor Yellow; exit 0 }
    if ((Check @()) -ne 0) { Write-Host 'CHECK FAILED - not started' -ForegroundColor Red; exit 1 }
    New-Item -ItemType Directory -Force "$server\logs" | Out-Null
    $node = NodeExe
    @(
      '@echo off',
      "cd /d `"$server`"",
      ':loop',
      "`"$node`" dist\index.js >> logs\out.log 2>&1",
      'timeout /t 10 /nobreak >nul',
      'goto loop'
    ) | Set-Content $runCmd -Encoding Ascii
    "CreateObject(`"WScript.Shell`").Run `"cmd /c `"`"$runCmd`"`"`", 0, False" | Set-Content $startup -Encoding Ascii
    Start-Process wscript.exe -ArgumentList "`"$startup`""
    for ($i = 0; $i -lt 30 -and -not (Health); $i++) { Start-Sleep 1 }
    $h = Health
    if ($h) { Write-Host "STARTED  port $($d.Port)  sapMode=$($h.sapMode)  http://lt-izik-office.tailbe99fc.ts.net:$($d.Port)" -ForegroundColor Green }
    else { Write-Host "NOT UP after 30s - see $server\logs\out.log" -ForegroundColor Red; Get-Content "$server\logs\out.log" -Tail 15 }
  }
  'stop' {
    Remove-Item $startup -ErrorAction SilentlyContinue
    Get-CimInstance Win32_Process -Filter "Name='cmd.exe'" | Where-Object { $_.CommandLine -like "*$runCmd*" } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    $c = Get-NetTCPConnection -LocalPort $d.Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($c) {
      $p = Get-Process -Id $c.OwningProcess
      if ($p.ProcessName -eq 'node') { Stop-Process -Id $p.Id -Force; Write-Host "STOPPED node on port $($d.Port)" -ForegroundColor Green }
      else { Write-Host "Port $($d.Port) is used by $($p.ProcessName) - not touched" -ForegroundColor Yellow }
    } else { Write-Host 'Not running' }
  }
  'publish' {
    if (-not $d.Serve) { Write-Host 'The test instance is never published - nothing done' -ForegroundColor Red; exit 1 }
    if (-not (Health)) { Write-Host 'Instance is not running - start it first' -ForegroundColor Red; exit 1 }
    tailscale serve --bg --https=$($d.Serve) "http://127.0.0.1:$($d.Port)"
    $url = if ($d.Serve -eq 443) { 'https://lt-izik-office.tailbe99fc.ts.net' } else { "https://lt-izik-office.tailbe99fc.ts.net:$($d.Serve)" }
    Write-Host "PUBLISHED  $url" -ForegroundColor Green
    tailscale serve status
  }
  'status' {
    $h = Health
    if ($h) { Write-Host "UP  port $($d.Port)  sapMode=$($h.sapMode)" -ForegroundColor Green } else { Write-Host "DOWN  port $($d.Port)" -ForegroundColor Red }
    Write-Host ("logon start: " + (Test-Path $startup))
  }
}
