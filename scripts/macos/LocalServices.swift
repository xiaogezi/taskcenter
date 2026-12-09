import Foundation
import os

enum ServiceHealth: String, Sendable {
    case checking = "检查中"
    case healthy = "运行中"
    case stopped = "已停止"
    case degraded = "异常"
    case unavailable = "无法检查"
}

struct ServiceStatus: Sendable {
    var health: ServiceHealth
    var detail = ""
}

enum ServiceAction: String, Sendable {
    case start = "启动"
    case restart = "重启"
}

struct ServiceAdapter: Sendable {
    let id: String
    let name: String
    let restartConfirmation: String?
    let probe: @Sendable () async -> ServiceStatus
    let actions: [ServiceAction: @Sendable () async throws -> Void]
}

struct ServiceRow {
    var status = ServiceStatus(health: .checking)
    var action: ServiceAction?
    var error: String?

    func canRun(_ action: ServiceAction) -> Bool {
        guard self.action == nil else { return false }
        switch (status.health, action) {
        case (.stopped, .start), (.healthy, .restart), (.degraded, .restart): return true
        default: return false
        }
    }
}

@MainActor
final class ServiceMonitor {
    let services: [ServiceAdapter]
    private(set) var rows: [String: ServiceRow] = [:]
    var onChange: ((String, ServiceRow) -> Void)?
    private var probes: [String: UUID] = [:]
    private let logger = Logger(subsystem: "com.taskcenter.local-services", category: "monitor")

    init(services: [ServiceAdapter]) {
        self.services = services
        for service in services {
            rows[service.id] = ServiceRow()
        }
    }

    func refresh() {
        for service in services where probes[service.id] == nil && rows[service.id]?.action == nil {
            let ticket = UUID()
            probes[service.id] = ticket
            Task {
                let status = await service.probe()
                guard probes[service.id] == ticket else { return }
                probes[service.id] = nil
                setStatus(status, for: service.id)
            }
        }
    }

    func perform(_ action: ServiceAction, on service: ServiceAdapter) {
        guard let run = service.actions[action], var row = rows[service.id], row.canRun(action) else { return }
        probes[service.id] = nil
        row.action = action
        row.error = nil
        update(row, for: service.id)
        logger.info("service=\(service.id, privacy: .public) action=\(action.rawValue, privacy: .public) result=started")
        Task {
            do {
                try await run()
            } catch {
                row.error = error.localizedDescription
            }
            row.status = await service.probe()
            if row.error == nil && row.status.health != .healthy {
                row.error = "操作已结束，健康复查未通过。"
            }
            row.action = nil
            update(row, for: service.id)
            let result = row.error == nil ? "healthy" : "failed"
            logger.info("service=\(service.id, privacy: .public) action=\(action.rawValue, privacy: .public) result=\(result, privacy: .public)")
        }
    }

    private func setStatus(_ status: ServiceStatus, for id: String) {
        guard var row = rows[id] else { return }
        if row.status.health != status.health {
            logger.info("service=\(id, privacy: .public) health=\(status.health.rawValue, privacy: .public)")
        }
        row.status = status
        update(row, for: id)
    }

    private func update(_ row: ServiceRow, for id: String) {
        rows[id] = row
        onChange?(id, row)
    }
}

struct ServiceCommand: Sendable {
    let executable: String
    let directory: String
    let arguments: [String]
    var allowTaskCenterDisruption = false

    func run(timeout: TimeInterval? = nil) async throws -> String {
        try await withCheckedThrowingContinuation { continuation in
            DispatchQueue.global(qos: .utility).async {
                let process = Process()
                process.executableURL = URL(fileURLWithPath: executable)
                process.currentDirectoryURL = URL(fileURLWithPath: directory)
                process.arguments = arguments
                var environment = ProcessInfo.processInfo.environment
                environment["PATH"] = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
                environment["TASKCENTER_ALLOW_SERVICE_DISRUPTION"] = allowTaskCenterDisruption ? "1" : nil
                process.environment = environment
                process.standardInput = FileHandle.nullDevice
                let output = Pipe()
                process.standardOutput = output
                process.standardError = output
                do {
                    try process.run()
                } catch {
                    continuation.resume(throwing: error)
                    return
                }
                let timer = DispatchWorkItem {
                    if process.isRunning { process.terminate() }
                }
                if let timeout {
                    DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + timeout, execute: timer)
                }
                let data = output.fileHandleForReading.readDataToEndOfFile()
                process.waitUntilExit()
                timer.cancel()
                let text = String(decoding: data, as: UTF8.self)
                if process.terminationStatus != 0 {
                    let detail = text.split(whereSeparator: \.isNewline).last.map(String.init) ?? "命令未完成"
                    continuation.resume(throwing: CommandFailure(
                        detail: String(detail.prefix(240)), exitCode: process.terminationStatus))
                } else {
                    continuation.resume(returning: text)
                }
            }
        }
    }
}

