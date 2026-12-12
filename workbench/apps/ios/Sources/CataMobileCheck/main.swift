import Foundation
import CataMobileCore

// Real HTTP integration check against the explicit loopback fixture, not a model
// quality or production-account test. Never prints session tokens or user text.
@main struct MobileCheck {
    static func main() async throws {
        let url = URL(string: CommandLine.arguments.dropFirst().first ?? "http://127.0.0.1:8787")!
        let environment = ProcessInfo.processInfo.environment
        let ca = try environment["CATA_TEST_CA_PATH"].map { try Data(contentsOf: URL(fileURLWithPath: $0)) }
        let password = environment["CATA_TEST_PASSWORD"] ?? "cata-preview"
        if ca != nil {
            let untrusted = try MobileAPI(baseURL: url)
            do {
                _ = try await untrusted.login(email: "demo@cata.test", password: password)
                throw CheckFailure(message: "untrusted local certificate accepted")
            } catch let error as NSError where error.domain == NSURLErrorDomain { }
        }
        let api = try MobileAPI(baseURL: url, allowLoopbackHTTP: true, developmentCA: ca)
        if environment["CATA_CHECK_REDIRECT_ONLY"] == "1" {
            do {
                _ = try await api.login(email: "demo@cata.test", password: password)
                throw CheckFailure(message: "redirect unexpectedly accepted")
            } catch is MobileError { }
            print("PASS: redirect rejected")
            return
        }
        let a = try await api.login(email: "demo@cata.test", password: password)
        let b = try await api.login(email: "second@cata.test", password: password)
        let project = try await api.projects(token: a.accessToken).data.first!
        let createId = UUID().uuidString
        let chat = try await api.createConversation(projectId: project.id, requestId: createId, token: a.accessToken)
        let replay = try await api.createConversation(projectId: project.id, requestId: createId, token: a.accessToken)
        try check(chat.id == replay.id, "create idempotency")
        let content = Data("Mobile integration test\n".utf8)
        let file = try await api.upload(name: "联调记录.txt", mediaType: "text/plain", data: content,
                                       requestId: UUID().uuidString, token: a.accessToken)
        let downloaded = try await api.download(id: file.id, token: a.accessToken)
        try check(content == downloaded, "file round trip")
        let sendId = UUID().uuidString
        let turn = try await api.send(threadId: chat.id, text: "验证附件与对话", fileIds: [file.id], requestId: sendId, token: a.accessToken)
        let repeated = try await api.send(threadId: chat.id, text: "验证附件与对话", fileIds: [file.id], requestId: sendId, token: a.accessToken)
        try check(turn.turn?.id == repeated.turn?.id, "send idempotency")
        var completed = turn
        for _ in 0..<30 {
            completed = try await api.conversation(id: chat.id, token: a.accessToken)
            if !completed.isRunning { break }
            try await Task.sleep(for: .milliseconds(150))
        }
        try check(completed.turn?.state == .completed && completed.messages.count == 2, "turn completion")
        try check(completed.messages.last?.text.contains("模拟回复") == true, "fixture disclosure")
        do {
            _ = try await api.conversation(id: chat.id, token: b.accessToken)
            throw CheckFailure(message: "cross-account conversation allowed")
        } catch MobileError.service(let code, _) { try check(code == "not_found", "account isolation") }
        do {
            _ = try await api.download(id: file.id, token: b.accessToken)
            throw CheckFailure(message: "cross-account file allowed")
        } catch MobileError.service(let code, _) { try check(code == "not_found", "file isolation") }
        let active = try await api.send(threadId: chat.id, text: "停止测试", fileIds: [], requestId: UUID().uuidString, token: a.accessToken)
        let stopped = try await api.stop(threadId: chat.id, turnId: active.turn!.id, requestId: UUID().uuidString, token: a.accessToken)
        try check(stopped.turn?.state == .interrupted, "interrupt")
        try await api.logout(token: a.accessToken)
        do {
            _ = try await api.account(token: a.accessToken)
            throw CheckFailure(message: "revoked session accepted")
        } catch MobileError.signedOut { }
        try await api.logout(token: b.accessToken)
        print("PASS: login, project context, create/send idempotency, file round trip, incremental completion, stop, account/file isolation, logout revocation")
    }
    static func check(_ condition: Bool, _ message: String) throws {
        if !condition { throw CheckFailure(message: message) }
    }
    struct CheckFailure: Error { let message: String }
}
