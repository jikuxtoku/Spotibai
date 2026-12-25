# Reproducible Profile-Guided Optimization (PGO) Build Script for Spotibai (Rust + Tauri v2)
# Prerequisites: rustup component add llvm-tools
param(
    [string]$PgoDir = "$PSScriptRoot\..\target\pgo-data"
)

$ErrorActionPreference = "Stop"
$RepoRoot = Resolve-Path "$PSScriptRoot\.."
Set-Location $RepoRoot

New-Item -ItemType Directory -Force -Path $PgoDir | Out-Null
Remove-Item -Path "$PgoDir\*.profraw","$PgoDir\*.profdata" -Force -ErrorAction SilentlyContinue

# Locate rustc's bundled llvm-profdata.exe
$Sysroot = (& rustc --print sysroot).Trim()
$ProfData = Get-ChildItem -Path "$Sysroot\lib\rustlib" -Filter "llvm-profdata.exe" -Recurse | Select-Object -First 1
if (-not $ProfData) {
    throw "llvm-profdata.exe not found! Run: rustup component add llvm-tools"
}
Write-Host "Using llvm-profdata: $($ProfData.FullName)"

# Step 1: Build instrumented binary & DSP/DB workloads
Write-Host "`n[1/4] Building PGO-instrumented release binary..."
$env:RUSTFLAGS = "-Cprofile-generate=$PgoDir -Cllvm-args=-pgo-warn-missing-function=false"
cargo build -p spotibai --release --features custom-protocol
if ($LASTEXITCODE -ne 0) { throw "Instrumented build failed" }

# Step 2: Run representative training workloads (app launch/idle/IPC + DSP/DB tests)
Write-Host "`n[2/4] Running PGO training workloads..."
$env:LLVM_PROFILE_FILE = "$PgoDir\spotibai-%p-%m.profraw"
cargo test -p spotibai-audio --release --test zero_alloc_dsp
cargo test -p spotibai-core --release
cargo test -p spotibai-db --release --test legacy_v210_compat

# Launch the instrumented app briefly to profile real WebView2/IPC startup
$TmpData = Join-Path $env:TEMP "spotibai-pgo-train"
New-Item -ItemType Directory -Force -Path $TmpData | Out-Null
$env:SPOTIBAI_PORTABLE_DIR = $TmpData
$Proc = Start-Process -FilePath "$RepoRoot\target\release\spotibai.exe" -PassThru
Start-Sleep -Seconds 3
taskkill /PID $Proc.Id /T /F 2>&1 | Out-Null
Start-Sleep -Milliseconds 500
Remove-Item -Recurse -Force $TmpData -ErrorAction SilentlyContinue

# Step 3: Merge profile data
Write-Host "`n[3/4] Merging profile data..."
$Merged = "$PgoDir\merged.profdata"
& $ProfData.FullName merge -o $Merged $PgoDir
if ($LASTEXITCODE -ne 0) { throw "llvm-profdata merge failed" }

# Step 4: Rebuild final PGO-optimized binary
Write-Host "`n[4/4] Building final PGO-optimized release binary..."
$env:RUSTFLAGS = "-Cprofile-use=$Merged -Cllvm-args=-pgo-warn-missing-function=false"
Remove-Item Env:LLVM_PROFILE_FILE -ErrorAction SilentlyContinue
cargo build -p spotibai --release --features custom-protocol
if ($LASTEXITCODE -ne 0) { throw "PGO-optimized build failed" }

$Exe = Get-Item "$RepoRoot\target\release\spotibai.exe"
Write-Host ("`nPGO build complete: {0} ({1:N2} MB)" -f $Exe.FullName, ($Exe.Length / 1MB))
