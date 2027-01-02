import Foundation

/// Asks for every button by its text, on boards that the lens was not trained on. The page's own list of
/// controls is only used to ask and to check, never to find a button.
@MainActor
enum Evaluation {
    private struct Control: Decodable {
        let bbox: [Double], role: String, text: String
        /// What a person would call it: a card without its price, and a pin without its time.
        var name: String {
            let text = text.replacing(/^\+\s/, with: "").replacing(/\s· .*$/, with: "")
            return role == "card" ? text.replacing(/\s\$.*$/, with: "") : text
        }
    }

    private struct Report: Encodable {
        var language: String, frames = 0, asked = 0, correct = 0, wrong = 0, refused = 0
        /// Buttons that share their role and state with another one on the screen.
        var needText = 0
        var lensMsMedian = 0.0, textMsMedian = 0.0
        /// Whether a tap went through on a board that stood still, and was held back on one that had changed.
        var tapsWhenStill = false, holdsWhenChanged = false
        var problems: [String: Int] = [:]
    }

    /// Longer texts first, so that a part of one is not replaced before the whole.
    private static let korean = [
        ("Priority Pickup", "우선 배차"), ("Confirm Ride", "호출하기"), ("Quiet Ride", "조용한 이동"), ("Extra Bag", "짐 추가"), ("Curbside", "길가승차"),
        ("Fast Lane", "빠른 길"), ("Ferry Bldg", "선착장"), ("WayfareX", "일반"), ("Comfort", "컴포트"), ("Black", "블랙"), ("Pickup ·", "출발지 ·"),
        ("SoMa ·", "회사 ·"), ("Home ·", "우리집 ·"), ("Hotel ·", "호텔 ·"), ("Airport", "공항"), ("Caltrain", "기차역"), ("SFO ·", "터미널 ·"), ("Pier 39", "부두"),
        ("Coffee", "커피"), ("Gate B", "후문"), ("Flowers", "꽃집"), ("Tip $", "팁 $"),
    ]

    static func run(_ screen: CanvasScreen, seeds: Int) async {
        var reports: [Report] = []
        for language in ["en", "ko"] {
            var report = Report(language: language), lens: [Double] = [], text: [Double] = []
            screen.languages = language == "en" ? ["en-US"] : ["ko-KR", "en-US"]
            await screen.show(seed: 50_001) { script in
                language == "en" ? script : korean.reduce(script) { $0.replacingOccurrences(of: $1.0, with: $1.1) }
            }
            for seed in 60_001..<(60_001 + seeds) {
                for step in 0..<7 {
                    do { try await check(screen, seed: seed, step: step, &report, &lens, &text) } catch { report.problems["error: \(error)", default: 0] += 1 }
                }
            }
            do { try await checkTap(screen, &report) } catch { report.problems["error: \(error)", default: 0] += 1 }
            report.lensMsMedian = median(lens)
            report.textMsMedian = median(text)
            reports.append(report)
        }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        try? encoder.encode(reports).write(to: .documentsDirectory.appending(path: "evaluation.json"))
    }

    private static func check(_ screen: CanvasScreen, seed: Int, step: Int, _ report: inout Report, _ lens: inout [Double], _ text: inout [Double]) async throws {
        let json = try await screen.webView.callAsyncJavaScript("""
        __MAP_BOOKING_SET_STATE__(seed, step);
        // Without this the snapshot can still show the board before.
        for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame);
        return JSON.stringify(__MAP_BOOKING_GT__().elements);
        """, arguments: ["seed": seed, "step": step], contentWorld: .page)
        let controls = try JSONDecoder().decode([Control].self, from: Data((json as? String ?? "").utf8))
        let reading = try await screen.read()
        report.frames += 1
        lens.append(reading.lensMs)
        text.append(reading.textMs)
        let (scaleX, scaleY) = (screen.webView.bounds.width / 390, screen.webView.bounds.height / 844)
        for control in controls {
            report.asked += 1
            // "Pickup" alone is also part of "Priority Pickup", so a person has to say more.
            let isShared = controls.filter { Target.contains($0.text, control.name) }.count > 1
            let name = isShared ? control.text : control.name
            if reading.elements.filter({ $0.element.role == control.role }).count > 1 { report.needText += 1 }
            let box = CGRect(x: control.bbox[0] * scaleX, y: control.bbox[1] * scaleY,
                             width: (control.bbox[2] - control.bbox[0]) * scaleX, height: (control.bbox[3] - control.bbox[1]) * scaleY)
            switch Target.named(name, in: reading.elements) {
            case .found(let target) where box.contains(target.element.center): report.correct += 1
            case .found(let target):
                report.wrong += 1
                report.problems["wrong: \(name) -> \(target.label)", default: 0] += 1
            case .refused(let reason):
                report.refused += 1
                let there = reading.elements.first { box.contains($0.element.center) }
                report.problems["refused: \(reason), read there: \(there?.label ?? "no element")", default: 0] += 1
            }
        }
    }

    private static func checkTap(_ screen: CanvasScreen, _ report: inout Report) async throws {
        func step() async throws -> Int? { try await screen.webView.evaluateJavaScript("__MAP_BOOKING_STATE__().step") as? Int }
        func next(_ elements: [LabeledElement]) -> CGRect? { elements.first { $0.element.states.contains("active_selected") }?.element.box }
        _ = try await screen.webView.evaluateJavaScript("__MAP_BOOKING_SET_STATE__(50001, 3); true")
        try await Task.sleep(for: .milliseconds(200))
        let reading = try await screen.read()
        guard let box = next(reading.elements) else { return }
        let isTapped = try await screen.tap(box, in: reading), after = try await step()
        report.tapsWhenStill = isTapped && after == 4
        // The same box now shows a chosen card instead of the next one.
        try await Task.sleep(for: .milliseconds(200))
        report.holdsWhenChanged = try await !screen.tap(box, in: reading)
    }

    private static func median(_ values: [Double]) -> Double {
        values.isEmpty ? 0 : values.sorted()[values.count / 2]
    }
}
