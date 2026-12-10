Set-Location (Join-Path $PSScriptRoot '..\release')
$lines = @()
foreach ($n in @('Starbase-v3.1.1-Win-x64-Setup.exe', 'Starbase-v3.1.1-Win-x64-Portable.zip')) {
  if (Test-Path $n) {
    $h = (Get-FileHash $n -Algorithm SHA256).Hash.ToLower()
    $lines += ($h + '  ' + $n)
  }
}
$lines | Set-Content -Encoding ASCII SHA256SUMS.txt
Get-Content SHA256SUMS.txt
