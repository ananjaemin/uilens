import CoreGraphics
import CoreML

/// What the lens found. Boxes are in pixels of the image that was given to `observe`.
struct Element {
    let role: String
    let states: [String]
    let box: CGRect
    let score: Float
    var center: CGPoint { CGPoint(x: box.midX, y: box.midY) }
}

struct Observation {
    var visible: [Element]
    /// Behind a modal. Never act on these.
    var occluded: [Element]
}

/// The Swift counterpart of `UiLensEngine` in `@uilens/runtime`, for one lens with a fixed input size.
final class Lens {
    struct Manifest: Decodable {
        let maxSide: Int, inputStride: Int, outputStride: Int
        let defaultThreshold: Float, elemStateThreshold: Float
        let roles: [String], elemStates: [String]
    }

    enum Failure: Error { case imageShape(String), unreadableImage, badOutput }

    private static let occludedState = "occluded_behind_modal"
    private static let maxOverlap: CGFloat = 0.45
    private static let maxElements = 64

    private let model: MLModel
    private let manifest: Manifest
    private let inputWidth: Int, inputHeight: Int

    init(model url: URL, manifest manifestURL: URL) throws {
        let configuration = MLModelConfiguration()
        #if targetEnvironment(simulator)
        configuration.computeUnits = .cpuOnly // The Simulator has no Neural Engine.
        #endif
        model = try MLModel(contentsOf: url, configuration: configuration)
        manifest = try JSONDecoder().decode(Manifest.self, from: Data(contentsOf: manifestURL))
        guard let shape = model.modelDescription.inputDescriptionsByName["image"]?.multiArrayConstraint?.shape, shape.count == 4
        else { throw Failure.badOutput }
        (inputHeight, inputWidth) = (shape[2].intValue, shape[3].intValue)
    }

    func observe(_ image: CGImage) throws -> Observation {
        let scale = Double(manifest.maxSide) / Double(max(image.width, image.height))
        let width = max(1, Int((Double(image.width) * scale).rounded()))
        let height = max(1, Int((Double(image.height) * scale).rounded()))
        let stride = manifest.inputStride
        guard (width + stride - 1) / stride * stride == inputWidth, (height + stride - 1) / stride * stride == inputHeight
        else { throw Failure.imageShape("\(image.width)x\(image.height) does not fit a \(inputWidth)x\(inputHeight) model") }

        let input = try tensor(image, width: width, height: height)
        let output = try model.prediction(from: MLDictionaryFeatureProvider(dictionary: ["image": input]))
        func values(_ name: String) throws -> MLShapedArray<Float> {
            guard let array = output.featureValue(for: name)?.multiArrayValue else { throw Failure.badOutput }
            return MLShapedArray<Float>(converting: array)
        }
        return try decode(
            hm: values("hm"), wh: values("wh"), reg: values("reg"), states: values("elem_state"),
            content: CGSize(width: width, height: height), image: CGSize(width: image.width, height: image.height))
    }

    /// Shrinks the image with an antialiased bilinear filter, like Pillow in training, and pads it with gray.
    private func tensor(_ image: CGImage, width: Int, height: Int) throws -> MLMultiArray {
        let (sourceWidth, sourceHeight) = (image.width, image.height)
        var source = [UInt8](repeating: 0, count: sourceWidth * sourceHeight * 4)
        // Drawn in the image's own color space, so that the stored values stay as they are.
        let space = image.colorSpace.flatMap { $0.model == .rgb ? $0 : nil } ?? CGColorSpace(name: CGColorSpace.sRGB)!
        let isDrawn = source.withUnsafeMutableBytes { bytes in
            guard let context = CGContext(
                data: bytes.baseAddress, width: sourceWidth, height: sourceHeight, bitsPerComponent: 8, bytesPerRow: sourceWidth * 4,
                space: space, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return false }
            context.draw(image, in: CGRect(x: 0, y: 0, width: sourceWidth, height: sourceHeight))
            return true
        }
        guard isDrawn else { throw Failure.unreadableImage }

        let columns = Self.weights(from: sourceWidth, to: width), rows = Self.weights(from: sourceHeight, to: height)
        var narrow = [Float](repeating: 0, count: width * sourceHeight * 3)
        source.withUnsafeBufferPointer { source in
            narrow.withUnsafeMutableBufferPointer { narrow in
                for y in 0..<sourceHeight {
                    for x in 0..<width {
                        var (r, g, b): (Float, Float, Float) = (0, 0, 0)
                        var from = (y * sourceWidth + columns[x].start) * 4
                        for weight in columns[x].values {
                            r += weight * Float(source[from]); g += weight * Float(source[from + 1]); b += weight * Float(source[from + 2])
                            from += 4
                        }
                        let to = (y * width + x) * 3
                        narrow[to] = r; narrow[to + 1] = g; narrow[to + 2] = b
                    }
                }
            }
        }

        let result = try MLMultiArray(shape: [1, 3, inputHeight as NSNumber, inputWidth as NSNumber], dataType: .float32)
        let mean: [Float] = [0.485, 0.456, 0.406], deviation: [Float] = [0.229, 0.224, 0.225]
        let strides = result.strides.map(\.intValue)
        result.withUnsafeMutableBufferPointer(ofType: Float.self) { out, _ in
            narrow.withUnsafeBufferPointer { narrow in
                for channel in 0..<3 {
                    for y in 0..<inputHeight {
                        for x in 0..<inputWidth {
                            var value: Float = 114
                            if x < width, y < height {
                                value = 0
                                var from = (rows[y].start * width + x) * 3 + channel
                                for weight in rows[y].values {
                                    value += weight * narrow[from]
                                    from += width * 3
                                }
                                value = value.rounded()
                            }
                            out[channel * strides[1] + y * strides[2] + x * strides[3]] = (value / 255 - mean[channel]) / deviation[channel]
                        }
                    }
                }
            }
        }
        return result
    }

