import SwiftUI
import CataMobileCore

public struct MobileRoot: View {
    @Bindable private var store: MobileStore
    @Environment(\.scenePhase) private var scenePhase
    @State private var tab: Int
    @State private var showHistory = false
    @State private var showAccount = false
    private let fixture: Bool

    public init(store: MobileStore, tab: Int = 0, fixture: Bool = false) {
        self.store = store
        self._tab = State(initialValue: tab)
        self.fixture = fixture
    }

    public var body: some View {
        Group {
            if store.isRestoring {
                ProgressView("正在打开 Cata…").frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if store.session == nil {
                LoginScreen(store: store, fixture: fixture)
            } else {
                workspace
            }
        }
        .background(CataTheme.canvas)
        .tint(CataTheme.ink)
        .task { await store.restore() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await store.refresh() } }
        }
        .alert("Cata", isPresented: Binding(get: { store.errorMessage != nil }, set: { if !$0 { store.errorMessage = nil } })) {
            Button("知道了", role: .cancel) { store.errorMessage = nil }
        } message: { Text(store.errorMessage ?? "") }
    }

    private var workspace: some View {
        VStack(spacing: 0) {
            if fixture {
                Text("开发联调 · 示例数据与模拟回复")
                    .font(.caption2).foregroundStyle(.secondary).frame(maxWidth: .infinity).padding(.vertical, 5)
                    .background(CataTheme.surface)
            }
            TabView(selection: $tab) {
                NavigationStack {
                    ConversationScreen(store: store, showHistory: { showHistory = true })
                        .navigationTitle(store.selectedConversation?.title ?? "Cata")
                        .inlineMobileTitle()
                        .toolbar {
                            ToolbarItem(placement: .navigation) {
                                Button { showHistory = true } label: { Image(systemName: "line.3.horizontal").frame(minWidth: 44, minHeight: 44) }
                                    .accessibilityLabel("历史对话")
                            }
                            ToolbarItem(placement: .primaryAction) {
                                HStack(spacing: 4) {
                                    Button { store.newConversation() } label: { Image(systemName: "square.and.pencil").frame(minWidth: 44, minHeight: 44) }
                                        .accessibilityLabel("新建对话")
                                    Button { showAccount = true } label: { Image(systemName: "person.crop.circle").frame(minWidth: 44, minHeight: 44) }
                                        .accessibilityLabel("账号与设置")
                                }
                            }
                        }
                }.tabItem { Label("对话", systemImage: "bubble.left.and.bubble.right") }.tag(0)
                ProjectsScreen(store: store) { project in
                    store.newConversation(project: project.id)
                    tab = 0
                }.tabItem { Label("项目", systemImage: "square.grid.2x2") }.tag(1)
                FilesScreen(store: store)
                    .tabItem { Label("文件", systemImage: "folder") }.tag(2)
            }
        }
        .sheet(isPresented: $showHistory) { HistoryScreen(store: store) { showHistory = false } }
        .sheet(isPresented: $showAccount) { AccountScreen(store: store, fixture: fixture) }
    }
}

struct LoginScreen: View {
    @Bindable var store: MobileStore
    let fixture: Bool
    @State private var email = ""
    @State private var password = ""
    @ScaledMetric(relativeTo: .largeTitle) private var titleSize = 30
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 28) {
                CataMark(size: 56).padding(.top, 28)
                VStack(alignment: .leading, spacing: 12) {
                    Text("把工作带在身边。")
                        .font(.system(size: titleSize, weight: .semibold)).tracking(-0.7)
                    Text("继续一段对话，推进一个项目。\n从想法到交付，随时和 Cata 一起完成。")
                        .font(.body).foregroundStyle(.secondary).lineSpacing(5)
                }
                VStack(spacing: 12) {
                    TextField("邮箱", text: $email).textContentType(.username)
                        #if os(iOS)
                        .keyboardType(.emailAddress).textInputAutocapitalization(.never).autocorrectionDisabled()
                        #endif
                        .padding(16).background(CataTheme.surface, in: RoundedRectangle(cornerRadius: 16))
                    SecureField("密码", text: $password).textContentType(.password)
                        .padding(16).background(CataTheme.surface, in: RoundedRectangle(cornerRadius: 16))
                    Button {
                        Task {
                            await store.login(email: email, password: password)
                            password = ""
                        }
                    } label: {
                        Group {
                            if store.isLoading { ProgressView().tint(CataTheme.canvas) }
                            else { Text("登录 Cata").font(.body.weight(.semibold)) }
                        }.frame(maxWidth: .infinity).frame(height: 52)
                    }
                    .buttonStyle(.plain).foregroundStyle(CataTheme.canvas)
                    .background(CataTheme.ink, in: Capsule())
                    .disabled(!store.configured || store.isLoading || email.isEmpty || password.isEmpty)
                    .opacity(!store.configured || email.isEmpty || password.isEmpty ? 0.4 : 1)
                }.textFieldStyle(.plain)
                Label("使用你的 Cata 账号", systemImage: "person.crop.circle.badge.checkmark")
                    .font(.subheadline).foregroundStyle(.secondary)
                if !store.configured {
                    Text("内测准备中：此构建尚未配置云端服务。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                if fixture {
                    Text("本地开发联调\n账号 demo@cata.test，密码见联调服务终端。\n所有回复均为接口测试样例。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
            }.padding(28).frame(maxWidth: 480)
        }.frame(maxWidth: .infinity)
    }
}

struct AccountScreen: View {
    @Bindable var store: MobileStore
    let fixture: Bool
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        NavigationStack {
            List {
                Section {
                    LabeledContent("账号", value: store.session?.account.name ?? "")
                    Text(store.session?.account.email ?? "").foregroundStyle(.secondary)
                }
                Section {
                    Label("外观跟随系统", systemImage: "circle.lefthalf.filled")
                    Label("文件仅在你选择后上传", systemImage: "lock.shield")
                    Text("手机端通过 Cata 服务获取对话与结果。电脑本地文件需要主动上传；后台执行能力由服务提供。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                if fixture {
                    Section { Text("当前使用本地接口测试服务。尚未连接正式账号、模型或桌面同步。") }
                }
                Section {
                    Button("退出登录", role: .destructive) { Task { dismiss(); await store.logout() } }
                }
            }
            .navigationTitle("账号与设置")
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } } }
        }
    }
}
