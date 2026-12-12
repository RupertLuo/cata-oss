import AppKit
import Foundation

// Rasterize the existing repository-owned vector brand asset for the iOS catalog.
// Run from apps/ios; no generated illustration or new logo is introduced.
let sourceURL = URL(fileURLWithPath: "../desktop/src/assets/brand/catalyst-mark.svg")
guard let source = NSImage(contentsOf: sourceURL) else { fatalError("Cannot read desktop brand SVG") }
let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 1024, pixelsHigh: 1024,
    bitsPerSample: 8, samplesPerPixel: 3, hasAlpha: false, isPlanar: false,
    colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
NSColor.white.setFill()
NSBezierPath(rect: NSRect(x: 0, y: 0, width: 1024, height: 1024)).fill()
source.draw(in: NSRect(x: 0, y: 0, width: 1024, height: 1024))
NSGraphicsContext.restoreGraphicsState()
try bitmap.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: "AppleEntry/Assets.xcassets/AppIcon.appiconset/AppIcon.png"))
