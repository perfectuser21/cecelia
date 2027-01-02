import AppKit

let folder = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)

func drawIcon(size: Int) -> Data {
    let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size,
        bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
        colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    let context = NSGraphicsContext(bitmapImageRep: bitmap)!.cgContext
    let scale = CGFloat(size) / 1024
    context.scaleBy(x: scale, y: scale)
    context.translateBy(x: 512, y: 512)
    let space = CGColorSpace(name: CGColorSpace.sRGB)!
    func color(_ rgb: Int, _ alpha: CGFloat = 1) -> CGColor {
        NSColor(srgbRed: CGFloat(rgb >> 16) / 255, green: CGFloat(rgb >> 8 & 255) / 255,
                blue: CGFloat(rgb & 255) / 255, alpha: alpha).cgColor
    }
    func gradient(_ colors: [CGColor]) -> CGGradient {
        CGGradient(colorsSpace: space, colors: colors as CFArray, locations: nil)!
    }
    func oval(_ x: CGFloat, _ y: CGFloat, _ rx: CGFloat, _ ry: CGFloat) -> CGRect {
        CGRect(x: x - rx, y: y - ry, width: rx * 2, height: ry * 2)
    }
    let tile = CGPath(roundedRect: oval(0, 0, 412, 412), cornerWidth: 190, cornerHeight: 190, transform: nil)
    context.setShadow(offset: CGSize(width: 0, height: -12 * scale), blur: 20 * scale, color: color(0x000000, 0.32))
    context.addPath(tile)
    context.fillPath()
    context.setShadow(offset: .zero, blur: 0, color: nil)
    context.addPath(tile)
    context.clip()
    context.drawLinearGradient(gradient([color(0x303440), color(0x151923), color(0x090C13)]),
        start: CGPoint(x: -180, y: 430), end: CGPoint(x: 150, y: -420), options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
    context.addPath(tile)
    context.setLineWidth(7)
    context.setStrokeColor(color(0xFFFFFF, 0.19))
    context.strokePath()
    context.rotate(by: .pi / 6)
    let orbit = gradient([color(0x8278FF), color(0x76BBFF), color(0x86FFE2)])
    func ring(_ rx: CGFloat, _ ry: CGFloat, width: CGFloat) {
        context.saveGState()
        context.addEllipse(in: oval(0, 0, rx, ry))
        context.setLineWidth(width)
        context.replacePathWithStrokedPath()
        context.clip()
        context.drawLinearGradient(orbit, start: CGPoint(x: -rx, y: 0), end: CGPoint(x: rx, y: 0), options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
        context.restoreGState()
    }
    let small = size <= 32
    ring(230, 230, width: small ? 50 : 32)
    ring(357, 112, width: small ? 36 : 20)
    for (x, r, tint) in [(CGFloat(0), CGFloat(56), 0xF1FAFF), (357, 39, 0x86FFE2)] {
        let center = CGPoint(x: x, y: 0)
        context.drawRadialGradient(gradient([color(tint, 0.45), color(tint, 0)]),
            startCenter: center, startRadius: 0, endCenter: center, endRadius: r * 3, options: [])
        context.setFillColor(color(tint))
        context.fillEllipse(in: oval(x, 0, r, r))
    }
    return bitmap.representation(using: .png, properties: [:])!
}

for points in [16, 32, 128, 256, 512] {
    for density in [1, 2] {
        let suffix = density == 1 ? "" : "@2x"
        let name = "icon_\(points)x\(points)\(suffix).png"
        try drawIcon(size: points * density).write(to: folder.appendingPathComponent(name))
    }
}
