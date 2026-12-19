# OIG CRM database: move from Neon to a local PostgreSQL 17 on SERVER2025.
# Separate instance (service oig-crm-postgres, 127.0.0.1:5433) - does not touch SAP BI's postgres on 5432.
# Default is DRY-RUN (changes nothing). Add -Apply to execute. Never prints passwords or connection URLs.
#   -Step install : download PG17 binaries, init data dir, register service, create role crm_app + db crm
#   -Step copy    : read-only dump of Neon -> restore into local db crm (wiped first) -> per-table row compare
# The CRM keeps running on Neon during both steps. Cutover (.env switch) is a separate, later step.
param([switch]$Apply, [ValidateSet('install','copy')][string]$Step = 'install')
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($env:COMPUTERNAME -notmatch 'SERVER2025') { throw 'run on SERVER2025' }

$Root = 'C:\apps\runtime\pg17'
$Bin  = "$Root\pgsql\bin"
$Data = 'C:\apps\runtime\pgdata-crm'
$Sec  = 'C:\apps\runtime\pg17-secrets'
$Work = 'C:\apps\runtime\pg17-work'
$Svc  = 'oig-crm-postgres'
$Port = 5433
$EnvF = 'C:\apps\facebook-service-agent\.env'

# initdb/pg_ctl drop the Administrators group from their token, so the running admin user is granted by name too.
function Lock-Dir($p) {
  $me = "$($env:USERDOMAIN)\$($env:USERNAME)"
  icacls $p /inheritance:r /grant:r 'SYSTEM:(OI)(CI)F' 'Administrators:(OI)(CI)F' "${me}:(OI)(CI)F" | Out-Null
  Get-ChildItem $p -File | ForEach-Object { icacls $_.FullName /grant "${me}:F" | Out-Null }
}
function New-Secret { $b = New-Object byte[] 24; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); -join ($b | ForEach-Object { $_.ToString('x2') }) }
function Read-Secret($n) { (Get-Content "$Sec\$n.pw" -Raw).Trim() }
function Invoke-Local($user, $db, $sql) {
  $env:PGPASSWORD = Read-Secret $user
  try { $sql | & "$Bin\psql.exe" -X -q -At -F '|' -v ON_ERROR_STOP=1 -h 127.0.0.1 -p $Port -U $user -d $db -f - }
  finally { Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue }
  if ($LASTEXITCODE) { throw "psql failed ($user@$db)" }
}
function Get-NeonUrl {
  $l = Select-String -Path $EnvF -Pattern '^\s*POSTGRES_URL\s*=' | Select-Object -First 1
  if (-not $l) { throw 'POSTGRES_URL not found in CRM .env' }
  $u = ($l.Line -replace '^\s*POSTGRES_URL\s*=\s*','').Trim().Trim('"')
  if ($u -notmatch 'neon\.tech') { throw 'POSTGRES_URL is not Neon any more - refusing' }
  $u -replace '-pooler\.', '.'   # direct endpoint: pg_dump must not go through the pooler
}
$CountSql = "select table_name, (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from public.%I', table_name), false, true, '')))[1]::text from information_schema.tables where table_schema='public' and table_type='BASE TABLE' order by 1;"

