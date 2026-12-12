import Foundation
import Observation

public struct ComposerDraft: Equatable, Sendable {
    public var text = ""
    public var files: [MobileFile] = []
    public init() {}
}

public struct ComposerContext: Sendable {
    fileprivate let generation: Int
    fileprivate let draftKey: String
}

@MainActor @Observable
public final class MobileStore {
    public private(set) var session: Session?
    public private(set) var conversations: [Conversation] = []
    public private(set) var projects: [Project] = []
    public private(set) var files: [MobileFile] = []
    public private(set) var nextCursor: String?
    public private(set) var isLoading = false
    public private(set) var isSending = false
    public private(set) var isUploading = false
    public private(set) var isRestoring = true
    public var errorMessage: String?
    public private(set) var connectionIssue: String?
    public var selectedId: String?
    public var projectId: String?
    public var drafts: [String: ComposerDraft] = [:]
    public var selectedConversation: Conversation? { conversations.first { $0.id == selectedId } }
    public var draftKey: String { selectedId ?? "new:\(projectId ?? "general")" }
    public var draft: ComposerDraft {
        get { drafts[draftKey] ?? ComposerDraft() }
        set { drafts[draftKey] = newValue }
    }
    public let configured: Bool
    @ObservationIgnored private let service: (any MobileService)?
    @ObservationIgnored private let vault: any SessionVault
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var pending: [String: Submission] = [:]
    private struct Submission {
        let draft: ComposerDraft
        let createId: String
        let sendId: String
    }

    public init(service: (any MobileService)?, vault: any SessionVault) {
        self.service = service
        self.vault = vault
        self.configured = service != nil
    }

    public func restore() async {
        defer { isRestoring = false }
        guard let service else { return }
        let epoch = generation
        do {
            guard let saved = try vault.load() else { return }
            guard saved.expiresAt > Date() else { try vault.clear(); return }
            let account = try await service.account(token: saved.accessToken)
            guard epoch == generation else { return }
            guard account.id == saved.account.id else { try vault.clear(); throw MobileError.signedOut }
            session = saved
            await refresh()
        } catch { handle(error, epoch: epoch) }
    }

    public func login(email: String, password: String) async {
        guard let service else { errorMessage = MobileError.unconfigured.localizedDescription; return }
        guard !isLoading else { return }
        isLoading = true
        errorMessage = nil
        let epoch = generation
        defer { if epoch == generation { isLoading = false } }
        do {
            let received = try await service.login(email: email.trimmingCharacters(in: .whitespacesAndNewlines), password: password)
            guard epoch == generation else { return }
            guard !received.accessToken.isEmpty, received.expiresAt > Date(), !received.account.id.isEmpty else {
                throw MobileError.invalidResponse
            }
            try vault.save(received)
            session = received
            await refresh()
        } catch { handle(error, epoch: epoch) }
    }

    public func logout() async {
        let token = session?.accessToken
        reset()
        let epoch = generation
        do { try vault.clear() }
        catch { errorMessage = error.localizedDescription }
        if let token, let service {
            do { try await service.logout(token: token) }
            catch {
                if epoch == generation {
                    errorMessage = "本机已退出，远端会话注销未确认。请联网后在账号管理中撤销设备。"
                }
            }
        }
    }

    public func refresh() async {
        guard let token = session?.accessToken, let service else { return }
        let epoch = generation
        do {
            async let chatPage = service.conversations(token: token, cursor: nil)
            async let projectPage = service.projects(token: token)
            async let filePage = service.files(token: token)
            let (chats, projectResults, fileResults) = try await (chatPage, projectPage, filePage)
            guard epoch == generation else { return }
            // Preserve newer accepted mutations when an earlier list response arrives late.
            for chat in chats.data { merge(chat) }
            nextCursor = chats.nextCursor
            projects = projectResults.data
            files = fileResults.data
        } catch { handle(error, epoch: epoch) }
    }

    public func loadMore() async {
        guard let nextCursor, !isLoading, let token = session?.accessToken, let service else { return }
        let epoch = generation
        isLoading = true
        defer { if epoch == generation { isLoading = false } }
        do {
            let page = try await service.conversations(token: token, cursor: nextCursor)
            guard epoch == generation else { return }
            for chat in page.data { merge(chat) }
            self.nextCursor = page.nextCursor
        } catch { handle(error, epoch: epoch) }
    }

    public func newConversation(project: String? = nil) {
        selectedId = nil
        projectId = project
    }
    public func composerContext() -> ComposerContext {
        ComposerContext(generation: generation, draftKey: draftKey)
    }
    public func select(_ conversation: Conversation) {
        selectedId = conversation.id
        projectId = conversation.projectId
    }

