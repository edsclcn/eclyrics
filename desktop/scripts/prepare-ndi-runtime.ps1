$ErrorActionPreference = 'Stop'

$tempDirectory = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { $env:TEMP }
$installerPath = Join-Path $tempDirectory 'NDI-6-Runtime.exe'
$runtimeUrl = 'https://ndi.link/NDIRedistV6'

Write-Host "Downloading the official NDI 6 Runtime from $runtimeUrl"
Invoke-WebRequest -Uri $runtimeUrl -OutFile $installerPath

if ((Get-Item $installerPath).Length -lt 1MB) {
    throw 'The official NDI Runtime download was unexpectedly small.'
}

$signature = Get-AuthenticodeSignature -FilePath $installerPath
if ($signature.Status -ne 'Valid') {
    throw "The NDI Runtime installer signature is not valid (status: $($signature.Status); $($signature.StatusMessage))."
}

$signerName = $signature.SignerCertificate.GetNameInfo(
    [System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName,
    $false
)
$recognizedSigners = @('Vizrt AG')
if ($recognizedSigners -cnotcontains $signerName) {
    throw "The NDI Runtime installer has an unexpected signer identity: '$signerName'."
}

Write-Host "Verified the NDI Runtime installer signature from $signerName"

$installation = Start-Process -FilePath $installerPath -ArgumentList '/verysilent' -PassThru -Wait
if ($installation.ExitCode -ne 0 -and $installation.ExitCode -ne 3010) {
    throw "The NDI Runtime installer failed with exit code $($installation.ExitCode)."
}

$runtimeRoots = @(
    (Join-Path $env:ProgramFiles 'NDI'),
    (Join-Path ${env:ProgramFiles(x86)} 'NDI')
) | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Container) }

$runtimeLibrary = $runtimeRoots |
    ForEach-Object {
        Get-ChildItem -LiteralPath $_ -Filter 'Processing.NDI.Lib.x64.dll' -File -Recurse -ErrorAction SilentlyContinue
    } |
    Where-Object {
        [System.Diagnostics.FileVersionInfo]::GetVersionInfo($_.FullName).FileMajorPart -eq 6
    } |
    Sort-Object -Property LastWriteTime -Descending |
    Select-Object -First 1

if (-not $runtimeLibrary) {
    throw 'The NDI Runtime installed successfully, but an NDI 6 x64 library was not found.'
}

$runtimeVersion = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($runtimeLibrary.FullName)
if ($runtimeVersion.FileMajorPart -ne 6) {
    throw "Expected an NDI 6 x64 library, but found file version $($runtimeVersion.FileVersion)."
}

$runtimeLicenses = Join-Path $runtimeLibrary.DirectoryName 'Processing.NDI.Lib.Licenses.txt'
if (-not (Test-Path -LiteralPath $runtimeLicenses -PathType Leaf)) {
    throw 'The NDI Runtime license notices were not found beside its x64 library.'
}
if ((Get-Item -LiteralPath $runtimeLicenses).Length -eq 0) {
    throw 'The NDI Runtime license notices file is empty.'
}

$resourceDirectory = Join-Path $PSScriptRoot '..\resources\ndi'
New-Item -Path $resourceDirectory -ItemType Directory -Force | Out-Null
$stagedLibrary = Join-Path $resourceDirectory 'Processing.NDI.Lib.x64.dll'
Copy-Item -LiteralPath $runtimeLibrary.FullName -Destination $stagedLibrary -Force
Copy-Item -LiteralPath $runtimeLicenses -Destination $resourceDirectory -Force

$fileVersion = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($stagedLibrary).FileVersion
Write-Host "Staged official NDI runtime $fileVersion ($((Get-Item $stagedLibrary).Length) bytes) and its third-party license notices"
