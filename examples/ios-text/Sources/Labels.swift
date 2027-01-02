import CoreGraphics
import Vision

/// A visible element and the text on it. `label` is empty for an icon, or when the text could not be read.
struct LabeledElement {
    let element: Element
    let label: String
}

enum LabelReader {
    private struct Piece {
        let text: String
        let box: CGRect
    }

    /// Reads the whole image once and gives each piece of text to the element it lies on.
    /// This is much slower than the lens, so call it only when a label decides what to do.
    ///
    /// Put the language of the interface first in `languages`. With English first, Vision reads no Korean,
    /// and with Korean first it sometimes adds a Korean syllable to an English word.
    static func read(_ image: CGImage, _ observation: Observation, languages: [String]) throws -> [LabeledElement] {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate // `.fast` does not know Korean.
        request.recognitionLanguages = languages
        request.usesLanguageCorrection = false // Names and prices are not dictionary words.
        try VNImageRequestHandler(cgImage: image).perform([request])

        let size = CGSize(width: image.width, height: image.height)
        // Text behind a modal is readable too. Its elements take it, and are then left out.
        let elements = observation.visible + observation.occluded
        var pieces = elements.map { _ in [Piece]() }
        for line in request.results ?? [] {
            guard let text = line.topCandidates(1).first else { continue }
            let whole = Piece(text: text.string, box: pixels(line.boundingBox, in: size))
            // A line can run across neighboring buttons, so it is split unless one element holds all of it.
            let parts = owner(of: whole.box, in: elements, share: 0.9) == nil ? words(of: text, in: size) : [whole]
            for part in parts {
                if let index = owner(of: part.box, in: elements, share: 0.5) { pieces[index].append(part) }
            }
        }
        return zip(observation.visible, pieces).map { LabeledElement(element: $0, label: join($1)) }
    }

    /// The smallest element that holds at least `share` of the text. Overlap over union would be low for
    /// every correct pair, because text is much smaller than its button.
    private static func owner(of text: CGRect, in elements: [Element], share: CGFloat) -> Int? {
        elements.indices
            .filter {
                let shared = elements[$0].box.intersection(text)
                return !shared.isEmpty && shared.width * shared.height >= share * text.width * text.height
            }
            .min { elements[$0].box.width * elements[$0].box.height < elements[$1].box.width * elements[$1].box.height }
    }

    private static func words(of text: VNRecognizedText, in size: CGSize) -> [Piece] {
        text.string.split(separator: " ").compactMap { word in
            guard let box = try? text.boundingBox(for: word.startIndex..<word.endIndex)?.boundingBox else { return nil }
            return Piece(text: String(word), box: pixels(box, in: size))
        }
    }

    /// Top to bottom, then left to right within a line.
    private static func join(_ pieces: [Piece]) -> String {
        var lines: [[Piece]] = []
        for piece in pieces.sorted(by: { $0.box.midY < $1.box.midY }) {
            if let last = lines.last?.last, abs(last.box.midY - piece.box.midY) < min(last.box.height, piece.box.height) / 2 {
                lines[lines.count - 1].append(piece)
            } else {
                lines.append([piece])
            }
        }
        return lines.flatMap { $0.sorted { $0.box.minX < $1.box.minX } }.map(\.text).joined(separator: " ")
    }

    /// Vision counts from 0 to 1 and from the bottom.
    private static func pixels(_ box: CGRect, in size: CGSize) -> CGRect {
        CGRect(x: box.minX * size.width, y: (1 - box.maxY) * size.height, width: box.width * size.width, height: box.height * size.height)
    }
}

enum Target {
    case found(LabeledElement)
    /// Nothing is guessed. The caller asks the user, or a larger model.
    case refused(String)

    /// The one element whose label contains the words of `text` in this order.
    static func named(_ text: String, role: String? = nil, in elements: [LabeledElement]) -> Target {
        guard !words(text).isEmpty else { return .refused("no text given") }
        let matches = elements.filter {
            (role == nil || $0.element.role == role) && contains($0.label, text)
        }
        guard let match = matches.first else { return .refused("no button says \"\(text)\"") }
        guard matches.count == 1 else { return .refused("\(matches.count) buttons say \"\(text)\"") }
        return .found(match)
    }

    /// Whether the words of `text` follow each other in `label`. Case, signs and icons read as signs do not count.
    static func contains(_ label: String, _ text: String) -> Bool {
        let (words, wanted) = (words(label), words(text))
        return !wanted.isEmpty && words.count >= wanted.count && (0...(words.count - wanted.count)).contains { Array(words[$0..<($0 + wanted.count)]) == wanted }
    }

    private static func words(_ text: String) -> [String] {
        text.precomposedStringWithCanonicalMapping.lowercased().split { !$0.isLetter && !$0.isNumber }.map(String.init)
    }
}
