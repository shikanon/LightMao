# Fixed program invoked by Windows PowerShell. The only user data is UTF-8 JSON on stdin.
$ErrorActionPreference = 'Stop'
# Electron starts powershell.exe without a console. Work on the redirected
# byte streams without changing .NET Framework's console code pages.
$utf8 = [System.Text.UTF8Encoding]::new($false)
$reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8)
$q = $reader.ReadToEnd() | ConvertFrom-Json

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class VoiceWindow {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr handle, out uint pid);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] events, int size);
    public static uint Owner(IntPtr handle) {
        uint id;
        GetWindowThreadProcessId(handle, out id);
        return id;
    }
    // The union has to be the size of MOUSEINPUT on both 32 and 64 bit Windows.
    [StructLayout(LayoutKind.Sequential)] struct Mouse {
        public int x, y;
        public uint data, flags, time;
        public UIntPtr extra;
    }
    [StructLayout(LayoutKind.Sequential)] struct Keyboard {
        public ushort code, scan;
        public uint flags, time;
        public UIntPtr extra;
    }
    [StructLayout(LayoutKind.Explicit)] struct Payload {
        [FieldOffset(0)] public Mouse mouse;
        [FieldOffset(0)] public Keyboard key;
    }
    [StructLayout(LayoutKind.Sequential)] struct Input {
        public uint type;
        public Payload payload;
    }
    static Input Key(ushort vk, ushort scan, uint flags) {
        Input value = new Input();
        value.type = 1;
        value.payload.key.code = vk;
        value.payload.key.scan = scan;
        value.payload.key.flags = flags;
        return value;
    }
    public static string Send(IntPtr target, ushort vk, bool ctrl, string text) {
        foreach (int k in new int[] {16, 17, 18, 91, 92})
            if (GetAsyncKeyState(k) < 0) return "busy";
        List<Input> events = new List<Input>();
        if (vk == 0) {
            foreach (char c in text) {
                events.Add(Key(0, c, 4));
                events.Add(Key(0, c, 6));
            }
        } else {
            if (ctrl) events.Add(Key(17, 0, 0));
            uint flags = vk >= 33 && vk <= 40 ? 1u : 0u;
            events.Add(Key(vk, 0, flags));
            events.Add(Key(vk, 0, flags | 2u));
            if (ctrl) events.Add(Key(17, 0, 2));
        }
        if (target != GetForegroundWindow()) return "moved";
        uint sent = SendInput((uint)events.Count, events.ToArray(), Marshal.SizeOf(typeof(Input)));
        return sent == events.Count ? "" : "denied";
    }
}
'@

function Find-VoiceBrowser($name) {
    $paths = @{
        chrome = 'Google\Chrome\Application\chrome.exe'
        edge = 'Microsoft\Edge\Application\msedge.exe'
        firefox = 'Mozilla Firefox\firefox.exe'
    }
    $relative = $paths[$name]
    $exe = [IO.Path]::GetFileName($relative)
    foreach ($base in 'HKCU:\Software','HKLM:\Software','HKLM:\Software\WOW6432Node') {
        $key = Get-Item -LiteralPath "$base\Microsoft\Windows\CurrentVersion\App Paths\$exe" -ErrorAction SilentlyContinue
        if (!$key) { continue }
        $path = ([string]$key.GetValue('')).Trim('"')
        if ($path -match '^[A-Za-z]:\\' -and [IO.Path]::GetFileName($path) -eq $exe -and
            (Test-Path -LiteralPath $path -PathType Leaf)) { return $path }
    }
    foreach ($base in $env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA) {
        if ($base -and (Test-Path -LiteralPath "$base\$relative" -PathType Leaf)) { return "$base\$relative" }
    }
    throw 'missing'
}

function Open-VoiceApplication($name) {
    # Only known application paths can be started. No voice data in command lines.
    if ($name -eq 'browser') {
        $choice = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice' -ErrorAction SilentlyContinue
        $name = switch -Regex ($choice.ProgId) {
            '^Chrome'  { 'chrome' }
            '^Firefox' { 'firefox' }
            '^MSEdge'  { 'edge' }
            default    { throw 'missing' }
        }
    }
    $known = @{
        calculator = @("$env:SystemRoot\System32\calc.exe", 'CalculatorApp', 'Calculator', 'calc')
        editor = @("$env:SystemRoot\System32\notepad.exe", 'notepad')
        files = @("$env:SystemRoot\explorer.exe", 'explorer')
        settings = @('ms-settings:', 'SystemSettings')
        chrome = @($null, 'chrome')
        edge = @($null, 'msedge')
        firefox = @($null, 'firefox')
    }
    $app = $known[$name]
    if (-not $app) { throw 'missing' }
    $path = $app[0]
    if (!$path) { $path = Find-VoiceBrowser $name }
    if ($name -ne 'settings' -and !(Test-Path -LiteralPath $path)) { throw 'missing' }
    Start-Process -FilePath $path
    for ($i = 0; $i -lt 42; $i++) {
        $front = [VoiceWindow]::GetForegroundWindow()
        $ownerId = [VoiceWindow]::Owner($front)
        $actual = (Get-Process -Id $ownerId -ErrorAction SilentlyContinue).ProcessName
        if ($actual -and $app -contains $actual) {
            return @{ok=$true; app=$actual}
        }
        Start-Sleep -Milliseconds 100
    }
    throw 'launch'
}

