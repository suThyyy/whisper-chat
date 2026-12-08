# Runs the server on a teammate's machine. Needs Docker Desktop and the shared infra/secrets/server.key.
# Every machine gets its own database, database passwords and JWT key.
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$secretDir = Join-Path $repoRoot 'infra\secrets'
$envPath = Join-Path $repoRoot 'server\.env'
$jwtPath = Join-Path $secretDir 'jwt-signing.key'
$ascii = [System.Text.Encoding]::ASCII

function New-Hex {
  $bytes = New-Object byte[] 32
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  return (($bytes | ForEach-Object { $_.ToString('x2') }) -join '')
}

function Invoke-Compose([string[]]$Arguments) {
  # Docker writes progress to stderr, which Windows PowerShell would turn into a terminating error.
  $ErrorActionPreference = 'Continue'
  & docker compose @Arguments
  if ($LASTEXITCODE -ne 0) { throw "docker compose $($Arguments[0]) failed. Is Docker Desktop running?" }
}

if (-not (Test-Path -LiteralPath (Join-Path $secretDir 'server.key') -PathType Leaf)) {
  throw 'Missing infra\secrets\server.key. Get it from the team lead and copy it there first.'
}

Push-Location $repoRoot
try {
  if (-not (Test-Path -LiteralPath $envPath)) {
    $dbPassword = New-Hex
    [System.IO.File]::WriteAllLines($envPath, [string[]]@(
      'POSTGRES_DB=whisperchat',
      'POSTGRES_USER=whisperchat',
      "POSTGRES_PASSWORD=$dbPassword",
      "DATABASE_URL=postgresql://whisperchat:$dbPassword@db:5432/whisperchat?schema=public",
      "RATE_LIMIT_HMAC_KEY=$(New-Hex)",
      'GATEWAY_HOST=whisperchat.local',
      'GATEWAY_PORT=8443',
      'LOG_LEVEL=info'
    ), $ascii)
  }

  Invoke-Compose @('--profile', 'migrate', 'build')

  if (-not (Test-Path -LiteralPath $jwtPath -PathType Leaf)) {
    $js = 'process.stdout.write(crypto.generateKeyPairSync(`ec`,{namedCurve:`P-256`}).privateKey.export({type:`pkcs8`,format:`pem`}))'
    $pem = (Invoke-Compose @('run', '--rm', '--no-deps', '-T', 'migrate', 'node', '-e', $js)) -join "`n"
    if ($pem -notmatch '^-----BEGIN PRIVATE KEY-----') { throw 'Could not generate the JWT key.' }
    [System.IO.File]::WriteAllText($jwtPath, "$pem`n", $ascii)
  }

  Invoke-Compose @('up', '-d', '--wait', 'db')
  Invoke-Compose @('run', '--rm', '-T', 'migrate')
  & (Join-Path $PSScriptRoot 'Initialize-DbRole.ps1')
  Invoke-Compose @('up', '-d', '--wait')
  Write-Output 'Server is running at https://127.0.0.1:8443 (hotspot: https://192.168.137.1:8443).'
} finally {
  Pop-Location
}
