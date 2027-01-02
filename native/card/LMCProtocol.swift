// Shared by the macOS helper and iOS app. See LightMao-Card/docs/protocol.md.
import CryptoKit
import Foundation
import Security

enum LMCError: Error { case invalid, storage, expired }

enum LMCBytes {
    static let zero = "0000000000000000"

    static func random(_ count: Int) throws -> Data {
        var bytes = [UInt8](repeating: 0, count: count)
        guard SecRandomCopyBytes(kSecRandomDefault, count, &bytes) == errSecSuccess else { throw LMCError.storage }
        return Data(bytes)
    }

    static func hex(_ data: Data) -> String {
        data.map { String(format: "%02x", $0) }.joined()
    }

    static func parse(_ text: String, _ length: Int) throws -> Data {
        guard text.utf8.count == length * 2,
              text.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else { throw LMCError.invalid }
        var result = Data()
        var bytes = text.utf8.makeIterator()
        func digit(_ b: UInt8) -> UInt8 { b < 97 ? b - 48 : b - 87 }
        while let h = bytes.next(), let l = bytes.next() { result.append(digit(h) * 16 + digit(l)) }
        return result
    }

    static func be<T: FixedWidthInteger>(_ value: T) -> Data {
        withUnsafeBytes(of: value.bigEndian) { Data($0) }
    }

    static func number<T: FixedWidthInteger>(_ bytes: Data, _ i: Int, as: T.Type) -> T {
        bytes.dropFirst(i).prefix(MemoryLayout<T>.size).reduce(T.zero) { ($0 << 8) | T($1) }
    }
}

struct LMCState: Codable, Sendable, Equatable {
    let ctx: String
    let rev: UInt32
    let target, alias: String
    let state: UInt8
    var allow, ttlMs: UInt16
    var permit: String

    func encoded(caps: UInt16) throws -> Data {
        let a = Array(alias.utf8)
        let stopping = allow & 4 != 0
        guard ctx != LMCBytes.zero, rev > 0, a.count == 2, (65...90).contains(a[0]), (48...57).contains(a[1]),
              state & 127 <= 10, allow & ~(caps & 7) == 0, caps & 1 != 0, (1000...20000).contains(ttlMs),
              stopping ? state == 1 && target != LMCBytes.zero && permit != LMCBytes.zero : permit == LMCBytes.zero
        else { throw LMCError.invalid }
        var data = try LMCBytes.parse(ctx, 8)
        data += LMCBytes.be(rev)
        data += try LMCBytes.parse(target, 8)
        data.append(contentsOf: a)
        data.append(state)
        data += LMCBytes.be(allow)
        data += LMCBytes.be(ttlMs)
        data += try LMCBytes.parse(permit, 8)
        return data
    }

    func permits(_ command: LMCCommand) -> Bool {
        guard command.ctx == ctx, command.rev == rev, command.target == target,
              (1...3).contains(command.op), allow & (1 << (command.op - 1)) != 0 else { return false }
        return command.permit == (command.op == 3 ? permit : LMCBytes.zero)
    }
}

struct LMCCommand: Codable, Sendable, Equatable {
    let id: String
    let op: UInt8
    let ctx: String
    let rev: UInt32
    let target, permit: String

    init(payload: Data) throws {
        guard payload.count == 45 else { throw LMCError.invalid }
        id = LMCBytes.hex(payload.prefix(16))
        op = payload[payload.startIndex + 16]
        ctx = LMCBytes.hex(payload.dropFirst(17).prefix(8))
        rev = LMCBytes.number(payload, 25, as: UInt32.self)
        target = LMCBytes.hex(payload.dropFirst(29).prefix(8))
        permit = LMCBytes.hex(payload.suffix(8))
    }

    var fields: [String: String] {
        ["id": id, "op": String(op), "ctx": ctx, "rev": String(rev), "target": target, "permit": permit]
    }
}

struct LMCProfile: Codable, Sendable {
    let id: String
    let avatar, palette: UInt8
    let name, bio, link: String

    private static func fits(_ text: String, lines: Int) -> Bool {
        var line = 1
        var width = 0
        for s in text.unicodeScalars {
            let w: Int
            switch s.value {
            case 0x20...0x7e: w = 8
            case 0x4e00...0x9fa5, 0x3000...0x303f, 0xff01...0xff5e: w = 16
            default:
                guard "‘’“”…—·".unicodeScalars.contains(s) else { return false }
                w = 16
            }
            if width + w > 192 { line += 1; width = 0 }
            width += w
        }
        return line <= lines
    }

