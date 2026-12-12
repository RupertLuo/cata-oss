import SwiftUI
import PhotosUI
import UniformTypeIdentifiers
import CataMobileCore

struct ConversationScreen: View {
    @Bindable var store: MobileStore
    @Environment(\.scenePhase) private var scenePhase
    @State private var importFile = false
    @State private var photo: PhotosPickerItem?
    @State private var previewFile: MobileFile?
    @State private var fileContext: ComposerContext?
    @State private var stopPending = false
    @FocusState private var composerFocused: Bool
    @ScaledMetric(relativeTo: .title) private var titleSize = 28
    var showHistory: (() -> Void)? = nil

    var body: some View {
        VStack(spacing: 0) {
            if let issue = store.connectionIssue {
                Label(issue, systemImage: "wifi.slash").font(.caption).foregroundStyle(.secondary).padding(8)
            }
            if let chat = store.selectedConversation {
                ScrollViewReader { reader in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 28) {
                            ForEach(chat.messages) { message in messageView(message) }
                            if let turn = chat.turn {
                                HStack(spacing: 8) {
                                    if turn.state.isActive { ProgressView().controlSize(.small) }
                                    else { Image(systemName: turn.state == .completed ? "checkmark.circle" : "info.circle") }
                                    Text(turn.detail ?? turn.state.label).font(.caption)
                                }.foregroundStyle(.secondary).id("turn-status")
                            }
                            Color.clear.frame(height: 1).id("bottom")
                        }.padding(.horizontal, 22).padding(.top, 20).padding(.bottom, 20)
                    }
                    .onAppear { reader.scrollTo("bottom", anchor: .bottom) }
                    .scrollDismissesKeyboard(.interactively)
                    .onChange(of: chat.messages.count) { _, _ in reader.scrollTo("bottom", anchor: .bottom) }
                }
            } else { welcome }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) { composer }
        #if os(iOS)
        .toolbar {
            ToolbarItemGroup(placement: .keyboard) {
                Spacer()
                Button("完成") { composerFocused = false }
            }
        }
        #endif
        .task(id: "\(store.selectedId ?? ""):\(scenePhase == .active):\(store.session?.account.id ?? "")") {
            guard let id = store.selectedId, scenePhase == .active else { return }
            while !Task.isCancelled {
                await store.poll(id: id)
                // Foreground polling reads authoritative state, including work started on
                // another device. No background-execution promise is made by the app.
                do { try await Task.sleep(for: .seconds(store.connectionIssue != nil ? 5 : (store.selectedConversation?.isRunning == true ? 1 : 8))) }
                catch { return }
            }
        }
        .fileImporter(isPresented: $importFile, allowedContentTypes: [.data], allowsMultipleSelection: false) { result in
            do {
                guard let url = try result.get().first else { return }
                let context = fileContext ?? store.composerContext()
                Task { await importURL(url, context: context) }
            } catch { store.errorMessage = error.localizedDescription }
        }
        .onChange(of: photo) { _, item in
            guard let item else { return }
            let context = store.composerContext()
            Task {
                do {
                    guard let data = try await item.loadTransferable(type: Data.self) else { throw MobileError.invalidResponse }
                    let type = item.supportedContentTypes.first ?? .image
                    await store.upload(name: "照片.\(type.preferredFilenameExtension ?? "jpg")",
                                       mediaType: type.preferredMIMEType ?? "image/jpeg", data: data, context: context)
                } catch { store.errorMessage = error.localizedDescription }
                photo = nil
            }
        }
        .sheet(item: $previewFile) { FilePreview(store: store, file: $0) }
    }

    private var welcome: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                VStack(alignment: .leading, spacing: 12) {
                    HStack(spacing: 8) {
                        CataMark(size: 32)
                        Text("你的随身工作台").font(.caption).foregroundStyle(.secondary)
                    }
                    Text("今天想完成什么？")
                        .font(.system(size: titleSize, weight: .semibold)).tracking(-0.6)
                        .fixedSize(horizontal: false, vertical: true)
                    Text("聊一个想法，或推进手上的工作。")
                        .font(.subheadline).foregroundStyle(.secondary)
                    if let project = store.projects.first(where: { $0.id == store.projectId }) {
                        Label(project.name, systemImage: "folder").font(.caption).foregroundStyle(CataTheme.green)
                    }
                }.padding(.top, 22)
                VStack(spacing: 10) {
                    suggestion("doc.text.magnifyingglass", "读懂一份资料", "提炼重点，找到值得关注的信息", "请帮我分析这份资料，提炼重点并标注来源。")
                    suggestion("rectangle.on.rectangle", "准备一份演示", "把思路整理成清晰的表达", "我想准备一份演示，请先帮我梳理受众、目的和结构。")
                    suggestion("chart.bar.xaxis", "分析一组数据", "从数字出发，找到下一步", "请帮我分析数据，先确认数据口径，再给出结论。")
                }
                if !store.conversations.isEmpty {
                    VStack(alignment: .leading, spacing: 12) {
                        HStack {
                            Text("最近的工作").font(.subheadline.weight(.semibold))
                            Spacer()
                            if let showHistory {
                                Button(action: showHistory) {
                                    HStack(spacing: 4) { Text("全部"); Image(systemName: "chevron.right").font(.caption2) }
                                        .font(.caption).foregroundStyle(.secondary).frame(minWidth: 44, minHeight: 44)
                                }.buttonStyle(.plain)
                            }
                        }
                        ForEach(store.conversations.prefix(2)) { chat in
                            Button { store.select(chat) } label: {
                                HStack {
                                    VStack(alignment: .leading, spacing: 6) {
                                        Text(chat.title).font(.subheadline).lineLimit(1)
                                        HStack(spacing: 5) {
                                            if chat.isRunning { Circle().fill(CataTheme.green).frame(width: 5, height: 5) }
                                            Text(chat.isRunning ? "正在处理" : chat.updatedAt.formatted(.dateTime.month().day()))
                                                .font(.caption).foregroundStyle(.secondary)
                                        }
                                    }
                                    Spacer()
                                    Image(systemName: "arrow.up.right").font(.caption).foregroundStyle(.secondary)
                                }.padding(.vertical, 8).frame(minHeight: 52).contentShape(Rectangle())
                            }.buttonStyle(TouchButtonStyle())
                        }
                    }
                }
            }.padding(.horizontal, 24).padding(.bottom, 24)
        }
    }

    private func suggestion(_ symbol: String, _ title: String, _ subtitle: String, _ prompt: String) -> some View {
        Button { store.draft.text = prompt; composerFocused = true } label: {
            HStack(spacing: 14) {
                Image(systemName: symbol).font(.system(size: 20, weight: .regular)).foregroundStyle(CataTheme.green)
                    .frame(width: 36, height: 40)
                VStack(alignment: .leading, spacing: 5) {
                    Text(title).font(.subheadline.weight(.medium))
                    Text(subtitle).font(.caption).foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
                Image(systemName: "arrow.up.left").font(.caption).foregroundStyle(.tertiary)
            }.padding(.horizontal, 14).padding(.vertical, 13).frame(maxWidth: .infinity, alignment: .leading)
                .background(CataTheme.surface, in: RoundedRectangle(cornerRadius: 17))
        }.buttonStyle(TouchButtonStyle())
    }

    private func messageView(_ message: Message) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            if message.role == .assistant {
                HStack(spacing: 8) { CataMark(size: 24); Text("Cata").font(.subheadline.weight(.semibold)) }
            }
            if !message.text.isEmpty {
                if message.role == .user {
                    HStack {
                        Spacer(minLength: 30)
                        Text(message.text).font(.body).lineSpacing(4).textSelection(.enabled)
                            .padding(15).background(CataTheme.surface, in: RoundedRectangle(cornerRadius: 20))
                    }
                } else {
                    Text(.init(message.text)).font(.body).lineSpacing(6).textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            ForEach(message.files) { file in
                Button { previewFile = file } label: { FileRow(file: file) }.buttonStyle(.plain)
            }
            if message.role == .assistant && !message.text.isEmpty {
                ShareLink(item: message.text) { Label("分享", systemImage: "square.and.arrow.up").font(.caption).frame(minHeight: 44) }
                    .foregroundStyle(.secondary)
                    .buttonStyle(TouchButtonStyle())
            }
        }.frame(maxWidth: .infinity, alignment: .leading)
    }

    private var composer: some View {
        VStack(spacing: 7) {
            if !store.draft.files.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack {
                        ForEach(store.draft.files) { file in
                            HStack(spacing: 7) {
                                Image(systemName: file.symbol)
                                Text(file.name).lineLimit(1).frame(maxWidth: 150)
                                Button { store.draft.files.removeAll { $0.id == file.id } } label: { Image(systemName: "xmark.circle.fill").frame(width: 44, height: 44) }
                                    .accessibilityLabel("移除附件 \(file.name)")
                            }.font(.caption).padding(.leading, 12).background(CataTheme.surface, in: Capsule())
                        }
                    }
                }
            }
            VStack(spacing: 12) {
                TextField("给 Cata 发消息…", text: Binding(get: { store.draft.text }, set: { store.draft.text = $0 }), axis: .vertical)
                    .font(.body).lineLimit(1...6).textFieldStyle(.plain).padding(.top, 4)
                    .focused($composerFocused)
                    .accessibilityLabel("消息内容")
                HStack(spacing: 8) {
                    Button { fileContext = store.composerContext(); importFile = true } label: { Image(systemName: "plus").font(.title3).frame(width: 44, height: 44) }
                        .accessibilityLabel("添加文件")
                        .disabled(store.isUploading || store.isSending)
                    PhotosPicker(selection: $photo, matching: .images) {
                        Image(systemName: "photo").font(.title3).frame(width: 44, height: 44)
                    }.accessibilityLabel("添加照片").disabled(store.isUploading || store.isSending)
                    if store.isUploading { ProgressView().controlSize(.small) }
                    Spacer()
                    if store.selectedConversation?.isRunning == true {
                        Button {
                            stopPending = true
                            Task { await store.stop(); stopPending = false }
                        } label: {
                            Group {
                                if stopPending { ProgressView().controlSize(.small) }
                                else { Image(systemName: "stop.fill").font(.subheadline) }
                            }.frame(width: 44, height: 44).background(CataTheme.canvas, in: Circle())
                        }.accessibilityLabel(stopPending ? "正在停止" : "停止生成").disabled(stopPending)
                    } else {
                        Button { Task { await store.send() } } label: {
                            Group {
                                if store.isSending { ProgressView().tint(CataTheme.canvas) }
                                else { Image(systemName: "arrow.up").font(.body.weight(.semibold)) }
                            }.frame(width: 44, height: 44)
                                .foregroundStyle(CataTheme.canvas).background(CataTheme.ink, in: Circle())
                        }
                        .disabled(store.isSending || store.isUploading || (store.draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && store.draft.files.isEmpty))
                        .accessibilityLabel("发送消息")
                    }
                }.buttonStyle(TouchButtonStyle())
            }
            .padding(14).background(CataTheme.surface, in: RoundedRectangle(cornerRadius: 24))
            Text("重要结论，请结合原始资料核对。")
                .font(.caption2).foregroundStyle(.secondary)
        }.padding(.horizontal, 16).padding(.top, 8).padding(.bottom, 8).background(CataTheme.canvas)
    }

    private func importURL(_ url: URL, context: ComposerContext) async {
        let accessed = url.startAccessingSecurityScopedResource()
        defer { if accessed { url.stopAccessingSecurityScopedResource() } }
        do {
            let handle = try FileHandle(forReadingFrom: url)
            defer { try? handle.close() }
            let data = try handle.read(upToCount: MobileAPI.maximumFileBytes + 1) ?? Data()
            guard data.count <= MobileAPI.maximumFileBytes else { throw MobileError.fileTooLarge }
            let type = UTType(filenameExtension: url.pathExtension)
            await store.upload(name: url.lastPathComponent, mediaType: type?.preferredMIMEType ?? "application/octet-stream", data: data, context: context)
        } catch { store.errorMessage = error.localizedDescription }
    }
}
