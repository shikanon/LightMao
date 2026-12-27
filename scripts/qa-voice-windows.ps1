# Portable syntax and ABI check. Native input is separately exercised by
# scripts/qa-voice-control.mjs on a Windows desktop.
$ErrorActionPreference = 'Stop'
$source = Get-Content -Raw -Encoding UTF8 -LiteralPath "$PSScriptRoot/../apps/desktop/voice/windows.ps1"
$errors = $tokens = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput($source, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }
$interop = $ast.Find({
    param($node)
    $node -is [System.Management.Automation.Language.StringConstantExpressionAst] -and
        $node.Value.Contains('public static class VoiceWindow')
}, $true)
if (!$interop) { throw 'Missing native interop source' }
Add-Type -TypeDefinition $interop.Value
$inputType = [VoiceWindow].GetNestedType('Input', [Reflection.BindingFlags]::NonPublic)
$size = [Runtime.InteropServices.Marshal]::SizeOf([Activator]::CreateInstance($inputType))
$expected = if ([IntPtr]::Size -eq 8) { 40 } else { 28 }
if ($size -ne $expected) { throw "Unexpected native INPUT size $size" }
$offset = [Runtime.InteropServices.Marshal]::OffsetOf($inputType, 'payload').ToInt32()
if ($offset -ne [IntPtr]::Size) { throw "Unexpected payload offset $offset" }
Write-Output "PowerShell parsed. C# compiled. INPUT size $size, payload offset $offset."

# Measure the worst-case Windows checkout (CRLF) including the executable,
# argument separators and terminating NUL. The controller does not use cmd.exe.
$windows = [Text.Encoding]::Unicode.GetBytes(($source -replace '\r?\n', "`r`n"))
$flags = '-NoLogo -NonInteractive -NoProfile -EncodedCommand '
$commandLength = '"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe" '.Length +
    $flags.Length + [Convert]::ToBase64String($windows).Length + 1
if ($commandLength -ge 32767) { throw "Command line exceeds the Windows limit ($commandLength)" }

# Keep the driver's real stdin/stdout and compilation. Substitute only the GUI
# dispatcher in a second hidden process so this check can run on all hosts.
$action = $ast.Find({
    param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
        $node.Name -eq 'Invoke-VoiceAction'
}, $true)
if (!$action) { throw 'Missing GUI dispatcher' }
$fixture = $source.Replace($action.Extent.Text, 'function Invoke-VoiceAction { return @{ok=$true; app="Fixture"; labels=@($q.text)} }')
$child = [Diagnostics.Process]::new()
$start = $child.StartInfo
$start.FileName = [Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
$start.Arguments = $flags + [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($fixture))
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
$start.RedirectStandardInput = $start.RedirectStandardOutput = $true
$start.StandardOutputEncoding = [Text.UTF8Encoding]::new($false)
$literal = [string][char]0x8bed + [char]0x97f3 + [char]::ConvertFromUtf32(0x1f63a) + ' $env:USERPROFILE "quote"'
$inputBytes = [Text.Encoding]::UTF8.GetBytes((@{text=$literal} | ConvertTo-Json -Compress))
try {
    if (!$child.Start()) { throw 'Cannot start voice adapter' }
    $child.StandardInput.BaseStream.Write($inputBytes, 0, $inputBytes.Length)
    $child.StandardInput.Close()
    if (!$child.WaitForExit(15000)) {
        $child.Kill()
        throw 'Timed out waiting for redirected input'
    }
    $reply = $child.StandardOutput.ReadToEnd() | ConvertFrom-Json
    if ($child.ExitCode -or !$reply.ok -or $reply.labels[0] -cne $literal) {
        throw 'UTF-8 round-trip failed'
    }
} finally {
    $child.Dispose()
}
Write-Output "Windows command length $commandLength. UTF-8 JSON pipes verified."
