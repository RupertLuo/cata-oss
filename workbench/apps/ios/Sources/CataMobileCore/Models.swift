import Foundation

// Mobile API is a separate, account-authorized contract. Desktop Local Capability
// and arbitrary desktop paths must never enter this protocol.
public struct Account: Codable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let email: String
}

public struct Session: Codable, Equatable, Sendable {
    public let account: Account
    public let accessToken: String
    public let expiresAt: Date
}

public struct Project: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let detail: String
}

public enum TurnState: String, Codable, Sendable {
    case queued, inProgress, completed, interrupted, failed
    public var isActive: Bool { self == .queued || self == .inProgress }
    public var label: String {
        switch self {
        case .queued: "排队中"
        case .inProgress: "正在处理"
        case .completed: "已完成"
        case .interrupted: "已停止"
        case .failed: "执行失败"
        }
    }
}

public struct MobileFile: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let mediaType: String
    public let byteCount: Int
    public let createdAt: Date
    public var sizeLabel: String {
        ByteCountFormatter.string(fromByteCount: Int64(byteCount), countStyle: .file)
    }
    public var symbol: String {
        if mediaType.hasPrefix("image/") { return "photo" }
        switch (name as NSString).pathExtension.lowercased() {
        case "pdf": return "doc.richtext"
        case "xlsx", "csv": return "tablecells"
        case "pptx": return "rectangle.on.rectangle"
        default: return "doc.text"
        }
    }
}

public struct Message: Codable, Identifiable, Equatable, Sendable {
    public enum Role: String, Codable, Sendable { case user, assistant }
    public let id: String
    public let role: Role
    public let text: String
    public let files: [MobileFile]
}

public struct ActiveTurn: Codable, Equatable, Sendable {
    public let id: String
    public let state: TurnState
    public let detail: String?
}

public struct Conversation: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public let revision: Int
    public let title: String
    public let projectId: String?
    public let updatedAt: Date
    public let messages: [Message]
    public let turn: ActiveTurn?
    public var isRunning: Bool { turn?.state.isActive == true }
}

public struct Page<Value: Codable & Sendable>: Codable, Sendable {
    public let data: [Value]
    public let nextCursor: String?
}

public enum MobileError: Error, LocalizedError, Equatable, Sendable {
    case unconfigured, insecureService, invalidResponse, signedOut, fileTooLarge
    case service(String, String)
    public var errorDescription: String? {
        switch self {
        case .unconfigured: "此版本尚未连接 Cata 云端服务。"
        case .insecureService: "Cata 服务必须使用 HTTPS 安全连接。"
        case .invalidResponse: "服务返回了无法识别的数据，请稍后重试。"
        case .signedOut: "登录已过期，请重新登录。"
        case .fileTooLarge: "每个文件最多支持 20 MB。"
        case .service(_, let message): message
        }
    }
}

public enum Wire {
    public static func encoder() -> JSONEncoder {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        return encoder
    }
    public static func decoder() -> JSONDecoder {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return decoder
    }
}
