$root = Join-Path $PSScriptRoot '..'
$ver = (Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
Set-Location (Join-Path $root 'release')
$lines = @()
foreach ($n in @("Starbase-v$ver-Win-x64-Setup.exe", "Starbase-v$ver-Win-x64-Portable.zip")) {
  if (Test-Path $n) {
    $h = (Get-FileHash $n -Algorithm SHA256).Hash.ToLower()
    $lines += ($h + '  ' + $n)
  }
}
$lines | Set-Content -Encoding ASCII SHA256SUMS.txt
Get-Content SHA256SUMS.txt
