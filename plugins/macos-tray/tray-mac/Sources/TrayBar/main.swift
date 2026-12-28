// TrayBar —— macos-tray 插件的 macOS 菜单栏 helper(源码分发,不预编译)。
//
// 职责边界:只做「显示 + 转发」。所有业务判断(并行工单计数、公网可达性实测、
// 重启/隧道命令怎么跑)都在 daemon 侧插件 `../index.ts` 里;本文件不查库、不猜配置。
//
// 行协议(NDJSON,一行一个 JSON 对象):
//   入站  {"t":"state","active":3,"done":12,"exposed":false,"panel":"http://127.0.0.1:7788/"}
//   入站  {"id":7,"ok":true,"secret":"…"}            // 动作回包;ok=false 时带 text
//   出站  {"id":7,"op":"action","action":"restart"}
//   出站  {"id":9,"op":"action","action":"expose","value":true}
//
// 安全边界:`token` 回包里的 `secret` 是**整份 daemon 受信令牌**,写进系统剪贴板后
// 任何本机进程都能读它,且会被通用剪贴板同步到同 Apple ID 的其他设备。这是插件作者
// 明确警告过、由使用者自行选择的行为;要关掉把 config 里 `token_action` 设为 false。

import AppKit
import Foundation

/// 菜单栏控制器:状态栏图标 + 下拉菜单 + stdio 行协议。
final class Tray: NSObject, NSMenuDelegate {
    private var item: NSStatusItem?
    private let menu = NSMenu()
    private var seq = 0
    private var stdinBuf = ""

    private var active = 0
    private var doneTotal = 0
    private var exposed = false
    private var panelURL = ""
    private var statusLine = ""
    private var statusExpiry = Date.distantPast

    // MARK: 装配

    func install() {
        let it = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        it.menu = menu
        item = it
        menu.delegate = self
        menu.autoenablesItems = false
        render()
        startStdin()
    }

    private func startStdin() {
        let stdin = FileHandle.standardInput
        stdin.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard !data.isEmpty else { return }
            guard let chunk = String(data: data, encoding: .utf8) else { return }
            self?.consume(chunk)
        }
    }

    // MARK: 渲染

    /// 状态栏标题:并行数直读,不藏进下拉里。
    private func titleText() -> String {
        var parts: [String] = []
        if active > 0 { parts.append("⚙\(active)") }
        if exposed { parts.append("⤴") }
        return parts.isEmpty ? "•" : parts.joined(separator: " ")
    }

    private func statusLineIfLive() -> String {
        return Date() < statusExpiry ? statusLine : ""
    }

    private func render() {
        guard let item = item else { return }
        var title = titleText()
        let live = statusLineIfLive()
        if !live.isEmpty { title = "\(title)  \(live)" }
        item.button?.title = title
        item.button?.toolTip = "cospi: 并行 \(active) · 已完成 \(doneTotal) · 公网\(exposed ? "可达" : "不可达")"

        menu.removeAllItems()

        let head = NSMenuItem(title: "并行 \(active) · 已完成 \(doneTotal)", action: nil, keyEquivalent: "")
        head.isEnabled = false
        menu.addItem(head)

        let panel = NSMenuItem(title: "打开 Panel", action: #selector(openPanel(_:)), keyEquivalent: "p")
        panel.target = self
        panel.isEnabled = !panelURL.isEmpty
        menu.addItem(panel)

        let restart = NSMenuItem(title: "重启服务", action: #selector(restart(_:)), keyEquivalent: "r")
        restart.target = self
        menu.addItem(restart)

        let expose = NSMenuItem(title: "公网可访问", action: #selector(toggleExpose(_:)), keyEquivalent: "")
        expose.target = self
        expose.state = exposed ? .on : .off
        menu.addItem(expose)

        let token = NSMenuItem(title: "复制 daemon token", action: #selector(copyToken(_:)), keyEquivalent: "")
        token.target = self
        menu.addItem(token)
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        render()
    }

    private func flash(_ text: String) {
        statusLine = text
        statusExpiry = Date().addingTimeInterval(6)
        render()
    }

    // MARK: 行协议

    /// 把 stdin 字节流按 \n 切行;残行留在缓冲区等下一片(管道不保证整行原子)。
    private func consume(_ chunk: String) {
        stdinBuf += chunk
        while let nl = stdinBuf.firstIndex(of: "\n") {
            let line = String(stdinBuf[stdinBuf.startIndex..<nl]).trimmingCharacters(in: .whitespacesAndNewlines)
            stdinBuf = String(stdinBuf[stdinBuf.index(after: nl)...])
            if !line.isEmpty { receive(line) }
        }
    }

    private func receive(_ line: String) {
        guard let data = line.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else { return }

        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            if let t = obj["t"] as? String, t == "state" {
                self.active = obj["active"] as? Int ?? 0
                self.doneTotal = obj["done"] as? Int ?? 0
                self.exposed = obj["exposed"] as? Bool ?? false
                self.panelURL = obj["panel"] as? String ?? ""
                self.render()
                return
            }
            guard obj["id"] != nil else { return }
            if let secret = obj["secret"] as? String, !secret.isEmpty {
                let pb = NSPasteboard.general
                pb.clearContents()
                let put = pb.setString(secret, forType: .string)
                self.flash(put ? "token 已入剪贴板" : "剪贴板写入失败")
                if !put { NSSound.beep() }
                return
            }
            if let ok = obj["ok"] as? Bool, !ok {
                self.flash("✗ " + (obj["text"] as? String ?? "失败"))
                NSSound.beep()
            }
        }
    }

    private func send(_ action: String, value: Any? = nil) {
        seq += 1
        var obj: [String: Any] = ["id": seq, "op": "action", "action": action]
        if let value = value { obj["value"] = value }
        guard let data = try? JSONSerialization.data(withJSONObject: obj),
              let line = String(data: data, encoding: .utf8)
        else { return }
        FileHandle.standardOutput.write(Data((line + "\n").utf8))
        FileHandle.standardOutput.synchronizeFile()
    }

    // MARK: 菜单动作

    @objc private func openPanel(_ sender: NSMenuItem) {
        guard !panelURL.isEmpty else { return }
        guard let url = URL(string: panelURL) else {
            flash("Panel 地址不合法")
            return
        }
        NSWorkspace.shared.open(url)
    }

    @objc private func restart(_ sender: NSMenuItem) {
        flash("重启中…")
        send("restart")
    }

    @objc private func toggleExpose(_ sender: NSMenuItem) {
        let want = !exposed
        exposed = want
        send("expose", value: want)
        render()
    }

    @objc private func copyToken(_ sender: NSMenuItem) {
        flash("取 token…")
        send("token")
    }
}

// 裸可执行文件(非 .app 包)要拿到 .accessory 策略才会出现状态栏图标并进入事件循环。
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let tray = Tray()
tray.install()
app.run()
