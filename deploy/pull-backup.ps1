# pull-backup.ps1 — run this on YOUR WINDOWS LAPTOP, not on the server.
#
#   cd <repo>
#   .\deploy\pull-backup.ps1
#
# It asks the server to build a backup, then copies the result down to your laptop and verifies the
# copy byte-for-byte. Nothing is deleted on the server; the cron job keeps its own 14-day rotation there.
#
# Needs the OpenSSH client that ships with Windows 10/11 (check: ssh -V). If you log in with a password,
# ssh and scp will each ask for it; with a key they won't ask at all.
#
# Options:
#   .\deploy\pull-backup.ps1 -Server root@1.2.3.4 -OutDir D:\Backups\handovers

param(
  [string]$Server    = "root@179.67.213.147",
  [string]$RemoteDir = "/opt/handovers",
  [string]$OutDir    = "$env:USERPROFILE\Downloads\handovers-backups"
)

$ErrorActionPreference = "Stop"

$stamp = Get-Date -Format "yyyy-MM-dd_HHmm"
$dest  = Join-Path $OutDir $stamp
New-Item -ItemType Directory -Force -Path $dest | Out-Null

Write-Host "1/4  building the backup on $Server ..."
ssh $Server "cd $RemoteDir && bash deploy/backup.sh"
if ($LASTEXITCODE -ne 0) { throw "the server-side backup failed (exit $LASTEXITCODE) — nothing downloaded" }

Write-Host "2/4  finding the newest two files ..."
$names = @(ssh $Server "ls -1t $RemoteDir/backups | head -2")
if ($LASTEXITCODE -ne 0 -or $names.Count -eq 0) { throw "could not list $RemoteDir/backups" }

Write-Host "3/4  downloading to $dest"
foreach ($raw in $names) {
  $name = "$raw".Trim()
  if (-not $name) { continue }
  scp "${Server}:${RemoteDir}/backups/${name}" $dest
  if ($LASTEXITCODE -ne 0) { throw "download failed for $name" }
}

Write-Host "4/4  verifying the copy ..."
$ok = $true
foreach ($f in Get-ChildItem $dest) {
  $remote = (& ssh $Server "sha256sum $RemoteDir/backups/$($f.Name)" 2>$null) -split '\s+' | Select-Object -First 1
  $local  = (Get-FileHash -Algorithm SHA256 -Path $f.FullName).Hash.ToLower()
  if ($remote -and $remote -eq $local) {
    Write-Host ("     OK   {0}  {1:N2} MB" -f $f.Name, ($f.Length / 1MB))
  } else {
    Write-Host ("     FAIL {0}  local={1} remote={2}" -f $f.Name, $local, $remote)
    $ok = $false
  }
}

if (-not $ok) { throw "a file did not match the server — do not trust this copy" }
Write-Host "`nBackup is on your laptop: $dest"
