import Foundation
import Security

public protocol MobileService: Sendable {
    func login(email: String, password: String) async throws -> Session
    func account(token: String) async throws -> Account
    func logout(token: String) async throws
    func conversations(token: String, cursor: String?) async throws -> Page<Conversation>
    func conversation(id: String, token: String) async throws -> Conversation
    func createConversation(projectId: String?, requestId: String, token: String) async throws -> Conversation
    func send(threadId: String, text: String, fileIds: [String], requestId: String, token: String) async throws -> Conversation
    func stop(threadId: String, turnId: String, requestId: String, token: String) async throws -> Conversation
    func projects(token: String) async throws -> Page<Project>
    func files(token: String) async throws -> Page<MobileFile>
    func upload(name: String, mediaType: String, data: Data, requestId: String, token: String) async throws -> MobileFile
    func download(id: String, token: String) async throws -> Data
}

// Never follows a redirect with an account bearer token or login body.
private final class NoRedirects: NSObject, URLSessionTaskDelegate, Sendable {
    private let developmentCA: Data?
    init(developmentCA: Data?) { self.developmentCA = developmentCA }

    func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        urlSession(session, didReceive: challenge, completionHandler: completionHandler)
    }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        #if DEBUG
        if let developmentCA,
           challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
           let trust = challenge.protectionSpace.serverTrust,
           let certificate = SecCertificateCreateWithData(nil, developmentCA as CFData) {
            // Keep TLS hostname, validity, and signature checks. Only this build's
            // explicit local test CA is trusted; never accept arbitrary certificates.
            SecTrustSetAnchorCertificates(trust, [certificate] as CFArray)
            SecTrustSetAnchorCertificatesOnly(trust, true)
            if SecTrustEvaluateWithError(trust, nil) {
                completionHandler(.useCredential, URLCredential(trust: trust))
            } else {
                completionHandler(.cancelAuthenticationChallenge, nil)
            }
            return
        }
        #endif
        completionHandler(.performDefaultHandling, nil)
    }
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

public final class MobileAPI: MobileService, Sendable {
    public static let maximumFileBytes = 20 * 1024 * 1024
    public let baseURL: URL
    private let session: URLSession
    private let transportDelegate: NoRedirects

    public init(baseURL: URL, allowLoopbackHTTP: Bool = false, developmentCA: Data? = nil, session: URLSession? = nil) throws {
        let loopback = ["localhost", "127.0.0.1", "[::1]"].contains(baseURL.host ?? "")
        guard baseURL.scheme == "https" || (allowLoopbackHTTP && loopback && baseURL.scheme == "http") else {
            throw MobileError.insecureService
        }
        guard baseURL.host != nil, baseURL.user == nil, baseURL.password == nil,
              baseURL.query == nil, baseURL.fragment == nil,
              baseURL.path.isEmpty || baseURL.path == "/" else { throw MobileError.insecureService }
        self.baseURL = baseURL
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 30
        configuration.timeoutIntervalForResource = 120
        configuration.httpCookieStorage = nil
        configuration.urlCache = nil
        let delegate = NoRedirects(developmentCA: developmentCA)
        self.transportDelegate = delegate
        self.session = session ?? URLSession(configuration: configuration, delegate: delegate, delegateQueue: nil)
    }

    private struct Login: Encodable { let email: String; let password: String }
    private struct Create: Encodable { let projectId: String? }
    private struct Send: Encodable { let text: String; let fileIds: [String] }
    private struct ErrorEnvelope: Decodable { let code: String; let message: String }

