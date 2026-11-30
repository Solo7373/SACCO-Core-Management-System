param(
    [string]$JavaHome = $env:JAVA_HOME,
    [string]$PostgresHome = "C:\Program Files\PostgreSQL\16",
    [string]$Jar = ""
)

$ErrorActionPreference = "Stop"
$desktopDir = Split-Path -Parent $PSScriptRoot
$repoRoot = Split-Path -Parent $desktopDir
$buildDir = Join-Path $desktopDir "build"
$runtimeDir = Join-Path $buildDir "runtime"
$pgsqlDir = Join-Path $buildDir "pgsql"
$backendDir = Join-Path $buildDir "backend"

if (-not $JavaHome) {
    $candidate = Get-ChildItem "C:\Program Files\Eclipse Adoptium" -Directory -Filter "jdk-21*" -ErrorAction SilentlyContinue |
        Sort-Object Name -Descending | Select-Object -First 1
    if ($candidate) { $JavaHome = $candidate.FullName }
}
if (-not $Jar) {
    $standaloneJar = Join-Path $repoRoot "target-standalone\sacco-core-management-standalone.jar"
    $developmentJar = Join-Path $repoRoot "target\sacco-core-management-1.0-SNAPSHOT.jar"
    $Jar = if (Test-Path $standaloneJar) { $standaloneJar } else { $developmentJar }
}

$jlink = Join-Path $JavaHome "bin\jlink.exe"
$java = Join-Path $JavaHome "bin\java.exe"
$initdb = Join-Path $PostgresHome "bin\initdb.exe"
$pgDump = Join-Path $PostgresHome "bin\pg_dump.exe"

foreach ($required in @($jlink, $java, $initdb, $pgDump, $Jar)) {
    if (-not (Test-Path $required)) {
        throw "Required file not found: $required"
    }
}

Write-Host "Java:      $JavaHome"
Write-Host "Postgres:  $PostgresHome"
Write-Host "Backend:   $Jar"
Write-Host "Output:    $buildDir"

if (Test-Path $buildDir) {
    Remove-Item $buildDir -Recurse -Force
}
# jlink requires that its output directory does not exist yet.
New-Item -ItemType Directory -Path $pgsqlDir, $backendDir -Force | Out-Null

# A focused runtime: web/JDBC/JNDI/XML/TLS plus the JDK internals Spring and
# Hibernate use through reflection. This keeps the installer much smaller than
# shipping a complete JDK.
$modules = @(
    "java.base",
    "java.compiler",
    "java.desktop",
    "java.instrument",
    "java.logging",
    "java.management",
    "java.naming",
    "java.net.http",
    "java.rmi",
    "java.security.jgss",
    "java.sql",
    "java.sql.rowset",
    "java.transaction.xa",
    "java.xml",
    "jdk.charsets",
    "jdk.crypto.cryptoki",
    "jdk.crypto.ec",
    "jdk.unsupported",
    "jdk.zipfs"
) -join ","

Write-Host "Creating private Java runtime..."
& $jlink `
    --add-modules $modules `
    --strip-debug `
    --no-man-pages `
    --no-header-files `
    --compress=zip-6 `
    --output $runtimeDir

if ($LASTEXITCODE -ne 0) {
    Write-Host "zip-6 compression not supported; retrying with legacy compression..."
    if (Test-Path $runtimeDir) { Remove-Item $runtimeDir -Recurse -Force }
    & $jlink `
        --add-modules $modules `
        --strip-debug `
        --no-man-pages `
        --no-header-files `
        --compress=2 `
        --output $runtimeDir
    if ($LASTEXITCODE -ne 0) { throw "jlink failed with exit code $LASTEXITCODE" }
}

Write-Host "Copying PostgreSQL binaries..."
foreach ($folder in @("bin", "lib", "share")) {
    $source = Join-Path $PostgresHome $folder
    if (-not (Test-Path $source)) { throw "PostgreSQL folder not found: $source" }
    Copy-Item $source (Join-Path $pgsqlDir $folder) -Recurse -Force
}

# PostgreSQL's Windows binaries are linked against the Visual C++ runtime. The
# build PC has it installed, but a clean target PC may not, so deploy the
# redistributable DLLs app-locally next to postgres.exe. The jlink runtime
# already carries the same Microsoft runtime DLLs; System32 is only a fallback.
$vcRuntime = @("vcruntime140.dll", "vcruntime140_1.dll", "msvcp140.dll")
$vcSources = @(
    (Join-Path $runtimeDir "bin"),
    (Join-Path $env:SystemRoot "System32")
)
foreach ($dll in $vcRuntime) {
    $source = $null
    foreach ($directory in $vcSources) {
        $candidate = Join-Path $directory $dll
        if (Test-Path $candidate) { $source = $candidate; break }
    }
    if (-not $source) {
        throw "Visual C++ runtime DLL not found: $dll"
    }
    Copy-Item $source (Join-Path $pgsqlDir "bin\$dll") -Force
    Write-Host "Bundled VC++ runtime: $dll"
}

# pgAdmin, Stack Builder and development headers are not needed by the
# embedded database.
$unneeded = @(
    (Join-Path $pgsqlDir "share\doc"),
    (Join-Path $pgsqlDir "share\man"),
    (Join-Path $pgsqlDir "lib\pgxs"),
    (Join-Path $pgsqlDir "lib\pkgconfig")
)
foreach ($path in $unneeded) {
    if (Test-Path $path) { Remove-Item $path -Recurse -Force }
}

Write-Host "Copying backend JAR..."
Copy-Item $Jar (Join-Path $backendDir "sacco-core-management.jar") -Force

$runtimeJava = Join-Path $runtimeDir "bin\java.exe"
$bundledInitdb = Join-Path $pgsqlDir "bin\initdb.exe"
$bundledPostgres = Join-Path $pgsqlDir "bin\postgres.exe"
$bundledJar = Join-Path $backendDir "sacco-core-management.jar"
$requiredFiles = @($runtimeJava, $bundledInitdb, $bundledPostgres, $bundledJar)
foreach ($dll in $vcRuntime) {
    $requiredFiles += (Join-Path $pgsqlDir "bin\$dll")
}
foreach ($required in $requiredFiles) {
    if (-not (Test-Path $required)) { throw "Bundled file missing: $required" }
}

# initdb --version exercises the PostgreSQL binary and its app-local DLLs
# without creating a cluster. It fails fast if a runtime dependency is absent.
& $bundledPostgres --version | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Bundled PostgreSQL could not start (exit $LASTEXITCODE)" }

function Get-FolderSizeMb($path) {
    if (-not (Test-Path $path)) { return 0 }
    $bytes = (Get-ChildItem $path -Recurse -File -ErrorAction SilentlyContinue |
        Measure-Object Length -Sum).Sum
    return [math]::Round($bytes / 1MB, 1)
}

Write-Host ""
Write-Host "Bundled runtime: $runtimeDir ($(Get-FolderSizeMb $runtimeDir) MB)"
Write-Host "Bundled pgsql:   $pgsqlDir ($(Get-FolderSizeMb $pgsqlDir) MB)"
Write-Host "Bundled backend: $backendDir ($(Get-FolderSizeMb $backendDir) MB)"
Write-Host "Ready for electron-builder."
