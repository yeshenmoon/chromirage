import AppKit
import Foundation

private struct Session {
    let process: Process
    let profile: URL
    let temporary: Bool
}

private enum LauncherError: LocalizedError {
    case missingBrowser

    var errorDescription: String? {
        "找不到应用内的浏览器。请重新解压完整的 Local Chromium 应用。"
    }
}

@MainActor
private final class Launcher: NSObject, NSApplicationDelegate {
    private var window: NSWindow!
    private let status = NSTextField(labelWithString: "")
    private let newWindowButton = NSButton(title: "新建独立窗口", target: nil, action: nil)
    private let workspaceButton = NSButton(title: "打开工作资料…", target: nil, action: nil)
    private var sessions: [UUID: Session] = [:]
    private var quitting = false
    private var quitTimeoutWorkItem: DispatchWorkItem?

    func applicationDidFinishLaunching(_ notification: Notification) {
        installMenu()
        makeWindow()
        showControlWindow()
        let arguments = CommandLine.arguments
        if let index = arguments.firstIndex(of: "--workspace") {
            guard index + 1 < arguments.count else {
                showError("需要工作文件夹", detail: "请在 --workspace 后提供一个已存在的文件夹路径。")
                return
            }
            let workspaceArg = arguments[index + 1].trimmingCharacters(in: .whitespacesAndNewlines)
            guard !workspaceArg.isEmpty, !workspaceArg.hasPrefix("-") else {
                showError("工作文件夹路径无效", detail: "请在 --workspace 后提供有效的文件夹路径。")
                return
            }
            startSession(in: URL(fileURLWithPath: workspaceArg, isDirectory: true))
        } else {
            newSession(nil)
        }
    }

