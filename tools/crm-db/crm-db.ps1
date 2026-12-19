# OIG CRM database: move from Neon to a local PostgreSQL 17 on SERVER2025.
# Separate instance (service oig-crm-postgres, 127.0.0.1:5433) - does not touch SAP BI's postgres on 5432.
# Default is DRY-RUN (changes nothing). Add -Apply to execute. Never prints passwords or connection URLs.
#   -Step install : download PG17 binaries, init data dir, register service, create role crm_app + db crm
#   -Step copy    : read-only dump of Neon -> restore into local db crm (wiped first) -> per-table row compare
# The CRM keeps running on Neon during both steps. Cutover (.env switch) is a separate, later step.
param([switch]$Apply, [ValidateSet('install','copy','cutover','backup','offsite-prep','offsite')][string]$Step = 'install')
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

# Dump Neon -> wipe + restore local crm -> compare row counts. $Strict: counts must be identical (CRM stopped).
function Copy-FromNeon([string]$neon, [bool]$Strict) {
  $script:CopyOk = $false
  $f = "$Work\crm.dump"
  $t0 = Get-Date
  & "$Bin\pg_dump.exe" -Fc --no-owner --no-acl -f $f -d $neon
  if ($LASTEXITCODE) { 'pg_dump FAILED'; return }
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
    elseif ($n -ne $l -and ($Strict -or $l -gt $n -or ($n - $l) -gt 50)) { "  MISMATCH $k  neon=$n local=$l"; $bad++ }
    elseif ($n -ne $l) { "  drift    $k  neon=$n local=$l (new rows written during copy)"; $drift++ }
  }
  foreach ($k in $loc.Keys) { if (-not $neonC.ContainsKey($k)) { "  EXTRA locally: $k"; $bad++ } }
  if ($neonC.Count -eq 0) { '  could not count rows on Neon'; $bad++ }
  'tables neon={0} local={1}  rows neon={2:N0} local={3:N0}  drift tables={4}' -f $neonC.Count, $loc.Count, ($neonC.Values | Measure-Object -Sum).Sum, ($loc.Values | Measure-Object -Sum).Sum, $drift
  $script:CopyOk = ($bad -eq 0 -and $rc -eq 0)
}

if ($Step -eq 'copy') {
  if (-not (Get-Service $Svc -ErrorAction SilentlyContinue)) { throw 'run -Step install first' }
  $neon = Get-NeonUrl
  'will: dump Neon (read-only), wipe local db crm on port ' + $Port + ', restore, compare row counts per table'
  'the CRM keeps writing to Neon meanwhile - busy tables may show Neon a few rows ahead; that is expected'
  if (-not $Apply) { 'DRY-RUN: nothing changed. Re-run with -Apply'; return }
  Copy-FromNeon $neon $false
  if ($script:CopyOk) { 'TEST COPY OK' } else { 'TEST COPY NOT OK' }
  return
}

# ---------------- cutover: CRM moves from Neon to local (after hours, ~5 min downtime) ----------------
$CrmSvc   = 'oig-fsa'
$DbKeys   = 'DATABASE_URL','DATABASE_URL_UNPOOLED','DATABASE_URL_DIRECT','POSTGRES_URL','POSTGRES_PRISMA_URL','POSTGRES_URL_NON_POOLING','POSTGRES_URL_NO_SSL'
$PartKeys = @{ PGHOST='127.0.0.1'; PGHOST_UNPOOLED='127.0.0.1'; POSTGRES_HOST='127.0.0.1'; PGUSER='crm_app'; POSTGRES_USER='crm_app'; PGDATABASE='crm'; POSTGRES_DATABASE='crm'; PGPORT="$Port" }
$PwKeys   = 'PGPASSWORD','POSTGRES_PASSWORD'

function Get-EnvKeys($path) {
  $found = @(); $unknown = @()
  foreach ($l in (Get-Content $path -Encoding UTF8)) {
    if ($l -notmatch '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$') { continue }
    $k = $Matches[1]; $v = $Matches[2]
    if ($DbKeys -contains $k -or $PartKeys.ContainsKey($k) -or $PwKeys -contains $k) { $found += $k }
    elseif ($v -match 'neon\.tech|npg_') { $unknown += $k }
  }
  @{ found = $found; unknown = $unknown }
}
function Switch-Env($path, $url, $pw) {
  $out = foreach ($l in (Get-Content $path -Encoding UTF8)) {
    if ($l -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=') {
      $k = $Matches[1]
      if ($DbKeys -contains $k) { "$k=""$url"""; continue }
      if ($PartKeys.ContainsKey($k)) { "$k=""$($PartKeys[$k])"""; continue }
      if ($PwKeys -contains $k) { "$k=""$pw"""; continue }
    }
    $l
  }
  [IO.File]::WriteAllText("$path.tmp", (($out -join "`r`n") + "`r`n"), (New-Object Text.UTF8Encoding($false)))
  Move-Item "$path.tmp" $path -Force
}

