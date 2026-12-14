$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$request = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine())) | ConvertFrom-Json
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class RelayWindow {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr OpenInputDesktop(uint f,bool inherit,uint access);
  [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr desktop);
}
'@
function Assert-WindowTarget {
  $desk = [RelayWindow]::OpenInputDesktop(0,$false,1)
  if ($desk -eq [IntPtr]::Zero) { throw 'locked' }
  [void][RelayWindow]::CloseDesktop($desk)
  if ($handle -eq [IntPtr]::Zero -or [RelayWindow]::GetForegroundWindow() -ne $handle -or $root.Current.Name -cne $request.title) { throw 'changed' }
}
$handle = [RelayWindow]::GetForegroundWindow()
$root = [Windows.Automation.AutomationElement]::FromHandle($handle)
Assert-WindowTarget
$identity = "$handle/$($root.Current.ProcessId)"
if ($request.identity -and $identity -cne $request.identity) { throw 'changed' }
if ($request.action -eq 'screenshot') {
  $rect = $root.Current.BoundingRectangle
  if ($rect.Width -gt 4096 -or $rect.Height -gt 4096) { throw 'size' }
  $bitmap = [Drawing.Bitmap]::new([int]$rect.Width,[int]$rect.Height)
  $graphics = [Drawing.Graphics]::FromImage($bitmap)
  $dc = $graphics.GetHdc()
  try {
    Assert-WindowTarget
    if (![RelayWindow]::PrintWindow($handle,$dc,2)) { throw 'capture' }
  } finally { $graphics.ReleaseHdc($dc); $graphics.Dispose() }
  Assert-WindowTarget
  $stream = [IO.MemoryStream]::new()
  $bitmap.Save($stream,[Drawing.Imaging.ImageFormat]::Jpeg)
  if ($stream.Length -gt 1800000) { throw 'size' }
  @{identity=$identity; jpeg=[Convert]::ToBase64String($stream.ToArray())} | ConvertTo-Json -Compress
  exit
}
$walker = [Windows.Automation.TreeWalker]::ControlViewWalker
$queue = [Collections.Queue]::new()
$queue.Enqueue($root)
$rows = @()
$visited = 0
while ($queue.Count -and $visited -lt 180) {
  $parent = $queue.Dequeue()
  $child = $walker.GetFirstChild($parent)
  while ($child -and $visited -lt 180) {
    $visited++
    $info = $child.Current
    if (!$info.IsPassword -and !$info.IsOffscreen -and $info.IsEnabled) {
      $queue.Enqueue($child)
      $key = $child.GetRuntimeId() -join '.'
      $label = "$($info.ControlType.ProgrammaticName) $($info.Name)"
      if ($label.Length -le 120) {
        if ($request.action -eq 'snapshot') { $rows += @{key=$key;label=$label} }
        elseif ($request.key -ceq $key -and $request.label -ceq $label) {
          Assert-WindowTarget
          if ($request.action -eq 'click') {
            $child.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
          } elseif ($request.action -eq 'fill' -and $info.ControlType -eq [Windows.Automation.ControlType]::Edit) {
            $child.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).SetValue($request.value)
          } else { throw 'unsupported' }
          @{identity=$identity;ok=$true} | ConvertTo-Json -Compress
          exit
        }
      }
    }
    $child = $walker.GetNextSibling($child)
  }
}
Assert-WindowTarget
if ($request.action -ne 'snapshot') { throw 'missing' }
@{identity=$identity;rows=$rows} | ConvertTo-Json -Compress -Depth 4