    private func installMenu() {
        let mainMenu = NSMenu()
        let appMenuItem = NSMenuItem()
        mainMenu.addItem(appMenuItem)
        let appMenu = NSMenu()
        appMenuItem.submenu = appMenu
        let newItem = appMenu.addItem(withTitle: "新建独立窗口", action: #selector(newSession(_:)), keyEquivalent: "n")
        newItem.target = self
        let workspaceItem = appMenu.addItem(withTitle: "打开工作资料…", action: #selector(pickWorkspace), keyEquivalent: "o")
        workspaceItem.target = self
        let showItem = appMenu.addItem(withTitle: "显示启动器", action: #selector(showControlWindow), keyEquivalent: "0")
        showItem.target = self
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "退出 Local Chromium", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        NSApp.mainMenu = mainMenu
    }

    private func makeWindow() {
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 440, height: 180),
                          styleMask: [.titled, .closable, .miniaturizable],
                          backing: .buffered, defer: false)
        window.title = "Local Chromium"
        window.isReleasedWhenClosed = false
        window.center()
        guard let content = window.contentView else { return }

        let detail = NSTextField(wrappingLabelWithString: "独立窗口退出后清理资料。要保留登录状态，打开工作资料，下次选择同一个文件夹即可。")
        detail.textColor = .secondaryLabelColor
        detail.font = .preferredFont(forTextStyle: .body)
        status.font = .preferredFont(forTextStyle: .headline)
        status.setAccessibilityIdentifier("session-count")
        newWindowButton.target = self
        newWindowButton.action = #selector(newSession(_:))
        newWindowButton.bezelStyle = .rounded
        newWindowButton.controlSize = .large
        newWindowButton.keyEquivalent = "\r"
        newWindowButton.setAccessibilityIdentifier("new-session")
        workspaceButton.target = self
        workspaceButton.action = #selector(pickWorkspace)
        workspaceButton.bezelStyle = .rounded
        workspaceButton.controlSize = .large
        workspaceButton.setAccessibilityIdentifier("open-workspace")
        let buttons = NSStackView(views: [newWindowButton, workspaceButton])
        buttons.spacing = 8
        let stack = NSStackView(views: [status, detail, buttons])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 24),
            stack.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -24),
            stack.centerYAnchor.constraint(equalTo: content.centerYAnchor),
            detail.widthAnchor.constraint(equalTo: stack.widthAnchor)
        ])
        updateStatus()
    }

    @objc private func showControlWindow() {
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !quitting { showControlWindow() }
        return true
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        sessions.isEmpty
    }

    private func browserExecutable() throws -> URL {
        guard let resources = Bundle.main.resourceURL,
              let relative = Bundle.main.object(forInfoDictionaryKey: "LocalChromiumBrowserBundle") as? String,
              !relative.isEmpty,
              !relative.hasPrefix("/") else {
            throw LauncherError.missingBrowser
        }
        let resolvedResources = resources.standardizedFileURL.resolvingSymlinksInPath()
        let candidateBundle = resources.appendingPathComponent(relative).standardizedFileURL.resolvingSymlinksInPath()
        guard candidateBundle.path.hasPrefix(resolvedResources.path + "/"),
              let executable = Bundle(url: candidateBundle)?.executableURL else {
            throw LauncherError.missingBrowser
        }
        let resolvedExec = executable.standardizedFileURL.resolvingSymlinksInPath()
        guard resolvedExec.path.hasPrefix(resolvedResources.path + "/"),
              FileManager.default.isExecutableFile(atPath: resolvedExec.path) else {
            throw LauncherError.missingBrowser
        }
        return resolvedExec
    }

    @objc private func newSession(_ sender: Any?) {
        startSession(in: nil)
    }

    @objc private func pickWorkspace() {
        guard !quitting else { return }
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.canCreateDirectories = true
        panel.prompt = "使用此文件夹"
        panel.message = "浏览器资料将保存在所选文件夹的 Local Chromium Profile 子目录中。"
        if panel.runModal() == .OK, let url = panel.url {
            startSession(in: url)
        }
    }

    private func startSession(in workspace: URL?) {
        guard !quitting else { return }
        let id = UUID()
        let files = FileManager.default
        let profile: URL
        if let workspace {
            var directory: ObjCBool = false
            guard files.fileExists(atPath: workspace.path, isDirectory: &directory), directory.boolValue else {
                showError("工作文件夹不存在", detail: workspace.path)
                return
            }
            profile = workspace.standardizedFileURL.resolvingSymlinksInPath()
                .appendingPathComponent("Local Chromium Profile", isDirectory: true)
            if let active = sessions.values.first(where: { $0.profile == profile && $0.process.isRunning }) {
                NSRunningApplication(processIdentifier: active.process.processIdentifier)?.activate(options: [])
                return
            }
        } else {
            profile = files.temporaryDirectory.appendingPathComponent("local-chromium-" + id.uuidString, isDirectory: true)
        }
        do {
            let executable = try browserExecutable()
            if workspace != nil {
                try files.createDirectory(at: profile.deletingLastPathComponent(), withIntermediateDirectories: true)
            }
            if mkdir(profile.path, 0o700) != 0 && errno != EEXIST {
                throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
            }
            let dirFd = open(profile.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
            if dirFd < 0 {
                showError("浏览器资料目录不安全或不可用", detail: "资料目录不能是符号链接，请选择其他工作文件夹。")
                return
            }
            defer { close(dirFd) }
            var st = stat()
            if fstat(dirFd, &st) != 0 || st.st_uid != getuid() || fchmod(dirFd, 0o700) != 0 {
                showError("浏览器资料目录权限校验失败", detail: "请选择当前用户拥有的工作文件夹。")
                return
            }
            let process = Process()
            process.executableURL = executable
            let allowedKeys: Set<String> = ["HOME", "USER", "LOGNAME", "PATH", "TMPDIR", "LANG", "SHELL", "XPC_FLAGS", "XPC_SERVICE_NAME", "__CF_USER_TEXT_ENCODING"]
            process.environment = ProcessInfo.processInfo.environment.filter { key, _ in
                allowedKeys.contains(key) || key.hasPrefix("LC_")
            }
            process.arguments = ["--no-first-run", "--no-default-browser-check", "--user-data-dir=" + profile.path, "about:blank"]
            process.terminationHandler = { [weak self] _ in
                DispatchQueue.main.async { self?.finished(id) }
            }
            do {
                try process.run()
            } catch {
                if workspace == nil { removeProfile(profile) }
                throw error
            }
            sessions[id] = Session(process: process, profile: profile, temporary: workspace == nil)
            updateStatus()
        } catch {
            showError("无法启动浏览器", detail: error.localizedDescription)
        }
    }

    private func removeProfile(_ profile: URL) {
        do {
            try FileManager.default.removeItem(at: profile)
        } catch {
            if !quitting {
                showError("临时资料目录清理失败", detail: profile.path + "\n" + error.localizedDescription)
            } else {
                NSLog("Local Chromium could not remove profile at %@: %@", profile.path, error.localizedDescription)
            }
        }
    }

    private func finished(_ id: UUID) {
        guard let session = sessions.removeValue(forKey: id) else { return }
        if session.temporary { removeProfile(session.profile) }
        updateStatus()
        if quitting, sessions.isEmpty {
            NSApp.reply(toApplicationShouldTerminate: true)
        } else if !quitting, session.process.terminationStatus != 0 {
            showError("浏览器已退出", detail: "退出代码 " + String(session.process.terminationStatus))
        } else if !quitting, sessions.isEmpty, !window.isVisible, !window.isMiniaturized {
            NSApp.terminate(nil)
        }
    }

    private func updateStatus() {
        status.stringValue = quitting ? "正在关闭浏览器…" : "运行中的浏览器：\(sessions.count)"
        newWindowButton.isEnabled = !quitting
        workspaceButton.isEnabled = !quitting
    }

    private func showError(_ title: String, detail: String) {
        showControlWindow()
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = detail
        alert.addButton(withTitle: "好")
        alert.runModal()
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard !sessions.isEmpty else { return .terminateNow }
        if quitting { return .terminateLater }
        showControlWindow()
        let reply = NSAlert()
        reply.messageText = "关闭所有独立浏览器并退出？"
        reply.informativeText = "还有 \(sessions.count) 个浏览器正在运行。退出后会清理临时窗口的资料，工作资料将保存在所选目录中。"
        reply.addButton(withTitle: "取消")
        reply.addButton(withTitle: "关闭并退出")
        guard reply.runModal() == .alertSecondButtonReturn else { return .terminateCancel }
        // A browser can exit on its own while the confirmation dialog is open.
        guard !sessions.isEmpty else { return .terminateNow }
        quitting = true
        updateStatus()
        for session in sessions.values where session.process.isRunning {
            let application = NSRunningApplication(processIdentifier: session.process.processIdentifier)
            if application?.terminate() != true, session.process.isRunning {
                session.process.terminate()
            }
        }
        // Chrome may ask the user to confirm closing a page with unsaved work.
        quitTimeoutWorkItem?.cancel()
        let timeoutItem = DispatchWorkItem { [weak self] in
            guard let self, self.quitting, !self.sessions.isEmpty else { return }
            self.quitting = false
            self.quitTimeoutWorkItem = nil
            self.updateStatus()
            NSApp.reply(toApplicationShouldTerminate: false)
            self.window.makeKeyAndOrderFront(nil)
            self.status.stringValue = "仍有 \(self.sessions.count) 个浏览器运行中，请检查其退出提示。"
        }
        quitTimeoutWorkItem = timeoutItem
        DispatchQueue.main.asyncAfter(deadline: .now() + 12, execute: timeoutItem)
        return .terminateLater
    }
}

@main
private struct LocalChromiumApp {
    @MainActor static func main() {
        let application = NSApplication.shared
        let launcher = Launcher()
        application.setActivationPolicy(.regular)
        application.delegate = launcher
        withExtendedLifetime(launcher) { application.run() }
    }
}
