param(
    [Parameter(Mandatory)][string]$Archive,
    [Parameter(Mandatory)][string]$Sha256,
    [Parameter(Mandatory)][string]$Version,
    [Parameter(Mandatory)][string]$Repository,
    [Parameter(Mandatory)][string]$CurrentDirectory,
    [Parameter(Mandatory)][string]$OutputDirectory
)

$ErrorActionPreference = 'Stop'
if ($Version -notmatch '^\d+\.\d+\.\d+$' -or $Repository -notmatch '^[a-zA-Z0-9-]+/[a-zA-Z0-9_.-]+$') { throw 'Invalid release metadata.' }
if ($Sha256 -notmatch '^[0-9a-f]{64}$' -or (Get-FileHash -LiteralPath $Archive -Algorithm SHA256).Hash -ne $Sha256) { throw 'Update checksum mismatch.' }
$output = [IO.Path]::GetFullPath($OutputDirectory)
[void][IO.Directory]::CreateDirectory($output)
$name = "unified-quota-checker-v$Version-windows-x64"
$target = Join-Path $output $name
$markerFile = Join-Path $target '.installed-sha256'

function Confirm-Bundle([string]$Path) {
    $release = Get-Content -Raw -LiteralPath (Join-Path $Path 'portable-release.json') | ConvertFrom-Json
    $package = Get-Content -Raw -LiteralPath (Join-Path $Path 'package.json') | ConvertFrom-Json
    if ($release.version -ne $Version -or $package.version -ne $Version -or $release.repository -ne $Repository -or $release.platform -ne 'windows-x64') {
        throw 'The extracted release does not match GitHub metadata.'
    }
    foreach ($item in @('QuotaTray.ps1','Start-QuotaTray.vbs','src\cli.mjs','runtime\node.exe')) {
        if (-not [IO.File]::Exists((Join-Path $Path $item))) { throw "The release is missing $item." }
    }
}

if ([IO.Directory]::Exists($target)) {
    Confirm-Bundle $target
    if (-not [IO.File]::Exists($markerFile) -or [IO.File]::ReadAllText($markerFile) -ne $Sha256) {
        throw 'A different copy of this version already exists. The existing folder was preserved.'
    }
} else {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $stage = Join-Path $output ('.update-' + [Guid]::NewGuid().ToString('N'))
    [void][IO.Directory]::CreateDirectory($stage)
    try {
        [IO.Compression.ZipFile]::ExtractToDirectory($Archive, $stage)
        Confirm-Bundle $stage
        $accounts = Join-Path $CurrentDirectory 'accounts.json'
        if ([IO.File]::Exists($accounts)) { Copy-Item -LiteralPath $accounts -Destination (Join-Path $stage 'accounts.json') }
        $plugins = Join-Path $CurrentDirectory 'plugins'
        if ([IO.Directory]::Exists($plugins)) {
            $nextPlugins = Join-Path $stage 'plugins'
            [void][IO.Directory]::CreateDirectory($nextPlugins)
            Get-ChildItem -LiteralPath $plugins -File -Filter '*.mjs' | Copy-Item -Destination $nextPlugins
        }
        [IO.File]::WriteAllText((Join-Path $stage '.installed-sha256'), $Sha256)
        [IO.Directory]::Move($stage, $target)
    } catch {
        $verifiedStage = [IO.Path]::GetFullPath($stage)
        if ([IO.Path]::GetDirectoryName($verifiedStage) -eq $output.TrimEnd('\') -and [IO.Path]::GetFileName($verifiedStage) -match '^\.update-[a-f0-9]{32}$' -and [IO.Directory]::Exists($verifiedStage)) {
            Remove-Item -LiteralPath $verifiedStage -Recurse -Force
        }
        throw
    }
}
$activeFile = Join-Path $output '.quota-active-release'
$newActiveFile = Join-Path $output ('.quota-active-' + [Guid]::NewGuid().ToString('N'))
if (-not [IO.File]::Exists($activeFile) -or [IO.File]::ReadAllText($activeFile) -ne $name) {
    $backup = "$newActiveFile.bak"
    try {
        [IO.File]::WriteAllText($newActiveFile, $name, [Text.UTF8Encoding]::new($false))
        if ([IO.File]::Exists($activeFile)) { [IO.File]::Replace($newActiveFile, $activeFile, $backup) }
        else { [IO.File]::Move($newActiveFile, $activeFile) }
    } finally {
        if ([IO.File]::Exists($newActiveFile)) { [IO.File]::Delete($newActiveFile) }
        if ([IO.File]::Exists($backup)) { [IO.File]::Delete($backup) }
    }
}
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::WriteLine((Join-Path $target 'Start-QuotaTray.vbs'))
