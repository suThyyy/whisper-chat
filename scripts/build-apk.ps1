param(
  [Parameter(Mandatory=$true)][string]$OutApk,
  [Parameter(Mandatory=$true)][string]$GatewayHost,
  [string]$QaCapture = ''
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path $PSScriptRoot -Parent
$androidDir = Join-Path $repoRoot 'android'
$buildTmp = 'D:\ForIntern\build-tmp'
$initScript = Join-Path $PSScriptRoot 'cmake-max-path.gradle'

New-Item -ItemType Directory -Force $buildTmp | Out-Null

$env:JAVA_HOME = 'C:\Program Files\Java\jdk-17'
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
$env:Path = "$env:JAVA_HOME\bin;$env:ANDROID_HOME\platform-tools;$env:Path"
$env:TEMP = $buildTmp
$env:TMP = $buildTmp
$env:EXPO_PUBLIC_GATEWAY_HOST = $GatewayHost
$env:WHISPERCHAT_KEYSTORE_PROPERTIES = 'D:\secrets\whisperchat-release.properties'
if ($QaCapture -eq '1') {
  $env:EXPO_PUBLIC_QA_CAPTURE = '1'
} else {
  Remove-Item Env:EXPO_PUBLIC_QA_CAPTURE -ErrorAction SilentlyContinue
}

$logOut = Join-Path $buildTmp 'gradle-current.out.log'
$logErr = Join-Path $buildTmp 'gradle-current.err.log'
Remove-Item $logOut, $logErr -Force -ErrorAction SilentlyContinue

Push-Location $repoRoot
& npx.cmd expo prebuild --platform android --no-install
$prebuildExit = $LASTEXITCODE
Pop-Location
if ($prebuildExit -ne 0) { exit $prebuildExit }
if ($QaCapture -ne '1' -and (Select-String -Path (Join-Path $androidDir 'app/build.gradle') -Pattern '^\s*debuggable\s+true' -Quiet)) {
  throw 'Refusing to build a non-QA APK with debuggable true.'
}

# Gradle does not track EXPO_PUBLIC_* as bundle inputs, so a stale host or QA flag could ship.
foreach ($dir in 'app/build/generated/assets', 'app/build/generated/sourcemaps') {
  Remove-Item (Join-Path $androidDir $dir) -Recurse -Force -ErrorAction SilentlyContinue
}

$gradlew = Join-Path $androidDir 'gradlew.bat'
$argStr = "--init-script `"$initScript`" assembleRelease -PreactNativeArchitectures=arm64-v8a --max-workers=2 `"-Dorg.gradle.jvmargs=-Xmx2g -XX:MaxMetaspaceSize=768m -Djava.io.tmpdir=D:/ForIntern/build-tmp`" `"-Dkotlin.daemon.jvmargs=-Xmx1g`""

Write-Host "[build] Starting assembleRelease (host=$GatewayHost, qa=$QaCapture) -> $OutApk"
$proc = Start-Process -FilePath $gradlew -ArgumentList $argStr -WorkingDirectory $androidDir -NoNewWindow -PassThru -RedirectStandardOutput $logOut -RedirectStandardError $logErr
$null = $proc.Handle

while (-not $proc.HasExited) {
  Start-Sleep -Seconds 15
  $cFree = [math]::Round((Get-PSDrive C).Free / 1GB, 2)
  $dFree = [math]::Round((Get-PSDrive D).Free / 1GB, 2)
  Write-Host "[monitor] C=${cFree}GB D=${dFree}GB"
  if ($cFree -lt 4.0 -or $dFree -lt 4.0) {
    Write-Error "[monitor] LOW DISK SPACE: C=${cFree}GB D=${dFree}GB (< 4 GB). Stopping Gradle!"
    try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch {}
    Push-Location $androidDir
    & $gradlew --stop
    Pop-Location
    exit 42
  }
}

$proc.WaitForExit()
$exitCode = $proc.ExitCode
Write-Host "[build] gradlew exited with code $exitCode"

Push-Location $androidDir
& $gradlew --stop | Out-Null
Pop-Location

if ($null -eq $exitCode -or $exitCode -ne 0) {
  if (Test-Path $logOut) { Get-Content $logOut -Tail 40 }
  if (Test-Path $logErr) { Get-Content $logErr -Tail 40 }
  exit $(if ($null -eq $exitCode) { 1 } else { $exitCode })
}

$builtApk = Join-Path $androidDir 'app\build\outputs\apk\release\app-release.apk'
if (-not (Test-Path $builtApk)) {
  Write-Error "Built APK missing: $builtApk"
  exit 1
}

New-Item -ItemType Directory -Force (Split-Path $OutApk) | Out-Null
Copy-Item -Force $builtApk $OutApk
Write-Host "[build] Copied APK -> $OutApk ($((Get-Item $OutApk).Length) bytes)"
exit 0
