import SwiftUI
import WebKit

/// Wayfare draws its whole interface on one canvas, so iOS sees no buttons in it.
@main
struct TextDemoApp: App {
    @State private var screen = CanvasScreen()

    var body: some Scene {
        WindowGroup {
            ContentView(screen: screen).task {
                let arguments = ProcessInfo.processInfo.arguments
                guard let flag = arguments.firstIndex(of: "--eval") else { return await screen.show(seed: 50_001) }
                await Evaluation.run(screen, seeds: arguments.dropFirst(flag + 1).first.flatMap { Int($0) } ?? 10)
            }
        }
    }
}

struct ContentView: View {
    let screen: CanvasScreen
    @State private var query = ""
    @State private var found: [LabeledElement] = []
    @State private var chosen: CGRect?
    @State private var message: String?
    @State private var isBusy = false
    @FocusState private var isTyping: Bool

    var body: some View {
        ZStack(alignment: .top) {
            CanvasView(webView: screen.webView)
            boxes
            VStack(spacing: 8) {
                searchField
                if let message {
                    Text(message).font(.footnote.weight(.medium))
                        .padding(.horizontal, 14).padding(.vertical, 8)
                        .background(.regularMaterial, in: .capsule)
                }
            }
            .padding(.horizontal, 16).padding(.top, 58)
        }
        .ignoresSafeArea()
        .preferredColorScheme(.dark)
    }

    private var searchField: some View {
        HStack(spacing: 8) {
            TextField("Text of the button to press", text: $query)
                .focused($isTyping).submitLabel(.go).autocorrectionDisabled().textInputAutocapitalization(.never)
                .onSubmit { Task { await press() } }
                .accessibilityIdentifier("query")
            if isBusy { ProgressView() }
        }
        .padding(.horizontal, 16).frame(height: 44)
        .background(.regularMaterial, in: .capsule)
    }

    private var boxes: some View {
        ZStack(alignment: .topLeading) {
            ForEach(found.indices, id: \.self) { index in
                let box = found[index].element.box, isChosen = box == chosen
                RoundedRectangle(cornerRadius: 10)
                    .strokeBorder(isChosen ? Color.green : .white.opacity(0.45), lineWidth: isChosen ? 3 : 1)
                    .frame(width: box.width, height: box.height)
                    .offset(x: box.minX, y: box.minY)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .allowsHitTesting(false)
    }

    private func press() async {
        guard !isBusy, !query.trimmingCharacters(in: .whitespaces).isEmpty else { return }
        isTyping = false
        isBusy = true
        defer { isBusy = false }
        do {
            let reading = try await screen.read()
            found = reading.elements
            switch Target.named(query, in: reading.elements) {
            case .found(let target):
                let isTapped = try await screen.tap(target.element.box, in: reading)
                chosen = isTapped ? target.element.box : nil
                if isTapped { query = "" }
                message = isTapped
                    ? String(format: "Pressed “%@” · found in %.0f ms, read in %.0f ms", target.label, reading.lensMs, reading.textMs)
                    : "Not pressed: the screen changed while it was read"
            case .refused(let reason):
                chosen = nil
                message = "Not pressed: \(reason)"
            }
        } catch {
            (found, chosen, message) = ([], nil, "Could not read the screen: \(error)")
        }
    }
}

private struct CanvasView: UIViewRepresentable {
    let webView: WKWebView
    func makeUIView(context: Context) -> WKWebView { webView }
    func updateUIView(_: WKWebView, context: Context) {}
}

struct Reading {
    let image: CGImage
    /// Boxes in points.
    let elements: [LabeledElement]
    let lensMs: Double, textMs: Double
}

/// The web view with the canvas, and the lens that looks at it.
@MainActor
final class CanvasScreen: NSObject, WKNavigationDelegate {
    let webView = WKWebView()
    /// The language of the interface first. See `LabelReader.read`.
    var languages = ["en-US"]
    private let lens: Lens
    private var loaded: CheckedContinuation<Void, Never>?

    override init() {
        let resource = { (name: String) in Bundle.main.bundleURL.appending(path: name) }
        do { lens = try Lens(model: resource("Lens.mlmodelc"), manifest: resource("lens.json")) } catch { fatalError("Cannot load the lens: \(error)") }
        super.init()
        webView.navigationDelegate = self
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.isScrollEnabled = false
    }

    /// `translate` changes the script before it runs.
    func show(seed: Int, translate: (String) -> String = { $0 }) async {
        let folder = Bundle.main.bundleURL.appending(path: "Wayfare")
        let read = { (name: String) in (try? String(contentsOf: folder.appending(path: name), encoding: .utf8)) ?? "" }
        let page = read("index.html").replacingOccurrences(
            of: #"<script src="app.js"></script>"#, with: "<script>\(translate(read("app.js")))</script>")
        await withCheckedContinuation { continuation in
            loaded = continuation
            webView.loadHTMLString(page, baseURL: nil)
        }
        _ = try? await webView.evaluateJavaScript("__MAP_BOOKING_SET_STATE__(\(seed)); true")
    }

    func webView(_: WKWebView, didFinish _: WKNavigation!) {
        loaded?.resume()
        loaded = nil
    }

    func read() async throws -> Reading {
        guard let image = try await webView.takeSnapshot(configuration: nil).cgImage else { throw Lens.Failure.unreadableImage }
        let scale = CGFloat(image.width) / webView.bounds.width, lens = lens, languages = languages
        return try await Task.detached(priority: .userInitiated) {
            let clock = ContinuousClock()
            var observation = Observation(visible: [], occluded: []), elements: [LabeledElement] = []
            let lensTime = try clock.measure { observation = try lens.observe(image) }
            let textTime = try clock.measure { elements = try LabelReader.read(image, observation, languages: languages) }
            let inPoints = elements.map { item in
                let box = item.element.box.applying(CGAffineTransform(scaleX: 1 / scale, y: 1 / scale))
                return LabeledElement(element: Element(role: item.element.role, states: item.element.states, box: box, score: item.element.score), label: item.label)
            }
            return Reading(image: image, elements: inPoints, lensMs: lensTime / .milliseconds(1), textMs: textTime / .milliseconds(1))
        }.value
    }

    /// Taps the middle of `box`, unless it looks different from when it was read. Reading takes long enough
    /// for the screen to change.
    func tap(_ box: CGRect, in reading: Reading) async throws -> Bool {
        let scale = CGFloat(reading.image.width) / webView.bounds.width
        let pixels = box.applying(CGAffineTransform(scaleX: scale, y: scale)).integral
        func look(_ image: CGImage?) -> Data? { image?.cropping(to: pixels).flatMap { UIImage(cgImage: $0).pngData() } }
        guard let before = look(reading.image), before == look(try await webView.takeSnapshot(configuration: nil).cgImage) else { return false }
        let point = CGPoint(x: box.midX, y: box.midY)
        _ = try await webView.evaluateJavaScript("""
        document.elementFromPoint(\(point.x), \(point.y))?.dispatchEvent(
          new MouseEvent("click", { bubbles: true, clientX: \(point.x), clientY: \(point.y) })); true
        """)
        return true
    }
}
