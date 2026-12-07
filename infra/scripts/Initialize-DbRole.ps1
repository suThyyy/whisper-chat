[CmdletBinding()]
param(
  [string]$GatewayUser = 'whisperchat_gateway',
  [string]$EnvPath = '',
  [string]$BackupDir = '',
  [switch]$RotatePassword,
  [switch]$SkipDbApply,
  [switch]$Verify
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
if (-not $EnvPath) {
  $EnvPath = Join-Path $repoRoot 'server\.env'
}
if (-not $BackupDir) {
  $BackupDir = Join-Path $repoRoot 'infra\secrets'
}

if (-not (Test-Path -LiteralPath $EnvPath)) {
  throw "Missing env file at $EnvPath. Run Initialize-DevSecrets.ps1 first."
}

if ($GatewayUser -notmatch '^[a-z_][a-z0-9_]{1,62}$') {
  throw "Invalid -GatewayUser identifier: $GatewayUser"
}

function New-SecureHex([int]$ByteLength = 32) {
  $bytes = New-Object byte[] $ByteLength
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  return (($bytes | ForEach-Object { $_.ToString('x2') }) -join '')
}

function Read-EnvFile([string]$Path) {
  $rawLines = [System.IO.File]::ReadAllLines($Path, [System.Text.UTF8Encoding]::new($false))
  $entries = New-Object System.Collections.Generic.List[object]
  $map = @{}
  foreach ($line in $rawLines) {
    if ($line -match '^\s*([^#=]+?)=(.*)$') {
      $key = $Matches[1].Trim()
      $val = $Matches[2]
      $map[$key] = $val
      $entries.Add(@{ Type = 'kv'; Key = $key; Value = $val })
    } else {
      $entries.Add(@{ Type = 'raw'; Raw = $line })
    }
  }
  return @{ Entries = $entries; Map = $map }
}

function Set-EnvKey($Parsed, [string]$Key, [string]$Value) {
  $Parsed.Map[$Key] = $Value
  foreach ($entry in $Parsed.Entries) {
    if ($entry.Type -eq 'kv' -and $entry.Key -eq $Key) {
      $entry.Value = $Value
      return
    }
  }
  $Parsed.Entries.Add(@{ Type = 'kv'; Key = $Key; Value = $Value })
}

function Write-EnvFile($Parsed, [string]$Path) {
  $outLines = New-Object System.Collections.Generic.List[string]
  foreach ($entry in $Parsed.Entries) {
    if ($entry.Type -eq 'kv') {
      $outLines.Add("$($entry.Key)=$($entry.Value)")
    } else {
      $outLines.Add($entry.Raw)
    }
  }
  [System.IO.File]::WriteAllLines($Path, $outLines, [System.Text.UTF8Encoding]::new($false))
}

function Quote-SqlIdent([string]$Ident) {
  return '"' + $Ident.Replace('"', '""') + '"'
}

function Quote-PsqlSet([string]$Val) {
  return "'" + $Val.Replace("'", "''") + "'"
}

$parsed = Read-EnvFile $EnvPath
$pgDb = if ($parsed.Map['POSTGRES_DB']) { $parsed.Map['POSTGRES_DB'].Trim() } else { 'whisperchat' }
$pgUser = if ($parsed.Map['POSTGRES_USER']) { $parsed.Map['POSTGRES_USER'].Trim() } else { 'whisperchat' }
$pgPass = $parsed.Map['POSTGRES_PASSWORD']

if (-not $pgPass -or $pgPass -like 'replace-with-*') {
  throw 'POSTGRES_PASSWORD is missing or still a placeholder in server/.env.'
}
if ($pgDb -notmatch '^[a-zA-Z_][a-zA-Z0-9_]{0,62}$') {
  throw "Invalid POSTGRES_DB identifier: $pgDb"
}
if ($pgUser -notmatch '^[a-zA-Z_][a-zA-Z0-9_]{0,62}$') {
  throw "Invalid POSTGRES_USER identifier: $pgUser"
}
if ($GatewayUser -eq $pgUser) {
  throw 'Gateway role must be distinct from POSTGRES_USER (owner role).'
}

$existingGwPass = $parsed.Map['GATEWAY_DB_PASSWORD']
$needNewPass = $RotatePassword -or (-not $existingGwPass) -or ($existingGwPass -like 'replace-with-*')
$gwPass = if ($needNewPass) { New-SecureHex 32 } else { $existingGwPass.Trim() }

$encodedPgPass = [Uri]::EscapeDataString($pgPass)
$encodedGwPass = [Uri]::EscapeDataString($gwPass)
$migrationUrl = "postgresql://${pgUser}:${encodedPgPass}@db:5432/${pgDb}?schema=public"
$gatewayUrl = "postgresql://${GatewayUser}:${encodedGwPass}@db:5432/${pgDb}?schema=public"

$needsUpdate = (
  $parsed.Map['GATEWAY_DB_USER'] -ne $GatewayUser -or
  $parsed.Map['GATEWAY_DB_PASSWORD'] -ne $gwPass -or
  $parsed.Map['DATABASE_URL'] -ne $gatewayUrl -or
  $parsed.Map['MIGRATION_DATABASE_URL'] -ne $migrationUrl
)

if ($needsUpdate) {
  New-Item -ItemType Directory -Force $BackupDir | Out-Null
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $backupPath = Join-Path $BackupDir "server.env.$stamp.bak"
  Copy-Item -LiteralPath $EnvPath -Destination $backupPath -Force

  Set-EnvKey $parsed 'GATEWAY_DB_USER' $GatewayUser
  Set-EnvKey $parsed 'GATEWAY_DB_PASSWORD' $gwPass
  Set-EnvKey $parsed 'DATABASE_URL' $gatewayUrl
  Set-EnvKey $parsed 'MIGRATION_DATABASE_URL' $migrationUrl
  Write-EnvFile $parsed $EnvPath
  Write-Output "Backed up env file to: $backupPath"
  Write-Output "Updated $EnvPath (secrets redacted)."
} else {
  Write-Output "Env file already configured for role '$GatewayUser'."
}

if (-not $SkipDbApply) {
  Push-Location $repoRoot
  try {
    $runningDb = (& docker compose ps --status running -q db 2>$null) -join ''
    if (-not $runningDb) {
      & docker compose up -d db | Out-Null
      if ($LASTEXITCODE -ne 0) { throw 'Failed to start db service via docker compose.' }
    }

    $ready = $false
    for ($i = 0; $i -lt 30; $i++) {
      & docker compose exec -T db pg_isready -U $pgUser -d $pgDb >$null 2>&1
      if ($LASTEXITCODE -eq 0) {
        $ready = $true
        break
      }
      Start-Sleep -Seconds 2
    }
    if (-not $ready) {
      throw 'PostgreSQL container did not become ready in time.'
    }

    $qDb = Quote-SqlIdent $pgDb
    $qOwner = Quote-SqlIdent $pgUser
    $qGw = Quote-SqlIdent $GatewayUser
    $psqlUser = Quote-PsqlSet $GatewayUser
    $psqlPass = Quote-PsqlSet $gwPass

    $sql = @"
\set gw_user $psqlUser
\set gw_pass $psqlPass
SELECT CASE
  WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'gw_user')
    THEN format('ALTER ROLE %I WITH LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS', :'gw_user', :'gw_pass')
  ELSE format('CREATE ROLE %I WITH LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS', :'gw_user', :'gw_pass')
END \gexec

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON DATABASE $qDb FROM PUBLIC;
REVOKE ALL ON DATABASE $qDb FROM $qGw;
GRANT CONNECT ON DATABASE $qDb TO $qGw;
REVOKE ALL ON SCHEMA public FROM $qGw;
GRANT USAGE ON SCHEMA public TO $qGw;

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM $qGw;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO $qGw;

REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM $qGw;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO $qGw;

ALTER DEFAULT PRIVILEGES FOR ROLE $qOwner IN SCHEMA public REVOKE ALL ON TABLES FROM $qGw;
ALTER DEFAULT PRIVILEGES FOR ROLE $qOwner IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO $qGw;

ALTER DEFAULT PRIVILEGES FOR ROLE $qOwner IN SCHEMA public REVOKE ALL ON SEQUENCES FROM $qGw;
ALTER DEFAULT PRIVILEGES FOR ROLE $qOwner IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO $qGw;
"@

    $sql | & docker compose exec -T db psql -v ON_ERROR_STOP=1 -U $pgUser -d $pgDb | Out-Null
    if ($LASTEXITCODE -ne 0) {
      throw 'Failed to apply least-privilege role grants in PostgreSQL.'
    }
    Write-Output "Applied least-privilege privileges for role '$GatewayUser' on database '$pgDb'."

    if ($Verify) {
      # Verify SELECT works and DROP TABLE / CREATE TABLE are denied for gateway role
      $selectOut = ($gwPass + "`n" + 'SELECT count(*) FROM "User";') | & docker compose exec -T db sh -c "read -r PGPASSWORD; export PGPASSWORD; exec psql -v ON_ERROR_STOP=1 -h 127.0.0.1 -U $GatewayUser -d $pgDb -tA 2>&1"
      if ($LASTEXITCODE -ne 0) {
        throw "Least-privilege verification failed: gateway role could not query User table: $selectOut"
      }
      Write-Output "Verify SELECT on User as '$GatewayUser': OK (rows=$($selectOut.Trim()))"

      $dropOut = ($gwPass + "`n" + 'DROP TABLE "User";') | & docker compose exec -T db sh -c "read -r PGPASSWORD; export PGPASSWORD; exec psql -v ON_ERROR_STOP=1 -h 127.0.0.1 -U $GatewayUser -d $pgDb 2>&1"
      if ($LASTEXITCODE -eq 0) {
        throw "SECURITY FAILURE: gateway role '$GatewayUser' was allowed to DROP TABLE!"
      }
      Write-Output "Verify DROP TABLE denied for '$GatewayUser': OK ($($dropOut | Select-Object -First 1))"

      $createOut = ($gwPass + "`n" + 'CREATE TABLE _priv_probe (id int);') | & docker compose exec -T db sh -c "read -r PGPASSWORD; export PGPASSWORD; exec psql -v ON_ERROR_STOP=1 -h 127.0.0.1 -U $GatewayUser -d $pgDb 2>&1"
      if ($LASTEXITCODE -eq 0) {
        throw "SECURITY FAILURE: gateway role '$GatewayUser' was allowed to CREATE TABLE!"
      }
      Write-Output "Verify CREATE TABLE denied for '$GatewayUser': OK ($($createOut | Select-Object -First 1))"
      $global:LASTEXITCODE = 0
    }
  } finally {
    Pop-Location
  }
}
