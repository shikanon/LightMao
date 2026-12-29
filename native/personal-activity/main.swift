import AppKit
import CoreGraphics
import Foundation
import ScreenCaptureKit
import Vision

// No network, file output, accessibility UI tree, event taps or privilege prompts.
// A process gets one sample and exits. A second invocation may OCR one particular
// document window if both the host and the OS have allowed it.
let editors: Set<String> = [
    "com.apple.preview", "com.apple.textedit", "com.apple.iwork.pages",
    "com.apple.iwork.keynote", "com.apple.iwork.numbers", "com.microsoft.word",
    "com.microsoft.excel", "com.microsoft.powerpoint", "com.microsoft.vscode"
]

func sessionIsActive() -> Bool {
    guard let state = CGSessionCopyCurrentDictionary() as? [String: Any],
          state[kCGSessionOnConsoleKey as String] as? Bool == true,
          state[kCGSessionUserIDKey as String] as? UInt32 == getuid() else { return false }
    return state["CGSSessionScreenIsLocked"] as? Bool != true
}

func related(_ pid: pid_t) -> [String] {
    var labels = Set<String>()
    var queue = [pid]
    var visited = Set<pid_t>()
    let classes = ["ffmpeg": "导出", "handbrakecli": "导出", "xcodebuild": "编译",
                   "clang": "编译", "swiftc": "编译", "rustc": "编译", "esbuild": "编译",
                   "pytest": "测试", "xctest": "测试", "blender": "渲染", "quicklookui": "预览"]
    while !queue.isEmpty, visited.count < 32 {
        let parent = queue.removeFirst()
        if !visited.insert(parent).inserted { continue }
        var children = [pid_t](repeating: 0, count: 24)
        let count = children.withUnsafeMutableBytes { proc_listchildpids(parent, $0.baseAddress, Int32($0.count)) }
        guard count > 0 else { continue }
        for child in children where child > 1 {
            var name = [CChar](repeating: 0, count: 80)
            let n = name.withUnsafeMutableBytes { proc_name(child, $0.baseAddress, UInt32($0.count)) }
            if n > 0, let label = classes[String(cString: name).lowercased()] { labels.insert(label) }
            if visited.count + queue.count < 32 { queue.append(child) }
        }
    }
    return labels.sorted()
}

struct Window: Equatable {
    let pid: pid_t
    let id: CGWindowID
    let title: String
}

func frontWindow(_ app: NSRunningApplication) -> Window? {
    guard editors.contains(app.bundleIdentifier?.lowercased() ?? ""),
          CGPreflightScreenCaptureAccess(),
          let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]],
          let row = list.first(where: { $0[kCGWindowLayer as String] as? Int == 0 }),
          let pid = row[kCGWindowOwnerPID as String] as? pid_t, pid == app.processIdentifier,
          let id = row[kCGWindowNumber as String] as? CGWindowID,
          let title = row[kCGWindowName as String] as? String,
          !title.isEmpty, title.count <= 180 else { return nil }
    return Window(pid: pid, id: id, title: title)
}

func output(_ object: [String: Any]) {
    if let bytes = try? JSONSerialization.data(withJSONObject: object) {
        FileHandle.standardOutput.write(bytes)
    }
}

func idleSeconds() -> Double {
    let types: [CGEventType] = [.mouseMoved, .keyDown, .leftMouseDown, .rightMouseDown, .scrollWheel, .leftMouseDragged]
    return types.map { CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: $0) }.min() ?? 120
}

@available(macOS 14.0, *)
@MainActor func excerpt(_ app: NSRunningApplication, _ window: Window, _ expected: String) async throws -> String? {
    let process = ProcessInfo.processInfo
    guard !process.isLowPowerModeEnabled, process.thermalState.rawValue <= ProcessInfo.ThermalState.fair.rawValue,
          window.title == expected, sessionIsActive() else { return nil }
    let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
    guard let target = content.windows.first(where: { $0.windowID == window.id }),
          target.isOnScreen, target.title == expected, target.owningApplication?.processID == window.pid,
          target.frame.width >= 300, target.frame.height >= 200, target.frame.width < 8000,
          target.frame.height < 8000, sessionIsActive(), app.isActive, frontWindow(app) == window else { return nil }
    let config = SCStreamConfiguration()
    let scale = min(2, 2048 / max(target.frame.width, target.frame.height))
    config.width = Int(target.frame.width * scale)
    config.height = Int(target.frame.height * scale)
    config.showsCursor = false
    config.capturesAudio = false
    let filter = SCContentFilter(desktopIndependentWindow: target)
    let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
    guard sessionIsActive(), app.isActive, frontWindow(app) == window else { return nil }
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["zh-Hans", "en-US"]
    request.usesLanguageCorrection = false
    try VNImageRequestHandler(cgImage: image).perform([request])
    guard sessionIsActive(), app.isActive, frontWindow(app) == window else { return nil }
    // Vision can return 0.5 even on correctly recognized bilingual text.
    // Inspect every candidate for secrets before filtering status keywords.
    let candidates = (request.results ?? []).compactMap { $0.topCandidates(1).first }
    // Avoid copying paragraphs of a document. Only retain an operational status.
    let signals = ["失败", "错误", "异常", "未保存", "正在导出", "预览", "warning", "failed", "error", "rendering", "exporting"]
    let unsafe = #"密码|验证码|银行|登录|授权|私密|私聊|聊天|支付|薪资|token\b|secret\b|cookie\b|password|api.?key|bearer|\bsk-|private key|\.env\b|https?://|\d{8,}"#
    guard !candidates.contains(where: { $0.string.range(of: unsafe, options: [.regularExpression, .caseInsensitive]) != nil }) else { return nil }
    let lines = candidates.filter { $0.confidence >= 0.5 }.map(\.string)
    let matches = signals.filter { term in lines.contains { $0.localizedCaseInsensitiveContains(term) } }
    return matches.isEmpty ? nil : "窗口可见 " + matches.prefix(3).joined(separator: "、")
}

@main struct PersonalActivity {
    @MainActor static func main() async {
        let args = CommandLine.arguments
        guard args.count >= 2, ["app", "details", "excerpt"].contains(args[1]),
              sessionIsActive(), let app = NSWorkspace.shared.frontmostApplication,
              let name = app.localizedName, app.isActive else { output([:]); return }
        let idle = idleSeconds()
        guard idle.isFinite, idle >= 0, idle < 120 else { output([:]); return }
        let pid = app.processIdentifier
        let bundle = app.bundleIdentifier ?? ""
        if args[1] == "excerpt" {
            if #available(macOS 14.0, *), args.count == 4,
               args[2] == String(pid), let window = frontWindow(app), args[3] == String(window.id),
               let expected = String(data: FileHandle.standardInput.readDataToEndOfFile(), encoding: .utf8),
               let text = try? await excerpt(app, window, expected) {
                output(["text": text])
            } else { output([:]) }
            return
        }
        var value: [String: Any] = ["app": name, "bundle": bundle, "idle": idle, "key": String(pid)]
        if args[1] == "details" {
            if let window = frontWindow(app) {
                value["title"] = window.title
                value["window"] = String(window.id)
            }
            value["related"] = related(pid)
        }
        output(sessionIsActive() && app.isActive ? value : [:])
    }
}
