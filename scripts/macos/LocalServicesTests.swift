import Foundation

private enum TestError: LocalizedError {
    case refused
    var errorDescription: String? { "操作被服务保护拒绝" }
}

private actor Fixture {
    private(set) var starts = 0
    func start() { starts += 1 }
    func probe() -> ServiceStatus { ServiceStatus(health: starts == 0 ? .stopped : .healthy) }
}

@main
struct LocalServicesTests {
    @MainActor
    static func main() async throws {
        let fixture = Fixture()
        let third = ServiceAdapter(id: "third", name: "第三个服务", restartConfirmation: nil,
                                   probe: { await fixture.probe() }, actions: [
                                       .start: { await fixture.start() },
                                       .restart: { throw TestError.refused }
                                   ])
        let first = ServiceAdapter(id: "slow", name: "响应慢", restartConfirmation: nil,
                                   probe: {
                                       try? await Task.sleep(for: .seconds(1))
                                       return ServiceStatus(health: .unavailable)
                                   }, actions: [:])
        let second = ServiceAdapter(id: "running", name: "已运行", restartConfirmation: nil,
                                    probe: { ServiceStatus(health: .healthy) }, actions: [:])
        let monitor = ServiceMonitor(services: [first, second, third])
        monitor.refresh()
        try await wait { monitor.rows[third.id]?.status.health == .stopped }
        precondition(monitor.rows.count == 3)
        precondition(monitor.rows[first.id]?.status.health == .checking)
        precondition(monitor.rows[third.id]?.canRun(.start) == true)
        monitor.perform(.start, on: third)
        monitor.perform(.start, on: third)
        precondition(monitor.rows[third.id]?.action == .start)
        try await wait { monitor.rows[third.id]?.status.health == .healthy }
        let starts = await fixture.starts
        precondition(starts == 1)
        precondition(monitor.rows[third.id]?.canRun(.restart) == true)
        monitor.perform(.restart, on: third)
        try await wait { monitor.rows[third.id]?.error == TestError.refused.localizedDescription }
        precondition(monitor.rows[third.id]?.status.health == .healthy)
        try await wait { monitor.rows[first.id]?.status.health == .unavailable }
        precondition(monitor.rows[second.id]?.status.health == .healthy)
        print("第三服务注册、独立探测、启动防重、健康复查和重启拒绝均通过。")
    }

    @MainActor
    private static func wait(_ condition: () -> Bool) async throws {
        for _ in 0..<200 {
            if condition() { return }
            try await Task.sleep(for: .milliseconds(20))
        }
        preconditionFailure("未观察到预期状态")
    }
}
