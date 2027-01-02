// System pairing and the app-specific LMC1 registration are independent.
// The peripheral enforces LE Secure Connections, authenticated CCCD and RX.
import CoreBluetooth
import CryptoKit
import Foundation
import Security

enum LMCEvent {
    case status(String)
    case device(id: String, name: String, known: Bool)
    case verify(String)
    case ready(profileRev: UInt32, caps: UInt16)
    case voice(turn: UInt32, pcm: Data)
    case command(LMCCommand)
    case query(id: String)
    case profileResult(id: String, phase: UInt8, code: UInt8)
    case disconnected(String)
    case error(String)
}

private enum LMCCredentials {
    static func query(_ id: String?) -> [String: Any] {
        var q: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "dev.lightmao.card.lmc1",
            kSecAttrSynchronizable as String: false
        ]
        if let id { q[kSecAttrAccount as String] = id }
        return q
    }

    static func known() throws -> [String] {
        var q = query(nil)
        q[kSecReturnAttributes as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitAll
        var value: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &value)
        if status == errSecItemNotFound { return [] }
        guard status == errSecSuccess, let items = value as? [[String: Any]] else { throw LMCError.storage }
        return items.compactMap { $0[kSecAttrAccount as String] as? String }
    }

    static func load(_ id: String) throws -> Data? {
        var q = query(id)
        q[kSecReturnData as String] = true
        var value: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &value)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = value as? Data, data.count == 32 else { throw LMCError.storage }
        return data
    }

    static func insert(_ data: Data, id: String) throws {
        var q = query(id)
        q[kSecValueData as String] = data
        q[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        guard SecItemAdd(q as CFDictionary, nil) == errSecSuccess else { throw LMCError.storage }
    }

    static func forget(_ id: String) throws {
        let result = SecItemDelete(query(id) as CFDictionary)
        guard result == errSecSuccess || result == errSecItemNotFound else { throw LMCError.storage }
    }
}

@MainActor
final class LMCCentral: NSObject, @preconcurrency CBCentralManagerDelegate, @preconcurrency CBPeripheralDelegate {
    private static let service = CBUUID(string: "6d70427e-fb28-4112-96cf-1e9822000bbe")
    private static let rxID = CBUUID(string: "6d70427f-fb28-4112-96cf-1e9822000bbe")
    private static let txID = CBUUID(string: "6d704280-fb28-4112-96cf-1e9822000bbe")
    private let kind: UInt8
    var event: ((LMCEvent) -> Void)?
    private var central: CBCentralManager?
    private var devices: [String: CBPeripheral] = [:]
    private var known = Set<String>()
    private var scanning = false
    private var peer: CBPeripheral?
    private var rx, tx: CBCharacteristic?
    private var tick: Task<Void, Never>?
    private var generation = 0
    private enum Stage { case idle, connecting, subscribing, challenge, proof, approval, ready, active }
    private var stage: Stage = .idle
    private var deadline: ContinuousClock.Instant?
    private var retrySubscription: ContinuousClock.Instant?
    private var key = Data()
    private var registering = false
    private var confirmed = false
    private var hello = Data()
    private var auth: LMCAuth?
    private var limit = 20
    private var caps: UInt16 = 0
    private var assembler = LMCFragments()
    private var voice = LMCVoiceReceiver()
    private var enabled = false
    private var transcribed = false
    private var mid: UInt8 = 0
    private var frames: [Data] = []
    private var writeDeadline: ContinuousClock.Instant?
    private var pingAt = ContinuousClock.now
    private var revision: UInt32 = 0
    private var profileID: String?
    private var profileDeadline: ContinuousClock.Instant?
    private enum Outgoing {
        case raw(Data, Int), signed(UInt8, Data), snapshot(LMCState, ContinuousClock.Instant)
    }
    private var pending: [Outgoing] = []

    init(kind: UInt8) {
        self.kind = kind
        super.init()
    }

