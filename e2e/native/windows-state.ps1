# Prints what Windows knows about a running or ended Paige: the process, its window, the WebView2 processes and errors.
# Usage: pwsh windows-state.ps1 -Id <process> -Since <ISO time> -Picture <file.png>
param([int]$Id, [string]$Since, [string]$Picture)
$ErrorActionPreference = 'Continue'

'-- WebView2 Runtime and Edge'
$client = 'Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
foreach ($key in "HKLM:\SOFTWARE\WOW6432Node\$client", "HKLM:\SOFTWARE\$client", "HKCU:\Software\$client") {
  $version = (Get-ItemProperty -Path $key -ErrorAction SilentlyContinue).pv
  if ($version) { "$version in $key" }
}
Get-Item 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe' -ErrorAction SilentlyContinue | ForEach-Object { "Edge $($_.VersionInfo.ProductVersion)" }

'-- Rights and policies'
$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
"this check has administrator rights: $($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator))"
reg query 'HKLM\SOFTWARE\Policies\Microsoft\Edge' /s 2>&1 | ForEach-Object { "$_" }

'-- Process'
$process = Get-Process -Id $Id -ErrorAction SilentlyContinue
if ($process) {
  $process | Format-List Id, ProcessName, SessionId, MainWindowTitle, MainWindowHandle, Responding, StartTime, CPU, WorkingSet64 | Out-String -Width 300
} else { "process $Id does not run" }

'-- Child processes'
$all = Get-CimInstance Win32_Process
$parents = @($Id)
while ($parents) {
  $children = @($all | Where-Object { $_.ParentProcessId -in $parents -and $_.ProcessId -notin $parents })
  $children | ForEach-Object { "$($_.ProcessId) (parent $($_.ParentProcessId)) $($_.Name): $($_.CommandLine)" }
  $parents = @($children | ForEach-Object { $_.ProcessId })
}

'-- Windows on the screen'
Get-Process | Where-Object { $_.MainWindowTitle } | ForEach-Object { "$($_.Id) $($_.ProcessName): $($_.MainWindowTitle)" }

'-- Errors in the event log'
$filter = @{ LogName = 'Application'; StartTime = [datetime]::Parse($Since).AddSeconds(-2) }
Get-WinEvent -FilterHashtable $filter -ErrorAction SilentlyContinue |
  Where-Object { $_.Message -match 'paige|webview2' } |
  ForEach-Object { "$($_.TimeCreated) $($_.ProviderName) $($_.Id) $($_.LevelDisplayName): $($_.Message)" }

'-- Picture of the screen'
try {
  Add-Type -AssemblyName System.Windows.Forms, System.Drawing
  $area = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $image = New-Object System.Drawing.Bitmap $area.Width, $area.Height
  $graphics = [System.Drawing.Graphics]::FromImage($image)
  $graphics.CopyFromScreen($area.Location, [System.Drawing.Point]::Empty, $area.Size)
  $image.Save($Picture, [System.Drawing.Imaging.ImageFormat]::Png)
  "$($area.Width) x $($area.Height) in $Picture"
} catch { "no picture: $_" }
