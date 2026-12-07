$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$ExePath = Join-Path $RepoRoot "spikes\bin\spike-winhost.exe"
$OutPath = Join-Path $RepoRoot "spikes\out\win-report.json"

if (-not (Test-Path $ExePath)) {
    Write-Host "[CC-AGENT Spike] spike-winhost.exe not found, building locally with go..." -ForegroundColor Yellow
    Push-Location (Join-Path $RepoRoot "spikes")
    go build -o bin\spike-winhost.exe .\cmd\spike-winhost
    Pop-Location
}

Write-Host "[CC-AGENT Spike] Running Windows Host diagnostics (Spikes 4-Win, 6, 8)..." -ForegroundColor Cyan
& $ExePath --test-codex --out $OutPath
Write-Host "`n[CC-AGENT Spike] Saved report to: $OutPath" -ForegroundColor Green
