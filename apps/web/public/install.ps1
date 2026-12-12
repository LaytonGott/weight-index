$ErrorActionPreference = 'Stop'
if ([Environment]::OSVersion.Platform -ne 'Win32NT' -or ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64' -and $env:PROCESSOR_ARCHITEW6432 -ne 'AMD64')) {
    throw 'This installer requires Windows x86_64.'
}
$base = 'https://github.com/LaytonGott/weight-index/releases/download/v0.1.0'
$asset = 'weight-index-windows-x86_64.exe'
$bin = Join-Path $HOME '.local\bin'
$null = New-Item -ItemType Directory -Path $bin -Force
$tmp = Join-Path $bin ([guid]::NewGuid().ToString() + '.tmp')
try {
    $sums = Invoke-RestMethod -Uri "$base/SHA256SUMS.txt"
    $lines = @($sums -split '\r?\n' | Where-Object { $_ -cmatch '^[a-f0-9]{64}  weight-index-windows-x86_64\.exe$' })
    if ($lines.Count -ne 1) { throw 'Missing or ambiguous release checksum.' }
    Invoke-WebRequest -UseBasicParsing -Uri "$base/$asset" -OutFile $tmp
    if ((Get-FileHash -LiteralPath $tmp -Algorithm SHA256).Hash -ne $lines[0].Substring(0,64)) { throw 'Checksum failed.' }
    Move-Item -LiteralPath $tmp -Destination (Join-Path $bin 'weight-index.exe') -Force
    $current = [Environment]::GetEnvironmentVariable('Path','User')
    if (($current -split ';') -notcontains $bin) { [Environment]::SetEnvironmentVariable('Path',"$bin;$current",'User') }
    if (($env:Path -split ';') -notcontains $bin) { $env:Path = "$bin;$env:Path" }
    Write-Output 'Installed weight-index. Run weight-index --version.'
} finally {
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp }
}
