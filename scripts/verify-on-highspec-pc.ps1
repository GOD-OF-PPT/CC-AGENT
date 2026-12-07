<#
.SYNOPSIS
    CC-AGENT High-Spec Windows PC One-Click Verification Script
.DESCRIPTION
    Runs full environment verification, Go Host Windows tests (ConPTY, PowerShell AST Guard,
    SetThreadExecutionState Power Inhibitor, Windows Service, 4-CLI Scanner, Worktree GitOps,
    MCP Stdio), Cloud + Host E2E integration suites (M0-M4 + Section 14 Scenarios 1 & 2),
    and optional Docker PostgreSQL 16, Playwright Chromium UI regression, and live 4-CLI checks.
.EXAMPLE
    .\scripts\verify-on-highspec-pc.ps1
.EXAMPLE
    .\scripts\verify-on-highspec-pc.ps1 -UseDockerPostgres -RunPlaywright -LiveSmoke
#>
[CmdletBinding()]
param(
    [switch]$UseDockerPostgres,
    [switch]$RunPlaywright,
    [switch]$LiveSmoke,
    [string]$DatabaseUrl = ""
)

$ErrorActionPreference = "Stop"
$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
Push-Location $RepoRoot

$StartedPostgresContainer = $false
$ContainerName = "cc-agent-verify-pg16"

function Write-Section([string]$Title) {
    Write-Host ""
    Write-Host "============================================================" -ForegroundColor Cyan
    Write-Host "  $Title" -ForegroundColor Cyan
    Write-Host "============================================================" -ForegroundColor Cyan
}

function Assert-Tool([string]$Name, [string]$VersionArg = "--version") {
    $cmd = Get-Command $Name -ErrorAction SilentlyContinue
    if (-not $cmd) {
        throw "Required tool '$Name' not found in PATH."
    }
    $ver = (& $Name $VersionArg 2>&1 | Select-Object -First 1)
    Write-Host "  [OK] $Name -> $ver" -ForegroundColor Green
}

