import AppKit

// MARK: - Backdrop probe
//
// The sheet decides how much tint it needs by looking at what is actually behind it, not by
// guessing from the system appearance. One capture of the pixels below our own window, averaged.

struct Backdrop {
    /// Mean colour under the surface, 0…255 per channel.
    let r: CGFloat, g: CGFloat, b: CGFloat
    /// Relative luminance, 0…1.
    let lum: CGFloat

    /// The threshold the reference layer uses to flip a surface to light-wall treatment.
    var isLight: Bool { lum > 0.56 }

    static let unknownDark = Backdrop(r: 18, g: 18, b: 24, lum: 0.07)
}

enum BackdropProbe {

    /// Average colour of everything on screen *below* `window`, inside `rect`.
    /// `rect` is in AppKit screen coordinates (origin bottom-left of the primary display).
    ///
    /// Requires the Screen Recording permission. When it is not granted this returns nil and
    /// the caller should fall back to blur-only (`tintAlpha = 0`) — which still looks correct
    /// on the great majority of walls, it just stops adapting.
    ///
    /// On macOS 14+ `CGWindowListCreateImage` is deprecated; swap in ScreenCaptureKit
    /// (`SCScreenshotManager.captureImage(contentFilter:configuration:)` with an
    /// `SCContentFilter` excluding our own window) and feed the result to `mean(of:)`.
    static func sample(rect: NSRect, below window: NSWindow) -> Backdrop? {
        guard let image = capture(rect: rect, below: window) else { return nil }
        return mean(of: image)
    }

    /// Raw pixels below `window` inside `rect` (AppKit screen coords). Nil without Screen Recording.
    static func capture(rect: NSRect, below window: NSWindow) -> CGImage? {
        CGWindowListCreateImage(
            flipToDisplayCoordinates(rect),
            .optionOnScreenBelowWindow,
            CGWindowID(window.windowNumber),
            [.boundsIgnoreFraming, .nominalResolution])
    }

    /// Downsample to a small grid and average. A 1×1 draw is not reliably an area average, so
    /// we take 16×16 and mean it ourselves — cheap, predictable, no Core Image colour-space
    /// surprises. (`CIAreaAverage` is the alternative if you already have a CIContext.)
    static func mean(of image: CGImage, grid: Int = 16) -> Backdrop? {
        let count = grid * grid * 4
        var px = [UInt8](repeating: 0, count: count)
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
              let ctx = CGContext(data: &px, width: grid, height: grid,
                                  bitsPerComponent: 8, bytesPerRow: grid * 4,
                                  space: space,
                                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        else { return nil }

        ctx.interpolationQuality = .high
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: grid, height: grid))

        var sr = 0.0, sg = 0.0, sb = 0.0
        for i in stride(from: 0, to: count, by: 4) {
            sr += Double(px[i]); sg += Double(px[i + 1]); sb += Double(px[i + 2])
        }
        let n = Double(grid * grid)
        let r = CGFloat(sr / n), g = CGFloat(sg / n), b = CGFloat(sb / n)
        return Backdrop(r: r, g: g, b: b,
                        lum: (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255)
    }

    /// AppKit screen rect → CoreGraphics display rect (origin top-left of the primary display).
    private static func flipToDisplayCoordinates(_ rect: NSRect) -> CGRect {
        let primaryHeight = NSScreen.screens.first?.frame.height ?? rect.maxY
        return CGRect(x: rect.minX,
                      y: primaryHeight - rect.maxY,
                      width: rect.width,
                      height: rect.height)
    }
}

// MARK: - Contrast solver

enum ContrastSolver {

    /// How much tint this surface needs, and nothing more.
    ///
    /// Starts at zero: the sheet is colourless and only blurs. Blur alone destroys the local
    /// detail of a busy wall, and against the blurred mean the ink usually already clears AA —
    /// so most of the time this returns 0. Tint is the last resort, added 6.5% at a time only
    /// until the ink genuinely passes 4.5:1 against the real composite.
    static func tintAlpha(over wall: Backdrop, isLight: Bool, solid: Bool = false) -> CGFloat {
        if solid { return 0.99 }

        let body: [CGFloat] = isLight ? [255, 255, 255] : [16, 16, 21]
        let ink:  [CGFloat] = isLight ? [23, 25, 34]    : [245, 244, 249]
        let wallC: [CGFloat] = [wall.r, wall.g, wall.b]

        var a: CGFloat = 0
        for _ in 0 ..< 14 {
            let composite = zip(wallC, body).map { $0 + ($1 - $0) * a }
            if ratio(luminance(ink), luminance(composite)) >= 4.5 || a >= 0.985 { break }
            a = min(0.985, a + 0.065)
        }
        return a
    }

    private static func luminance(_ c: [CGFloat]) -> CGFloat {
        (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255
    }

    private static func ratio(_ a: CGFloat, _ b: CGFloat) -> CGFloat {
        (max(a, b) + 0.05) / (min(a, b) + 0.05)
    }
}
