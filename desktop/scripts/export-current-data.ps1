param(
    [string]$SourceHost = "127.0.0.1",
    [int]$SourcePort = 8080,
    [string]$SourceDatabase = "sacco_db",
    [string]$SourceUser = "postgres",
    [string]$SourcePassword = $env:PGPASSWORD,
    [string]$Destination = (Join-Path $env:APPDATA "SCMS"),
    [string]$UploadsSource = "",
    [switch]$Force
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
if (-not $UploadsSource) {
    $UploadsSource = Join-Path $repoRoot "uploads"
}

$pgDump = "C:\Program Files\PostgreSQL\16\bin\pg_dump.exe"
if (-not (Test-Path $pgDump)) {
    $command = Get-Command pg_dump.exe -ErrorAction SilentlyContinue
    if (-not $command) {
        throw "pg_dump.exe was not found. Install PostgreSQL 16 or run this on the SCMS server."
    }
    $pgDump = $command.Source
}

if (-not $SourcePassword) {
    throw "Set PGPASSWORD or pass -SourcePassword. The password is never written to the export."
}

New-Item -ItemType Directory -Path $Destination -Force | Out-Null
$importPath = Join-Path $Destination "import.sql"

if ((Test-Path $importPath) -and -not $Force) {
    throw "An import file already exists at $importPath. Move it away or rerun with -Force."
}
if (Test-Path $importPath) {
    $previous = Join-Path $Destination ("import.previous-" + (Get-Date -Format "yyyyMMdd-HHmmss") + ".sql")
    Move-Item $importPath $previous -Force
    Write-Host "Previous import moved to: $previous"
}

$env:PGPASSWORD = $SourcePassword
try {
    Write-Host "Dumping $SourceDatabase from $SourceHost`:$SourcePort..."
    & $pgDump `
        "--host=$SourceHost" `
        "--port=$SourcePort" `
        "--username=$SourceUser" `
        "--dbname=$SourceDatabase" `
        "--format=plain" `
        "--no-owner" `
        "--no-privileges" `
        "--encoding=UTF8" `
        "--file=$importPath"

    if ($LASTEXITCODE -ne 0) {
        throw "pg_dump failed with exit code $LASTEXITCODE"
    }
} finally {
    Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
}

if (-not (Test-Path $importPath) -or (Get-Item $importPath).Length -eq 0) {
    throw "The database dump was not created."
}

# The standalone installation has its own protected credential directory.
# Old connection flags, timestamps and machine-specific paths must not make the
# imported app believe a cloud target is still connected. Backup job history is
# reset because its snapshot paths belong to the old installation.
$cleanup = @'

-- SCMS standalone migration cleanup
-- pg_dump 16 clears search_path, so every table must be schema-qualified.
BEGIN;
UPDATE public.system_settings
   SET drive_connected = false,
       drive_last_tested_at = NULL,
       drive_last_error = NULL,
       drive_credentials_path = NULL,
       email_connected = false,
       email_last_tested_at = NULL,
       email_last_error = NULL;
DELETE FROM public.backup_jobs;
COMMIT;
'@
Add-Content -Path $importPath -Value $cleanup -Encoding UTF8

if (Test-Path $UploadsSource) {
    $uploadsTarget = Join-Path $Destination "uploads"
    New-Item -ItemType Directory -Path $uploadsTarget -Force | Out-Null
    Copy-Item (Join-Path $UploadsSource "*") $uploadsTarget -Recurse -Force
    $uploadCount = (Get-ChildItem $uploadsTarget -Recurse -File -ErrorAction SilentlyContinue).Count
    Write-Host "Copied $uploadCount upload file(s) to: $uploadsTarget"
} else {
    Write-Host "No uploads folder found at $UploadsSource; continuing without member documents."
}

$sizeMb = [math]::Round((Get-Item $importPath).Length / 1MB, 1)
Write-Host ""
Write-Host "Import ready: $importPath ($sizeMb MB)"
Write-Host "The standalone app will restore this file on its next first-run start."
Write-Host "Keep it private; it contains member and financial data."