try {
    Write-Section "1/6 Checking Windows Toolchain & Real Subscription CLIs"
    Assert-Tool "node" "-v"
    Assert-Tool "pnpm" "-v"
    Assert-Tool "go" "version"
    Assert-Tool "git" "--version"

    $ghCmd = Get-Command "gh" -ErrorAction SilentlyContinue
    if ($ghCmd) {
        Write-Host "  [OK] gh -> $((& gh --version | Select-Object -First 1))" -ForegroundColor Green
    } else {
        Write-Host "  [WARN] gh CLI not found (GitHub real clone/PR smoke will be skipped)" -ForegroundColor Yellow
    }

    Write-Host ""
    Write-Host "  Checking 4 Subscription AI CLIs (codex / claude / droid / agy):" -ForegroundColor White
    foreach ($cli in @("codex", "claude", "droid", "agy", "antigravity")) {
        $found = Get-Command $cli -ErrorAction SilentlyContinue
        if ($found) {
            Write-Host "    [FOUND] $cli -> $($found.Source)" -ForegroundColor Green
        } else {
            Write-Host "    [MISS]  $cli (not on PATH)" -ForegroundColor DarkYellow
        }
    }

    Write-Section "2/6 Installing Dependencies, Protocol Check, Typecheck & Build"
    & pnpm install --frozen-lockfile
    if ($LASTEXITCODE -ne 0) { throw "pnpm install failed" }

    & pnpm protocol:check
    if ($LASTEXITCODE -ne 0) { throw "pnpm protocol:check failed" }

    & pnpm typecheck
    if ($LASTEXITCODE -ne 0) { throw "pnpm typecheck failed" }

    & pnpm build
    if ($LASTEXITCODE -ne 0) { throw "pnpm build failed" }

    Write-Section "3/6 Running Full Windows Go Host Test Suite & Building cc-host.exe"
    Push-Location (Join-Path $RepoRoot "host")
    try {
        & go test -v -count=1 ./...
        if ($LASTEXITCODE -ne 0) { throw "go test failed on Windows" }

        New-Item -ItemType Directory -Force -Path "bin" | Out-Null
        & go build -o "bin\cc-host.exe" ".\cmd\cc-host"
        if ($LASTEXITCODE -ne 0) { throw "go build cc-host.exe failed" }

        & ".\bin\cc-host.exe" version
        & ".\bin\cc-host.exe" doctor
    } finally {
        Pop-Location
    }

    $HostBin = Join-Path $RepoRoot "host\bin\cc-host.exe"

    Write-Section "4/6 Configuring Database & Running Full M0-M4 Cloud + Host E2E"
    if ($UseDockerPostgres) {
        Assert-Tool "docker" "--version"
        Write-Host "  Starting temporary PostgreSQL 16 Docker container ($ContainerName)..." -ForegroundColor Yellow
        & docker rm -f $ContainerName 2>$null | Out-Null
        & docker run -d --name $ContainerName `
            -e POSTGRES_USER=ccagent `
            -e POSTGRES_PASSWORD=ccagent_local_verify `
            -e POSTGRES_DB=ccagent `
            -p 15432:5432 `
            postgres:16-alpine | Out-Null
        $StartedPostgresContainer = $true

        $ready = $false
        for ($i = 0; $i -lt 30; $i++) {
            & docker exec $ContainerName pg_isready -U ccagent -d ccagent 2>$null | Out-Null
            if ($LASTEXITCODE -eq 0) { $ready = $true; break }
            Start-Sleep -Seconds 1
        }
        if (-not $ready) { throw "PostgreSQL 16 container failed to become ready" }
        $DatabaseUrl = "postgresql://ccagent:ccagent_local_verify@127.0.0.1:15432/ccagent"
        Write-Host "  [OK] Docker PostgreSQL 16 ready on 127.0.0.1:15432" -ForegroundColor Green
    }

    $env:CC_HOST_BIN = $HostBin
    if ($DatabaseUrl) {
        $env:DATABASE_URL = $DatabaseUrl
        Write-Host "  Using PostgreSQL DATABASE_URL = $DatabaseUrl" -ForegroundColor Green
    } else {
        Remove-Item Env:\DATABASE_URL -ErrorAction SilentlyContinue
        Write-Host "  Using built-in zero-Docker PGlite driver" -ForegroundColor Green
    }

    & pnpm test
    if ($LASTEXITCODE -ne 0) { throw "Cloud + Host E2E tests failed" }

    if ($RunPlaywright) {
        Write-Section "5/6 Running Full Playwright UI & Touch-Gesture Regression Suite"
        Push-Location (Join-Path $RepoRoot "e2e")
        try {
            & pnpm install --ignore-workspace
            if ($LASTEXITCODE -ne 0) { throw "e2e pnpm install failed" }
            & pnpm exec playwright install chromium
            if ($LASTEXITCODE -ne 0) { throw "playwright install chromium failed" }
            & pnpm run typecheck
            if ($LASTEXITCODE -ne 0) { throw "e2e typecheck failed" }
            & pnpm run test
            if ($LASTEXITCODE -ne 0) { throw "Playwright UI regression failed" }
        } finally {
            Pop-Location
        }
    } else {
        Write-Section "5/6 Playwright UI Suite Skipped (Pass -RunPlaywright to execute)"
    }

    if ($LiveSmoke) {
        Write-Section "6/6 Live 4-CLI Real Subscription Smoke Probes"
        Write-Host "  Running cc-host doctor JSON & real CLI version checks..." -ForegroundColor White
        foreach ($pair in @(
            @("codex", "--version"),
            @("claude", "--version"),
            @("droid", "--version"),
            @("agy", "--version")
        )) {
            $bin = Get-Command $pair[0] -ErrorAction SilentlyContinue
            if ($bin) {
                Write-Host "  -> $($pair[0]) $($pair[1]):" -ForegroundColor Cyan
                & $pair[0] $pair[1]
            } else {
                Write-Host "  -> $($pair[0]) not installed; skipping" -ForegroundColor Yellow
            }
        }
        if ($ghCmd) {
            Write-Host "  -> gh auth status:" -ForegroundColor Cyan
            & gh auth status
        }
    } else {
        Write-Section "6/6 Live 4-CLI Smoke Skipped (Pass -LiveSmoke to verify real logins)"
    }

    Write-Host ""
    Write-Host "ALL VERIFICATIONS PASSED ON WINDOWS PC!" -ForegroundColor Green
} finally {
    if ($StartedPostgresContainer) {
        Write-Host "Cleaning up temporary PostgreSQL container ($ContainerName)..." -ForegroundColor DarkGray
        & docker rm -f $ContainerName 2>$null | Out-Null
    }
    Pop-Location
}
