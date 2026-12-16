param(
    [Parameter(Mandatory)][string]$OutputDirectory,
    [string]$NodeVersion = '24.22.3',
    [string]$Repository = 'zzj0311/unified-quota-checker',
    [switch]$Verify,
    [ValidatePattern('^[0-9a-fA-F]{40}$')][string]$SigningCertificateThumbprint,
    [string]$SigningTimestampServer
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$source = Split-Path -Parent $PSScriptRoot
$package = Get-Content -Raw -LiteralPath (Join-Path $source 'package.json') | ConvertFrom-Json
if ($package.version -notmatch '^\d+\.\d+\.\d+$') { throw 'A stable x.y.z package version is required.' }
if ($NodeVersion -notmatch '^\d+\.\d+\.\d+$') { throw 'Use an exact Node.js version such as 24.22.3.' }
if ($Repository -notmatch '^[a-zA-Z0-9-]+/[a-zA-Z0-9_.-]+$') { throw 'Use a GitHub owner/repository name.' }
if ($env:GITHUB_REF_TYPE -eq 'tag' -and $env:GITHUB_REF_NAME -ne ('v' + $package.version)) {
    throw 'The Git release tag must match the package version.'
}
if ([bool]$SigningCertificateThumbprint -ne [bool]$SigningTimestampServer) {
    throw 'Provide both a code-signing certificate thumbprint and a timestamp server.'
}
if ($SigningCertificateThumbprint) {
    $signingCertificate = Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert |
        Where-Object Thumbprint -eq $SigningCertificateThumbprint
    if (-not $signingCertificate) { throw 'The code-signing certificate with a private key was not found in Cert:\CurrentUser\My.' }
}

Add-Type -AssemblyName System.IO.Compression.FileSystem
$output = [IO.Path]::GetFullPath($OutputDirectory)
[void][IO.Directory]::CreateDirectory($output)
$downloads = Join-Path $output '.downloads'
[void][IO.Directory]::CreateDirectory($downloads)
$nodeFolderName = "node-v$NodeVersion-win-x64"
$distribution = "https://nodejs.org/dist/v$NodeVersion"
$nodeFile = "$nodeFolderName.zip"
$nodeZip = Join-Path $downloads $nodeFile
$checksums = (Invoke-WebRequest -UseBasicParsing -Uri "$distribution/SHASUMS256.txt" -TimeoutSec 30).Content
$checksumLine = @($checksums -split "`n" | Where-Object { $_ -match ('^[0-9a-f]{64}\s+' + [Regex]::Escape($nodeFile) + '\s*$') })
if ($checksumLine.Count -ne 1) { throw 'The official Node.js ZIP checksum is missing.' }
$nodeHash = $checksumLine[0].Substring(0,64)
if (-not [IO.File]::Exists($nodeZip)) {
    $download = Join-Path $downloads ('.' + [Guid]::NewGuid().ToString('N') + '.zip')
    try {
        Invoke-WebRequest -UseBasicParsing -Uri "$distribution/$nodeFile" -OutFile $download -TimeoutSec 120
        if ((Get-FileHash -LiteralPath $download -Algorithm SHA256).Hash -ne $nodeHash) { throw 'The Node.js download failed its SHA-256 check.' }
        [IO.File]::Move($download, $nodeZip)
    } finally { if ([IO.File]::Exists($download)) { [IO.File]::Delete($download) } }
}
if ((Get-FileHash -LiteralPath $nodeZip -Algorithm SHA256).Hash -ne $nodeHash) { throw "The cached Node.js ZIP failed its SHA-256 check: $nodeZip" }

$name = "unified-quota-checker-v$($package.version)-windows-x64"
$bundle = Join-Path $output $name
$archive = "$bundle.zip"
if ([IO.Directory]::Exists($bundle) -or [IO.File]::Exists($archive) -or [IO.File]::Exists("$archive.sha256")) {
    throw "Output for v$($package.version) already exists. Choose a fresh output directory."
}
$stage = Join-Path $output ('.build-' + [Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($stage)
$runtime = Join-Path $stage 'runtime'
[void][IO.Directory]::CreateDirectory($runtime)
$zip = [IO.Compression.ZipFile]::OpenRead($nodeZip)
try {
    foreach ($file in @('node.exe','LICENSE')) {
        $entry = $zip.GetEntry("$nodeFolderName/$file")
        if (-not $entry) { throw "The Node.js archive is missing $file." }
        [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, (Join-Path $runtime $file))
    }
} finally { $zip.Dispose() }

$ship = @('src','providers','scripts\Install-PortableUpdate.ps1','scripts\Remove-OldPortableReleases.ps1','scripts\TrayStartup.ps1','.env.example','accounts.example.json','package.json','QuotaTray.ps1','Start-QuotaTray.vbs','README.md')
foreach ($item in $ship) {
    $target = Join-Path $stage $item
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target))
    Copy-Item -LiteralPath (Join-Path $source $item) -Destination $target -Recurse
}
$metadata = @{ version = $package.version; repository = $Repository; platform = 'windows-x64' } | ConvertTo-Json -Compress
[IO.File]::WriteAllText((Join-Path $stage 'portable-release.json'), $metadata, [Text.UTF8Encoding]::new($false))

if ($SigningCertificateThumbprint) {
    foreach ($scriptFile in (Get-ChildItem -LiteralPath $stage -Filter '*.ps1' -File -Recurse)) {
        $signature = Set-AuthenticodeSignature -LiteralPath $scriptFile.FullName -Certificate $signingCertificate -HashAlgorithm SHA256 -TimestampServer $SigningTimestampServer
        if ($signature.Status -ne 'Valid' -or -not $signature.TimeStamperCertificate) {
            throw "Signing $($scriptFile.Name) did not produce a valid timestamped signature. $($signature.StatusMessage)"
        }
    }
}

if ($Verify) {
    & (Join-Path $runtime 'node.exe') (Join-Path $stage 'src\cli.mjs') show --demo --account cursor --json | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'The packaged CLI failed its smoke check.' }
    $oldPath = $env:PATH
    $oldRuntime = $env:QUOTA_NODE_EXE
    try {
        $env:PATH = Join-Path $env:SystemRoot 'System32'
        $env:QUOTA_NODE_EXE = $null
        & (Join-Path $env:SystemRoot 'System32\cscript.exe') //Nologo (Join-Path $stage 'Start-QuotaTray.vbs') /Verify
        if ($LASTEXITCODE -ne 0) { throw 'The packaged tray launcher failed its smoke check.' }
    } finally { $env:PATH = $oldPath; $env:QUOTA_NODE_EXE = $oldRuntime }
}

$zipStage = "$stage.zip"
[IO.Compression.ZipFile]::CreateFromDirectory($stage, $zipStage, [IO.Compression.CompressionLevel]::Optimal, $false)
[IO.Directory]::Move($stage, $bundle)
[IO.File]::Move($zipStage, $archive)
$archiveHash = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant()
[IO.File]::WriteAllText("$archive.sha256", "$archiveHash  $name.zip`n", [Text.UTF8Encoding]::new($false))
Write-Output "Portable folder: $bundle"
Write-Output "Release ZIP: $archive"
