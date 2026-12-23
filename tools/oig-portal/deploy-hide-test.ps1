# Deploy: hide test environments in the OIG portal. Dry-run by default; changes only with -Apply.
param([switch]$Apply)
$ErrorActionPreference = 'Stop'
$D    = 'C:\apps\oig-portal'
$SHA  = 'a058cdc9258cb96a70bba22b57f130e6b98fe3ce'
$BASE = "https://raw.githubusercontent.com/6v8djm77ng-star/6v8djm77ng-star.github.io/$SHA/tools/oig-portal"
$LIVE_SERVER = '4FF55C4831B9B1CEAB4EB9A2C6DEE4114D6AA3B0F174961A4CC3D658D61E9407'
$files = @(
  @{ rel='server.js';                       hash='666D63832F0C960F39353D0A57A852A6F6833DFC223372215C58B720FDEE0873' },
  @{ rel='public\index.html';               hash='317FAAFEFC6BC501A7D66D37C38044C54C1713391C4C1F1E966A25F5E99B8724' },
  @{ rel='public\assets\index-C1XJA07G.js'; hash='D6D64C390D3ED4EDAB840DA932FFD9AC1C568B6AFFB7D06D800B3CBDC4D4BB8E' }
)
$node = 'C:\apps\runtime\node\node.exe'
function TestCount { $j = (Invoke-WebRequest http://127.0.0.1:4990/api/apps -UseBasicParsing -TimeoutSec 30).Content | ConvertFrom-Json; @($j.apps | Where-Object env -eq 'test').Count }

$cur = (Get-FileHash "$D\server.js").Hash
if ($cur -eq $files[0].hash) { 'already deployed'; "test cards shown now: $(TestCount)"; return }
if ($cur -ne $LIVE_SERVER) { "STOP: live server.js is not the expected version ($($cur.Substring(0,16)))"; return }
"test cards shown now: $(TestCount)"
'will: replace server.js and index.html, add assets\index-C1XJA07G.js, restart task OIG Portal, verify, auto-rollback on failure'
if (-not $Apply) { 'DRY-RUN: nothing changed. Re-run with -Apply'; return }

[Net.ServicePointManager]::SecurityProtocol = 'Tls12'
$tmp = Join-Path $env:TEMP ('oig-portal-' + (Get-Date -f yyyyMMddHHmmss)); New-Item -ItemType Directory $tmp | Out-Null
foreach ($f in $files) {
  $out = Join-Path $tmp ($f.rel -replace '\\','_')
  Invoke-WebRequest "$BASE/$($f.rel -replace '\\','/')" -OutFile $out -UseBasicParsing
  if ((Get-FileHash $out).Hash -ne $f.hash) { Remove-Item $tmp -Recurse -Force; "STOP: download mismatch $($f.rel)"; return }
  $f.tmp = $out
}
Copy-Item $files[0].tmp "$tmp\check.js"; & $node --check "$tmp\check.js"; if ($LASTEXITCODE) { Remove-Item $tmp -Recurse -Force; 'STOP: syntax error'; return }

$ts = Get-Date -f yyyyMMdd-HHmmss
$bakServer = "$D\server.js.bak-$ts"; $bakIndex = "$D\public\index.html.bak-$ts"
Copy-Item "$D\server.js" $bakServer; Copy-Item "$D\public\index.html" $bakIndex
foreach ($f in $files) { Copy-Item $f.tmp (Join-Path $D $f.rel) -Force }
Remove-Item $tmp -Recurse -Force

Stop-ScheduledTask 'OIG Portal'; Start-Sleep 2; Start-ScheduledTask 'OIG Portal'
$ok = $false
foreach ($i in 1..10) { Start-Sleep 3; try { $null = Invoke-WebRequest http://127.0.0.1:4990/api/health -UseBasicParsing -TimeoutSec 5; $ok = $true; break } catch {} }
$n = if ($ok) { try { TestCount } catch { -1 } } else { -1 }
if ($ok -and $n -eq 0) {
  "DEPLOY OK: portal up, test cards shown: 0. backups: $bakServer , $bakIndex"
  foreach ($pat in 'server.js.bak-*','public\index.html.bak-*') {
    Get-ChildItem (Join-Path $D $pat) | Sort-Object LastWriteTime -Descending | Select-Object -Skip 5 | Remove-Item -Force
  }
} else {
  "FAILED (up=$ok, test cards=$n) - rolling back"
  Copy-Item $bakServer "$D\server.js" -Force; Copy-Item $bakIndex "$D\public\index.html" -Force
  Stop-ScheduledTask 'OIG Portal'; Start-Sleep 2; Start-ScheduledTask 'OIG Portal'; Start-Sleep 5; 'rolled back'
}