function Invoke-VoiceAction {
    if ($q.action -eq 'open') { return Open-VoiceApplication $q.name }
    $front = [VoiceWindow]::GetForegroundWindow()
    $ownerId = [VoiceWindow]::Owner($front)
    if (!$ownerId -or $ownerId -eq $q.excludePid -or ($q.expectedPid -and $ownerId -ne $q.expectedPid)) {
        throw 'target'
    }
    $processName = (Get-Process -Id $ownerId).ProcessName
    $ok = @{ok=$true; app=$processName}
    if ($q.action -eq 'current') { return $ok }
    if ($q.action -eq 'key') {
        $keys = @{
            selectAll=65; copy=67; paste=86; undo=90; save=83; find=70; newTab=84; address=76; reload=82
            'return'=13; space=32; tab=9; escape=27; backspace=8; pageUp=33; pageDown=34; left=37; up=38; right=39; down=40
        }
        $vk = $keys[$q.key]
        if (!$vk) { throw 'unsupported' }
        $problem = [VoiceWindow]::Send($front, $vk, ($vk -ge 65), '')
        if ($problem) { throw $problem }
        return $ok
    }

    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($front)
    if (!$root) { throw 'unsupported' }
    if ($q.action -eq 'type') {
        $field = [System.Windows.Automation.AutomationElement]::FocusedElement
        $info = $field.Current
        if ($info.IsPassword -or !$info.IsEnabled -or !$info.HasKeyboardFocus -or
            $info.ControlType.ProgrammaticName -notin @('ControlType.Edit','ControlType.Document','ControlType.ComboBox')) {
            throw 'field'
        }
        # Embedded editors can run in a different process. Bind the focus to
        # this window's UIA tree, then recheck it immediately before input.
        $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
        $cursor = $field
        $inside = $false
        for ($depth = 0; $cursor -and $depth -lt 96; $depth++) {
            if ([System.Windows.Automation.Automation]::Compare($cursor, $root)) {
                $inside = $true
                break
            }
            $cursor = $walker.GetParent($cursor)
        }
        if (!$inside) { throw 'moved' }
        $value = $null
        if ($field.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$value) -and
            $value.Current.IsReadOnly) { throw 'field' }
        $now = [System.Windows.Automation.AutomationElement]::FocusedElement
        if (!$now -or !$field.Current.HasKeyboardFocus -or
            ![System.Windows.Automation.Automation]::Compare($field, $now)) { throw 'moved' }
        $problem = [VoiceWindow]::Send($front, 0, $false, $q.text)
        if ($problem) { throw $problem }
        return $ok
    }

    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    $pending = [System.Collections.Queue]::new()
    $pending.Enqueue($root)
    $labels = @()
    $found = @()
    $visited = 0
    $patterns = @([System.Windows.Automation.InvokePattern]::Pattern,
        [System.Windows.Automation.TogglePattern]::Pattern,
        [System.Windows.Automation.SelectionItemPattern]::Pattern)
    while ($pending.Count -and $visited -lt 500) {
        $visited++
        $item = $pending.Dequeue()
        $info = $item.Current
        if ($info.IsOffscreen -or $info.IsPassword) { continue }
        $label = ([string]$info.Name).Trim()
        if ($q.action -eq 'read' -and $label -and $labels -notcontains $label) {
            $labels += $label.Substring(0, [Math]::Min(48, $label.Length))
            if ($labels.Count -ge 12) { break }
        }
        if ($q.action -eq 'click' -and $info.IsEnabled -and $label -eq $q.name) {
            foreach ($pattern in $patterns) {
                $candidate = $null
                if ($item.TryGetCurrentPattern($pattern, [ref]$candidate)) {
                    $found += $candidate
                    if ($found.Count -gt 1) { throw 'ambiguous' }
                    break
                }
            }
        }
        $child = $walker.GetFirstChild($item)
        while ($child -and $pending.Count -le 500) {
            $pending.Enqueue($child)
            $child = $walker.GetNextSibling($child)
        }
    }
    if ($front -ne [VoiceWindow]::GetForegroundWindow()) { throw 'moved' }
    if ($q.action -eq 'read') { $ok.labels = $labels; return $ok }
    if ($pending.Count) { throw 'partial' }
    if (!$found.Count) { throw 'absent' }
    if ($found[0] -is [System.Windows.Automation.InvokePattern]) { $found[0].Invoke() }
    elseif ($found[0] -is [System.Windows.Automation.TogglePattern]) { $found[0].Toggle() }
    else { $found[0].Select() }
    return $ok
}

try {
    $reply = Invoke-VoiceAction
} catch {
    $code = $_.Exception.Message
    if ($code -notin @('target','unsupported','moved','partial','absent','ambiguous','field','launch','missing','busy')) {
        $code = 'denied'
    }
    $reply = @{error=$code}
}
$bytes = $utf8.GetBytes(($reply | ConvertTo-Json -Compress))
$stream = [Console]::OpenStandardOutput()
$stream.Write($bytes, 0, $bytes.Length)
$stream.Flush()