struct CommandFailure: LocalizedError {
    let detail: String
    let exitCode: Int32
    var errorDescription: String? { "\(detail)（退出码 \(exitCode)）" }
}

enum BuiltInServices {
    static func taskCenter(root: String) -> ServiceAdapter {
        @Sendable func command(_ args: [String], confirmedRestart: Bool = false) -> ServiceCommand {
            ServiceCommand(executable: "/bin/bash", directory: root,
                           arguments: [root + "/scripts/taskcenter-control.sh"] + args,
                           allowTaskCenterDisruption: confirmedRestart)
        }
        struct Status: Decodable {
            let control: Bool
            let web: Bool
            let managed: Bool
            let pid: Int?
        }
        return ServiceAdapter(id: "taskcenter", name: "TaskCenter",
                              restartConfirmation: "重启期间 Codex 的 TaskCenter 工具和门禁可能短暂不可用。",
                              probe: {
            do {
                let output = try await command(["status", "--json"]).run(timeout: 8)
                let status = try JSONDecoder().decode(Status.self, from: Data(output.utf8))
                let detail = "Web \(status.web ? "正常" : "无响应") · 控制面 \(status.control ? "正常" : "无响应")"
                if status.web && status.control && status.managed {
                    let process = status.pid.map { " · PID \($0)" } ?? ""
                    return ServiceStatus(health: .healthy, detail: detail + process)
                }
                if !status.web && !status.control && !status.managed {
                    return ServiceStatus(health: .stopped, detail: detail)
                }
                if !status.managed {
                    return ServiceStatus(health: .unavailable, detail: detail + " · 无法确认实例归属")
                }
                return ServiceStatus(health: .degraded, detail: detail)
            } catch {
                return ServiceStatus(health: .unavailable, detail: error.localizedDescription)
            }
        }, actions: [
            .start: { _ = try await command(["start"]).run() },
            .restart: { _ = try await command(["restart"], confirmedRestart: true).run() }
        ])
    }

    static func pca(root: String) -> ServiceAdapter {
        @Sendable func command(_ args: [String]) -> ServiceCommand {
            ServiceCommand(executable: root + "/scripts/mac-node.sh", directory: root,
                           arguments: ["scripts/pca-core.mjs"] + args)
        }
        struct CoreStatus: Decodable {
            let pid: Int
            let pending: Int
            let recovery_required: [Recovery]
            struct Recovery: Decodable {}
        }
        struct Paths: Decodable { let database: String }
        return ServiceAdapter(id: "pca", name: "PCA Core", restartConfirmation: nil, probe: {
            do {
                let output = try await command(["status"]).run(timeout: 8)
                let status = try JSONDecoder().decode(CoreStatus.self, from: Data(output.utf8))
                if !status.recovery_required.isEmpty {
                    return ServiceStatus(health: .degraded, detail: "\(status.recovery_required.count) 项操作待恢复")
                }
                return ServiceStatus(health: .healthy,
                                     detail: "PID \(status.pid) · \(status.pending) 项操作进行中")
            } catch let failure as CommandFailure where failure.detail.hasPrefix("connect ENOENT ")
                || failure.detail.hasPrefix("connect ECONNREFUSED ")
                || failure.detail.hasPrefix("ENOENT: no such file or directory, open ")
                    && failure.detail.contains("/operator-token") {
                do {
                    let output = try await command(["paths"]).run(timeout: 8)
                    let paths = try JSONDecoder().decode(Paths.self, from: Data(output.utf8))
                    _ = try FileManager.default.attributesOfItem(atPath: paths.database + ".core-owner.json")
                    return ServiceStatus(health: .degraded, detail: "Core 无响应，仍有 owner 记录")
                } catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile {
                    return ServiceStatus(health: .stopped, detail: "Core 未启动")
                } catch {
                    return ServiceStatus(health: .unavailable, detail: error.localizedDescription)
                }
            } catch {
                return ServiceStatus(health: .unavailable, detail: error.localizedDescription)
            }
        }, actions: [
            .start: { _ = try await command(["start"]).run() },
            .restart: { _ = try await command(["restart", "--wait"]).run() }
        ])
    }
}
