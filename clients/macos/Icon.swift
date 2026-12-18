import AppKit

let directory = URL(fileURLWithPath: CommandLine.arguments[1])
for size in [16, 32, 128, 256, 512] {
  for scale in [1, 2] {
    let pixels = size * scale
    let rep = NSBitmapImageRep(
      bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels,
      bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
      colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    let context = NSGraphicsContext(bitmapImageRep: rep)!
    NSGraphicsContext.current = context
    context.cgContext.scaleBy(x: CGFloat(pixels) / 1024, y: CGFloat(pixels) / 1024)
    let square = NSBezierPath(
      roundedRect: NSRect(x: 96, y: 96, width: 832, height: 832), xRadius: 186, yRadius: 186)
    NSGradient(
      starting: NSColor(srgbRed: 0.0, green: 0.255, blue: 0.761, alpha: 1),
      ending: NSColor(srgbRed: 0.169, green: 0.447, blue: 1.0, alpha: 1))!.draw(
        in: square, angle: 70)
    for layer in 0...2 {
      let y = CGFloat(357 + layer * 149)
      let path = NSBezierPath()
      path.move(to: NSPoint(x: 258, y: y))
      path.line(to: NSPoint(x: 512, y: y - 123))
      path.line(to: NSPoint(x: 766, y: y))
      if layer == 2 {
        path.line(to: NSPoint(x: 512, y: y + 123))
        path.close()
      }
      path.lineWidth = 53
      path.lineJoinStyle = .round
      path.lineCapStyle = .round
      NSColor.white.withAlphaComponent(0.68 + Double(layer) * 0.16).setStroke()
      path.stroke()
    }
    NSGraphicsContext.current = nil
    let name = "icon_\(size)x\(size)" + (scale == 2 ? "@2x" : "") + ".png"
    try rep.representation(using: .png, properties: [:])!.write(
      to: directory.appendingPathComponent(name))
  }
}