    static func validLink(_ text: String) -> Bool {
        if text.isEmpty { return true }
        guard text.utf8.count <= 60, text.hasPrefix("https://"),
              text.utf8.allSatisfy({ $0 < 128 }) else { return false }
        let parts = text.dropFirst(8).split(separator: "/", maxSplits: 1, omittingEmptySubsequences: false)
        let host = parts[0].lowercased()
        let labels = host.split(separator: ".", omittingEmptySubsequences: false)
        guard labels.count >= 2, let end = labels.last, end.count >= 2, end.allSatisfy(\.isLetter),
              !["localhost", "local", "internal", "home", "lan", "test", "invalid"].contains(String(end)),
              !["folotoy.com", "folotoy.cn"].contains(where: { host == $0 || host.hasSuffix("." + $0) }),
              labels.allSatisfy({ label in
                  !label.isEmpty && label.first != "-" && label.last != "-" &&
                  label.allSatisfy { $0.isLetter || $0.isNumber || $0 == "-" }
              }) else { return false }
        return parts.count == 1 || parts[1].allSatisfy { $0.isLetter || $0.isNumber || "._~/-".contains($0) }
    }

    var issue: String? {
        guard avatar <= 1, palette <= 2 else { return "请选择可用的形象和配色。" }
        guard !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              name.utf8.count <= 40, Self.fits(name, lines: 1) else { return "昵称限一行，最多 12 个汉字或 24 个英文字符，请检查字数和特殊符号。" }
        guard bio.utf8.count <= 96, Self.fits(bio, lines: 2) else { return "简介限两行，最多 24 个汉字或 48 个英文字符，请去掉换行和特殊符号。" }
        guard Self.validLink(link) else { return "请使用 60 字节以内的公开 HTTPS 链接，去掉参数、账号和特殊符号。" }
        return nil
    }

    func encoded(baseRev: UInt32) throws -> Data {
        guard issue == nil, baseRev < UInt32.max else { throw LMCError.invalid }
        var data = try LMCBytes.parse(id, 16)
        data += LMCBytes.be(baseRev)
        data += Data([avatar, palette])
        for text in [name, bio, link] {
            data.append(UInt8(text.utf8.count))
            data.append(contentsOf: text.utf8)
        }
        return data
    }
}

struct LMCFragments {
    private var mid: UInt8 = 0
    private var next: UInt8 = 0
    private var buffer = Data()
    private var length = 0
    private(set) var deadline: ContinuousClock.Instant?

    static func split(_ data: Data, mid: UInt8, limit: Int) throws -> [Data] {
        guard (1...512).contains(data.count), (20...180).contains(limit) else { throw LMCError.invalid }
        let size = limit - 6
        let count = (data.count + size - 1) / size
        return (0..<count).map { i in
            var value = Data([1, mid, UInt8(i), UInt8(count)])
            value += LMCBytes.be(UInt16(data.count))
            value += data.dropFirst(i * size).prefix(size)
            return value
        }
    }

    mutating func accept(_ data: Data, limit: Int, now: ContinuousClock.Instant = .now) throws -> Data? {
        guard (20...180).contains(limit), (7...limit).contains(data.count),
              deadline.map({ now < $0 }) ?? true else { throw LMCError.invalid }
        let header = Array(data.prefix(6))
        let total = Int(header[4]) * 256 + Int(header[5])
        let size = limit - 6
        let count = (total + size - 1) / size
        guard header[0] == 1, header[1] == mid, header[2] == next, Int(header[3]) == count,
              (1...512).contains(total), Int(next) < count, next == 0 || total == length,
              data.count - 6 == min(size, total - buffer.count) else { throw LMCError.invalid }
        if next == 0 { length = total; deadline = now.advanced(by: .seconds(5)) }
        next += 1
        buffer += data.dropFirst(6)
        guard buffer.count == total else { return nil }
        defer { buffer = Data(); next = 0; deadline = nil; mid &+= 1 }
        return buffer
    }
}

struct LMCAuth {
    let key: SymmetricKey
    let hello, challenge: Data
    private(set) var outgoing: UInt32 = 0
    private(set) var incoming: UInt32 = 0

    func prefix(_ direction: UInt8) -> Data {
        Data("LMC1".utf8) + Data([direction]) + hello + challenge
    }

    mutating func sign(type: UInt8, payload: Data = Data()) throws -> Data {
        guard outgoing < UInt32.max, payload.count <= 475 else { throw LMCError.invalid }
        outgoing += 1
        let body = Data([type]) + LMCBytes.be(outgoing) + payload
        return body + Data(HMAC<SHA256>.authenticationCode(for: prefix(0) + body, using: key))
    }

