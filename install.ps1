#Requires -Version 5.1
& {
    $ErrorActionPreference = 'Stop'

    # Resolve the native CLI or its .cmd launcher without changing execution policy.
    $codex = Get-Command codex -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (!$codex) { throw 'Codex CLI is required on PATH.' }
    $node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (!$node) { throw 'Node.js 22.13 or newer is required on PATH.' }
    $version = & $node.Path --version
    if ($LASTEXITCODE -ne 0) { throw 'Could not read the Node.js version.' }
    if ([version]($version.TrimStart('v')) -lt [version]'22.13.0') {
        throw "Node.js 22.13 or newer is required; found $version."
    }

    $sourceDir = 'https://github.com/Jiaxuan-pole/codex-memory-companion'
    if ($null -ne $env:COMPANION_MARKETPLACE) {
        $local = $env:COMPANION_MARKETPLACE
        if ($local -notmatch '^[a-z]:[\\/]' -or !(Test-Path -LiteralPath $local -PathType Container)) {
            throw 'COMPANION_MARKETPLACE must be an absolute local directory.'
        }
        $sourceDir = (Resolve-Path -LiteralPath $local).ProviderPath
    }

    $market = & $codex.Path plugin marketplace add $sourceDir --json
    if ($LASTEXITCODE -ne 0) { throw "Codex marketplace registration failed (exit $LASTEXITCODE)." }
    if (!$env:COMPANION_MARKETPLACE -and ($market -join "`n" | ConvertFrom-Json).alreadyAdded) {
        & $codex.Path plugin marketplace upgrade companion
        if ($LASTEXITCODE -ne 0) { throw "Codex marketplace upgrade failed (exit $LASTEXITCODE)." }
    }
    & $codex.Path plugin add 'memory-companion@companion'
    if ($LASTEXITCODE -ne 0) { throw "Codex plugin installation failed (exit $LASTEXITCODE)." }
    Write-Host 'Open a new Codex session and run /hooks to review Memory Companion before trusting its hooks.'
}