    public func login(email: String, password: String) async throws -> Session {
        try await json("auth/login", method: "POST", body: Wire.encoder().encode(Login(email: email, password: password)))
    }
    public func account(token: String) async throws -> Account { try await json("account", token: token) }
    public func logout(token: String) async throws { _ = try await raw("auth/logout", method: "POST", token: token) }
    public func conversations(token: String, cursor: String? = nil) async throws -> Page<Conversation> {
        try await json("threads", token: token, cursor: cursor)
    }
    public func conversation(id: String, token: String) async throws -> Conversation {
        try await json("threads/\(try identifier(id))", token: token)
    }
    public func createConversation(projectId: String?, requestId: String, token: String) async throws -> Conversation {
        try await json("threads", method: "POST", token: token, requestId: requestId,
                       body: Wire.encoder().encode(Create(projectId: projectId)))
    }
    public func send(threadId: String, text: String, fileIds: [String], requestId: String, token: String) async throws -> Conversation {
        try await json("threads/\(try identifier(threadId))/turns", method: "POST", token: token,
                       requestId: requestId, body: Wire.encoder().encode(Send(text: text, fileIds: fileIds)))
    }
    public func stop(threadId: String, turnId: String, requestId: String, token: String) async throws -> Conversation {
        try await json("threads/\(try identifier(threadId))/turns/\(try identifier(turnId))/interrupt",
                       method: "POST", token: token, requestId: requestId)
    }
    public func projects(token: String) async throws -> Page<Project> { try await json("projects", token: token) }
    public func files(token: String) async throws -> Page<MobileFile> { try await json("files", token: token) }
    public func upload(name: String, mediaType: String, data: Data, requestId: String, token: String) async throws -> MobileFile {
        guard data.count <= Self.maximumFileBytes else { throw MobileError.fileTooLarge }
        let safeName = String(name.prefix(240)).addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "file"
        let result = try await raw("files", method: "POST", token: token, requestId: requestId, body: data,
                                   contentType: mediaType, headers: ["X-Cata-Filename": safeName])
        return try decode(result)
    }
    public func download(id: String, token: String) async throws -> Data {
        try await raw("files/\(try identifier(id))/content", token: token, maximumBytes: Self.maximumFileBytes)
    }

    private func identifier(_ value: String) throws -> String {
        guard !value.isEmpty, value.utf8.count <= 160,
              value.unicodeScalars.allSatisfy({ CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_").contains($0) }) else {
            throw MobileError.invalidResponse
        }
        return value
    }

    private func json<T: Decodable>(_ path: String, method: String = "GET", token: String? = nil,
                                    requestId: String? = nil, body: Data? = nil, cursor: String? = nil) async throws -> T {
        try decode(await raw(path, method: method, token: token, requestId: requestId, body: body, cursor: cursor))
    }

    private func decode<T: Decodable>(_ data: Data) throws -> T {
        do { return try Wire.decoder().decode(T.self, from: data) }
        catch { throw MobileError.invalidResponse }
    }

    private func raw(_ path: String, method: String = "GET", token: String? = nil, requestId: String? = nil,
                     body: Data? = nil, cursor: String? = nil, contentType: String = "application/json",
                     headers: [String: String] = [:], maximumBytes: Int = 4 * 1024 * 1024) async throws -> Data {
        var components = URLComponents(url: baseURL.appendingPathComponent("mobile/v1/\(path)"), resolvingAgainstBaseURL: false)!
        if let cursor { components.queryItems = [URLQueryItem(name: "cursor", value: cursor)] }
        var request = URLRequest(url: components.url!)
        request.httpMethod = method
        request.httpBody = body
        request.setValue(contentType, forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let requestId { request.setValue(requestId, forHTTPHeaderField: "Idempotency-Key") }
        for (key, value) in headers { request.setValue(value, forHTTPHeaderField: key) }
        let (bytes, response) = try await session.bytes(for: request, delegate: transportDelegate)
        guard let response = response as? HTTPURLResponse else { throw MobileError.invalidResponse }
        if response.statusCode == 401 {
            if path == "auth/login" { throw MobileError.service("invalid_credentials", "邮箱或密码不正确，请重试。") }
            throw MobileError.signedOut
        }
        let limit = (200..<300).contains(response.statusCode) ? maximumBytes : 16 * 1024
        guard response.expectedContentLength <= limit else { throw MobileError.invalidResponse }
        var data = Data()
        for try await byte in bytes {
            guard data.count < limit else { throw MobileError.invalidResponse }
            data.append(byte)
        }
        guard (200..<300).contains(response.statusCode) else {
            if let error = try? Wire.decoder().decode(ErrorEnvelope.self, from: data) {
                throw MobileError.service(error.code, String(error.message.prefix(400)))
            }
            throw MobileError.service("http_\(response.statusCode)", "暂时无法连接服务，请稍后重试。")
        }
        return data
    }
}
