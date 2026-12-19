# Server 220 (SAP): receiving end for the CRM DB backup copy from SERVER2025.
# Creates local user crmbackup (no admin rights), D:\Backups\CRM-DB (only crmbackup/SYSTEM/Administrators),
# hidden share CRM-Backup$ (crmbackup: change, Administrators: full). Touches nothing SAP-related.
# Default DRY-RUN. -Apply to execute. The password never appears on screen.
param([switch]$Apply)
$ErrorActionPreference = 'Stop'
if ($env:COMPUTERNAME -ne 'SAP') { throw 'run on server 220 (computer name SAP)' }
$Dir = 'D:\Backups\CRM-DB'; $Share = 'CRM-Backup$'; $User = 'crmbackup'
$Tmp = 'C:\OIG-Deploy\crmbackup.pw.tmp'

$cl = @(Get-ChildItem 'C:\OIG-Monitor', 'C:\OIG-Deploy' -Recurse -Depth 2 -Filter 'CHANGELOG*' -File -ErrorAction SilentlyContinue)
'CHANGELOG files: ' + $(if ($cl) { ($cl | ForEach-Object FullName) -join ', ' } else { 'none found under C:\OIG-Monitor, C:\OIG-Deploy' })
if ($cl) { '--- first 30 lines of ' + $cl[0].FullName + ' ---'; Get-Content $cl[0].FullName -TotalCount 30 -Encoding UTF8; '--- last 5 lines ---'; Get-Content $cl[0].FullName -Tail 5 -Encoding UTF8; '---' }
'D: free: {0:N1} GB' -f ((Get-PSDrive D).Free / 1GB)
'user exists:  ' + [bool](Get-LocalUser $User -ErrorAction SilentlyContinue)
'dir exists:   ' + (Test-Path $Dir)
'share exists: ' + [bool](Get-SmbShare $Share -ErrorAction SilentlyContinue)
'temp password file from SERVER2025 present: ' + (Test-Path $Tmp)
"will: create local user $User, folder $Dir, hidden share $Share, delete $Tmp, add a CHANGELOG entry"
if (-not $Apply) { 'DRY-RUN: nothing changed. Re-run with -Apply'; return }

if (-not (Test-Path $Tmp)) { throw 'temp password file missing - run "-Step offsite-prep -Apply" on SERVER2025 first' }
$sec = ConvertTo-SecureString ((Get-Content $Tmp -Raw).Trim()) -AsPlainText -Force
try {
  if (Get-LocalUser $User -ErrorAction SilentlyContinue) { Set-LocalUser $User -Password $sec }
  else { New-LocalUser -Name $User -Password $sec -PasswordNeverExpires -UserMayNotChangePassword -Description 'Writes CRM DB backups from SERVER2025 to D:\Backups\CRM-DB only' | Out-Null }
} finally { Remove-Item $Tmp -Force }
'temp password file deleted'
New-Item -ItemType Directory -Force $Dir | Out-Null
icacls $Dir /inheritance:r /grant:r 'SYSTEM:(OI)(CI)F' 'Administrators:(OI)(CI)F' "$($env:COMPUTERNAME)\$($User):(OI)(CI)M" | Out-Null
if (-not (Get-SmbShare $Share -ErrorAction SilentlyContinue)) {
  New-SmbShare -Name $Share -Path $Dir -ChangeAccess "$($env:COMPUTERNAME)\$User" -FullAccess 'BUILTIN\Administrators' -Description 'CRM DB backups from SERVER2025' | Out-Null
}
'user:  ' + (Get-LocalUser $User).Enabled
'share: ' + ((Get-SmbShareAccess $Share | ForEach-Object { "$($_.AccountName)=$($_.AccessRight)" }) -join ', ')
$entry = "$(Get-Date -Format 'yyyy-MM-dd HH:mm') | CRM DB backup target | created local user $User (no groups), $Dir (ACL: SYSTEM, Administrators, $User modify), hidden share $Share | why: off-server copy of the CRM database backups from SERVER2025 | rollback: Remove-SmbShare '$Share' -Force; Remove-LocalUser $User; Remove-Item '$Dir' -Recurse"
if ($cl) { Add-Content $cl[0].FullName $entry -Encoding UTF8; 'CHANGELOG entry added to ' + $cl[0].FullName } else { 'NO CHANGELOG FOUND - entry to record manually:'; $entry }
'SHARE OK. Next on SERVER2025: -Step offsite (dry-run, then -Apply)'
