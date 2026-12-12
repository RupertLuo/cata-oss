import AppKit
import Darwin
import UniformTypeIdentifiers

// The extension receives only files explicitly shared by the user. It never
// reads WeChat storage, expands archives, or starts an Agent turn.
@objc(CataShareViewController)
final class ShareViewController: NSViewController {
    private var started = false
    private let status = NSTextField(wrappingLabelWithString: "正在接收文件…")

    override func loadView() {
        view = NSView(frame: NSRect(x: 0, y: 0, width: 360, height: 100))
        status.frame = NSRect(x: 20, y: 20, width: 320, height: 60)
        view.addSubview(status)
    }

    override func viewDidAppear() {
        super.viewDidAppear()
        guard !started, let context = extensionContext else { return }
        started = true
        Task { @MainActor in
            do {
                try await receive(context)
                context.completeRequest(returningItems: nil)
            } catch {
                status.stringValue = "无法接收：\(error.localizedDescription)\n请关闭此窗口后重新转发。"
            }
        }
    }

    private func receive(_ context: NSExtensionContext) async throws {
        let providers = (context.inputItems as? [NSExtensionItem] ?? []).flatMap { $0.attachments ?? [] }
        guard (1...32).contains(providers.count) else { throw failure("每次支持 1–32 个文件。") }
        guard let relative = Bundle.main.object(forInfoDictionaryKey: "CataShareInboxPath") as? String,
              relative.hasPrefix("Library/Application Support/CataShare/"),
              !relative.split(separator: "/").contains(".."),
              let home = getpwuid(getuid())?.pointee.pw_dir else { throw failure("分享入口配置无效。") }
        let root = URL(fileURLWithPath: String(cString: home)).appendingPathComponent(relative)
        let manager = FileManager.default
        guard root.resolvingSymlinksInPath().standardizedFileURL == root.standardizedFileURL else { throw failure("分享目录不能是符号链接。") }
        try manager.createDirectory(at: root, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let id = UUID().uuidString.lowercased()
        let staging = root.appendingPathComponent("\(id).partial", isDirectory: true)
        try manager.createDirectory(at: staging, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        var committed = false
        defer { if !committed { try? manager.removeItem(at: staging) } }
        var files: [[String: Any]] = []
        var total: Int64 = 0
        for (index, provider) in providers.enumerated() {
            // Prefer an actual file representation over public.file-url, whose
            // value can point into the exporting app's private container.
            guard let type = provider.registeredTypeIdentifiers.first(where: {
                $0 != UTType.fileURL.identifier && (UTType($0)?.conforms(to: .data) ?? false)
            }) else { throw failure("请选择聊天记录归档或文件。") }
            let copied = try await copy(provider, type: type, index: index, into: staging)
            total += copied.size
            guard total <= 256 * 1024 * 1024 else { throw failure("一次转发的文件总计不能超过 256 MiB。") }
            files.append(["name": copied.name, "relativePath": copied.path, "size": copied.size])
        }
        let manifest: [String: Any] = ["version": 1, "id": id, "createdAt": ISO8601DateFormatter().string(from: Date()), "files": files]
        try JSONSerialization.data(withJSONObject: manifest).write(to: staging.appendingPathComponent("manifest.json"), options: .atomic)
        try manager.moveItem(at: staging, to: root.appendingPathComponent(id, isDirectory: true))
        committed = true
        // The containing bundle is derived from this extension, never selected
        // by a global bundle-ID lookup that could activate another installation.
        let app = Bundle.main.bundleURL.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        guard app.pathExtension == "app" else { throw failure("文件已保存，请手动打开 Cata。") }
        let options = NSWorkspace.OpenConfiguration()
        options.activates = true
        NSWorkspace.shared.openApplication(at: app, configuration: options, completionHandler: nil)
    }

    private struct CopiedFile: Sendable { let name: String; let path: String; let size: Int64 }

    private func copy(_ provider: NSItemProvider, type: String, index: Int, into staging: URL) async throws -> CopiedFile {
        let suggested = provider.suggestedName
        return try await withCheckedThrowingContinuation { continuation in
            provider.loadFileRepresentation(forTypeIdentifier: type) { source, error in
                if let error { continuation.resume(throwing: error); return }
                do {
                    guard let source else { throw NSError(domain: "CataShare", code: 1, userInfo: [NSLocalizedDescriptionKey: "微信没有提供文件。"]) }
                    let scoped = source.startAccessingSecurityScopedResource()
                    defer { if scoped { source.stopAccessingSecurityScopedResource() } }
                    let values = try source.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
                    guard values.isRegularFile == true, values.isSymbolicLink != true,
                          let size = values.fileSize, size <= 48 * 1024 * 1024 else {
                        throw NSError(domain: "CataShare", code: 2, userInfo: [NSLocalizedDescriptionKey: "每个文件必须是普通文件，且不超过 48 MiB。请减少所选消息后重试。"])
                    }
                    var name = ((suggested?.isEmpty == false ? suggested! : source.lastPathComponent) as NSString).lastPathComponent
                    name = name.replacingOccurrences(of: "\\", with: "_").replacingOccurrences(of: ":", with: "_")
                    if name.isEmpty || name == "." || name == ".." { name = "聊天记录" }
                    if (name as NSString).pathExtension.isEmpty, let suffix = UTType(type)?.preferredFilenameExtension { name += ".\(suffix)" }
                    let directory = staging.appendingPathComponent(String(index), isDirectory: true)
                    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
                    let target = directory.appendingPathComponent(name)
                    // Must finish copying before this callback returns: the
                    // system removes source immediately afterwards.
                    try FileManager.default.copyItem(at: source, to: target)
                    try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: target.path)
                    let actual = try target.resourceValues(forKeys: [.fileSizeKey]).fileSize
                    guard actual == size else { throw NSError(domain: "CataShare", code: 3, userInfo: [NSLocalizedDescriptionKey: "文件在接收期间发生变化，请重试。"]) }
                    continuation.resume(returning: CopiedFile(name: name, path: "\(index)/\(name)", size: Int64(size)))
                } catch { continuation.resume(throwing: error) }
            }
        }
    }

    private func failure(_ message: String) -> NSError {
        NSError(domain: "CataShare", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }
}