    func scan() {
        guard peer == nil else { return }
        do { known = Set(try LMCCredentials.known()) } catch {
            event?(.error("无法读取钥匙串，请解锁后重试。"))
            return
        }
        devices.removeAll()
        scanning = true
        for id in known { event?(.device(id: id, name: "已登记的轻喵卡", known: true)) }
        if let central {
            centralManagerDidUpdateState(central)
        } else {
            central = CBCentralManager(delegate: self, queue: .main,
                                       options: [CBCentralManagerOptionShowPowerAlertKey: false])
        }
    }

    func centralManagerDidUpdateState(_ manager: CBCentralManager) {
        guard manager === central else { return }
        switch manager.state {
        case .poweredOn:
            guard scanning else { return }
            manager.scanForPeripherals(withServices: [Self.service])
            event?(.status("正在搜索附近的轻喵卡…"))
            deadline = .now.advanced(by: .seconds(15))
            startTimer()
        case .unauthorized: finish("请在系统隐私设置中允许轻喵访问蓝牙。")
        case .poweredOff: finish("蓝牙已关闭，请先开启蓝牙。")
        case .unsupported: finish("当前设备不支持低功耗蓝牙。")
        case .unknown, .resetting:
            if peer != nil { finish("蓝牙已重置，请重新连接。") }
        @unknown default: finish("蓝牙暂时不可用。")
        }
    }

    func centralManager(_ manager: CBCentralManager, didDiscover peripheral: CBPeripheral,
                        advertisementData: [String: Any], rssi RSSI: NSNumber) {
        guard manager === central, scanning, devices.count < 32 else { return }
        let id = peripheral.identifier.uuidString
        guard devices[id] == nil else { return }
        devices[id] = peripheral
        event?(.device(id: id, name: "轻喵卡 · " + id.suffix(4), known: known.contains(id)))
    }

    func connect(id: String) {
        guard stage == .idle, let central, central.state == .poweredOn, let uuid = UUID(uuidString: id),
              let p = devices[id] ?? (known.contains(id) ? central.retrievePeripherals(withIdentifiers: [uuid]).first : nil)
        else { event?(.error("请先搜索并选择可用的轻喵卡。")); return }
        do {
            let saved = try LMCCredentials.load(id)
            registering = saved == nil
            key = try saved ?? LMCBytes.random(32)
        } catch { event?(.error("无法使用钥匙串，请解锁后重试。")); return }
        scanning = false
        central.stopScan()
        stage = .connecting
        peer = p
        p.delegate = self
        deadline = .now.advanced(by: .seconds(60))
        startTimer()
        central.connect(p)
        event?(.status(registering ? "请在系统配对框输入卡片显示的六位数字。" : "正在验证已登记的轻喵卡…"))
    }

