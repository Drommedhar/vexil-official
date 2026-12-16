Add-Type -AssemblyName PresentationCore
$ErrorActionPreference='Stop'
$media=Join-Path $PSScriptRoot '../packages/extension/media'
[xml]$svg=Get-Content "$media/vexil.svg" -Raw
function Get-VexilFrame([int]$size,[bool]$pending) {
  $drawing=[Windows.Media.DrawingVisual]::new()
  $context=$drawing.RenderOpen()
  $scale=$size/64
  $context.PushTransform([Windows.Media.ScaleTransform]::new($scale,$scale))
  foreach ($shape in $svg.svg.path) {
    $brush=[Windows.Media.BrushConverter]::new().ConvertFromString($shape.fill)
    $context.DrawGeometry($brush,$null,[Windows.Media.Geometry]::Parse($shape.d))
  }
  if($pending) {
    $border=[Windows.Media.Pen]::new([Windows.Media.BrushConverter]::new().ConvertFromString('#111631'),3)
    $context.DrawEllipse([Windows.Media.Brushes]::Gold,$border,[Windows.Point]::new(52,52),10,10)
  }
  $context.Pop()
  $context.Close()
  $bitmap=[Windows.Media.Imaging.RenderTargetBitmap]::new($size,$size,96,96,[Windows.Media.PixelFormats]::Pbgra32)
  $bitmap.Render($drawing)
  return [Windows.Media.Imaging.FormatConvertedBitmap]::new($bitmap,[Windows.Media.PixelFormats]::Bgra32,$null,0)
}
function Save-VexilPng($size,$name) {
  $encoder=[Windows.Media.Imaging.PngBitmapEncoder]::new()
  $encoder.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create((Get-VexilFrame $size $false)))
  $file=[IO.File]::Create($name)
  try {$encoder.Save($file)} finally {$file.Dispose()}
}
Save-VexilPng 256 "$media/vexil.png"

# Windows ICO entries contain bottom-up BGRA rows and a DWORD-aligned transparency mask.
function Write-VexilBitmap($writer, $size, $pending) {
  $frame=Get-VexilFrame $size $pending
  $stride=$size*4
  $pixels=[byte[]]::new($stride*$size)
  $frame.CopyPixels($pixels,$stride,0)
  $writer.Write([int]40)
  $writer.Write([int]$size)
  $writer.Write([int]($size*2))
  $writer.Write([uint16]1)
  $writer.Write([uint16]32)
  $writer.Write([byte[]]::new(24))
  for ($y=$size-1; $y -ge 0; $y--) {
    $writer.Write($pixels,$y*$stride,$stride)
  }
  $writer.Write([byte[]]::new(4*[Math]::Ceiling($size/32)*$size))
}

function Save-VexilIcon($name, $pending) {
  $sizes=16,20,24,32,40,48,64
  if (!$pending) { $sizes+=128,256 }
  $writer=[IO.BinaryWriter]::new([IO.File]::Create($name))
  try {
    $writer.Write([uint16]0)
    $writer.Write([uint16]1)
    $writer.Write([uint16]$sizes.Count)
    $offset=6+16*$sizes.Count
    foreach ($size in $sizes) {
      $length=40+4*$size*($size+[Math]::Ceiling($size/32))
      $writer.Write([byte]($size%256))
      $writer.Write([byte]($size%256))
      $writer.Write([uint16]0)
      $writer.Write([uint16]1)
      $writer.Write([uint16]32)
      $writer.Write([int]$length)
      $writer.Write([int]$offset)
      $offset+=$length
    }
    foreach ($size in $sizes) {
      Write-VexilBitmap $writer $size $pending
    }
  } finally {
    $writer.Dispose()
  }
}

Save-VexilIcon "$media/vexil.ico" $false
Save-VexilIcon "$media/vexil-pending.ico" $true
