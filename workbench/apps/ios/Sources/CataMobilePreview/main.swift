import SwiftUI
import AppKit
import CataMobileCore
import CataMobileUI

// macOS developer harness for the same SwiftUI source. This is not an iOS
// simulator. App Store builds use AppleEntry/CataApp.swift and have no fixture UI.
@main struct CataMobilePreview: App {
    @State private var store: MobileStore
    @State private var previewWidth: CGFloat = 390
    @State private var previewHeight: CGFloat = 844
    @State private var scheme: ColorScheme = .light
    @State private var typeSize: DynamicTypeSize = .large
    init() {
        NSApplication.shared.setActivationPolicy(.regular)
        let url = URL(string: ProcessInfo.processInfo.environment["CATA_MOBILE_FIXTURE_URL"] ?? "http://127.0.0.1:8787")!
        let api = try! MobileAPI(baseURL: url, allowLoopbackHTTP: true, developmentCA: nil)
        _store = State(initialValue: MobileStore(service: api, vault: PreviewVault()))
    }
    var body: some Scene {
        WindowGroup("Cata iPhone · SwiftUI 开发预览") {
            MobileRoot(store: store, tab: Int(ProcessInfo.processInfo.environment["CATA_MOBILE_PREVIEW_TAB"] ?? "0") ?? 0, fixture: true)
                .frame(width: previewWidth, height: previewHeight)
                .preferredColorScheme(scheme)
                .environment(\.dynamicTypeSize, typeSize)
                .task {
                    NSApplication.shared.activate(ignoringOtherApps: true)
                    if ProcessInfo.processInfo.environment["CATA_MOBILE_AUTOLOGIN"] == "1" {
                        await store.login(email: "demo@cata.test", password: "cata-preview")
                    }
                    if ProcessInfo.processInfo.environment["CATA_MOBILE_PREVIEW_CHAT"] == "1",
                       let chat = store.conversations.first(where: { $0.title == "梳理新品发布的演示思路" }) {
                        store.select(chat)
                    }
                    if let path = ProcessInfo.processInfo.environment["CATA_MOBILE_SNAPSHOT"] {
                        try? await Task.sleep(for: .seconds(2))
                        saveSnapshot(path)
                    }
                }
        }.defaultSize(width: 390, height: 844).windowResizability(.contentSize)
        .commands {
            CommandMenu("布局检查") {
                Button("小屏 320 × 568") { previewWidth = 320; previewHeight = 568 }
                Button("标准屏 390 × 844") { previewWidth = 390; previewHeight = 844 }
                Button("大屏 430 × 932") { previewWidth = 430; previewHeight = 932 }
                Divider()
                Button("浅色模式") { scheme = .light }
                Button("深色模式") { scheme = .dark }
                Button("放大字体") { typeSize = .accessibility2 }
                Button("默认字体") { typeSize = .large }
                Divider()
                Button("保存当前界面") {
                    guard let path = ProcessInfo.processInfo.environment["CATA_MOBILE_SNAPSHOT"] else { return }
                    Task {
                        try? await Task.sleep(for: .milliseconds(300))
                        saveSnapshot(path)
                    }
                }
            }
        }
    }
    @MainActor private func saveSnapshot(_ path: String) {
        do {
            guard let view = NSApplication.shared.windows.first(where: { $0.contentView != nil && $0.isVisible })?.contentView,
                  let bitmap = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return }
            view.cacheDisplay(in: view.bounds, to: bitmap)
            try bitmap.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: path))
            print("Native SwiftUI macOS preview saved: \(path)")
        } catch { print("Preview snapshot failed: \(error.localizedDescription)") }
    }
}

private struct PreviewVault: SessionVault {
    func load() throws -> Session? { nil }
    func save(_ session: Session) throws {}
    func clear() throws {}
}
