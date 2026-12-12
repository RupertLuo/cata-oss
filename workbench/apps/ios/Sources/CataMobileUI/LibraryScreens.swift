import SwiftUI
import QuickLook
import CataMobileCore

struct HistoryScreen: View {
    @Bindable var store: MobileStore
    let close: () -> Void
    @State private var search = ""
    var body: some View {
        NavigationStack {
            List {
                Button { store.newConversation(); close() } label: { Label("新建对话", systemImage: "square.and.pencil") }
                Section("历史对话") {
                    ForEach(store.conversations.filter { search.isEmpty || $0.title.localizedCaseInsensitiveContains(search) }) { chat in
                        Button { store.select(chat); close() } label: {
                            VStack(alignment: .leading, spacing: 7) {
                                Text(chat.title).font(.body).lineLimit(2)
                                HStack {
                                    Text(chat.updatedAt, style: .date)
                                    if chat.isRunning { Text("· 正在处理").foregroundStyle(CataTheme.green) }
                                }.font(.caption).foregroundStyle(.secondary)
                            }.padding(.vertical, 5)
                        }
                    }
                    if store.nextCursor != nil {
                        Button("加载更多") { Task { await store.loadMore() } }.disabled(store.isLoading)
                    }
                }
            }
            .searchable(text: $search, prompt: "搜索已加载的对话")
            .refreshable { await store.refresh() }
            .navigationTitle("对话")
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成", action: close) } }
        }
    }
}

struct ProjectsScreen: View {
    @Bindable var store: MobileStore
    let open: (Project) -> Void
    @State private var search = ""
    private var visibleProjects: [Project] {
        store.projects.filter { search.isEmpty || $0.name.localizedCaseInsensitiveContains(search) || $0.detail.localizedCaseInsensitiveContains(search) }
    }
    var body: some View {
        NavigationStack {
            Group {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 18) {
                            VStack(alignment: .leading, spacing: 8) {
                                Text("让工作有条理").font(.title2.weight(.semibold))
                                Text("把相关对话放在一起，接着上次的思路继续。")
                                    .font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                            }.padding(.top, 8)
                            LibrarySearch(placeholder: "搜索项目", text: $search)
                            if visibleProjects.isEmpty {
                                EmptyState(symbol: search.isEmpty ? "square.grid.2x2" : "magnifyingglass",
                                           title: search.isEmpty ? "开始整理你的工作" : "没有匹配的项目",
                                           detail: search.isEmpty ? "你的项目会显示在这里，也可以先从一段对话开始。" : "试试项目名称或其他关键词。")
                                    .frame(minHeight: 260)
                            }
                            ForEach(visibleProjects) { project in
                                NavigationLink {
                                    projectDetail(project)
                                } label: {
                                    VStack(alignment: .leading, spacing: 16) {
                                        HStack {
                                            Image(systemName: "folder").font(.title3).foregroundStyle(CataTheme.green)
                                                .frame(width: 42, height: 42)
                                                .background(CataTheme.green.opacity(0.08), in: RoundedRectangle(cornerRadius: 12))
                                            Spacer()
                                            Image(systemName: "arrow.up.right").font(.subheadline).foregroundStyle(.secondary)
                                        }
                                        VStack(alignment: .leading, spacing: 8) {
                                            Text(project.name).font(.headline).foregroundStyle(CataTheme.ink)
                                            Text(project.detail).font(.subheadline).foregroundStyle(.secondary).lineLimit(3)
                                        }
                                        if let recent = store.conversations.first(where: { $0.projectId == project.id }) {
                                            Divider()
                                            Label(recent.title, systemImage: "bubble.left")
                                                .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                                        }
                                    }.frame(maxWidth: .infinity, alignment: .leading).padding(20)
                                        .background(CataTheme.canvas, in: RoundedRectangle(cornerRadius: 20))
                                        .overlay(RoundedRectangle(cornerRadius: 20).strokeBorder(CataTheme.line))
                                }.buttonStyle(TouchButtonStyle())
                            }
                        }.padding(22)
                    }.refreshable { await store.refresh() }
            }.navigationTitle("项目")
                .inlineMobileTitle()
                .toolbar { ToolbarItem(placement: .primaryAction) { Button { Task { await store.refresh() } } label: { Image(systemName: "arrow.clockwise").frame(minWidth: 44, minHeight: 44) }.accessibilityLabel("刷新项目") } }
        }
    }
    private func projectDetail(_ project: Project) -> some View {
        List {
            Section { Text(project.detail).foregroundStyle(.secondary) }
            Section { Button { open(project) } label: { Label("在项目中开始对话", systemImage: "square.and.pencil") } }
            Section("最近对话") {
                ForEach(store.conversations.filter { $0.projectId == project.id }) { chat in
                    NavigationLink { ConversationScreen(store: store).onAppear { store.select(chat) } } label: { Text(chat.title) }
                }
                if store.nextCursor != nil {
                    Button("加载更早的对话") { Task { await store.loadMore() } }.disabled(store.isLoading)
                }
            }
        }.navigationTitle(project.name).inlineMobileTitle()
    }
}

