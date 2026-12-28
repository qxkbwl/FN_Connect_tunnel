# Builds the Windows installer:
#   1. fetch pinned native deps (WebView2 SDK, Inno Setup)
#   2. compile the native WebView2 login helper
#   3. stage the app (Node runtime + ws + hev-socks5-tunnel + helper)
#   4. compile the Inno Setup script into dist\FNConnectTunnel-Setup-<version>.exe

[CmdletBinding()]
param(
    [string]$Version = '0.1.0'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$stage = Join-Path $root 'build\stage'
$dist = Join-Path $root 'dist'

& (Join-Path $PSScriptRoot 'fetch-deps.ps1')
& (Join-Path $PSScriptRoot 'build-native.ps1')

if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
New-Item -ItemType Directory -Force -Path $stage | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $stage 'bin') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $stage 'node_modules') | Out-Null

Copy-Item -Recurse -Path (Join-Path $root 'src') -Destination (Join-Path $stage 'src')
Copy-Item -Recurse -Path (Join-Path $root 'public') -Destination (Join-Path $stage 'public')
Copy-Item -Path (Join-Path $root 'package.json'), (Join-Path $root 'config.example.json'), (Join-Path $root 'start.bat') -Destination $stage
Copy-Item -Path (Join-Path $root 'bin\*') -Destination (Join-Path $stage 'bin')
Copy-Item -Path (Join-Path $root 'vendor\webview2\Microsoft.Web.WebView2.*.dll') -Destination (Join-Path $stage 'bin')
Copy-Item -Recurse -Path (Join-Path $root 'vendor\hev') -Destination (Join-Path $stage 'vendor\hev')
Copy-Item -Recurse -Path (Join-Path $root 'node_modules\ws') -Destination (Join-Path $stage 'node_modules\ws')

$node = (Get-Command node).Source
Copy-Item -LiteralPath $node -Destination (Join-Path $stage 'node.exe')

$required = @(
    'node.exe',
    'src\main.js',
    'src\loginBridge.js',
    'public\index.html',
    'bin\FNTunnel.exe',
    'bin\TunHost.exe',
    'bin\WebViewLogin.exe',
    'bin\WebView2Loader.dll',
    'bin\Microsoft.Web.WebView2.Core.dll',
    'bin\Microsoft.Web.WebView2.WinForms.dll',
    'node_modules\ws\index.js',
    'vendor\hev\hev-socks5-tunnel.exe',
    'vendor\hev\wintun.dll',
    'config.example.json'
)
foreach ($item in $required) {
    if (-not (Test-Path -LiteralPath (Join-Path $stage $item))) {
        throw "staged file missing: $item"
    }
}

$iscc = Join-Path $root 'vendor\innosetup\ISCC.exe'
New-Item -ItemType Directory -Force -Path $dist | Out-Null
& $iscc "/DSourceDir=$stage" "/DOutputDir=$dist" "/DAppVersion=$Version" (Join-Path $root 'installer\fnconnect-tunnel.iss')
if ($LASTEXITCODE -ne 0) { throw "ISCC failed with exit code $LASTEXITCODE" }

Get-ChildItem -LiteralPath $dist | Select-Object Name, Length
