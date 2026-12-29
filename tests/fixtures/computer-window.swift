import Cocoa
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
if let marker = ProcessInfo.processInfo.environment["LIGHTMAO_QA_ACTIVATED"] {
  _ = NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification,
                                             object: app, queue: .main) { _ in
    FileManager.default.createFile(atPath: marker, contents: nil)
  }
}
let window = NSWindow(contentRect: NSRect(x:180,y:220,width:330,height:145), styleMask:[.titled, .closable], backing:.buffered, defer:false)
window.title="LightMao QA 电脑操作"
let field = NSTextField(frame:NSRect(x:20,y:95,width:285,height:28))
field.stringValue="待修改";field.setAccessibilityLabel("样本文字")
window.contentView!.addSubview(field)
class Handler: NSObject {
  @objc func hit(_ sender: NSButton) { sender.title = sender.title == "已验证" ? "人工已处理" : "已验证" }
}
let h = Handler()
let btn = NSButton(title:"验证按钮",target:h,action:#selector(Handler.hit(_:)))
btn.frame=NSRect(x:20,y:35,width:120,height:32)
window.contentView!.addSubview(btn)
window.orderBack(nil)
Timer.scheduledTimer(withTimeInterval: 75, repeats: false) { _ in app.terminate(nil) }
app.run()