struct FilesScreen: View {
    @Bindable var store: MobileStore
    @State private var search = ""
    @State private var selected: MobileFile?
    @State private var filter = "全部"
    private var visibleFiles: [MobileFile] {
        store.files.filter { file in
            (search.isEmpty || file.name.localizedCaseInsensitiveContains(search)) &&
            (filter == "全部" || (filter == "图片" ? file.mediaType.hasPrefix("image/") : !file.mediaType.hasPrefix("image/")))
        }
    }
    var body: some View {
        NavigationStack {
            Group {
                ScrollView {
                    VStack(alignment: .leading, spacing: 18) {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("资料与成果，都在这里").font(.title2.weight(.semibold))
                            Text("随时查看，轻松分享。")
                                .font(.subheadline).foregroundStyle(.secondary)
                        }.padding(.top, 8)
                        LibrarySearch(placeholder: "搜索文件名", text: $search)
                        ScrollView(.horizontal, showsIndicators: false) { HStack(spacing: 8) {
                            ForEach(["全部", "文档", "图片"], id: \.self) { option in
                                Button { filter = option } label: {
                                    Text(option).font(.subheadline.weight(filter == option ? .semibold : .regular))
                                        .padding(.horizontal, 18).frame(minHeight: 44)
                                        .foregroundStyle(filter == option ? CataTheme.canvas : CataTheme.ink)
                                        .background(filter == option ? CataTheme.ink : CataTheme.surface, in: Capsule())
                                }.buttonStyle(TouchButtonStyle()).accessibilityAddTraits(filter == option ? .isSelected : [])
                            }
                        } }
                        if visibleFiles.isEmpty {
                            EmptyState(symbol: store.files.isEmpty ? "folder" : "magnifyingglass",
                                       title: store.files.isEmpty ? "还没有文件" : "没有匹配的文件",
                                       detail: store.files.isEmpty ? "在对话中添加资料，完成后可在这里查看和分享。" : "试试其他关键词或文件分类。")
                                .frame(minHeight: 240)
                        } else {
                            Text("\(visibleFiles.count) 个文件").font(.caption).foregroundStyle(.secondary)
                            LazyVStack(spacing: 0) {
                                ForEach(visibleFiles) { file in
                                    Button { selected = file } label: { FileRow(file: file) }.buttonStyle(TouchButtonStyle())
                                    Divider().padding(.leading, 58)
                                }
                            }
                        }
                    }.padding(22)
                }.refreshable { await store.refresh() }.scrollDismissesKeyboard(.interactively)
            }
            .navigationTitle("文件")
            .inlineMobileTitle()
            .toolbar { ToolbarItem(placement: .primaryAction) { Button { Task { await store.refresh() } } label: { Image(systemName: "arrow.clockwise").frame(minWidth: 44, minHeight: 44) }.accessibilityLabel("刷新文件") } }
            .sheet(item: $selected) { FilePreview(store: store, file: $0) }
        }
    }
}

struct FilePreview: View {
    @Bindable var store: MobileStore
    let file: MobileFile
    @Environment(\.dismiss) private var dismiss
    @State private var localURL: URL?
    @State private var quickLookURL: URL?
    @State private var directory: URL?
    @State private var error: String?
    var body: some View {
        NavigationStack {
            VStack(spacing: 24) {
                Image(systemName: file.symbol).font(.system(size: 54, weight: .light)).foregroundStyle(CataTheme.green)
                Text(file.name).font(.title3.weight(.semibold)).multilineTextAlignment(.center)
                Text(file.sizeLabel).font(.subheadline).foregroundStyle(.secondary)
                if let localURL {
                    Button("预览文件") { quickLookURL = localURL }.buttonStyle(.borderedProminent)
                    ShareLink(item: localURL) { Label("分享或存储到文件", systemImage: "square.and.arrow.up") }
                } else if let error {
                    Text(error).font(.subheadline).foregroundStyle(.secondary)
                    Button("重新下载") { Task { await download() } }
                } else { ProgressView("正在下载…") }
            }.padding(28).frame(maxWidth: .infinity, maxHeight: .infinity)
                .navigationTitle("文件")
                .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } } }
                .quickLookPreview($quickLookURL)
        }
        .task { await download() }
        .onChange(of: store.session?.account.id) { _, _ in dismiss(); cleanup() }
        .onDisappear { cleanup() }
    }
    private func download() async {
        error = nil
        do {
            let data = try await store.download(file)
            try Task.checkCancellation()
            let folder = FileManager.default.temporaryDirectory.appendingPathComponent("cata-mobile-\(UUID().uuidString)", isDirectory: true)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            directory = folder
            // Preserve a useful extension, never trust a server filename as a path.
            let name = (file.name as NSString).lastPathComponent
            let url = folder.appendingPathComponent(name.isEmpty || name == "." || name == ".." ? "document" : name)
            #if os(iOS)
            try data.write(to: url, options: [.atomic, .completeFileProtection])
            #else
            try data.write(to: url, options: .atomic)
            #endif
            localURL = url
        } catch is CancellationError { cleanup() }
        catch { self.error = error.localizedDescription; cleanup() }
    }
    private func cleanup() {
        quickLookURL = nil
        localURL = nil
        if let directory { try? FileManager.default.removeItem(at: directory) }
        directory = nil
    }
}
