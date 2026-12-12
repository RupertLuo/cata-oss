import SwiftUI
import CataMobileCore
import CataMobileUI

@main struct CataApp: App {
    @State private var store: MobileStore
    private let fixture: Bool

    init() {
        let origin = Bundle.main.object(forInfoDictionaryKey: "CataServiceURL") as? String ?? ""
        #if DEBUG
        let allowsLoopback = true
        let developmentCA = Data(base64Encoded: Bundle.main.object(forInfoDictionaryKey: "CataDevelopmentCA") as? String ?? "")
        #else
        let allowsLoopback = false
        let developmentCA: Data? = nil
        #endif
        let url = URL(string: origin)
        let ca = developmentCA.flatMap { $0.isEmpty ? nil : $0 }
        let api = url.flatMap { try? MobileAPI(baseURL: $0, allowLoopbackHTTP: allowsLoopback, developmentCA: ca) }
        fixture = allowsLoopback && (ca != nil || ["127.0.0.1", "localhost"].contains(url?.host ?? ""))
        _store = State(initialValue: MobileStore(service: api, vault: KeychainSessionVault(serviceOrigin: origin)))
    }
    var body: some Scene {
        WindowGroup { MobileRoot(store: store, fixture: fixture) }
    }
}