    public func send() async {
        guard let service, let token = session?.accessToken, !isSending, !isUploading,
              selectedConversation?.isRunning != true else { return }
        let key = draftKey
        let submitted = draft
        guard !submitted.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !submitted.files.isEmpty else { return }
        let epoch = generation
        let originalProject = projectId
        var threadId = selectedId
        // A transport timeout has an unknown outcome. The same unchanged draft retries
        // using the same mutation identity; it never automatically starts a second turn.
        let operation: Submission
        if let previous = pending[key], previous.draft == submitted { operation = previous }
        else {
            operation = Submission(draft: submitted, createId: UUID().uuidString, sendId: UUID().uuidString)
            pending[key] = operation
        }
        isSending = true
        errorMessage = nil
        defer { if epoch == generation { isSending = false } }
        do {
            if threadId == nil {
                let created = try await service.createConversation(projectId: originalProject, requestId: operation.createId, token: token)
                guard epoch == generation else { return }
                merge(created)
                threadId = created.id
                // Bind a recovered create receipt to this draft, including retries.
                pending[created.id] = operation
                if draftKey == key {
                    let currentDraft = drafts.removeValue(forKey: key) ?? submitted
                    selectedId = created.id
                    drafts[created.id] = currentDraft
                    pending.removeValue(forKey: key)
                }
            }
            guard let threadId else { throw MobileError.invalidResponse }
            let result = try await service.send(threadId: threadId, text: submitted.text, fileIds: submitted.files.map(\.id),
                                                requestId: operation.sendId, token: token)
            guard epoch == generation else { return }
            guard result.id == threadId else { throw MobileError.invalidResponse }
            merge(result)
            for draftId in Set([key, threadId]) {
                if drafts[draftId] == submitted { drafts.removeValue(forKey: draftId) }
                pending.removeValue(forKey: draftId)
            }
        } catch { handle(error, epoch: epoch) }
    }

    public func poll(id: String) async {
        guard let service, let token = session?.accessToken else { return }
        let epoch = generation
        do {
            let result = try await service.conversation(id: id, token: token)
            guard epoch == generation else { return }
            guard result.id == id else { throw MobileError.invalidResponse }
            merge(result)
            connectionIssue = nil
        } catch is CancellationError { }
        catch let error as URLError where error.code == .cancelled { }
        catch {
            guard epoch == generation else { return }
            if error as? MobileError == .signedOut { handle(error, epoch: epoch) }
            else { connectionIssue = "连接暂时中断，正在重试。" }
        }
    }

    public func stop() async {
        guard let service, let token = session?.accessToken, let chat = selectedConversation,
              let turn = chat.turn, turn.state.isActive else { return }
        let epoch = generation
        do {
            let result = try await service.stop(threadId: chat.id, turnId: turn.id, requestId: UUID().uuidString, token: token)
            guard epoch == generation else { return }
            guard result.id == chat.id else { throw MobileError.invalidResponse }
            merge(result)
        } catch { handle(error, epoch: epoch) }
    }

    public func upload(name: String, mediaType: String, data: Data, context: ComposerContext? = nil) async {
        if let context, context.generation != generation { return }
        guard let service, let token = session?.accessToken, !isUploading else { return }
        let key = context?.draftKey ?? draftKey
        guard (drafts[key]?.files.count ?? 0) < 8 else { errorMessage = "每条消息最多附加 8 个文件。"; return }
        let epoch = generation
        isUploading = true
        defer { if epoch == generation { isUploading = false } }
        do {
            let file = try await service.upload(name: name, mediaType: mediaType, data: data, requestId: UUID().uuidString, token: token)
            guard epoch == generation else { return }
            var captured = drafts[key] ?? ComposerDraft()
            captured.files.append(file)
            drafts[key] = captured
            files.insert(file, at: 0)
        } catch { handle(error, epoch: epoch) }
    }

    public func download(_ file: MobileFile) async throws -> Data {
        guard let service, let token = session?.accessToken else { throw MobileError.signedOut }
        let epoch = generation
        do {
            let data = try await service.download(id: file.id, token: token)
            guard epoch == generation else { throw CancellationError() }
            return data
        } catch {
            if error as? MobileError == .signedOut { handle(error, epoch: epoch) }
            throw error
        }
    }

    private func merge(_ chat: Conversation) {
        if let index = conversations.firstIndex(where: { $0.id == chat.id }) {
            guard chat.revision >= conversations[index].revision else { return }
            conversations[index] = chat
        } else { conversations.append(chat) }
        conversations.sort { $0.updatedAt > $1.updatedAt }
    }
    private func handle(_ error: Error, epoch: Int) {
        guard epoch == generation else { return }
        if error as? MobileError == .signedOut {
            reset()
            do { try vault.clear() } catch { errorMessage = error.localizedDescription; return }
        }
        errorMessage = error.localizedDescription
    }
    private func reset() {
        generation += 1
        session = nil
        conversations = []
        projects = []
        files = []
        drafts = [:]
        pending = [:]
        nextCursor = nil
        selectedId = nil
        projectId = nil
        isSending = false
        isUploading = false
        isLoading = false
        errorMessage = nil
        connectionIssue = nil
    }
}
