# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Ahmed Haredy. Part of Collab Agent: https://github.com/AhmedHaredy1/collab-agent
# Starts the local relay with a persistent database under %USERPROFILE%\.collab-relay.
# The organisation-creation token is generated once and kept in token.txt beside the database.
param([int]$Port = 8787, [string]$BindHost = '127.0.0.1')

$dir = Join-Path $env:USERPROFILE '.collab-relay'
New-Item -ItemType Directory -Force $dir | Out-Null
$tokenFile = Join-Path $dir 'token.txt'
if (-not (Test-Path $tokenFile)) {
  $bytes = New-Object byte[] 32
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  [Convert]::ToBase64String($bytes) | Set-Content -Path $tokenFile -NoNewline
}
$env:ORG_CREATION_TOKEN = Get-Content $tokenFile -Raw
$env:RELAY_DB = Join-Path $dir 'relay.db'
$env:RELAY_PORT = "$Port"
$env:RELAY_HOST = $BindHost
node (Join-Path $PSScriptRoot '..\dist\relay\node.js')
