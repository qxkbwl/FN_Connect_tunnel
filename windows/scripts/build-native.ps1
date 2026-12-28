# Compiles the native helpers with the in-box .NET Framework C# compiler:
#   WebViewLogin.exe - WebView2 login bridge
#   FNTunnel.exe     - windowless launcher for the Node client
# The WebView2 SDK is fetched by fetch-deps.ps1 if missing.

[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$vendor = Join-Path $root 'vendor\webview2'
$bin = Join-Path $root 'bin'
$source = Join-Path $root 'native\WebViewLogin\Program.cs'
$out = Join-Path $bin 'WebViewLogin.exe'

$cscCandidates = @(
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
)
$csc = $cscCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $csc) { throw 'csc.exe (.NET Framework 4) not found' }

$core = Join-Path $vendor 'Microsoft.Web.WebView2.Core.dll'
$winforms = Join-Path $vendor 'Microsoft.Web.WebView2.WinForms.dll'
$loader = Join-Path $vendor 'WebView2Loader.dll'
if (-not ((Test-Path $core) -and (Test-Path $winforms) -and (Test-Path $loader))) {
    & (Join-Path $PSScriptRoot 'fetch-deps.ps1') -Components webview2
}

New-Item -ItemType Directory -Force -Path $bin | Out-Null
& $csc /nologo /target:winexe /platform:anycpu /codepage:65001 /out:$out `
    /r:System.dll /r:System.Core.dll /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Security.dll `
    /r:$core /r:$winforms $source
if ($LASTEXITCODE -ne 0) { throw "csc failed with exit code $LASTEXITCODE" }
if (-not (Test-Path -LiteralPath $out)) { throw "compiler produced no output: $out" }

Copy-Item -LiteralPath $loader -Destination (Join-Path $bin 'WebView2Loader.dll') -Force
Write-Host "built $out"

# Windowed launcher: hosts the control UI in WebView2 (browser fallback).
$launcherSource = Join-Path $root 'native\Launcher\Program.cs'
$launcherOut = Join-Path $bin 'FNTunnel.exe'
& $csc /nologo /target:winexe /platform:anycpu /codepage:65001 /out:$launcherOut `
    /r:System.dll /r:System.Core.dll /r:System.Windows.Forms.dll /r:System.Drawing.dll `
    /r:$core /r:$winforms $launcherSource
if ($LASTEXITCODE -ne 0) { throw "csc failed for launcher with exit code $LASTEXITCODE" }
if (-not (Test-Path -LiteralPath $launcherOut)) { throw "compiler produced no output: $launcherOut" }
Copy-Item -LiteralPath $core -Destination $bin -Force
Copy-Item -LiteralPath $winforms -Destination $bin -Force
Copy-Item -LiteralPath $loader -Destination $bin -Force
Write-Host "built $launcherOut"

# Privileged TUN host: installed once as a Windows service (one UAC prompt),
# then the unprivileged client drives it over loopback TCP.
$tunHostSource = Join-Path $root 'native\TunHost\Program.cs'
$tunHostOut = Join-Path $bin 'TunHost.exe'
& $csc /nologo /target:exe /platform:anycpu /codepage:65001 /out:$tunHostOut `
    /r:System.dll /r:System.Core.dll /r:System.ServiceProcess.dll /r:System.Web.Extensions.dll $tunHostSource
if ($LASTEXITCODE -ne 0) { throw "csc failed for TunHost with exit code $LASTEXITCODE" }
if (-not (Test-Path -LiteralPath $tunHostOut)) { throw "compiler produced no output: $tunHostOut" }
Write-Host "built $tunHostOut"
