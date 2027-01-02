import Foundation

// Parent has private pipes. Never log BLE keys, contact URLs, or commands.
@main @MainActor
struct Main {
    struct Request: Decodable {
        let op: String
        let id: String?
        let state: LMCState?
        let profile: LMCProfile?
        let reason, phase, code, kind: UInt8?
        let enabled: Bool?
        let turn: UInt32?
        let text: String?
    }

    static func emit(_ e: LMCEvent) {
        let value: [String: Any]
        switch e {
        case .device(let id, let name, let known):
            value = ["type": "device", "device": ["id": id, "name": name, "known": known]]
        case .status(let text): value = ["type": "status", "text": text]
        case .verify(let digest): value = ["type": "verify", "digest": digest]
        case .ready(let rev, let caps): value = ["type": "ready", "rev": rev, "caps": caps]
        case .query(let id): value = ["type": "query", "id": id]
        case .voice(let turn, let pcm):
            guard pcm.count <= 256000 else { return }
            value = ["type": "voice", "turn": turn, "pcm": pcm.base64EncodedString()]
        case .command(let command):
            guard let bytes = try? JSONEncoder().encode(command),
                  let body = try? JSONSerialization.jsonObject(with: bytes) else { return }
            value = ["type": "command", "command": body]
        case .profileResult(let id, let phase, let code):
            value = ["type": "profileResult", "id": id, "phase": phase, "code": code]
        case .error(let text): value = ["type": "error", "text": text]
        case .disconnected(let text): value = ["type": "disconnected", "text": text]
        }
        guard var bytes = try? JSONSerialization.data(withJSONObject: value, options: [.withoutEscapingSlashes]),
              bytes.count <= 350000 else { return }
        bytes.append(10)
        try? FileHandle.standardOutput.write(contentsOf: bytes)
    }

    static func main() async {
        let ble = LMCCentral(kind: 1)
        ble.event = { emit($0) }
        do {
            var data = Data()
            for try await b in FileHandle.standardInput.bytes {
                guard data.count <= 4096 else { return }
                if b != 10 { data.append(b); continue }
                let q = try JSONDecoder().decode(Request.self, from: data)
                data.removeAll(keepingCapacity: true)
                switch q.op {
                case "scan": ble.scan()
                case "connect": if let id = q.id { ble.connect(id: id) }
                case "confirm": ble.confirm()
                case "disconnect": ble.disconnect()
                case "forget": if let id = q.id { ble.forget(id: id) }
                case "assistant": if let enabled = q.enabled { ble.assistant(enabled: enabled) }
                case "chat":
                    if let turn = q.turn, let kind = q.kind, let text = q.text {
                        ble.chat(turn: turn, kind: kind, text: text)
                    }
                case "profile": if let profile = q.profile { ble.profile(profile) }
                case "state": if let state = q.state { ble.send(state: state) }
                case "clear": if let reason = q.reason { ble.clear(reason: reason) }
                case "result":
                    if let id = q.id, let phase = q.phase, let code = q.code {
                        ble.result(id: id, phase: phase, code: code)
                    }
                default: return
                }
            }
        } catch { emit(.error("无法读取轻喵卡本地指令。")) }
    }
}