    private static func weights(from source: Int, to target: Int) -> [(start: Int, values: [Float])] {
        let scale = Double(source) / Double(target), radius = max(scale, 1)
        return (0..<target).map { index in
            let center = (Double(index) + 0.5) * scale
            let start = max(0, Int((center - radius + 0.5).rounded(.down))), end = min(source, Int((center + radius + 0.5).rounded(.down)))
            let raw = (start..<end).map { max(0, 1 - abs((Double($0) + 0.5 - center) / radius)) }
            let sum = raw.reduce(0, +)
            return (start, raw.map { Float($0 / sum) })
        }
    }

    private func decode(
        hm: MLShapedArray<Float>, wh: MLShapedArray<Float>, reg: MLShapedArray<Float>, states: MLShapedArray<Float>,
        content: CGSize, image: CGSize
    ) throws -> Observation {
        let (rows, columns) = (hm.shape[2], hm.shape[3]), area = rows * columns
        let (hm, wh, reg, states) = (hm.scalars, wh.scalars, reg.scalars, states.scalars)
        // Comparisons would silently drop NaN scores.
        guard [hm, wh, reg, states].allSatisfy({ $0.allSatisfy(\.isFinite) }) else { throw Failure.badOutput }

        var peaks: [(role: Int, x: Int, y: Int, score: Float)] = []
        for role in manifest.roles.indices {
            for y in 0..<rows {
                for x in 0..<columns {
                    let score = hm[role * area + y * columns + x]
                    guard score >= manifest.defaultThreshold else { continue }
                    let isPeak = (max(0, y - 1)...min(rows - 1, y + 1)).allSatisfy { ny in
                        (max(0, x - 1)...min(columns - 1, x + 1)).allSatisfy { nx in hm[role * area + ny * columns + nx] <= score }
                    }
                    if isPeak { peaks.append((role, x, y, score)) }
                }
            }
        }

        let stride = CGFloat(manifest.outputStride)
        let (scaleX, scaleY) = (image.width / content.width, image.height / content.height)
        var kept: [Element] = []
        for peak in peaks.sorted(by: { $0.score > $1.score }).prefix(Self.maxElements) {
            let cell = peak.y * columns + peak.x
            let x = (CGFloat(peak.x) + CGFloat(reg[cell])) * stride, y = (CGFloat(peak.y) + CGFloat(reg[area + cell])) * stride
            let width = CGFloat(wh[cell]) * stride, height = CGFloat(wh[area + cell]) * stride
            // A center in the padding is not on the screen.
            guard x >= 0, x < content.width, y >= 0, y < content.height, width > 0, height > 0 else { continue }
            let box = CGRect(x: (x - width / 2) * scaleX, y: (y - height / 2) * scaleY, width: width * scaleX, height: height * scaleY)
                .intersection(CGRect(origin: .zero, size: image))
            guard !box.isEmpty, !kept.contains(where: { Self.overlap($0.box, box) > Self.maxOverlap }) else { continue }
            let active = manifest.elemStates.indices.filter { states[$0 * area + cell] >= manifest.elemStateThreshold }
            kept.append(Element(role: manifest.roles[peak.role], states: active.map { manifest.elemStates[$0] }, box: box, score: peak.score))
        }
        let isOccluded = { (element: Element) in element.states.contains(Self.occludedState) }
        return Observation(visible: kept.filter { !isOccluded($0) }, occluded: kept.filter(isOccluded))
    }

    private static func overlap(_ a: CGRect, _ b: CGRect) -> CGFloat {
        let shared = a.intersection(b)
        guard !shared.isEmpty else { return 0 }
        let area = shared.width * shared.height
        return area / (a.width * a.height + b.width * b.height - area)
    }
}
