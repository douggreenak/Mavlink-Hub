# Wi-Fi network for MAVLink Hub on Windows, driven by hotspot.js. Prints one line of JSON.
#   -Action status | start | stop   Windows' Mobile hotspot
#   -Action serve                   a Wi-Fi Direct network, which lasts while this script runs (used when there is nothing to share)
# The name and password arrive in HUB_WIFI_SSID and HUB_WIFI_PASS; HUB_PID is the hub, so "serve" can end with it.
param([ValidateSet('status', 'start', 'stop', 'serve')][string]$Action = 'status')
$ErrorActionPreference = 'Stop'
function Out-Line($o) { [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress)); [Console]::Out.Flush() }

try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $null = [Windows.Networking.Connectivity.NetworkInformation, Windows.Networking.Connectivity, ContentType = WindowsRuntime]
  $null = [Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager, Windows.Networking.NetworkOperators, ContentType = WindowsRuntime]
  $methods = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 }
  $asOperation = $methods | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1
  $asAction = $methods | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' } | Select-Object -First 1
  function Wait-Result($op, $type) { $t = $asOperation.MakeGenericMethod($type).Invoke($null, @($op)); if (-not $t.Wait(30000)) { throw 'Windows did not answer in time' }; $t.Result }
  function Wait-Action($a) { $t = $asAction.Invoke($null, @($a)); if (-not $t.Wait(30000)) { throw 'Windows did not answer in time' } }

  # Every connection Mobile hotspot could be hung on, the internet one first.
  function Get-Managers {
    $info = [Windows.Networking.Connectivity.NetworkInformation]
    $profiles = @($info::GetInternetConnectionProfile()) + @($info::GetConnectionProfiles()) | Where-Object { $_ }
    foreach ($p in $profiles) { try { [Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager]::CreateFromConnectionProfile($p) } catch { } }
  }

  if ($Action -eq 'status') {
    $on = $false
    foreach ($m in Get-Managers) { if ([string]$m.TetheringOperationalState -eq 'On') { $on = $true; break } }
    Out-Line @{ ok = $true; on = $on }
  }
  elseif ($Action -eq 'start') {
    $why = 'Windows has no connection to share'
    foreach ($m in Get-Managers) {
      try {
        $config = $m.GetCurrentAccessPointConfiguration()
        $config.Ssid = $env:HUB_WIFI_SSID
        $config.Passphrase = $env:HUB_WIFI_PASS
        # 2.4 GHz, so the radio modules on aircraft can join; older Windows has no choice of band
        try { $config.Band = [Windows.Networking.NetworkOperators.TetheringWiFiBand]::TwoPointFourGigahertz } catch { }
        if ([string]$m.TetheringOperationalState -eq 'On') { $null = Wait-Result ($m.StopTetheringAsync()) ([Windows.Networking.NetworkOperators.NetworkOperatorTetheringOperationResult]) }
        Wait-Action ($m.ConfigureAccessPointAsync($config))
        $r = Wait-Result ($m.StartTetheringAsync()) ([Windows.Networking.NetworkOperators.NetworkOperatorTetheringOperationResult])
        if ([string]$r.Status -eq 'Success') {
          # Windows would otherwise switch the hotspot off after a few minutes with nothing connected
          try { Wait-Action ([Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager]::DisableNoConnectionsTimeoutAsync()) } catch { }
          Out-Line @{ ok = $true; on = $true; mode = 'hotspot' }
          exit 0
        }
        $why = "Mobile hotspot: $($r.Status) $($r.AdditionalErrorMessage)"
      } catch { $why = $_.Exception.Message }
    }
    Out-Line @{ ok = $false; error = $why }
  }
  elseif ($Action -eq 'stop') {
    foreach ($m in Get-Managers) {
      if ([string]$m.TetheringOperationalState -eq 'On') { $null = Wait-Result ($m.StopTetheringAsync()) ([Windows.Networking.NetworkOperators.NetworkOperatorTetheringOperationResult]); break }
    }
    Out-Line @{ ok = $true; on = $false }
  }
  else {
    $null = [Windows.Devices.WiFiDirect.WiFiDirectAdvertisementPublisher, Windows.Devices.WiFiDirect, ContentType = WindowsRuntime]
    $null = [Windows.Security.Credentials.PasswordCredential, Windows.Security.Credentials, ContentType = WindowsRuntime]
    $pub = New-Object Windows.Devices.WiFiDirect.WiFiDirectAdvertisementPublisher
    $pub.Advertisement.IsAutonomousGroupOwnerEnabled = $true
    $legacy = $pub.Advertisement.LegacySettings      # "legacy" = any ordinary Wi-Fi device can join it
    $legacy.IsEnabled = $true
    $legacy.Ssid = $env:HUB_WIFI_SSID
    $password = New-Object Windows.Security.Credentials.PasswordCredential
    $password.Password = $env:HUB_WIFI_PASS
    $legacy.Passphrase = $password
    $pub.Start()
    for ($i = 0; $i -lt 50 -and [string]$pub.Status -eq 'Created'; $i++) { Start-Sleep -Milliseconds 100 }
    if ([string]$pub.Status -ne 'Started') { Out-Line @{ ok = $false; error = "Wi-Fi Direct: $($pub.Status)" }; exit 1 }
    Out-Line @{ ok = $true; on = $true; mode = 'direct' }
    try {
      while ([string]$pub.Status -eq 'Started' -and (Get-Process -Id ([int]$env:HUB_PID) -ErrorAction SilentlyContinue)) { Start-Sleep -Seconds 2 }
    } finally { $pub.Stop() }
  }
} catch {
  Out-Line @{ ok = $false; error = $_.Exception.Message }
  exit 1
}
