<#
lanpulse Wi-Fi scan helper for Windows laptops.

The lanpulse machine can only hear what its own (older) Wi-Fi adapter hears. This script asks a
Windows laptop's adapter, which may be newer (Wi-Fi 6E / 7: 6 GHz), to scan the air once and sends
what it heard to the lanpulse machine. The Wi-Fi airspace page then shows it next to the lanpulse
machine's own scan ("Heard by").

Nothing is installed and nothing changes on this computer, unless you ask for repeats with -Every.
It only listens: it reads the list of networks Windows already collects. Windows PowerShell 5.1 or
PowerShell 7, no administrator rights needed.

  Run once:          powershell -ExecutionPolicy Bypass -File .\wifi-scan.ps1
  Or, in PowerShell: irm http://<lanpulse machine>:8080/api/helper/wifi-scan.ps1 | iex
  Repeat every 30 min (a scheduled task for this user only; the script is kept in
  %LOCALAPPDATA%\lanpulse):   .\wifi-scan.ps1 -Every 30
  Stop repeating:    .\wifi-scan.ps1 -Remove
  Just look:         .\wifi-scan.ps1 -Show     (lists what it hears, sends nothing)
  At a named spot:   .\wifi-scan.ps1 -Spot "North parking lot"
  Walk around:       .\wifi-scan.ps1 -Walk     (asks for each spot's name, scans, sends, repeats)
                     or: & ([scriptblock]::Create((irm http://<lanpulse machine>:8080/api/helper/wifi-scan.ps1))) -Walk
  A spot scan shows, on the lanpulse machine's walk-test page, which of your access points (mesh nodes)
  are heard there and how strongly, on each band: useful where a camera will go.

Windows 11 asks for location permission before an app may see nearby Wi-Fi networks. If the scan
comes back empty or refused, turn on Settings > Privacy & security > Location > "Let desktop apps
access your location".
#>
param(
    [string]$Box = "__LANPULSE_BOX__",    # filled in by the lanpulse machine when it hands out this script
    [int]$Every = 0,
    [switch]$Remove,
    [switch]$Show,
    [string]$Spot = "",
    [switch]$Walk,
    [switch]$Quiet
)
# Everything runs in its own scope and ends with "return", never "exit": run as "irm ... | iex" it must not
# close the PowerShell window or change the session's settings.
& {
$ErrorActionPreference = "Stop"
$TaskName = "lanpulse Wi-Fi scan"
$Home2 = Join-Path $env:LOCALAPPDATA "lanpulse"
$Copy = Join-Path $Home2 "wifi-scan.ps1"

function Say($m) { if (-not $Quiet) { Write-Host $m } }

if ($Box -like "*LANPULSE_BOX*" -and -not $Show) {
    Write-Host "Which lanpulse machine? Run it with -Box http://<its address>:8080" -ForegroundColor Yellow
    return
}
$Box = $Box.TrimEnd("/")

if ($Remove) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    Remove-Item $Copy -ErrorAction SilentlyContinue
    Say "Stopped: the repeating scan and its copy of this script are removed."
    return
}

if ($Every -gt 0) {
    # keep a copy (fetched fresh from the lanpulse machine, so it works when this ran via "irm | iex")
    New-Item -ItemType Directory -Force -Path $Home2 | Out-Null
    Invoke-WebRequest -UseBasicParsing -Uri "$Box/api/helper/wifi-scan.ps1" -OutFile $Copy
    $mins = [Math]::Max(10, $Every)
    $arg = "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$Copy`" -Box `"$Box`" -Quiet"
    $action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $arg
    $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes $mins)
    $set = New-ScheduledTaskSettingsSet -StartWhenAvailable -DontStopIfGoingOnBatteries -AllowStartIfOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 5)
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $set -Force | Out-Null
    Say "Repeating every $mins minutes while you are signed in (task `"$TaskName`"). Stop with: -Remove"
}

if (-not ("LpWlan" -as [type])) {
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class LpWlan {
    [DllImport("wlanapi.dll")] static extern int WlanOpenHandle(uint ver, IntPtr res, out uint neg, out IntPtr h);
    [DllImport("wlanapi.dll")] static extern int WlanCloseHandle(IntPtr h, IntPtr res);
    [DllImport("wlanapi.dll")] static extern int WlanEnumInterfaces(IntPtr h, IntPtr res, out IntPtr list);
    [DllImport("wlanapi.dll")] static extern int WlanScan(IntPtr h, ref Guid g, IntPtr ssid, IntPtr ie, IntPtr res);
    [DllImport("wlanapi.dll")] static extern int WlanGetNetworkBssList(IntPtr h, ref Guid g, IntPtr ssid, int type, bool sec, IntPtr res, out IntPtr list);
    [DllImport("wlanapi.dll")] static extern int WlanQueryInterface(IntPtr h, ref Guid g, int op, IntPtr res, out int size, out IntPtr data, IntPtr opType);
    [DllImport("wlanapi.dll")] static extern void WlanFreeMemory(IntPtr p);

    public class Iface { public Guid Id; public string Name; public int State; }
    public class Bss {
        public string Ssid; public string Bssid; public int Phy; public int Rssi; public uint FreqKhz; public byte[] Ie;
    }
    public class Conn { public string Ssid; public string Bssid; public int Phy; public uint RxKbps; public uint TxKbps; public uint Quality; }

    static IntPtr Open() {
        uint neg; IntPtr h;
        int rc = WlanOpenHandle(2, IntPtr.Zero, out neg, out h);
        if (rc != 0) throw new Exception("WLAN service not available (" + rc + ")");
        return h;
    }
    public static List<Iface> Interfaces() {
        IntPtr h = Open(), list;
        var res = new List<Iface>();
        try {
            if (WlanEnumInterfaces(h, IntPtr.Zero, out list) != 0) return res;
            int n = Marshal.ReadInt32(list);
            for (int i = 0; i < n; i++) {
                IntPtr p = new IntPtr(list.ToInt64() + 8 + i * 532);
                byte[] g = new byte[16]; Marshal.Copy(p, g, 0, 16);
                res.Add(new Iface { Id = new Guid(g), Name = Marshal.PtrToStringUni(new IntPtr(p.ToInt64() + 16)), State = Marshal.ReadInt32(p, 528) });
            }
            WlanFreeMemory(list);
        } finally { WlanCloseHandle(h, IntPtr.Zero); }
        return res;
    }
    public static int Scan(Guid g) {
        IntPtr h = Open();
        try { return WlanScan(h, ref g, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero); } finally { WlanCloseHandle(h, IntPtr.Zero); }
    }
    static string Mac(IntPtr p) {
        byte[] b = new byte[6]; Marshal.Copy(p, b, 0, 6);
        return BitConverter.ToString(b).Replace("-", ":").ToLower();
    }
    static string Ssid(IntPtr p) {
        int len = Math.Min(32, Marshal.ReadInt32(p));
        byte[] b = new byte[len]; Marshal.Copy(new IntPtr(p.ToInt64() + 4), b, 0, len);
        return System.Text.Encoding.UTF8.GetString(b);
    }
    // returns the Win32 error code in rc (5 = refused: location permission off)
    public static List<Bss> BssList(Guid g, out int rc) {
        IntPtr h = Open(), list;
        var res = new List<Bss>();
        try {
            rc = WlanGetNetworkBssList(h, ref g, IntPtr.Zero, 3, false, IntPtr.Zero, out list);
            if (rc != 0) return res;
            int n = Marshal.ReadInt32(list, 4);
            for (int i = 0; i < n; i++) {
                IntPtr e = new IntPtr(list.ToInt64() + 8 + i * 360);
                var b = new Bss {
                    Ssid = Ssid(e), Bssid = Mac(new IntPtr(e.ToInt64() + 40)), Phy = Marshal.ReadInt32(e, 52),
                    Rssi = Marshal.ReadInt32(e, 56), FreqKhz = (uint)Marshal.ReadInt32(e, 92)
                };
                int off = Marshal.ReadInt32(e, 352), size = Marshal.ReadInt32(e, 356);
                if (size > 0 && size < 8192) { b.Ie = new byte[size]; Marshal.Copy(new IntPtr(e.ToInt64() + off), b.Ie, 0, size); }
                res.Add(b);
            }
            WlanFreeMemory(list);
        } finally { WlanCloseHandle(h, IntPtr.Zero); }
        return res;
    }
    public static Conn Connection(Guid g) {
        IntPtr h = Open(), data; int size;
        try {
            if (WlanQueryInterface(h, ref g, 7, IntPtr.Zero, out size, out data, IntPtr.Zero) != 0) return null;
            try {
                if (Marshal.ReadInt32(data) != 1) return null;     // wlan_interface_state_connected
                IntPtr a = new IntPtr(data.ToInt64() + 520);       // WLAN_ASSOCIATION_ATTRIBUTES
                return new Conn { Ssid = Ssid(a), Bssid = Mac(new IntPtr(a.ToInt64() + 40)), Phy = Marshal.ReadInt32(a, 48),
                                  Quality = (uint)Marshal.ReadInt32(a, 56), RxKbps = (uint)Marshal.ReadInt32(a, 60), TxKbps = (uint)Marshal.ReadInt32(a, 64) };
            } finally { WlanFreeMemory(data); }
        } finally { WlanCloseHandle(h, IntPtr.Zero); }
    }
}
"@
}

$PhyNames = @{ 4 = "802.11a"; 5 = "802.11b"; 6 = "802.11g"; 7 = "Wi-Fi 4 (802.11n)"; 8 = "Wi-Fi 5 (802.11ac)"; 10 = "Wi-Fi 6 (802.11ax)"; 11 = "Wi-Fi 7 (802.11be)" }

# What the access point says about itself in its beacon: security, channel width, load.
function Read-Ie([byte[]]$ie, [double]$mhz) {
    $r = @{ security = "Open"; width = 20; util = $null; stations = $null }
    if (-not $ie) { return $r }
    $priv = $false; $wpa = $false; $w = 20
    $i = 0
    while ($i + 2 -le $ie.Length) {
        $id = $ie[$i]; $len = $ie[$i + 1]; $d = $i + 2
        if ($d + $len -gt $ie.Length) { break }
        switch ($id) {
            11 { if ($len -ge 5) { $r.stations = [int]$ie[$d] + 256 * [int]$ie[$d + 1]; $r.util = [Math]::Round($ie[$d + 2] * 100 / 255) } }
            48 {                                            # RSN: the key-management suites say WPA2 / WPA3 / Enterprise
                $akm = @()
                if ($len -ge 8) {
                    $pc = [int]$ie[$d + 6] + 256 * [int]$ie[$d + 7]
                    $k = $d + 8 + 4 * $pc
                    if ($k + 2 -le $d + $len) {
                        $ac = [int]$ie[$k] + 256 * [int]$ie[$k + 1]
                        for ($j = 0; $j -lt $ac; $j++) { $s = $k + 2 + 4 * $j; if ($s + 4 -le $d + $len) { $akm += [int]$ie[$s + 3] } }
                    }
                }
                if ($akm -contains 8 -or $akm -contains 24) { $r.security = if ($akm -contains 2) { "WPA3/WPA2" } else { "WPA3" } }
                elseif ($akm -contains 18) { $r.security = "Enhanced Open" }
                elseif ($akm -contains 1 -or $akm -contains 5) { $r.security = "WPA2-Enterprise" }
                else { $r.security = "WPA2" }
            }
            221 { if ($len -ge 4 -and $ie[$d] -eq 0 -and $ie[$d + 1] -eq 0x50 -and $ie[$d + 2] -eq 0xF2 -and $ie[$d + 3] -eq 1) { $wpa = $true } }
            61 { if ($len -ge 2 -and ($ie[$d + 1] -band 3) -ne 0 -and ($ie[$d + 1] -band 4)) { $w = [Math]::Max($w, 40) } }   # HT: 40 MHz
            192 {                                           # VHT operation: 80 / 160 MHz
                if ($len -ge 3 -and $ie[$d] -ge 1) {
                    $w = [Math]::Max($w, 80)
                    if ($ie[$d] -ge 2 -or ($ie[$d + 2] -ne 0 -and [Math]::Abs([int]$ie[$d + 2] - [int]$ie[$d + 1]) -eq 8)) { $w = [Math]::Max($w, 160) }
                }
            }
            255 {                                           # HE operation (6 GHz part gives the width there)
                if ($len -ge 7 -and $ie[$d] -eq 36) {
                    $p0 = [int]$ie[$d + 1] + 256 * [int]$ie[$d + 2]
                    $o = $d + 7
                    if ($p0 -band 0x4000) { $o += 3 }       # VHT operation info present
                    if ($p0 -band 0x8000) { $o += 1 }       # co-hosted BSS
                    if (($ie[$d + 3] -band 0x02) -and $o + 2 -le $d + $len) {   # 6 GHz operation info present
                        $cw = $ie[$o + 1] -band 3
                        $w = [Math]::Max($w, @(20, 40, 80, 160)[$cw])
                    }
                }
            }
        }
        $i = $d + $len
    }
    if ($r.security -eq "Open" -and $wpa) { $r.security = "WPA (old)" }
    $r.width = $w
    return $r
}

function Get-Scan {
    $all = @(); $conn = $null; $adapter = $null; $denied = $false
    foreach ($if in [LpWlan]::Interfaces()) {
        $adapter = $if.Name
        [void][LpWlan]::Scan($if.Id)
        Start-Sleep -Seconds 5                                   # a fresh scan takes a few seconds
        $rc = 0
        $list = [LpWlan]::BssList($if.Id, [ref]$rc)
        if ($rc -eq 5) { $denied = $true; continue }
        foreach ($b in $list) {
            $mhz = $b.FreqKhz / 1000.0
            $info = Read-Ie $b.Ie $mhz
            $all += [ordered]@{
                bssid = $b.Bssid; ssid = $b.Ssid; freq_mhz = $mhz; signal_dbm = $b.Rssi
                phy = $PhyNames[[int]$b.Phy]; security = $info.security; width_mhz = $info.width
                utilisation_pct = $info.util; stations = $info.stations
            }
        }
        $c = [LpWlan]::Connection($if.Id)
        if ($c) {
            $mine = $list | Where-Object { $_.Bssid -eq $c.Bssid } | Select-Object -First 1
            $conn = [ordered]@{
                ssid = $c.Ssid; bssid = $c.Bssid; phy = $PhyNames[[int]$c.Phy]
                rx_mbps = [Math]::Round($c.RxKbps / 1000); tx_mbps = [Math]::Round($c.TxKbps / 1000); quality_pct = $c.Quality
                freq_mhz = if ($mine) { $mine.FreqKhz / 1000.0 } else { $null }; signal_dbm = if ($mine) { $mine.Rssi } else { $null }
            }
        }
        if ($all.Count) { break }                                # the first adapter that hears anything
    }

    if ($denied -and -not $all.Count) {
        Write-Host "Windows refused the scan: turn on Settings > Privacy & security > Location > 'Let desktop apps access your location', then run this again." -ForegroundColor Yellow
        return $null
    }
    if (-not $adapter) { Write-Host "This computer has no Wi-Fi adapter." -ForegroundColor Yellow; return $null }
    return @{ all = $all; conn = $conn; adapter = $adapter }
}

function Send-Scan($sc, [string]$at) {
    $all = $sc.all; $conn = $sc.conn; $adapter = $sc.adapter
    $os = (Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue).Caption
    $report = [ordered]@{ host = $env:COMPUTERNAME; adapter = $adapter; os = $os; connected = $conn; networks = $all; spot = $at; version = 1 }
    $json = $report | ConvertTo-Json -Depth 5 -Compress
    try {
        $res = Invoke-RestMethod -UseBasicParsing -Method Post -Uri "$Box/api/airspace/report" -ContentType "application/json; charset=utf-8" `
            -Body ([System.Text.Encoding]::UTF8.GetBytes($json)) -TimeoutSec 30
    } catch {
        Write-Host "Couldn't reach the lanpulse machine at $Box : $($_.Exception.Message)" -ForegroundColor Yellow
        return $false
    }
    $six = @($all | Where-Object { $_.freq_mhz -gt 5925 }).Count
    Say ("Sent {0} access points heard by {1} ({2}){3}. See them on the Wi-Fi airspace page: {4}/?view=airspace" -f `
        $all.Count, $env:COMPUTERNAME, $adapter, $(if ($six) { ", $six on 6 GHz" } else { "" }), $Box)
    return $true
}

# Your own access points heard here (same network name as the one this laptop is connected to), strongest first
function Show-Own($sc) {
    $own = $sc.conn.ssid
    $mine = @($sc.all | Where-Object { $own -and $_.ssid -eq $own } | Sort-Object { -$_.signal_dbm })
    if (-not $mine.Count) { Write-Host "  None of your own access points heard (not connected to Wi-Fi?)" -ForegroundColor Yellow; return }
    foreach ($n in $mine) {
        $band = if ($n.freq_mhz -lt 3000) { "2.4" } elseif ($n.freq_mhz -lt 5925) { "5" } else { "6" }
        $col = if ($n.signal_dbm -ge -67) { "Green" } elseif ($n.signal_dbm -ge -75) { "Yellow" } else { "Red" }
        Write-Host ("  {0,-4} GHz  {1,4} dBm  {2}  {3}" -f $band, $n.signal_dbm, $n.bssid, $n.ssid) -ForegroundColor $col
    }
}

if ($Show) {
    $sc = Get-Scan
    if (-not $sc) { return }
    $all = $sc.all; $conn = $sc.conn
    $all | ForEach-Object { [pscustomobject]$_ } | Sort-Object { $_.freq_mhz -gt 5925 }, freq_mhz, signal_dbm -Descending |
        Format-Table ssid, bssid, freq_mhz, signal_dbm, width_mhz, phy, security, utilisation_pct, stations -AutoSize | Out-String -Width 200 | Write-Host
    if ($conn) { Write-Host ("Connected: {0} {1} MHz, {2} dBm, {3}, receive {4} Mbps" -f $conn.ssid, $conn.freq_mhz, $conn.signal_dbm, $conn.phy, $conn.rx_mbps) }
    return
}


if ($Walk) {
    Write-Host "Walk mode: go to a spot (where a camera is or will go), type its name and press Enter." -ForegroundColor Cyan
    Write-Host "Use the same names as on the walk-test page (e.g. 'North parking lot'). Just Enter to finish." -ForegroundColor Cyan
    for (;;) {
        $at = (Read-Host "Spot name").Trim()
        if (-not $at) { break }
        Write-Host "  Scanning..."
        $sc = Get-Scan
        if (-not $sc) { return }
        Show-Own $sc
        if (Send-Scan $sc $at) { Write-Host "  Sent to the lanpulse machine as '$at'." -ForegroundColor Cyan }
    }
    Write-Host "Done. See the spots on the walk-test page: $Box/?view=walk"
    return
}
$sc = Get-Scan
if (-not $sc) { return }
if ($Spot) { Show-Own $sc }
[void](Send-Scan $sc $Spot)

}
