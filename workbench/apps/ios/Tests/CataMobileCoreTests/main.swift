import Foundation
import CataMobileCore

// Dependency-free runner: executable on a Mac with Command Line Tools, where
// XCTest and iPhone SDKs are not installed. Failures exit nonzero.
@main struct MobileTests {
    @MainActor static func main() async throws {
        var assertions = 0
        func expect(_ condition: Bool, _ description: String) throws {
            guard condition else { throw Failure(description: description) }
            assertions += 1
        }
        for value in ["http://example.com", "http://192.168.1.4:8787", "https://user:secret@example.com", "https://example.com?token=secret", "https://example.com/path"] {
            do { _ = try MobileAPI(baseURL: URL(string: value)!, allowLoopbackHTTP: true); throw Failure(description: "unsafe service accepted") }
            catch MobileError.insecureService { assertions += 1 }
        }
        do { _ = try MobileAPI(baseURL: URL(string: "http://127.0.0.1")!); throw Failure(description: "release loopback accepted") }
        catch MobileError.insecureService { assertions += 1 }
        _ = try MobileAPI(baseURL: URL(string: "http://127.0.0.1:8787")!, allowLoopbackHTTP: true)
        let api = try MobileAPI(baseURL: URL(string: "https://cata.example")!)
        for id in ["../account", "a/b", "%2faccount", "", "a?token=x"] {
            do { _ = try await api.conversation(id: id, token: "fixture"); throw Failure(description: "unsafe path accepted") }
            catch MobileError.invalidResponse { assertions += 1 }
        }
        do {
            _ = try await api.upload(name: "big", mediaType: "application/octet-stream", data: Data(count: MobileAPI.maximumFileBytes + 1), requestId: "id", token: "fixture")
            throw Failure(description: "oversized upload accepted")
        } catch MobileError.fileTooLarge { assertions += 1 }
        do {
            _ = try Wire.decoder().decode(ActiveTurn.self, from: Data(#"{"id":"t","state":"future","detail":null}"#.utf8))
            throw Failure(description: "unknown turn state accepted")
        } catch is DecodingError { assertions += 1 }

        let service = TestService()
        let store = MobileStore(service: service, vault: TestVault())
        await store.restore()
        await store.login(email: "test", password: "fixture")
        try expect(store.session != nil, "login state")
        store.draft.text = "Retry once"
        await service.failNextSend()
        await store.send()
        try expect(store.draft.text == "Retry once", "draft survives unknown send outcome")
        try expect(store.selectedId == "chat", "successful create survives failed send")
        await store.send()
        let requests = await service.sendIDs
        try expect(requests.count == 2 && requests[0] == requests[1], "retry reuses idempotency key")
        try expect(await service.createCount == 1, "retry does not create another conversation")
        try expect(store.draft.text.isEmpty, "accepted send clears matching draft")
        await service.setRevision(1)
        await store.poll(id: "chat")
        try expect(store.selectedConversation?.revision == 3, "late snapshot cannot roll back accepted response")
        store.draft.text = "Private draft"
        await service.delayReads()
        let lateRead = Task { await store.poll(id: "chat") }
        try await Task.sleep(for: .milliseconds(20))
        await store.logout()
        await lateRead.value
        try expect(store.session == nil && store.conversations.isEmpty && store.drafts.isEmpty, "logout clears account state and ignores late reads")

        let expired = MobileStore(service: service, vault: TestVault(saved: try sampleSession(expired: true)))
        await expired.restore()
        try expect(expired.session == nil, "expired saved session is not restored")

        let delayed = TestService()
        await delayed.delayCreates()
        let composer = MobileStore(service: delayed, vault: TestVault())
        await composer.restore()
        await composer.login(email: "test", password: "fixture")
        composer.draft.text = "First message"
        let submission = Task { await composer.send() }
        try await Task.sleep(for: .milliseconds(20))
        composer.draft.text = "Next message while sending"
        await submission.value
        try expect(composer.draft.text == "Next message while sending", "creating a thread preserves typing during request")
        let context = composer.composerContext()
        await composer.logout()
        await composer.login(email: "test", password: "fixture")
        await composer.upload(name: "private.txt", mediaType: "text/plain", data: Data(), context: context)
        try expect(await delayed.uploadCount == 0, "photo/file selection cannot cross session generations")
        print("PASS: \(assertions) client security, retry, account lifecycle, and stale-response assertions")
    }
    struct Failure: Error { let description: String }
}

private func sampleSession(expired: Bool = false) throws -> Session {
    let expiry = expired ? "2000-01-01T00:00:00Z" : "2099-01-01T00:00:00Z"
    return try Wire.decoder().decode(Session.self, from: Data("""
    {"account":{"id":"account","name":"Fixture","email":"fixture@cata.test"},"accessToken":"test-only","expiresAt":"\(expiry)"}
    """.utf8))
}
private func sampleChat(revision: Int) throws -> Conversation {
    try Wire.decoder().decode(Conversation.self, from: Data("""
    {"id":"chat","revision":\(revision),"title":"Fixture","projectId":null,"updatedAt":"2026-09-15T00:00:00Z","messages":[],"turn":null}
    """.utf8))
}
private struct TestVault: SessionVault {
    var saved: Session? = nil
    func load() throws -> Session? { saved }
    func save(_ session: Session) throws {}
    func clear() throws {}
}
private actor TestService: MobileService {
    var sendIDs: [String] = []
    var createCount = 0
    var failSend = false
    var slowRead = false
    var slowCreate = false
    var uploadCount = 0
    var revision = 3
    func failNextSend() { failSend = true }
    func setRevision(_ value: Int) { revision = value }
    func delayReads() { slowRead = true }
    func delayCreates() { slowCreate = true }
    func login(email: String, password: String) async throws -> Session { try sampleSession() }
    func account(token: String) async throws -> Account { try sampleSession().account }
    func logout(token: String) async throws {}
    func conversations(token: String, cursor: String?) async throws -> Page<Conversation> { try emptyPage() }
    func conversation(id: String, token: String) async throws -> Conversation {
        if slowRead { try await Task.sleep(for: .milliseconds(100)) }
        return try sampleChat(revision: revision)
    }
    func createConversation(projectId: String?, requestId: String, token: String) async throws -> Conversation {
        createCount += 1
        if slowCreate { try await Task.sleep(for: .milliseconds(100)) }
        return try sampleChat(revision: 1)
    }
    func send(threadId: String, text: String, fileIds: [String], requestId: String, token: String) async throws -> Conversation {
        sendIDs.append(requestId)
        if failSend { failSend = false; throw URLError(.timedOut) }
        return try sampleChat(revision: 3)
    }
    func stop(threadId: String, turnId: String, requestId: String, token: String) async throws -> Conversation { try sampleChat(revision: 4) }
    func projects(token: String) async throws -> Page<Project> { try emptyPage() }
    func files(token: String) async throws -> Page<MobileFile> { try emptyPage() }
    func upload(name: String, mediaType: String, data: Data, requestId: String, token: String) async throws -> MobileFile { uploadCount += 1; throw MobileError.invalidResponse }
    func download(id: String, token: String) async throws -> Data { throw MobileError.invalidResponse }
    private func emptyPage<T>() throws -> Page<T> { try Wire.decoder().decode(Page<T>.self, from: Data(#"{"data":[],"nextCursor":null}"#.utf8)) }
}
