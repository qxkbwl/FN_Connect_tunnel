# Fetches the pinned native build dependencies from NuGet.
# - Microsoft.Web.WebView2: managed WebView2 SDK + WebView2Loader.dll
# - Tools.InnoSetup: portable Inno Setup compiler (ISCC.exe) for the installer
# Only the exact pinned versions are accepted; nothing is executed here.

[CmdletBinding()]
param(
    [string[]]$Components = @('webview2', 'innosetup'),
    [switch]$Force
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

$WebView2Version = '1.0.4402.50'
$InnoSetupVersion = '7.1.1'

function Assert-File([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "expected file missing: $Path"
    }
}

$scratch = Join-Path $env:TEMP ('fn-deps-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $scratch | Out-Null
try {
    if ($Components -contains 'webview2') {
        $dest = Join-Path $root 'vendor\webview2'
        $core = Join-Path $dest 'Microsoft.Web.WebView2.Core.dll'
        $winforms = Join-Path $dest 'Microsoft.Web.WebView2.WinForms.dll'
        $loader = Join-Path $dest 'WebView2Loader.dll'
        if ($Force -or -not ((Test-Path $core) -and (Test-Path $winforms) -and (Test-Path $loader))) {
            $url = "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$WebView2Version/microsoft.web.webview2.$WebView2Version.nupkg"
            $zip = Join-Path $scratch 'webview2.zip'
            Write-Host "fetching $url"
            Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $zip
            $out = Join-Path $scratch 'webview2'
            Expand-Archive -LiteralPath $zip -DestinationPath $out
            New-Item -ItemType Directory -Force -Path $dest | Out-Null
            Copy-Item -LiteralPath (Join-Path $out 'lib\net462\Microsoft.Web.WebView2.Core.dll') -Destination $core
            Copy-Item -LiteralPath (Join-Path $out 'lib\net462\Microsoft.Web.WebView2.WinForms.dll') -Destination $winforms
            Copy-Item -LiteralPath (Join-Path $out 'runtimes\win-x64\native\WebView2Loader.dll') -Destination $loader
            Write-Host "webview2 $WebView2Version -> $dest"
        } else {
            Write-Host "webview2 already present in $dest"
        }
        Assert-File $core
        Assert-File $winforms
        Assert-File $loader
    }

    if ($Components -contains 'innosetup') {
        $dest = Join-Path $root 'vendor\innosetup'
        $iscc = Join-Path $dest 'ISCC.exe'
        if ($Force -or -not (Test-Path $iscc)) {
            $url = "https://api.nuget.org/v3-flatcontainer/tools.innosetup/$InnoSetupVersion/tools.innosetup.$InnoSetupVersion.nupkg"
            $zip = Join-Path $scratch 'innosetup.zip'
            Write-Host "fetching $url"
            Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $zip
            $out = Join-Path $scratch 'innosetup'
            Expand-Archive -LiteralPath $zip -DestinationPath $out
            New-Item -ItemType Directory -Force -Path $dest | Out-Null
            Copy-Item -Path (Join-Path $out 'tools\*') -Destination $dest -Recurse -Force
            Write-Host "innosetup $InnoSetupVersion -> $dest"
        } else {
            Write-Host "innosetup already present in $dest"
        }
        Assert-File $iscc
    }
} finally {
    Remove-Item -LiteralPath $scratch -Recurse -Force -ErrorAction SilentlyContinue
}
