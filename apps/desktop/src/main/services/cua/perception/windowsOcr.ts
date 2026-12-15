// Windows PowerShell 5.1 has the WinRT projection. Only the fixed program
// goes on the command line. Frames travel over the private binary pipe.
export const WINDOWS_OCR = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
Add-Type -AssemblyName System.Web.Extensions
$json = [Web.Script.Serialization.JavaScriptSerializer]::new()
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

# Use GDI+ for JPEG output, independent of the installed OCR languages.
function Prepare-Jpeg($source, $plan) {
  $c = $plan.crop
  if ($source.Width -ne $c.origW -or $source.Height -ne $c.origH) { throw 'size' }
  $src = [Drawing.Rectangle]::new($c.clipX, $c.clipY, $c.clipW, $c.clipH)
  $codec = [Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
  $params = [Drawing.Imaging.EncoderParameters]::new(1)
  try {
    $params.Param[0] = [Drawing.Imaging.EncoderParameter]::new([Drawing.Imaging.Encoder]::Quality, [long]82)
    foreach ($size in $plan.sizes) {
      $output = $graphics = $dest = $null
      try {
        $dest = [Drawing.Bitmap]::new($size.width, $size.height)
        $graphics = [Drawing.Graphics]::FromImage($dest)
        $graphics.Clear([Drawing.Color]::White)
        $rect = [Drawing.Rectangle]::new($size.x, $size.y, $size.drawW, $size.drawH)
        $graphics.DrawImage($source, $rect, $src, [Drawing.GraphicsUnit]::Pixel)
        $output = [IO.MemoryStream]::new()
        $dest.Save($output, $codec, $params)
        if ($output.Length -lt 512000) { return [Convert]::ToBase64String($output.ToArray()) }
      } finally {
        if ($output) { $output.Dispose() }
        if ($graphics) { $graphics.Dispose() }
        if ($dest) { $dest.Dispose() }
      }
    }
    throw 'size'
  } finally { $params.Dispose() }
}
$reader = [IO.BinaryReader]::new([Console]::OpenStandardInput())
while ($true) {
  $header = ''
  try {
    while (($b = $reader.ReadByte()) -ne 10) { $header += [char]$b }
  } catch { break }
  $req = ConvertFrom-Json -InputObject $header
  if ($req.op -eq 'probe') {
    if ($engine) { [Console]::WriteLine('{"ok":true}') }
    else { [Console]::WriteLine('{"ok":false,"reason":"unavailable"}') }
    continue
  }
  $bytes = $reader.ReadBytes($req.byteCount)
  if ($bytes.Length -ne $req.byteCount) { break }
  $clock = [Diagnostics.Stopwatch]::StartNew()
  $stream = $bitmap = $raw = $source = $null
  $failure = 'invalid_image'
  try {
    if ($req.op -eq 'ocr' -and !$engine) {
      [Console]::WriteLine('{"ok":false,"reason":"unavailable"}')
      continue
    }
    if ($req.op -eq 'jpeg') {
      if (!$drawingReady) { Add-Type -AssemblyName System.Drawing; $drawingReady = $true }
      # GDI+ does not read WebP. Use the installed WinRT codec for it.
      if (!$req.width -and !($bytes.Length -ge 12 -and [Text.Encoding]::ASCII.GetString($bytes, 8, 4) -eq 'WEBP')) {
        $stream = [IO.MemoryStream]::new($bytes)
        $source = [Drawing.Bitmap]::new($stream)
      }
    }
    $format = [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8
    $alpha = [Windows.Graphics.Imaging.BitmapAlphaMode]::Ignore
    # Preserve straight RGBA until Graphics.DrawImage blends it onto white.
    if ($req.op -eq 'jpeg') { $alpha = [Windows.Graphics.Imaging.BitmapAlphaMode]::Straight }
    if ($req.width) {
      $raw = [Windows.Graphics.Imaging.SoftwareBitmap]::new(
        [Windows.Graphics.Imaging.BitmapPixelFormat]::Rgba8, $req.width, $req.height, $alpha)
      $raw.CopyFromBuffer([System.Runtime.InteropServices.WindowsRuntime.WindowsRuntimeBufferExtensions]::AsBuffer($bytes))
      $bitmap = [Windows.Graphics.Imaging.SoftwareBitmap]::Convert($raw, $format, $alpha)
    } elseif (!$source) {
      $stream = [IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream([IO.MemoryStream]::new($bytes))
      $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
      if ([long]$decoder.PixelWidth * $decoder.PixelHeight -gt 25000000) { throw 'size' }
      $bitmap = Await ($decoder.GetSoftwareBitmapAsync($format, $alpha)) ([Windows.Graphics.Imaging.SoftwareBitmap])
    }
    if ($req.op -eq 'jpeg' -and $bitmap) {
      $w = $bitmap.PixelWidth
      $h = $bitmap.PixelHeight
      if (!$req.width) { $bytes = [byte[]]::new($w * $h * 4) }
      $bitmap.CopyToBuffer([System.Runtime.InteropServices.WindowsRuntime.WindowsRuntimeBufferExtensions]::AsBuffer($bytes))
      $source = [Drawing.Bitmap]::new($w, $h)
      $rect = [Drawing.Rectangle]::new(0, 0, $w, $h)
      $bits = $source.LockBits($rect, [Drawing.Imaging.ImageLockMode]::WriteOnly, [Drawing.Imaging.PixelFormat]::Format32bppArgb)
      try { [Runtime.InteropServices.Marshal]::Copy($bytes, 0, $bits.Scan0, $bytes.Length) }
      finally { $source.UnlockBits($bits) }
    }
    if ($source) {
      $jpeg = Prepare-Jpeg $source $req
      [Console]::WriteLine($json.Serialize(@{ok=$true; jpeg=$jpeg}))
      continue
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
    [Console]::WriteLine($json.Serialize($reply))
  } catch {
    [Console]::WriteLine($json.Serialize(@{ok=$false; reason=$failure}))
  } finally {
    if ($source) { $source.Dispose() }
    if ($bitmap) { $bitmap.Dispose() }
    if ($raw) { $raw.Dispose() }
    if ($stream) { $stream.Dispose() }
    $bytes = $result = $reply = $boxes = $decoder = $jpeg = $line = $word = $stream = $null
  }
}
`;
