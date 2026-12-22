# Compiles the native WebView2 login bridge with the in-box .NET Framework
# C# compiler. The WebView2 SDK is fetched by fetch-deps.ps1 if missing.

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
