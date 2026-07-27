import AppKit
import CoreImage
import CoreImage.CIFilterBuiltins

/// Exact-parity alternative to `SheetView`.
///
/// `NSVisualEffectView` gives you the system blur for free, but you cannot set its radius or
/// saturation — so `blur(30px) saturate(.86)` becomes "whichever material looks closest".
/// This version instead captures the backdrop (which the probe is already doing), runs the
/// real filters over it, and draws the result. Use it when the blur has to match the design
/// exactly; use `SheetView` when you want the cheaper, always-live system blur.
///
/// Cost: one capture per refresh. Fine at 2–4 Hz for a mostly-static desktop — refresh on
/// window move, space change, and a slow timer, not per frame.
class CapturedSheetView: NSView {

    private let image = CALayer()
    private let tint = CALayer()
    private let maskLayer = CALayer()
    private let ci = CIContext(options: [.useSoftwareRenderer: false])

    var blurRadius: CGFloat = 30
    var saturation: CGFloat = 0.86

    var tintAlpha: CGFloat = 0 { didSet { applyTint() } }
    var tintIsLight: Bool = false { didSet { applyTint() } }

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.masksToBounds = false
        image.contentsGravity = .resizeAspectFill
        image.actions = ["contents": NSNull()]
        tint.actions = ["opacity": NSNull(), "backgroundColor": NSNull()]
        maskLayer.contentsGravity = .resize
        layer?.addSublayer(image)
        layer?.addSublayer(tint)
        layer?.mask = maskLayer
        applyTint()
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) unavailable") }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func layout() {
        super.layout()
        let scale = window?.backingScaleFactor ?? 2
        image.frame = bounds
        tint.frame = bounds
        maskLayer.frame = bounds
        maskLayer.contentsScale = scale
        guard bounds.width > 0, bounds.height > 0 else { return }
        maskLayer.contents = featherMask(size: bounds.size, scale: scale)
    }

    func featherMask(size: CGSize, scale: CGFloat) -> CGImage? { nil }

    /// Feed this the raw backdrop capture. Capture a rect padded by `blurRadius * 3` on every
    /// side, or the gaussian will pull transparency in from outside and darken the edges.
    func update(backdrop: CGImage, padding: CGFloat) {
        var input = CIImage(cgImage: backdrop).clampedToExtent()

        let blur = CIFilter.gaussianBlur()
        blur.inputImage = input
        blur.radius = Float(blurRadius)
        input = blur.outputImage ?? input

        let colour = CIFilter.colorControls()
        colour.inputImage = input
        colour.saturation = Float(saturation)
        input = colour.outputImage ?? input

        let full = CIImage(cgImage: backdrop).extent
        let cropped = input.cropped(to: full.insetBy(dx: padding, dy: padding))
        guard let out = ci.createCGImage(cropped, from: cropped.extent) else { return }
        image.contents = out
        image.contentsScale = CGFloat(out.width) / max(bounds.width, 1)
    }

    private func applyTint() {
        tint.backgroundColor = (tintIsLight
            ? CGColor(red: 1, green: 1, blue: 1, alpha: 1)
            : CGColor(red: 8 / 255, green: 7 / 255, blue: 12 / 255, alpha: 1))
        tint.opacity = Float(max(0, min(1, tintAlpha)))
    }
}

final class CapturedOrbSheetView: CapturedSheetView {
    override func featherMask(size: CGSize, scale: CGFloat) -> CGImage? {
        Feather.radial(size: size, scale: scale,
                       stops: [(0.38, 1.00), (0.64, 0.62), (0.84, 0.18), (1.00, 0.00)])
    }
}

final class CapturedPanelSheetView: CapturedSheetView {
    override func featherMask(size: CGSize, scale: CGFloat) -> CGImage? {
        Feather.axial(size: size, scale: scale,
                      horizontal: [(0.00, 0), (0.09, 1), (0.91, 1), (1.00, 0)],
                      vertical:   [(0.00, 0), (0.22, 1), (0.78, 1), (1.00, 0)])
    }
}