if ($Step -eq 'install') {
  if (Get-Service $Svc -ErrorAction SilentlyContinue) { "already installed: $Svc ($((Get-Service $Svc).Status))"; return }
  if (Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue) { throw "port $Port already in use" }
  if ((Test-Path $Data) -and -not (Test-Path "$Data\PG_VERSION") -and -not (Get-ChildItem $Data -Force)) { Remove-Item $Data }
  if (Test-Path $Data) { throw "$Data already exists - not overwriting" }
  [Net.ServicePointManager]::SecurityProtocol = 'Tls12'
  $url = $null
  foreach ($v in '17.12','17.11','17.10','17.9','17.8','17.7','17.6','17.5') {
    $u = "https://get.enterprisedb.com/postgresql/postgresql-$v-1-windows-x64-binaries.zip"
    try { $r = Invoke-WebRequest $u -Method Head -UseBasicParsing -TimeoutSec 20; if ($r.StatusCode -eq 200) { $url = $u; break } } catch {}
  }
  if (-not $url) { throw 'no PostgreSQL 17 Windows binaries found at get.enterprisedb.com' }
  'C: free: {0:N1} GB' -f ((Get-PSDrive C).Free / 1GB)
  "binaries: $url"
  "will create: $Root, data $Data, service $Svc (auto start) on 127.0.0.1:$Port, role crm_app, database crm"
  "passwords: generated here, stored only in $Sec (SYSTEM + Administrators only)"
  if (-not $Apply) { 'DRY-RUN: nothing changed. Re-run with -Apply'; return }

  New-Item -ItemType Directory -Force $Root, $Sec, $Work | Out-Null; Lock-Dir $Sec; Lock-Dir $Work
  $have = @('postgres','initdb','pg_ctl','psql','pg_dump','pg_restore') | Where-Object { -not (Test-Path "$Bin\$_.exe") }
  if (-not $have -and (Test-Path "$Root\pgsql\share\postgres.bki")) { 'binaries already extracted - skipping download' } else {
    $zip = "$Work\pg17.zip"
    if (-not (Test-Path $zip) -or (Get-Item $zip).Length -lt 250MB) { 'downloading (~370 MB)...'; Invoke-WebRequest $url -OutFile $zip -UseBasicParsing }
    else { 'zip already downloaded - reusing' }
    # Extract only the server/client parts. pgAdmin 4 has paths over 260 chars that break Expand-Archive.
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $z = [IO.Compression.ZipFile]::OpenRead($zip); $n = 0
    try {
      foreach ($e in $z.Entries) {
        if ($e.FullName -notmatch '^pgsql/(bin|lib|share)/' -or $e.FullName.EndsWith('/')) { continue }
        $dest = Join-Path $Root ($e.FullName -replace '/', '\')
        New-Item -ItemType Directory -Force (Split-Path $dest) | Out-Null
        [IO.Compression.ZipFileExtensions]::ExtractToFile($e, $dest, $true); $n++
      }
    } finally { $z.Dispose() }
    "extracted $n files"
    foreach ($x in 'postgres','initdb','pg_ctl','psql','pg_dump','pg_restore') { if (-not (Test-Path "$Bin\$x.exe")) { throw "missing $x.exe after extract" } }
    Remove-Item $zip
  }
  & "$Bin\postgres.exe" --version
  foreach ($s in 'postgres','crm_app') { if (-not (Test-Path "$Sec\$s.pw")) { [IO.File]::WriteAllText("$Sec\$s.pw", (New-Secret)) } }
  # initdb runs without the Administrators group: pre-create the data dir for this user + the service account.
  New-Item -ItemType Directory -Force $Data | Out-Null
  icacls $Data /grant "$($env:USERDOMAIN)\$($env:USERNAME):(OI)(CI)F" 'NT AUTHORITY\NetworkService:(OI)(CI)F' | Out-Null
  & "$Bin\initdb.exe" -D $Data -U postgres --pwfile="$Sec\postgres.pw" -A scram-sha-256 -E UTF8 --locale=C | Out-Null
  if ($LASTEXITCODE) { throw 'initdb failed' }
  Add-Content "$Data\postgresql.conf" "`r`nlisten_addresses = '127.0.0.1'`r`nport = $Port`r`n" -Encoding ascii
  icacls $Data /grant 'NT AUTHORITY\NetworkService:(OI)(CI)F' | Out-Null
  & "$Bin\pg_ctl.exe" register -N $Svc -D $Data -S auto
  if ($LASTEXITCODE) { throw 'service register failed' }
  Start-Service $Svc; Start-Sleep 5
  Invoke-Local 'postgres' 'postgres' ("create role crm_app login password '" + (Read-Secret 'crm_app') + "'; create database crm owner crm_app;")
  'service: ' + (Get-Service $Svc).Status
  'check:   ' + (Invoke-Local 'crm_app' 'crm' "select current_user||' @ '||current_database()||' pg '||current_setting('server_version');")
  'INSTALL OK. Next: -Step copy (dry-run first)'
  return
}

if ($Step -eq 'copy') {
  if (-not (Get-Service $Svc -ErrorAction SilentlyContinue)) { throw 'run -Step install first' }
  $neon = Get-NeonUrl
  $f = "$Work\crm.dump"
  'will: dump Neon (read-only) to ' + $f + ', wipe local db crm on port ' + $Port + ', restore, compare row counts per table'
  'the CRM keeps writing to Neon meanwhile - busy tables may show Neon a few rows ahead; that is expected'
  if (-not $Apply) { 'DRY-RUN: nothing changed. Re-run with -Apply'; return }

  $t0 = Get-Date
  & "$Bin\pg_dump.exe" -Fc --no-owner --no-acl -f $f -d $neon
  if ($LASTEXITCODE) { throw 'pg_dump failed' }
  'dump: {0:N0} MB in {1:N0}s' -f ((Get-Item $f).Length / 1MB), ((Get-Date) - $t0).TotalSeconds
  Invoke-Local 'postgres' 'postgres' 'drop database if exists crm with (force); create database crm owner crm_app;'
  $t1 = Get-Date
  $env:PGPASSWORD = Read-Secret 'crm_app'
  # PS 5.1 turns redirected native stderr into errors; pg_restore warnings must not abort the script.
  $ErrorActionPreference = 'Continue'
  & "$Bin\pg_restore.exe" --no-owner --no-acl -j 4 -h 127.0.0.1 -p $Port -U crm_app -d crm $f 2>&1 | ForEach-Object { "  restore: $_" }
  $rc = $LASTEXITCODE; $ErrorActionPreference = 'Stop'; Remove-Item Env:PGPASSWORD
  'restore exit code {0} in {1:N0}s' -f $rc, ((Get-Date) - $t1).TotalSeconds

  $loc = @{}; Invoke-Local 'crm_app' 'crm' $CountSql | ForEach-Object { $a = $_ -split '\|'; $loc[$a[0]] = [long]$a[1] }
  $nrows = $CountSql | & "$Bin\psql.exe" -X -q -At -F '|' -d $neon -f -
  $neonC = @{}; $nrows | ForEach-Object { $a = $_ -split '\|'; $neonC[$a[0]] = [long]$a[1] }
  $bad = 0; $drift = 0
  foreach ($k in ($neonC.Keys | Sort-Object)) {
    $n = $neonC[$k]; $l = if ($loc.ContainsKey($k)) { $loc[$k] } else { -1 }
    if ($l -eq -1) { "  MISSING locally: $k ($n rows)"; $bad++ }
    elseif ($l -gt $n -or ($n - $l) -gt 50) { "  MISMATCH $k  neon=$n local=$l"; $bad++ }
    elseif ($n -ne $l) { "  drift    $k  neon=$n local=$l (new rows written during copy)"; $drift++ }
  }
  foreach ($k in $loc.Keys) { if (-not $neonC.ContainsKey($k)) { "  EXTRA locally: $k"; $bad++ } }
  'tables neon={0} local={1}  rows neon={2:N0} local={3:N0}  drift tables={4}' -f $neonC.Count, $loc.Count, ($neonC.Values | Measure-Object -Sum).Sum, ($loc.Values | Measure-Object -Sum).Sum, $drift
  if ($bad -eq 0 -and $rc -eq 0) { 'TEST COPY OK' } else { "TEST COPY NOT OK: $bad problem(s), restore exit $rc" }
}
