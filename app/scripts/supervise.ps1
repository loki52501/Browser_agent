<#
.SYNOPSIS
  Windows supervisor that keeps the agent app running by restarting `npm start`
  after crashes with a 3-second backoff.
#>

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$AppRoot = Split-Path -Parent $PSScriptRoot
Set-Location $AppRoot

$BackoffSeconds = 3
$NpmCmd = if (Get-Command "npm.cmd" -ErrorAction SilentlyContinue) { "npm.cmd" } else { "npm" }

Write-Host "[supervisor] Starting agent app in $AppRoot"

while ($true) {
  $startedAt = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
  Write-Host "[$startedAt] [supervisor] Launching $NpmCmd start..."

  & $NpmCmd start
  $exitCode = $LASTEXITCODE

  $endedAt = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
  if ($exitCode -eq 0) {
    Write-Host "[$endedAt] [supervisor] Process exited cleanly (code 0). Stopping supervisor."
    break
  }

  Write-Warning "[$endedAt] [supervisor] Process crashed with exit code $exitCode. Restarting in ${BackoffSeconds}s..."
  Start-Sleep -Seconds $BackoffSeconds
}
