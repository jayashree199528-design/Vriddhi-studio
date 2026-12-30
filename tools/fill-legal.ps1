# tools/fill-legal.ps1 — one-time helper: fill the last 5 legal placeholders.
#
# tools/ is excluded from Firebase hosting, so this script never ships to the
# website and contains no secrets — only the business facts the legal pages
# must publish anyway.
#
# How to use:
#   1) Edit the three values below.
#   2) Save this file.
#   3) In PowerShell, from the repo root run:
#        powershell -ExecutionPolicy Bypass -File tools\fill-legal.ps1
#   4) It fills privacy.html + terms.html and runs check_legal.py so you see
#      the remaining count immediately.

$phone = '+91 00000 00000'                                          # grievance officer phone
$addr  = 'No. 00, 0th Cross, Locality, Bengaluru 000000'            # registered postal address
$city  = 'Bengaluru'                                                # Karnataka city for the courts clause

if ($addr -match 'No\. 00' -or $phone -match '00000 00000') {
  Write-Error "Edit the three values at the top of this file first, then run it again."
  exit 1
}

$utf8 = New-Object System.Text.UTF8Encoding($false)
$root = Split-Path -Parent $PSScriptRoot

function Fill($file, $replacements) {
  $path = Join-Path $root $file
  $text = [System.IO.File]::ReadAllText($path, [System.Text.Encoding]::UTF8)
  foreach ($key in $replacements.Keys) {
    $text = $text.Replace($key, $replacements[$key])
  }
  [System.IO.File]::WriteAllText($path, $text, $utf8)
  Write-Host "filled $file"
}

Fill 'privacy.html' @{
  '<span class="fill">full postal address</span>' = $addr
  '<span class="fill">phone</span>' = $phone
}
Fill 'terms.html' @{
  '<span class="fill">city, Karnataka</span>' = "$city, Karnataka"
  '<span class="fill">full postal address</span>' = $addr
}

Write-Host "`nVerifying with the deploy gate..."
python check_legal.py