if ($Step -eq 'cutover') {
  if (-not (Get-Service $Svc -ErrorAction SilentlyContinue)) { throw 'run -Step install first' }
  $neon = Get-NeonUrl
  $neonHost = ([regex]::Match($neon, '@([^/:?]+)')).Groups[1].Value -replace '^(ep-[a-z0-9-]+?)(-pooler)?\.', '$1.'
  'CRM service: ' + (Get-Service $CrmSvc).Status
  $h0 = try { (Invoke-WebRequest http://127.0.0.1:4995/api/health -UseBasicParsing -TimeoutSec 10).Content } catch { 'ERR ' + $_.Exception.Message }
  'CRM health now (on Neon): ' + $h0
  if ($h0 -notmatch '"ok"\s*:\s*true') { 'STOP: /api/health does not report ok on Neon - cannot use it to verify the cutover. Tell Claude.'; return }

  # Every .env on this server that points at the SAME Neon database is switched together.
  $cands = @($EnvF) + @(Get-ChildItem C:\apps -Directory | Where-Object { $_.Name -notmatch '\.bak-|_previous-|^_backups$|^backups$|^facebook-service-agent$' } | ForEach-Object {
    Get-ChildItem $_.FullName -File -Force -Recurse -Depth 2 -Include '.env*','*.json','*.cjs','*.ps1','*.cmd' -ErrorAction SilentlyContinue |
      Where-Object { $_.FullName -notmatch '\\node_modules\\|\.bak|\.example$' -and $_.Length -lt 2MB } |
      Where-Object { Select-String -Path $_.FullName -Pattern 'neon\.tech' -Quiet -ErrorAction SilentlyContinue } | ForEach-Object FullName })
  $envFiles = @(); $stop = $false
  foreach ($c in $cands) {
    $txt = Get-Content $c -Raw -Encoding UTF8
    $hosts = [regex]::Matches($txt, '(ep-[a-z0-9-]+?)(-pooler)?\.[a-z0-9.-]*neon\.tech') | ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique
    $mine = $hosts | Where-Object { $neonHost -like "$_.*" }
    if (-not $mine) { "  other Neon database, NOT touched: $c"; continue }
    if ((Split-Path $c -Leaf) -notlike '.env*') { "STOP: $c holds the CRM Neon address but is not a .env file - tell Claude"; $stop = $true; continue }
    $k = Get-EnvKeys $c
    if ($k.unknown) { "STOP: $c has unknown keys pointing at Neon: " + ($k.unknown -join ', '); $stop = $true; continue }
    "  will switch: $c  keys: " + ($k.found -join ', ')
    $envFiles += $c
  }
  $apps = $envFiles | ForEach-Object { Split-Path $_ -Parent }
  $tasks = @(Get-ScheduledTask | Where-Object { $_.State -ne 'Disabled' } | Where-Object {
    $t = $_; $act = ($t.Actions | ForEach-Object { "$($_.Execute) $($_.Arguments) $($_.WorkingDirectory)" }) -join ' '
    $t.TaskName -like 'OIG FSA*' -or ($apps | Where-Object { $act -like "*$_*" }) })
  $svcs = @(Get-CimInstance Win32_Service | Where-Object { $p = $_.PathName; $_.Name -ne $CrmSvc -and $_.State -eq 'Running' -and ($apps | Where-Object { $p -like "*$_*" }) } | ForEach-Object Name)
  'scheduled tasks paused during cutover: ' + (($tasks | ForEach-Object TaskName) -join ', ')
  'other services stopped during cutover: ' + $(if ($svcs) { $svcs -join ', ' } else { 'none' })
  if ($stop) { return }
  'expected downtime: ~2-5 min. Rollback is automatic if the CRM does not come back healthy.'
  if (-not $Apply) { 'DRY-RUN: nothing changed. Re-run with -Apply (after hours)'; return }

  $ts = Get-Date -Format yyyyMMddHHmmss
  $baks = @{}
  function Resume-All {
    foreach ($s in @($CrmSvc) + $svcs) { Start-Service $s -ErrorAction SilentlyContinue }
    foreach ($t in $tasks) { Enable-ScheduledTask -TaskName $t.TaskName -TaskPath $t.TaskPath | Out-Null }
  }
  function Restore-Envs { foreach ($e in $baks.Keys) { Copy-Item $baks[$e] $e -Force } }
  'pausing ' + $tasks.Count + ' scheduled tasks, stopping ' + (@($CrmSvc) + $svcs -join ', ')
  foreach ($t in $tasks) { Disable-ScheduledTask -TaskName $t.TaskName -TaskPath $t.TaskPath | Out-Null; if ((Get-ScheduledTask -TaskName $t.TaskName -TaskPath $t.TaskPath).State -eq 'Running') { Stop-ScheduledTask -TaskName $t.TaskName -TaskPath $t.TaskPath } }
  foreach ($s in @($CrmSvc) + $svcs) { Stop-Service $s -Force }
  Start-Sleep 3
  if ((Get-Service $CrmSvc).Status -ne 'Stopped') { 'STOP: CRM did not stop'; Resume-All; return }

  'final copy (CRM stopped - counts must match exactly)'
  try { Copy-FromNeon $neon $true } catch { "ERROR during copy: $($_.Exception.Message)"; $script:CopyOk = $false }
  if (-not $script:CopyOk) { 'FINAL COPY NOT OK - everything restarted on Neon, nothing switched'; Resume-All; return }

  try {
    $pw = Read-Secret 'crm_app'
    $url = "postgresql://crm_app:$pw@127.0.0.1:$Port/crm?schema=public"
    foreach ($e in $envFiles) { $b = "$e.bak-neon-$ts"; Copy-Item $e $b; $baks[$e] = $b; Switch-Env $e $url $pw; "  switched $e (backup $b)" }
    if (-not (Select-String -Path $EnvF -Pattern '^\s*DATABASE_URL_UNPOOLED\s*=' -Quiet)) { [IO.File]::AppendAllText($EnvF, "DATABASE_URL_UNPOOLED=""$url""`r`n") }
    Remove-Variable pw, url
    'starting CRM'
    Start-Service $CrmSvc
    $ok = $false
    foreach ($i in 1..24) {
      Start-Sleep 5
      try { $r = Invoke-WebRequest http://127.0.0.1:4995/api/health -UseBasicParsing -TimeoutSec 5; if ($r.Content -match '"ok"\s*:\s*true') { $ok = $true; break } } catch {}
    }
    $conns = Invoke-Local 'postgres' 'postgres' "select count(*) from pg_stat_activity where datname='crm' and usename='crm_app';"
    if ($ok -and [int]$conns -gt 0) {
      Resume-All
      "CUTOVER OK: CRM healthy on local PostgreSQL after $($i*5)s, $conns connection(s). Tasks and services resumed."
      'rollback (loses anything written since now): stop oig-fsa, copy back each .bak-neon-' + $ts + ' file, start oig-fsa'
    } else {
      "CRM NOT healthy on local DB (health=$ok, connections=$conns) - ROLLING BACK to Neon"
      Stop-Service $CrmSvc -Force; Restore-Envs; Resume-All
      'rolled back: everything on Neon again'
    }
  } catch {
    "ERROR after stop: $($_.Exception.Message) - ROLLING BACK to Neon"
    Stop-Service $CrmSvc -Force -ErrorAction SilentlyContinue
    Restore-Envs; Resume-All; 'rolled back: everything on Neon again'
  }
  return
}

# ---------------- nightly backup task ----------------
if ($Step -eq 'backup') {
  $dir = 'C:\apps\backups\crm-db'
  $task = 'OIG CRM DB backup'
  $cmd = @"
`$ErrorActionPreference='Stop'; `$env:PGPASSWORD=(Get-Content '$Sec\crm_app.pw' -Raw).Trim()
`$f='$dir\crm-'+(Get-Date -Format yyyyMMdd-HHmm)+'.dump'
& '$Bin\pg_dump.exe' -Fc --no-owner --no-acl -h 127.0.0.1 -p $Port -U crm_app -d crm -f `$f
if (`$LASTEXITCODE) { throw 'pg_dump failed' }
Get-ChildItem '$dir' -Filter 'crm-*.dump' | Sort-Object Name -Descending | Select-Object -Skip 14 | Remove-Item
"@
  "will: create $dir, script $dir\backup.ps1, task '$task' daily 02:17 as SYSTEM, keep 14 dumps"
  if (-not $Apply) { 'DRY-RUN: nothing changed. Re-run with -Apply'; return }
  New-Item -ItemType Directory -Force $dir | Out-Null; Lock-Dir $dir
  [IO.File]::WriteAllText("$dir\backup.ps1", $cmd)
  $a = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$dir\backup.ps1`""
  $t = New-ScheduledTaskTrigger -Daily -At '02:17'
  Register-ScheduledTask -TaskName $task -Action $a -Trigger $t -User 'SYSTEM' -RunLevel Highest -Force | Out-Null
  Start-ScheduledTask $task; Start-Sleep 20
  $last = Get-ChildItem $dir -Filter 'crm-*.dump' | Sort-Object Name -Descending | Select-Object -First 1
  if ($last) { 'BACKUP OK: {0} ({1:N0} MB)' -f $last.Name, ($last.Length/1MB) } else { 'no dump yet - check: Get-ScheduledTaskInfo "' + $task + '"' }
}

# ---------------- off-server copy to \\192.168.0.220\CRM-Backup$ (server 220 = SAP) ----------------
$OffHost  = '192.168.0.220'
$OffShare = "\\$OffHost\CRM-Backup`$"
$OffUser  = 'SAP\crmbackup'
$OffTmp   = "\\$OffHost\OIG-Deploy\crmbackup.pw.tmp"

if ($Step -eq 'offsite-prep') {
  # Password for the backup user on server 220: generated here, handed over through a temp file the 220 script deletes.
  "will: create $Sec\crmbackup.pw (if missing) and copy it to $OffTmp for the one-time setup on server 220"
  if (-not $Apply) { 'DRY-RUN: nothing changed. Re-run with -Apply'; return }
  if (-not (Test-Path "$Sec\crmbackup.pw")) { [IO.File]::WriteAllText("$Sec\crmbackup.pw", 'Ob7!' + (New-Secret)) }
  if (-not (Test-Path "\\$OffHost\OIG-Deploy")) { throw "\\$OffHost\OIG-Deploy not reachable from this session" }
  Copy-Item "$Sec\crmbackup.pw" $OffTmp -Force
  'PREP OK. Now run the server-220 script there (it reads and deletes the temp file).'
  return
}

if ($Step -eq 'offsite') {
  $dir = 'C:\apps\backups\crm-db'
  $task = 'OIG CRM DB backup'
  if (-not (Test-Path "$Sec\crmbackup.pw")) { throw 'run -Step offsite-prep first' }
  $cmd = @"
`$ErrorActionPreference='Stop'; `$log='$dir\backup.log'
function Log(`$m) { Add-Content `$log ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '  ' + `$m) }
try {
  `$env:PGPASSWORD=(Get-Content '$Sec\crm_app.pw' -Raw).Trim()
  `$f='$dir\crm-'+(Get-Date -Format yyyyMMdd-HHmm)+'.dump'
  & '$Bin\pg_dump.exe' -Fc --no-owner --no-acl -h 127.0.0.1 -p $Port -U crm_app -d crm -f `$f
  if (`$LASTEXITCODE) { throw 'pg_dump failed' }
  Remove-Item Env:PGPASSWORD
  Get-ChildItem '$dir' -Filter 'crm-*.dump' | Sort-Object Name -Descending | Select-Object -Skip 14 | Remove-Item
  Log ('local OK ' + (Split-Path `$f -Leaf) + ' ' + [math]::Round((Get-Item `$f).Length/1MB) + ' MB')
} catch { Log ('LOCAL FAILED: ' + `$_.Exception.Message); exit 1 }
try {
  `$pw = ConvertTo-SecureString (Get-Content '$Sec\crmbackup.pw' -Raw).Trim() -AsPlainText -Force
  `$cred = New-Object System.Management.Automation.PSCredential('$OffUser', `$pw)
  New-PSDrive -Name CRMOFF -PSProvider FileSystem -Root '$OffShare' -Credential `$cred | Out-Null
  Copy-Item `$f 'CRMOFF:\' -Force
  if ((Get-Item ('CRMOFF:\' + (Split-Path `$f -Leaf))).Length -ne (Get-Item `$f).Length) { throw 'size mismatch after copy' }
  Get-ChildItem 'CRMOFF:\' -Filter 'crm-*.dump' | Sort-Object Name -Descending | Select-Object -Skip 30 | Remove-Item
  Log ('offsite OK ' + (Split-Path `$f -Leaf) + ' -> $OffShare')
} catch { Log ('OFFSITE FAILED: ' + `$_.Exception.Message); exit 2 }
finally { Remove-PSDrive CRMOFF -ErrorAction SilentlyContinue }
"@
  "will: rewrite $dir\backup.ps1 to also copy each dump to $OffShare (keep 30 there), log to $dir\backup.log, then run the task once as a test"
  if (-not $Apply) { 'DRY-RUN: nothing changed. Re-run with -Apply'; return }
  if (Test-Path "$dir\backup.ps1") { Copy-Item "$dir\backup.ps1" "$dir\backup.ps1.bak-$(Get-Date -Format yyyyMMddHHmmss)" }
  [IO.File]::WriteAllText("$dir\backup.ps1", $cmd)
  Start-ScheduledTask $task
  foreach ($i in 1..12) { Start-Sleep 5; if ((Get-ScheduledTask $task).State -ne 'Running') { break } }
  'last log lines:'; Get-Content "$dir\backup.log" -Tail 3 | ForEach-Object { "  $_" }
  if ((Get-Content "$dir\backup.log" -Tail 1) -match 'offsite OK') { 'OFFSITE OK' } else { 'OFFSITE NOT OK - see log lines above' }
}
