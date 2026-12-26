#Requires -Version 7.4
<#
.SYNOPSIS
    Builds the Linux release tarball of Web Options from a committed ref.

.DESCRIPTION
    Exports the ref with git archive, so uncommitted edits never reach a release. Builds with the commands recorded in
    solution-deploy environments/releases.json, installs production packages for linux-x64, and writes
    <short sha>-linux.tar.gz with release-manifest.json (commit and SHA-256 of every file).

    Layout: backend/dist (web entry point backend/dist/server.js), frontend/dist, shared/dist, node_modules,
    jobs/requirements.txt and jobs/collector.

.EXAMPLE
    .\deploy\linux\build-release.ps1 -OutputDirectory C:\Builds\web-options
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$OutputDirectory,
    [string]$Ref = 'HEAD'
)
$app = 'web-options'
$requiredFiles = 'backend/dist/server.js', 'frontend/dist/index.html', 'node_modules/express/package.json',
    'node_modules/@weboptions/shared/dist/index.js', 'jobs/requirements.txt', 'jobs/collector/requirements.txt',
    'jobs/collector/__main__.py', 'jobs/collector/history_schedule.py'
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

function Invoke-Native {
    param([string]$Folder, [string]$Command, [string[]]$Arguments)
    Write-Host "> $Command $($Arguments -join ' ')"
    Push-Location -LiteralPath $Folder
    try { & $Command @Arguments | Out-Host } finally { Pop-Location }
    if ($LASTEXITCODE) { throw "$Command $($Arguments -join ' ') failed (exit $LASTEXITCODE)." }
}

function Copy-ToStage {
    param([string]$From, [string]$To = $From)
    $target = Join-Path $stage $To
    New-Item -ItemType Directory -Force (Split-Path -Parent $target) | Out-Null
    Copy-Item -LiteralPath (Join-Path $source $From) -Destination $target -Recurse
}

# Runtime Python only: tests and Windows scripts stay out.
function Copy-PythonComponent {
    param([string]$From, [string]$To)
    $root = Join-Path $source $From
    $files = Get-ChildItem -LiteralPath $root -Recurse -File |
        Where-Object { $_.Extension -eq '.py' -or $_.Name -eq 'requirements.txt' } |
        ForEach-Object { [IO.Path]::GetRelativePath($root, $_.FullName) } |
        Where-Object { $_ -notmatch '(^|\\)(tests\\|test_)' }
    foreach ($file in $files) { Copy-ToStage "$From\$file" "$To\$file" }
}

