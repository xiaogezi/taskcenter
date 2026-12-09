import AppKit

@MainActor
final class LocalServicesApp: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private struct Items {
        let service: NSMenuItem
        let detail: NSMenuItem
        let error: NSMenuItem
        let actions: [ServiceAction: NSMenuItem]
    }

    private let monitor: ServiceMonitor
    private var items: [String: Items] = [:]
    private var statusItem: NSStatusItem?
    private var timer: Timer?

    init(services: [ServiceAdapter]) {
        monitor = ServiceMonitor(services: services)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let menu = NSMenu()
        menu.autoenablesItems = false
        menu.delegate = self
        for service in monitor.services {
            let item = NSMenuItem(title: service.name, action: nil, keyEquivalent: "")
            let submenu = NSMenu()
            submenu.autoenablesItems = false
            let detail = NSMenuItem(title: "", action: nil, keyEquivalent: "")
            let error = NSMenuItem(title: "", action: nil, keyEquivalent: "")
            detail.isEnabled = false
            error.isEnabled = false
            submenu.addItem(detail)
            submenu.addItem(error)
            submenu.addItem(.separator())
            var actions: [ServiceAction: NSMenuItem] = [:]
            for action in [ServiceAction.start, .restart] where service.actions[action] != nil {
                let entry = NSMenuItem(title: action.rawValue, action: #selector(runServiceAction(_:)), keyEquivalent: "")
                entry.target = self
                entry.representedObject = MenuCommand(service: service, action: action)
                submenu.addItem(entry)
                actions[action] = entry
            }
            item.submenu = submenu
            menu.addItem(item)
            items[service.id] = Items(service: item, detail: detail, error: error, actions: actions)
            if let row = monitor.rows[service.id] { render(service.id, row: row) }
        }
        menu.addItem(.separator())
        let refresh = NSMenuItem(title: "刷新状态", action: #selector(refreshStatus), keyEquivalent: "r")
        refresh.target = self
        menu.addItem(refresh)
        menu.addItem(withTitle: "退出 LocalApp", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let icon = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        icon.menu = menu
        statusItem = icon
        monitor.onChange = { [weak self] id, row in
            self?.render(id, row: row)
            self?.updateIcon()
        }
        updateIcon()
        refreshStatus()
        timer = Timer.scheduledTimer(withTimeInterval: 15, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.refreshStatus() }
        }
    }

    func menuWillOpen(_ menu: NSMenu) { refreshStatus() }

    @objc private func refreshStatus() { monitor.refresh() }

    @objc private func runServiceAction(_ sender: NSMenuItem) {
        guard let request = sender.representedObject as? MenuCommand else { return }
        if request.action == .restart, let confirmation = request.service.restartConfirmation {
            let alert = NSAlert()
            alert.messageText = "重启 \(request.service.name)？"
            alert.informativeText = confirmation
            let cancel = alert.addButton(withTitle: "取消")
            cancel.keyEquivalent = "\r"
            let restart = alert.addButton(withTitle: "重启")
            restart.keyEquivalent = ""
            NSApp.activate(ignoringOtherApps: true)
            guard alert.runModal() == .alertSecondButtonReturn else { return }
        }
        monitor.perform(request.action, on: request.service)
    }

    private func render(_ id: String, row: ServiceRow) {
        guard let item = items[id], let service = monitor.services.first(where: { $0.id == id }) else { return }
        let status = row.action.map { "\($0.rawValue)中" } ?? row.status.health.rawValue
        item.service.title = "\(service.name) · \(status)"
        item.detail.title = row.status.detail.isEmpty ? status : row.status.detail
        item.error.title = row.error ?? ""
        item.error.isHidden = row.error == nil
        for (action, entry) in item.actions { entry.isEnabled = row.canRun(action) }
    }

    private func updateIcon() {
        let summary = monitor.services.compactMap { service in
            monitor.rows[service.id].map { "\(service.name) \($0.action?.rawValue ?? $0.status.health.rawValue)" }
        }.joined(separator: "，")
        let needsAttention = monitor.rows.values.contains {
            $0.error != nil || $0.status.health != .healthy && $0.status.health != .checking
        }
        let symbol = needsAttention ? "exclamationmark.circle.fill" : "server.rack"
        let colors: [NSColor] = needsAttention ? [.systemOrange] : [.systemCyan, .systemBlue]
        let appearance = NSImage.SymbolConfiguration(pointSize: 15, weight: .semibold)
            .applying(.init(paletteColors: colors))
        let icon = NSImage(systemSymbolName: symbol, accessibilityDescription: "LocalApp")?
            .withSymbolConfiguration(appearance)
        icon?.isTemplate = false
        statusItem?.button?.image = icon
        statusItem?.button?.toolTip = summary
        statusItem?.button?.setAccessibilityLabel("LocalApp，" + summary)
    }

    private struct MenuCommand {
        let service: ServiceAdapter
        let action: ServiceAction
    }
}

@main
struct LocalServicesMain {
    @MainActor
    static func main() async {
        guard let taskCenter = Bundle.main.object(forInfoDictionaryKey: "TaskCenterProjectRoot") as? String,
              let pca = Bundle.main.object(forInfoDictionaryKey: "PCAProjectRoot") as? String else {
            fputs("LocalApp 缺少服务安装路径。\n", stderr)
            exit(1)
        }
        let services = [BuiltInServices.taskCenter(root: taskCenter), BuiltInServices.pca(root: pca)]
        if CommandLine.arguments.dropFirst() == ["--check"] {
            await withTaskGroup(of: (String, ServiceStatus).self) { group in
                for service in services {
                    group.addTask { (service.name, await service.probe()) }
                }
                for await (name, status) in group {
                    print("\(name)\t\(status.health.rawValue)\t\(status.detail)")
                }
            }
            return
        }
        let delegate = LocalServicesApp(services: services)
        let app = NSApplication.shared
        app.delegate = delegate
        withExtendedLifetime(delegate) { app.run() }
    }
}