    mutating func verify(_ message: Data) throws -> (UInt8, Data) {
        guard (37...512).contains(message.count), incoming < UInt32.max,
              LMCBytes.number(message, 1, as: UInt32.self) == incoming + 1,
              HMAC<SHA256>.isValidAuthenticationCode(message.suffix(32), authenticating: prefix(1) + message.dropLast(32), using: key)
        else { throw LMCError.invalid }
        incoming += 1
        return (message[message.startIndex], Data(message.dropFirst(5).dropLast(32)))
    }
}

// Headerless mono IMA. The card resets both predictor and step index per turn.
// Decode only an authenticated, complete utterance. No partial ASR on disconnect.
enum LMCIMA {
    private static let steps = [
        7,8,9,10,11,12,13,14,16,17,19,21,23,25,28,31,
        34,37,41,45,50,55,60,66,73,80,88,97,107,118,130,143,
        157,173,190,209,230,253,279,307,337,371,408,449,494,544,598,658,
        724,796,876,963,1060,1166,1282,1411,1552,1707,1878,2066,2272,2499,2749,3024,
        3327,3660,4026,4428,4871,5358,5894,6484,7132,7845,8630,9493,10442,11487,12635,13899,
        15289,16818,18500,20350,22385,24623,27086,29794,32767
    ]
    private static let offsets = [-1, -1, -1, -1, 2, 4, 6, 8]

    static func decode(_ data: Data) -> Data {
        var prediction = 0, index = 0
        var samples = [Int16]()
        samples.reserveCapacity(data.count * 2)
        for byte in data {
            for shift in [0, 4] {
                let code = Int((byte >> shift) & 15)
                let step = steps[index]
                var magnitude = step >> 3
                if code & 4 != 0 { magnitude += step }
                if code & 2 != 0 { magnitude += step >> 1 }
                if code & 1 != 0 { magnitude += step >> 2 }
                prediction = min(32767, max(-32768, prediction + (code & 8 == 0 ? magnitude : -magnitude)))
                index = min(88, max(0, index + offsets[code & 7]))
                samples.append(Int16(prediction).littleEndian)
            }
        }
        return samples.withUnsafeBytes { Data($0) }
    }
}

struct LMCVoiceReceiver {
    private(set) var deadline: ContinuousClock.Instant?
    private(set) var awaiting: UInt32?
    private var last: UInt32 = 0
    private var index: UInt16 = 0
    private var audio = Data()

    mutating func accept(_ payload: Data, now: ContinuousClock.Instant = .now) throws -> (turn: UInt32, pcm: Data)? {
        guard (8...421).contains(payload.count), last < .max, awaiting == nil,
              deadline.map({ now < $0 }) ?? true else { throw LMCError.invalid }
        let turn = LMCBytes.number(payload, 0, as: UInt32.self)
        let final = payload[payload.startIndex + 6]
        guard turn == last + 1, index == LMCBytes.number(payload, 4, as: UInt16.self), final <= 1,
              audio.count + payload.count - 7 <= 64000 else { throw LMCError.invalid }
        if index == 0 { deadline = now.advanced(by: .seconds(60)) }
        audio += payload.dropFirst(7)
        index += 1
        guard final == 1 else { return nil }
        guard audio.count >= 2400 else { throw LMCError.invalid }
        defer { audio = Data() }
        awaiting = turn
        last = turn
        index = 0
        deadline = now.advanced(by: .seconds(85))
        return (turn, LMCIMA.decode(audio))
    }

    mutating func finish(turn: UInt32) {
        guard awaiting == turn else { return }
        awaiting = nil
        deadline = nil
    }

    static func chat(turn: UInt32, kind: UInt8, text: String) throws -> Data {
        guard (1...3).contains(kind), turn != 0 || kind != 3 else { throw LMCError.invalid }
        var bytes = Data()
        for ch in text {
            let output = ch.isNewline ? "\n" : String(ch)
            guard !output.unicodeScalars.contains(where: { $0.value != 10 && CharacterSet.controlCharacters.contains($0) })
                else { continue }
            if bytes.count + output.utf8.count > 420 {
                var prefix = String(decoding: bytes, as: UTF8.self)
                while prefix.utf8.count > 417 { prefix.removeLast() }
                bytes = Data((prefix + "…").utf8)
                break
            }
            bytes.append(contentsOf: output.utf8)
        }
        guard !bytes.isEmpty else { throw LMCError.invalid }
        return LMCBytes.be(turn) + Data([kind]) + bytes
    }
}