function Get-StageFiles {
    Get-ChildItem -LiteralPath $stage -Recurse -File -Force |
        ForEach-Object { [IO.Path]::GetRelativePath($stage, $_.FullName).Replace('\', '/') } |
        Sort-Object -CaseSensitive
}

function Assert-StageIsClean {
    param([string[]]$Files)
    $private = @(
        '(^|/)\.env(\.|$)', '(^|/)config\.ini', '(^|/)\.npmrc$', '(^|/)\.?pgpass(\.conf)?$', '\.pgpass$',
        '\.session(-journal|-wal|-shm)?$', '(^|/)\.?secrets?(/|\.|$)', '\.(pem|key|pfx|p12|password)$'
    ) -join '|'
    $ownPrivate = 'pgpass|(^|/)(collector|settings|pushover|credentials?)\.json$|session.*\.(json|db|sqlite)$|(^|/)\.login_hash$'
    $bad = $Files | Where-Object { $_ -match $private -or ($_ -notmatch '(^|/)node_modules/' -and $_ -match $ownPrivate) }
    if ($bad) { throw "The release would include private files: $($bad -join ', ')" }

    $binary = $Files | Where-Object { $_ -match '\.(exe|dll|dylib|node)$|\.so(\.\d+)*$' }
    if ($binary) { throw "The release would include platform-specific binaries: $($binary -join ', ')" }

    $links = Get-ChildItem -LiteralPath $stage -Recurse -Force -Attributes ReparsePoint
    if ($links) { throw "The release would include links: $($links.FullName -join ', ')" }
}

# Written with .NET so that ownership, modes and times do not depend on a Windows tar.
function Write-Tarball {
    param([string]$Path, [string[]]$Files, [DateTimeOffset]$ModifiedAt)
    $folders = Get-ChildItem -LiteralPath $stage -Recurse -Directory -Force |
        ForEach-Object { [IO.Path]::GetRelativePath($stage, $_.FullName).Replace('\', '/') } |
        Sort-Object -CaseSensitive
    $file = [IO.File]::Create($Path)
    $gzip = [IO.Compression.GZipStream]::new($file, [IO.Compression.CompressionLevel]::Optimal)
    $tar = [Formats.Tar.TarWriter]::new($gzip, [Formats.Tar.TarEntryFormat]::Pax)
    try {
        foreach ($folder in $folders) {
            $entry = [Formats.Tar.PaxTarEntry]::new([Formats.Tar.TarEntryType]::Directory, "$folder/")
            $entry.Mode = [IO.UnixFileMode]493 # 0755
            $entry.ModificationTime = $ModifiedAt
            $tar.WriteEntry($entry)
        }
        foreach ($name in $Files) {
            $entry = [Formats.Tar.PaxTarEntry]::new([Formats.Tar.TarEntryType]::RegularFile, $name)
            $entry.Mode = [IO.UnixFileMode]($name.EndsWith('.sh') ? 493 : 420) # 0755, 0644
            $entry.ModificationTime = $ModifiedAt
            $entry.DataStream = [IO.File]::OpenRead((Join-Path $stage $name))
            try { $tar.WriteEntry($entry) } finally { $entry.DataStream.Dispose() }
        }
    }
    finally { $tar.Dispose(); $gzip.Dispose(); $file.Dispose() }
}

$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$commit = git -C $repo rev-parse --verify --quiet "$Ref^{commit}"
if (-not $commit) { throw "$Ref is not a commit in $repo." }
$short = git -C $repo rev-parse --short $commit
$branch = $Ref -eq 'HEAD' ? (git -C $repo rev-parse --abbrev-ref HEAD) : $Ref
$committedAt = [DateTimeOffset]::FromUnixTimeSeconds([long](git -C $repo show -s --format=%ct $commit))

$output = (New-Item -ItemType Directory -Force $OutputDirectory).FullName
$tarball = Join-Path $output "$short-linux.tar.gz"
$work = Join-Path $output ".work-$app-$short"
$source = Join-Path $work 'source'
$stage = Join-Path $work 'release'
if (Test-Path -LiteralPath $work) { Remove-Item -LiteralPath $work -Recurse -Force }
New-Item -ItemType Directory $source, $stage | Out-Null

# Nothing from this shell may reach the build: NODE_ENV would drop build tools, VITE_* would be compiled in.
$previousEnvironment = @{}
$buildEnvironment = @{
    NODE_ENV = $null; HUSKY = '0'; BUILD_COMMIT = $commit; BUILD_BRANCH = $branch; BUILD_VERSION = $short
    BUILD_ENVIRONMENT = 'production'; BUILD_SOURCE = 'linux-release'
}
Get-ChildItem Env:VITE_* | ForEach-Object { $buildEnvironment[$_.Name] = $null }
foreach ($name in $buildEnvironment.Keys) {
    $previousEnvironment[$name] = [Environment]::GetEnvironmentVariable($name)
    [Environment]::SetEnvironmentVariable($name, $buildEnvironment[$name])
}

$productionInstall = 'ci', '--omit=dev', '--ignore-scripts', '--no-bin-links', '--no-audit', '--no-fund',
    '--os=linux', '--cpu=x64', '--libc=glibc'
try {
    # Conversion is off so Windows checkout settings cannot put CRLF in shell scripts.
    $archive = Join-Path $work 'source.tar'
    Invoke-Native $repo git @('-c', 'core.autocrlf=false', '-c', 'core.eol=lf', 'archive', '--format=tar', "--output=$archive", $commit)
    [Formats.Tar.TarFile]::ExtractToDirectory($archive, $source, $false)

    Invoke-Native $source npm @('ci', '--no-audit', '--no-fund')
    Invoke-Native $source npm @('run', 'build:shared')
    Invoke-Native $source npm @('run', 'build:backend')
    Invoke-Native $source npm @('run', 'build:frontend:access')

    foreach ($name in 'package.json', 'package-lock.json', 'backend\package.json', 'backend\dist', 'frontend\package.json',
        'frontend\dist', 'shared\package.json', 'shared\dist') {
        Copy-ToStage $name
    }
    Invoke-Native $stage npm $productionInstall
    # npm links workspaces with Windows junctions. Only shared is imported at run time, so it becomes a real folder.
    $workspaces = Join-Path $stage 'node_modules\@weboptions'
    Get-ChildItem -LiteralPath $workspaces -Force | ForEach-Object { [IO.Directory]::Delete($_.FullName) }
    Copy-ToStage 'shared\package.json' 'node_modules\@weboptions\shared\package.json'
    Copy-ToStage 'shared\dist' 'node_modules\@weboptions\shared\dist'

    Copy-PythonComponent 'collector' 'jobs\collector'
    [IO.File]::WriteAllText("$stage\jobs\requirements.txt", "-r collector/requirements.txt`n")
    $files = @(Get-StageFiles)
    foreach ($required in $requiredFiles) {
        if ($required -notin $files) { throw "The release is missing $required." }
    }
    Assert-StageIsClean $files

    $manifest = [ordered]@{
        app = $app
        commit = $commit
        ref = $Ref
        committedAt = $committedAt.ToString('o')
        builtAt = [DateTimeOffset]::Now.ToString('o')
        buildNode = (node --version)
        target = 'linux-x64, Node 24'
        files = [ordered]@{}
    }
    foreach ($name in $files) {
        $manifest.files[$name] = (Get-FileHash -LiteralPath (Join-Path $stage $name) -Algorithm SHA256).Hash.ToLowerInvariant()
    }
    [IO.File]::WriteAllText((Join-Path $stage 'release-manifest.json'), ($manifest | ConvertTo-Json) + "`n")

    Write-Tarball "$tarball.partial" (@($files) + 'release-manifest.json') $committedAt
    Move-Item -LiteralPath "$tarball.partial" -Destination $tarball -Force
}
finally {
    foreach ($name in $previousEnvironment.Keys) { [Environment]::SetEnvironmentVariable($name, $previousEnvironment[$name]) }
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction Continue
}

[pscustomobject]@{
    App = $app
    Commit = $commit
    Tarball = $tarball
    Bytes = (Get-Item -LiteralPath $tarball).Length
    Sha256 = (Get-FileHash -LiteralPath $tarball -Algorithm SHA256).Hash.ToLowerInvariant()
}
