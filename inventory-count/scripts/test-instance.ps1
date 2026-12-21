# TEST instance of the inventory-count app on Server2025, for the end-to-end trial on TEST_OIG.
#
#   -Step install  copy the OIG instance's runtime, build a TEST .env (TEST_OIG only, no labels, no mail,
#                  not published, listening on 127.0.0.1:8083), run the read-only SAP check, start it.
#   -Step count    trial stage 1 (users, round, counting, mistakes, review, close). Writes nothing to SAP.
#   -Step sap      trial stage 2: counting document + stock posting IN TEST_OIG, then a read-only stock check.
#   -Step verify   read-only re-check of TEST_OIG stock.
#   -Step stop     stop the TEST instance (its data stays in C:\apps\inventory-count-test).
#
# Never touches the OIG / UNIKO instances: it only reads their folder. ASCII only (PowerShell 5.1).
param(
  [Parameter(Mandatory = $true)][ValidateSet('install', 'count', 'sap', 'verify', 'stop')][string]$Step,
  [string]$Ref = '',
  [string]$Warehouse = '01'
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
if ((hostname) -ne 'Server2025') { Write-Host 'WRONG MACHINE - nothing done' -ForegroundColor Red; exit 1 }

$node = 'C:\apps\runtime\node\node.exe'
$src = 'C:\apps\inventory-count-oig'
$app = 'C:\apps\inventory-count-test'
$srv = "$app\server"
$port = 8083
$utf8 = New-Object Text.UTF8Encoding($false)

function Running {
  $c = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($c) { return $c.OwningProcess } else { return $null }
}

function StartTest {
  if (Running) { Write-Host "TEST instance already running on $port"; return }
  New-Item -ItemType Directory -Force "$srv\logs" | Out-Null
  $p = Start-Process -FilePath $node -ArgumentList 'dist\index.js' -WorkingDirectory $srv -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput "$srv\logs\out.log" -RedirectStandardError "$srv\logs\err.log"
  Set-Content "$srv\logs\pid.txt" $p.Id
  foreach ($i in 1..20) {
    Start-Sleep 2
    try { $h = Invoke-RestMethod "http://127.0.0.1:$port/api/health" -TimeoutSec 3; Write-Host "STARTED  TEST on 127.0.0.1:$port  sapMode=$($h.sapMode)"; return } catch {}
  }
  Write-Host 'TEST did not start - last lines of the log:' -ForegroundColor Red
  Get-Content "$srv\logs\err.log", "$srv\logs\out.log" -Tail 15 -ErrorAction SilentlyContinue
  exit 1
}

function Trial([string[]]$a) {
  if (-not (Running)) { StartTest }
  $log = "$srv\logs\e2e-$($a[0])-$(Get-Date -f yyyyMMddHHmm).txt"
  Push-Location $srv
  $ErrorActionPreference = 'Continue'   # node warnings on stderr must not stop the trial
  try { & $node dist\tools\e2e-test.js @a 2>&1 | ForEach-Object { "$_" } | Tee-Object -FilePath $log } finally { Pop-Location }
  Write-Host "log: $log"
}

switch ($Step) {
  'install' {
    if (-not $Ref) { Write-Host 'missing -Ref' -ForegroundColor Red; exit 1 }
    if (-not (Test-Path "$src\server\.env")) { Write-Host "OIG instance not found in $src - nothing done" -ForegroundColor Red; exit 1 }
    if (Running) { Write-Host "port $port is busy - run -Step stop first" -ForegroundColor Red; exit 1 }

    $t = "$env:TEMP\ic-test-$(Get-Date -f yyyyMMddHHmm)"
    New-Item -ItemType Directory -Force $t | Out-Null
    Invoke-WebRequest "https://raw.githubusercontent.com/6v8djm77ng-star/6v8djm77ng-star.github.io/$Ref/inventory-count/release/inventory-count-server-update.zip" -OutFile "$t\srv.zip" -UseBasicParsing
    Expand-Archive "$t\srv.zip" "$t\s" -Force
    if (-not (Test-Path "$t\s\server\dist\tools\e2e-test.js")) { Write-Host 'DOWNLOAD BAD - nothing done' -ForegroundColor Red; exit 1 }

    # runtime copied from the OIG instance (read only there)
    New-Item -ItemType Directory -Force "$srv\data", "$srv\logs", "$app\web" | Out-Null
    robocopy "$src\server\node_modules" "$srv\node_modules" /E /R:2 /W:2 /NFL /NDL /NJH /NJS | Out-Null
    Copy-Item "$src\server\package.json" "$srv\package.json" -Force
    robocopy "$src\web\dist" "$app\web\dist" /MIR /R:2 /W:2 /NFL /NDL /NJH /NJS | Out-Null
    robocopy "$t\s\server\dist" "$srv\dist" /MIR /R:2 /W:2 /NFL /NDL /NJH /NJS | Out-Null

    # .env: the OIG settings, pointed at TEST_OIG, with everything that reaches people or devices removed
    $drop = '^(PORT|HOST|DB_PATH|SAP_SQL_DATABASE|SL_COMPANY_DB|SAP_LOOKUP_DATABASE|SAP_LOOKUP_LABEL|COMPANY_KEY|COMPANY_NAME|COMPANY_LINKS|SESSION_COOKIE|APP_URL|WAREHOUSES|SAP_POSTERS|SAP_ALLOW_POSTING|SAP_ALLOW_ITEM_CREATE|BOOTSTRAP_ADMIN_USERNAME|BOOTSTRAP_ADMIN_PIN|LABEL_[A-Z_]*|SMTP_[A-Z_]*|MAIL_FROM|NOTIFY_[A-Z_]*|HTTPS_[A-Z_]*|COOKIE_SECURE|SSO_SECRET)='
    $lines = [IO.File]::ReadAllLines("$src\server\.env", $utf8)
    $keep = $lines | Where-Object { $_ -notmatch $drop }
    $wh = ($lines | Where-Object { $_ -match '^WAREHOUSES=' } | Select-Object -First 1) -replace '^WAREHOUSES=', ''
    $whEntry = ($wh -split ',' | Where-Object { ($_ -split ':')[0].Trim() -eq $Warehouse } | Select-Object -First 1)
    if (-not $whEntry) { $whEntry = $Warehouse }
    $adminPin = [string](Get-Random -Minimum 100000 -Maximum 999999)
    $new = @($keep) + @(
      '# TEST instance for the end-to-end trial - TEST_OIG only',
      "PORT=$port", 'HOST=127.0.0.1', 'DB_PATH=./data/inventory.db',
      'SAP_SQL_DATABASE=TEST_OIG', 'SL_COMPANY_DB=TEST_OIG',
      'COMPANY_KEY=test', 'COMPANY_NAME=TEST', 'SESSION_COOKIE=ic_test', 'COOKIE_SECURE=false',
      "WAREHOUSES=$whEntry",
      'SAP_POSTERS=maly', 'SAP_ALLOW_POSTING=true', 'SAP_ALLOW_ITEM_CREATE=false',
      'BOOTSTRAP_ADMIN_USERNAME=admin', "BOOTSTRAP_ADMIN_PIN=$adminPin"
    )
    if (Test-Path "$srv\.env") { Copy-Item "$srv\.env" "$srv\.env.bak-$(Get-Date -f yyyyMMddHHmm)" }
    [IO.File]::WriteAllLines("$srv\.env", [string[]]$new, $utf8)
    icacls "$srv\.env" /inheritance:r /grant:r 'SYSTEM:F' 'Administrators:F' | Out-Null
    Remove-Item $t -Recurse -Force -ErrorAction SilentlyContinue

    $chk = [IO.File]::ReadAllLines("$srv\.env", $utf8) | Where-Object { $_ -match '^(SAP_SQL_DATABASE|SL_COMPANY_DB|PORT|HOST|WAREHOUSES|SAP_POSTERS|SAP_ALLOW_POSTING)=' }
    Write-Host '== TEST .env (no secrets shown)'; $chk | ForEach-Object { Write-Host "   $_" }
    if (([IO.File]::ReadAllLines("$srv\.env", $utf8) | Where-Object { $_ -match '^(LABEL_PRINT|SMTP_HOST|NOTIFY_|COMPANY_LINKS)' }).Count) { Write-Host 'labels/mail still set - stopped' -ForegroundColor Red; exit 1 }

    Write-Host '== read-only SAP check against TEST_OIG'
    Push-Location $srv
    try { & $node dist\tools\check-sap.js; $rc = $LASTEXITCODE } finally { Pop-Location }
    if ($rc -ne 0) { Write-Host 'SAP check FAILED - TEST not started. Send me this output.' -ForegroundColor Red; exit 1 }
    StartTest
    Write-Host 'Next: -Step count'
  }
  'count' { Trial @('count', '--warehouse', $Warehouse) }
  'sap' { Trial @('sap', '--confirm-test-oig') }
  'verify' { Trial @('verify') }
  'stop' {
    $p = Running
    if ($p) { Stop-Process -Id $p -Force; Write-Host "TEST stopped (pid $p)" } else { Write-Host 'TEST is not running' }
  }
}
