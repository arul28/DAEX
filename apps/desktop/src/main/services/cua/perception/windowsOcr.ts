// Windows PowerShell 5.1 has the WinRT projection. Only the fixed program
// goes on the command line. Frames travel over the private binary pipe.
export const WINDOWS_OCR = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Foundation, ContentType=WindowsRuntime]
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -eq ('IAsyncOperation' + [char]96 + '1')
})[0]
function Await($operation, $type) {
  $task = $asTask.MakeGenericMethod($type).Invoke($null, @($operation))
  return $task.GetAwaiter().GetResult()
}
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if (!$engine) { exit 0 }
$reader = [IO.BinaryReader]::new([Console]::OpenStandardInput())
while ($true) {
  $header = ''
  try {
    while (($b = $reader.ReadByte()) -ne 10) { $header += [char]$b }
  } catch { break }
  $req = ConvertFrom-Json -InputObject $header
  if ($req.op -eq 'probe') { [Console]::WriteLine('{"ok":true}'); continue }
  $bytes = $reader.ReadBytes($req.byteCount)
  if ($bytes.Length -ne $req.byteCount) { break }
  $clock = [Diagnostics.Stopwatch]::StartNew()
  $stream = $bitmap = $raw = $null
  $failure = 'invalid_image'
  try {
    $format = [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8
    $alpha = [Windows.Graphics.Imaging.BitmapAlphaMode]::Ignore
    if ($req.width) {
      $raw = [Windows.Graphics.Imaging.SoftwareBitmap]::new(
        [Windows.Graphics.Imaging.BitmapPixelFormat]::Rgba8, $req.width, $req.height, $alpha)
      $raw.CopyFromBuffer([System.Runtime.InteropServices.WindowsRuntime.WindowsRuntimeBufferExtensions]::AsBuffer($bytes))
      $bitmap = [Windows.Graphics.Imaging.SoftwareBitmap]::Convert($raw, $format, $alpha)
    } else {
      $stream = [IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream([IO.MemoryStream]::new($bytes))
      $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
      if ([long]$decoder.PixelWidth * $decoder.PixelHeight -gt 25000000) { throw 'size' }
      $bitmap = Await ($decoder.GetSoftwareBitmapAsync($format, $alpha)) ([Windows.Graphics.Imaging.SoftwareBitmap])
    }
    $w = $bitmap.PixelWidth
    $h = $bitmap.PixelHeight
    if ([Math]::Max($w, $h) -gt [Windows.Media.Ocr.OcrEngine]::MaxImageDimension) { throw 'size' }
    $failure = 'ocr_failed'
    $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
    $boxes = @(foreach ($line in $result.Lines) {
      foreach ($word in $line.Words) {
        $r = $word.BoundingRect
        @{text=$word.Text; cx=($r.X + $r.Width/2); cy=($r.Y + $r.Height/2); w=$r.Width; h=$r.Height; confidence=$null}
      }
    })
    $reply = @{ok=$true; imgW=$w; imgH=$h; boxes=$boxes; ocrMs=$clock.Elapsed.TotalMilliseconds}
    [Console]::WriteLine((ConvertTo-Json -InputObject $reply -Compress -Depth 5))
  } catch {
    [Console]::WriteLine((ConvertTo-Json -InputObject @{ok=$false; reason=$failure} -Compress))
  } finally {
    if ($bitmap) { $bitmap.Dispose() }
    if ($raw) { $raw.Dispose() }
    if ($stream) { $stream.Dispose() }
    $bytes = $result = $reply = $boxes = $decoder = $null
  }
}
`;