    func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
        guard central === self.central, peripheral === peer, stage == .connecting else { return }
        peripheral.discoverServices([Self.service])
    }

    func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) {
        if central === self.central, peripheral === peer { finish("连接失败，请在卡片上选中本机再重试。") }
    }

    func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?) {
        if central === self.central, peripheral === peer { finish("卡片已断开。若卡片已重启，请在双方忘记设备后重新登记。") }
    }

    func peripheral(_ p: CBPeripheral, didDiscoverServices error: Error?) {
        guard p === peer, stage == .connecting else { return }
        guard error == nil, let service = p.services?.first(where: { $0.uuid == Self.service })
        else { finish("找不到轻喵卡服务，请检查固件。"); return }
        p.discoverCharacteristics([Self.rxID, Self.txID], for: service)
    }

    func peripheral(_ p: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
        guard p === peer, stage == .connecting else { return }
        guard error == nil, let attributes = service.characteristics,
              let rx = attributes.first(where: { $0.uuid == Self.rxID && $0.properties.contains(.write) }),
              let tx = attributes.first(where: { $0.uuid == Self.txID && $0.properties.contains(.indicate) }),
              !tx.properties.contains(.notify)
        else { finish("卡片通信特征不兼容，请检查固件。"); return }
        self.rx = rx
        self.tx = tx
        stage = .subscribing
        p.setNotifyValue(true, for: tx)
    }

    func peripheral(_ p: CBPeripheral, didUpdateNotificationStateFor c: CBCharacteristic, error: Error?) {
        guard p === peer, c === tx else { return }
        guard stage == .subscribing else {
            if !c.isNotifying { finish("卡片订阅已失效。") }
            return
        }
        guard error == nil, c.isNotifying else {
            retrySubscription = .now.advanced(by: .seconds(1))
            return
        }
        retrySubscription = nil
        do {
            let budget = min(180, p.maximumWriteValueLength(for: .withResponse), p.maximumWriteValueLength(for: .withoutResponse))
            guard budget >= 20 else { throw LMCError.invalid }
            hello = Data([1,0,0,0,0])
            hello += try LMCBytes.random(16)
            hello += Data([kind, registering ? 1 : 0, 0, budget >= 100 ? 31 : 15, 0, UInt8(budget)])
            stage = .challenge
            enqueue(.raw(hello, 20))
        } catch { finish("无法开始安全握手。") }
    }

    func peripheral(_ p: CBPeripheral, didUpdateValueFor c: CBCharacteristic, error: Error?) {
        guard p === peer, c === tx else { return }
        guard error == nil, let data = c.value else { finish("蓝牙数据读取失败。"); return }
        do {
            if let packet = try assembler.accept(data, limit: limit) { try receive(packet) }
        } catch LMCError.storage { finish("无法登记到钥匙串，请忘记卡片后重新添加。") }
        catch { finish("卡片认证或通信失败，请检查固件与配对记录。") }
    }

    private func receive(_ packet: Data) throws {
        if stage == .challenge {
            guard packet.count == 25, packet.prefix(5) == Data([2,0,0,0,0]) else { throw LMCError.invalid }
            caps = LMCBytes.number(packet, 21, as: UInt16.self) & 31
            let remoteLimit = Int(LMCBytes.number(packet, 23, as: UInt16.self))
            guard (20...180).contains(remoteLimit), let localLimit = hello.last else { throw LMCError.invalid }
            limit = min(remoteLimit, Int(localLimit))
            if limit < 100 { caps &= 15 }
            auth = LMCAuth(key: SymmetricKey(data: key), hello: hello, challenge: packet)
            stage = .proof
            if registering {
                deadline = .now.advanced(by: .seconds(60))
                let digest = LMCBytes.hex(Data(SHA256.hash(data: key).prefix(4))).uppercased()
                enqueue(.raw(Data([3,0,0,0,0]) + key, limit))
                if stage == .proof { event?(.verify(digest)) }
            }
            return
        }
        guard let (type, payload) = try auth?.verify(packet) else { throw LMCError.invalid }
        switch (stage, type) {
        case (.proof, 4) where payload.isEmpty:
            stage = .approval
            if !registering || confirmed { open() }
        case (.ready, 6) where payload.count == 4:
            guard let peer else { throw LMCError.invalid }
            if registering { try LMCCredentials.insert(key, id: peer.identifier.uuidString) }
            key = Data()
            revision = LMCBytes.number(payload, 0, as: UInt32.self)
            deadline = nil
            stage = .active
            pingAt = .now.advanced(by: .seconds(8))
            event?(.ready(profileRev: revision, caps: caps))
        case (.active, 0x31) where caps & 16 != 0:
            guard enabled else { return }
            if let input = try voice.accept(payload) {
                transcribed = false
                event?(.voice(turn: input.turn, pcm: input.pcm))
            }
        case (.active, 0x12):
            event?(.command(try LMCCommand(payload: payload)))
        case (.active, 0x14) where payload.count == 16:
            event?(.query(id: LMCBytes.hex(payload)))
        case (.active, 0x13) where payload.count == 18:
            let id = LMCBytes.hex(payload.prefix(16))
            let phase = payload[16], code = payload[17]
            guard (1...4).contains(phase), code <= 9 else { throw LMCError.invalid }
            guard id == profileID else { return }
            if phase == 2 && code == 0 { revision += 1 }
            if phase != 1 { profileID = nil; profileDeadline = nil }
            event?(.profileResult(id: id, phase: phase, code: code))
            if phase == 4 || code == 1 { finish("名片版本需要核对，请重新连接。") }
        default: throw LMCError.invalid
        }
    }

    func confirm() {
        guard registering, stage == .proof || stage == .approval else { return }
        confirmed = true
        if stage == .approval { open() } else { event?(.status("请同时在卡片上确认摘要。")) }
    }

    private func open() {
        stage = .ready
        deadline = .now.advanced(by: .seconds(10))
        enqueue(.signed(5, LMCBytes.be(caps)))
    }

    func assistant(enabled: Bool) {
        guard stage == .active, caps & 16 != 0, enabled != self.enabled else { return }
        self.enabled = enabled
        if !enabled {
            pending.removeAll {
                if case .signed(let type, _) = $0 { return type == 0x30 || type == 0x32 }
                return false
            }
            if let turn = voice.awaiting {
                voice.finish(turn: turn)
            } else if voice.deadline != nil {
                finish("语音已撤销，请重新连接轻喵卡。")
                return
            }
        }
        enqueue(.signed(0x30, Data([enabled ? 1 : 0])))
    }

    func chat(turn: UInt32, kind: UInt8, text: String) {
        guard stage == .active, enabled, caps & 16 != 0 else { return }
        if turn == 0 {
            guard voice.awaiting == nil, voice.deadline == nil else { return }
        } else {
            guard voice.awaiting == turn, kind == 3 || kind == (transcribed ? 2 : 1) else { return }
        }
        guard let data = try? LMCVoiceReceiver.chat(turn: turn, kind: kind, text: text) else {
            if turn != 0 && kind != 3 { chat(turn: turn, kind: 3, text: "未收到有效内容。") }
            return
        }
        if turn != 0 {
            if kind == 1 { transcribed = true } else { voice.finish(turn: turn) }
        }
        enqueue(.signed(0x32, data))
    }

    func send(state: LMCState) {
        guard stage == .active, (try? state.encoded(caps: caps)) != nil else {
            event?(.error("卡片状态无效或能力不匹配。")); return
        }
        enqueue(.snapshot(state, .now))
    }

    func clear(reason: UInt8) {
        guard stage == .active, (1...5).contains(reason) else { return }
        pending.removeAll { if case .snapshot = $0 { return true }; return false }
        enqueue(.signed(0x11, Data([reason])))
    }

    func result(id: String, phase: UInt8, code: UInt8) {
        guard stage == .active, let bytes = try? LMCBytes.parse(id, 16), (1...4).contains(phase), code <= 9 else { return }
        enqueue(.signed(0x13, bytes + Data([phase, code])))
    }

    func profile(_ value: LMCProfile) {
        guard stage == .active, caps & 8 != 0, profileID == nil else { event?(.error("名片同步不可用或正在等待确认。")); return }
        guard let bytes = try? value.encoded(baseRev: revision) else { event?(.error(value.issue ?? "名片参数无效。")); return }
        profileID = value.id
        profileDeadline = .now.advanced(by: .seconds(65))
        enqueue(.signed(0x20, bytes))
    }

    private func enqueue(_ item: Outgoing) {
        guard pending.count < 12 else { finish("卡片通道拥堵，请重新连接。"); return }
        pending.append(item)
        pump()
    }

    private func pump() {
        guard let p = peer, let rx, writeDeadline == nil else { return }
        if frames.isEmpty {
            guard !pending.isEmpty else { return }
            let packet: Data
            var budget = limit
            do {
                switch pending.removeFirst() {
                case .raw(let bytes, let b): packet = bytes; budget = b
                case .signed(let type, let data):
                    guard let bytes = try auth?.sign(type: type, payload: data) else { throw LMCError.invalid }
                    packet = bytes
                case .snapshot(var state, let queued):
                    let remaining = Int(state.ttlMs) - Int(queued.duration(to: .now) / .milliseconds(1))
                    guard remaining >= 1000 else { throw LMCError.expired }
                    state.ttlMs = UInt16(remaining)
                    guard let bytes = try auth?.sign(type: 0x10, payload: state.encoded(caps: caps)) else { throw LMCError.invalid }
                    packet = bytes
                }
                frames = try LMCFragments.split(packet, mid: mid, limit: budget)
                mid &+= 1
            } catch { finish("卡片数据无效或状态已过期。"); return }
        }
        let frame = frames.removeFirst()
        guard p.maximumWriteValueLength(for: .withResponse) >= frame.count else { finish("蓝牙分片上限已改变。"); return }
        writeDeadline = .now.advanced(by: .seconds(5))
        p.writeValue(frame, for: rx, type: .withResponse)
    }

    func peripheral(_ p: CBPeripheral, didWriteValueFor c: CBCharacteristic, error: Error?) {
        guard p === peer, c === rx else { return }
        guard writeDeadline != nil, error == nil else { finish("卡片未收到数据，请重新连接。"); return }
        writeDeadline = nil
        pump()
    }

    private func startTimer() {
        tick?.cancel()
        let ticket = generation
        tick = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(250))
                guard !Task.isCancelled, let self, self.generation == ticket else { return }
                self.checkTime()
            }
        }
    }

    private func checkTime() {
        let now = ContinuousClock.now
        if let deadline, now >= deadline, scanning {
            central?.stopScan()
            scanning = false
            tick?.cancel()
            event?(.status(devices.isEmpty ? "附近未发现轻喵卡，请在卡片上选择添加设备。" : "搜索完成，请选择卡片。"))
            return
        }
        if let limit = voice.deadline, now >= limit {
            if let turn = voice.awaiting { chat(turn: turn, kind: 3, text: "助手暂时没有回应，请稍后再试。") }
            else { finish("语音上传超时，请重新连接轻喵卡。") }
            return
        }
        if [deadline, writeDeadline, assembler.deadline, profileDeadline].compactMap({ $0 }).contains(where: { now >= $0 }) {
            finish(profileID != nil ? "未收到名片保存结果，请重新连接并检查卡面。" : "卡片通信超时，请重新连接。")
        } else if let retrySubscription, now >= retrySubscription, let tx, stage == .subscribing {
            self.retrySubscription = nil
            peer?.setNotifyValue(true, for: tx)
        } else if stage == .active && now >= pingAt {
            pingAt = now.advanced(by: .seconds(8))
            enqueue(.signed(0x15, Data()))
        }
    }

    func forget(id: String) {
        guard UUID(uuidString: id)?.uuidString == id else {
            event?(.error("无效的配件编号。"))
            return
        }
        if id == peer?.identifier.uuidString { disconnect() }
        do {
            try LMCCredentials.forget(id)
            known.remove(id)
            event?(.status("本机登记已移除，请在卡片和系统蓝牙设置中忘记设备。"))
        } catch { event?(.error("移除登记失败，请解锁后重试。")) }
    }

    func disconnect() { finish("轻喵卡已断开。") }

    private func finish(_ message: String) {
        generation &+= 1
        tick?.cancel()
        tick = nil
        if central?.isScanning == true { central?.stopScan() }
        scanning = false
        // Do not reuse a manager across connections. A delayed disconnect or
        // didWrite callback must not belong to a new session on the same UUID.
        central?.delegate = nil
        if let peer {
            peer.delegate = nil
            if central?.state == .poweredOn { central?.cancelPeripheralConnection(peer) }
        }
        central = nil
        devices.removeAll()
        stage = .idle
        peer = nil
        rx = nil
        tx = nil
        deadline = nil
        retrySubscription = nil
        key = Data()
        auth = nil
        confirmed = false
        limit = 20
        mid = 0
        voice = LMCVoiceReceiver()
        enabled = false
        transcribed = false
        assembler = LMCFragments()
        pending.removeAll()
        frames.removeAll()
        writeDeadline = nil
        profileDeadline = nil
        profileID = nil
        event?(.disconnected(message))
    }
}
