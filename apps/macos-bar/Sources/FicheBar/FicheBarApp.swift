import AppKit
import Combine
import FicheBarCore
import SwiftUI

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSPopoverDelegate {
    private var controller: DaemonController?
    private var statusItem: NSStatusItem?
    private var popover: NSPopover?
    private var cancellables: Set<AnyCancellable> = []
    private var localEventMonitor: Any?
    private var globalEventMonitor: Any?
    private var lastCliffAvoidedEvents: Int = 0
    private var cliffGlintActive: Bool = false
    private var cliffGlintGeneration: Int = 0

    func applicationDidFinishLaunching(_ notification: Notification) {
        if let dir = Self.snapshotDirArgument() {
            Self.renderSnapshots(to: dir)
            NSApplication.shared.terminate(nil)
            return
        }
        NSApplication.shared.setActivationPolicy(.accessory)
        Self.installMinimalEditMenu()

        let controller = DaemonController()
        self.controller = controller
        setupStatusItem(controller: controller)
    }

    private static func installMinimalEditMenu() {
        let mainMenu = NSApp.mainMenu ?? NSMenu()
        if mainMenu.items.isEmpty {
            let appItem = NSMenuItem()
            appItem.submenu = NSMenu()
            mainMenu.addItem(appItem)
        }
        let hasEditShortcuts = mainMenu.items.contains { item in
            item.submenu?.items.contains(where: { $0.action == #selector(NSText.paste(_:)) }) == true
        }
        if !hasEditShortcuts {
            let editItem = NSMenuItem(title: "Edit", action: nil, keyEquivalent: "")
            let editMenu = NSMenu(title: "Edit")
            editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
            editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
            editMenu.addItem(.separator())
            editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
            editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
            editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
            editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
            editItem.submenu = editMenu
            mainMenu.addItem(editItem)
        }
        NSApp.mainMenu = mainMenu
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }

    private func setupStatusItem(controller: DaemonController) {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let button = item.button {
            button.imagePosition = .imageLeading
            button.font = NSFont.monospacedDigitSystemFont(
                ofSize: NSFont.menuBarFont(ofSize: 0).pointSize,
                weight: .regular
            )
            button.target = self
            button.action = #selector(togglePopover(_:))
            button.sendAction(on: [.leftMouseUp, .rightMouseUp])
        }
        self.statusItem = item
        updateStatusItemDisplay(controller: controller)

        Publishers.CombineLatest4(controller.$phase, controller.$stats, controller.$lastTurn, controller.$menuBarStyle)
            .receive(on: DispatchQueue.main)
            .sink { [weak self, weak controller] _, stats, _, _ in
                guard let self, let controller else { return }
                let cliffNow = stats?.cliffAvoidedEvents ?? 0
                if controller.phase == .live && cliffNow > self.lastCliffAvoidedEvents && self.lastCliffAvoidedEvents > 0 {
                    self.triggerCliffGlint(controller: controller)
                }
                self.lastCliffAvoidedEvents = cliffNow
                self.updateStatusItemDisplay(controller: controller)
            }
            .store(in: &cancellables)

        controller.$themeID
            .receive(on: DispatchQueue.main)
            .sink { [weak self] themeID in
                self?.popover?.appearance = Self.nsAppearance(for: Theme.of(themeID).scheme)
            }
            .store(in: &cancellables)
    }

    private func triggerCliffGlint(controller: DaemonController) {
        guard !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else { return }
        cliffGlintGeneration &+= 1
        let gen = cliffGlintGeneration
        cliffGlintActive = true
        updateStatusItemDisplay(controller: controller)
        Task { @MainActor [weak self, weak controller] in
            try? await Task.sleep(for: .milliseconds(220))
            guard let self, let controller, self.cliffGlintGeneration == gen else { return }
            self.cliffGlintActive = false
            self.updateStatusItemDisplay(controller: controller)
        }
    }

    private func updateStatusItemDisplay(controller: DaemonController) {
        guard let button = statusItem?.button else { return }
        let display = Self.menuBarDisplay(phase: controller.phase, stats: controller.stats)
        let style = controller.menuBarStyle
        let irisState = controller.stats?.irisHealthState(
            phase: controller.phase,
            cliffGlintActive: cliffGlintActive
        ) ?? {
            switch controller.phase {
            case .stopped: return .stopped
            case .starting: return .starting
            case .paused: return .paused
            case .live: return .saving
            }
        }()
        let cacheHitRatio: Double? = {
            if let pct = controller.lastTurn?.lastTurn?.cacheHitPct {
                return pct / 100.0
            }
            if let pct = controller.stats?.renderCache?.hitRatePct {
                return pct / 100.0
            }
            return nil
        }()

        switch style {
        case .colorIrisRail:
            button.image = FicheMenuBarIcon.makeColorIrisImage(state: irisState, cacheHitRatio: cacheHitRatio, showRail: true)
            button.title = ""
            button.imagePosition = .imageOnly
            statusItem?.length = NSStatusItem.variableLength
        case .colorIris:
            button.image = FicheMenuBarIcon.makeColorIrisImage(state: irisState, cacheHitRatio: cacheHitRatio, showRail: false)
            button.title = ""
            button.imagePosition = .imageOnly
            statusItem?.length = NSStatusItem.squareLength
        case .monochrome:
            button.image = FicheMenuBarIcon.makeTemplateImage(phase: controller.phase)
            button.title = ""
            button.imagePosition = .imageOnly
            statusItem?.length = NSStatusItem.squareLength
        case .compactMetric:
            button.image = FicheMenuBarIcon.makeColorIrisImage(state: irisState, cacheHitRatio: cacheHitRatio, showRail: false)
            button.title = display.text
            button.imagePosition = .imageLeading
            statusItem?.length = NSStatusItem.variableLength
        }
        button.setAccessibilityLabel(display.accessibilityText)
        button.toolTip = display.accessibilityText
    }

    @objc private func togglePopover(_ sender: Any?) {
        if popover?.isShown == true {
            closePopover()
            return
        }
        guard let button = (sender as? NSStatusBarButton) ?? statusItem?.button,
              let controller
        else {
            return
        }
        showPopover(relativeTo: button, controller: controller)
    }

    private func showPopover(relativeTo button: NSStatusBarButton, controller: DaemonController) {
        let hosting = NSHostingController(rootView: PopoverView(controller: controller))
        hosting.sizingOptions = [.preferredContentSize]
        hosting.view.frame = NSRect(x: 0, y: 0, width: 360, height: 640)
        hosting.view.layoutSubtreeIfNeeded()
        let maxHeight = min(740.0, max(420.0, (button.window?.screen?.visibleFrame.height ?? 800.0) - 48.0))
        let fitHeight = max(420.0, min(ceil(hosting.view.fittingSize.height), maxHeight))
        let initialSize = NSSize(width: 360, height: fitHeight)
        hosting.preferredContentSize = initialSize

        let popover = NSPopover()
        popover.behavior = .applicationDefined
        popover.animates = true
        popover.delegate = self
        popover.appearance = Self.nsAppearance(for: Theme.of(controller.themeID).scheme)
        popover.contentViewController = hosting
        popover.contentSize = initialSize
        self.popover = popover
        controller.setPopoverOpen(true)

        popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
        NSApp.activate()
        popover.contentViewController?.view.window?.makeKey()
        installPopoverDismissMonitors(anchor: button)
    }

    private func closePopover() {
        removePopoverDismissMonitors()
        let current = popover
        popover = nil
        controller?.setPopoverOpen(false)
        current?.performClose(nil)
    }

    private func installPopoverDismissMonitors(anchor button: NSStatusBarButton) {
        removePopoverDismissMonitors()
        let localMask: NSEvent.EventTypeMask = [.leftMouseDown, .rightMouseDown, .otherMouseDown, .keyDown]
        let globalMask: NSEvent.EventTypeMask = [.leftMouseDown, .rightMouseDown, .otherMouseDown]

        localEventMonitor = NSEvent.addLocalMonitorForEvents(matching: localMask) { [weak self, weak button] event in
            guard let self, self.popover?.isShown == true else { return event }
            if event.type == .keyDown {
                if event.keyCode == 53,
                   let popoverWindow = self.popover?.contentViewController?.view.window,
                   event.window === popoverWindow
                {
                    if popoverWindow.firstResponder is NSTextView {
                        return event
                    }
                    self.closePopover()
                    return nil
                }
                return event
            }
            if !self.eventIsInsidePopoverOrAnchor(event, anchor: button) {
                self.closePopover()
            }
            return event
        }

        globalEventMonitor = NSEvent.addGlobalMonitorForEvents(matching: globalMask) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.popover?.isShown == true else { return }
                self.closePopover()
            }
        }
    }

    private func removePopoverDismissMonitors() {
        if let monitor = localEventMonitor {
            NSEvent.removeMonitor(monitor)
            localEventMonitor = nil
        }
        if let monitor = globalEventMonitor {
            NSEvent.removeMonitor(monitor)
            globalEventMonitor = nil
        }
    }

    private func eventIsInsidePopoverOrAnchor(_ event: NSEvent, anchor button: NSStatusBarButton?) -> Bool {
        if let eventWindow = event.window {
            if eventWindow.level.rawValue >= NSWindow.Level.popUpMenu.rawValue {
                return true
            }
            if let popoverWindow = popover?.contentViewController?.view.window {
                if eventWindow === popoverWindow {
                    return true
                }
                if popoverWindow.childWindows?.contains(where: { $0 === eventWindow }) == true {
                    return true
                }
            }
        }
        guard let button,
              let buttonWindow = button.window,
              event.window === buttonWindow
        else {
            return false
        }
        let location = button.convert(event.locationInWindow, from: nil)
        return button.bounds.contains(location)
    }

    nonisolated func popoverDidClose(_ notification: Notification) {
        let closedID = (notification.object as AnyObject?).map(ObjectIdentifier.init)
        if Thread.isMainThread {
            MainActor.assumeIsolated {
                guard let active = self.popover, closedID == ObjectIdentifier(active) else { return }
                self.removePopoverDismissMonitors()
                self.popover = nil
                self.controller?.setPopoverOpen(false)
            }
        } else {
            Task { @MainActor [weak self] in
                guard let self, let active = self.popover, closedID == ObjectIdentifier(active) else { return }
                self.removePopoverDismissMonitors()
                self.popover = nil
                self.controller?.setPopoverOpen(false)
            }
        }
    }

    private static func nsAppearance(for scheme: ColorScheme?) -> NSAppearance? {
        switch scheme {
        case .light: return NSAppearance(named: .aqua)
        case .dark: return NSAppearance(named: .darkAqua)
        case nil: return nil
        @unknown default: return nil
        }
    }

    private static func snapshotDirArgument() -> URL? {
        let args = ProcessInfo.processInfo.arguments
        guard let idx = args.firstIndex(of: "--snapshot-dir"), idx + 1 < args.count else {
            return nil
        }
        return URL(fileURLWithPath: args[idx + 1], isDirectory: true)
    }

    private static func renderSnapshots(to dir: URL) {
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)

        let specs: [(filename: String, theme: ThemeID, appearance: NSAppearance.Name, tab: PopoverTab)] = [
            ("editorial.png", .editorial, .aqua, .activity),
            ("native-light.png", .native, .aqua, .activity),
            ("native-dark.png", .native, .darkAqua, .activity),
            ("slate.png", .slate, .darkAqua, .activity),
            ("terminal.png", .terminal, .darkAqua, .activity),
            ("midnight.png", .midnight, .darkAqua, .activity),
            ("agents-editorial.png", .editorial, .aqua, .agents),
            ("control-editorial.png", .editorial, .aqua, .control),
            ("control-native.png", .native, .aqua, .control),
            ("control-slate.png", .slate, .darkAqua, .control),
            ("stages-editorial.png", .editorial, .aqua, .stages),
        ]

        for spec in specs {
            let controller = DaemonController.previewSample(theme: spec.theme, tab: spec.tab)
            let view = PopoverView(controller: controller, initialTab: spec.tab)
            guard let data = renderRetinaPNG(rootView: view, width: 360, appearanceName: spec.appearance) else {
                continue
            }
            let outURL = dir.appendingPathComponent(spec.filename)
            try? data.write(to: outURL)
        }

        let aboutView = AboutPanelView(daemonVersion: FicheAppVersion.shortVersion()).themed(Theme.of(.editorial))
        if let aboutData = renderRetinaPNG(
            rootView: aboutView,
            width: 320,
            minHeight: 280,
            appearanceName: .aqua
        ) {
            try? aboutData.write(to: dir.appendingPathComponent("about-editorial.png"))
        }

        // Menu bar icon contrast showcase (light & dark strips)
        let menuBarStrip = VStack(alignment: .leading, spacing: 14) {
            ForEach([("Light Menu Bar", Color(white: 0.94), Color.black), ("Dark Menu Bar", Color(white: 0.11), Color.white)], id: \.0) { title, bg, fg in
                VStack(alignment: .leading, spacing: 6) {
                    Text(title).font(.caption.weight(.semibold)).foregroundStyle(fg.opacity(0.75))
                    HStack(spacing: 14) {
                        ForEach([
                            ("Save+Rail", FicheMenuBarIcon.makeColorIrisImage(state: .saving, cacheHitRatio: 0.88, showRail: true)),
                            ("Burn+Rail", FicheMenuBarIcon.makeColorIrisImage(state: .warmingOrBurn, cacheHitRatio: 0.28, showRail: true)),
                            ("Cliff", FicheMenuBarIcon.makeColorIrisImage(state: .cliffGlint, cacheHitRatio: 0.95, showRail: true)),
                            ("Iris", FicheMenuBarIcon.makeColorIrisImage(state: .saving, cacheHitRatio: nil, showRail: false)),
                            ("Paused", FicheMenuBarIcon.makeColorIrisImage(state: .paused, cacheHitRatio: 0.72, showRail: true)),
                            ("Stopped", FicheMenuBarIcon.makeColorIrisImage(state: .stopped, cacheHitRatio: nil, showRail: true)),
                        ], id: \.0) { label, nsImg in
                            VStack(spacing: 3) {
                                Image(nsImage: nsImg)
                                    .interpolation(.high)
                                Text(label).font(.system(size: 9)).foregroundStyle(fg.opacity(0.7))
                            }
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(RoundedRectangle(cornerRadius: 8).fill(bg))
                }
            }
        }
        .padding(16)
        .background(Color(white: 0.5))
        if let barData = renderRetinaPNG(
            rootView: menuBarStrip,
            width: 380,
            minHeight: 160,
            appearanceName: .aqua
        ) {
            try? barData.write(to: dir.appendingPathComponent("menubar-icons.png"))
        }

        // Scale-adaptive Chronos showcase across 1D / 1W / 14D / 1M (with pinned drilldown Loupe) / 1Y
        let previewStats = DaemonController.previewSample(theme: .editorial).stats
        let edTheme = Theme.of(.editorial)
        let mnTheme = Theme.of(.midnight)
        let pinnedMixedDate = previewStats?.dailyHistory.first(where: { $0.savedTokens < 0 && $0.savedUsd > 0 })?.date
        let chronosStrip = HStack(alignment: .top, spacing: 14) {
            ForEach([("Editorial (Light)", edTheme), ("Midnight (Dark)", mnTheme)], id: \.0) { colTitle, t in
                VStack(alignment: .leading, spacing: 10) {
                    Text(colTitle.uppercased())
                        .font(.system(size: 10, weight: .bold, design: .monospaced))
                        .foregroundStyle(t.secondaryText)
                        .padding(.horizontal, 4)
                    ForEach([HeatmapRange.day, .week, .fourteenDays, .month, .year]) { r in
                        SavingsHeatmapView(
                            stats: previewStats,
                            range: .constant(r),
                            metric: .constant(.tokens),
                            theme: t,
                            initialPinnedCellId: r == .month ? pinnedMixedDate : nil
                        )
                        .background(
                            t.surface == .clear ? t.ground : t.surface,
                            in: RoundedRectangle(cornerRadius: max(6, t.cardCornerRadius), style: .continuous)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: max(6, t.cardCornerRadius), style: .continuous)
                                .strokeBorder(t.hairline, lineWidth: 0.75)
                        )
                    }
                }
                .padding(12)
                .frame(width: 356)
                .themed(t)
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            }
        }
        .padding(14)
        .background(Color(white: 0.45))
        if let modesData = renderRetinaPNG(
            rootView: chronosStrip,
            width: 754,
            minHeight: 740,
            maxHeight: 980,
            appearanceName: .aqua
        ) {
            try? modesData.write(to: dir.appendingPathComponent("chronos-modes.png"))
        }

        // Side-by-side full popover showcase (Editorial Light + Midnight Dark)
        let pairView = HStack(alignment: .top, spacing: 16) {
            PopoverView(controller: DaemonController.previewSample(theme: .editorial, tab: .activity), initialTab: .activity)
                .frame(width: 360)
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            PopoverView(controller: DaemonController.previewSample(theme: .midnight, tab: .activity), initialTab: .activity)
                .frame(width: 360)
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
        .padding(16)
        .background(Color(white: 0.35))
        if let pairData = renderRetinaPNG(
            rootView: pairView,
            width: 768,
            minHeight: 680,
            appearanceName: .aqua
        ) {
            try? pairData.write(to: dir.appendingPathComponent("editorial-midnight-pair.png"))
        }
    }

    private static func renderRetinaPNG<Content: View>(
        rootView: Content,
        width: CGFloat,
        minHeight: CGFloat = 500,
        maxHeight: CGFloat = 760,
        appearanceName: NSAppearance.Name
    ) -> Data? {
        let appearance = NSAppearance(named: appearanceName)
        let hosting = NSHostingView(rootView: rootView)
        hosting.appearance = appearance

        let window = NSWindow(
            contentRect: NSRect(x: -10_000, y: -10_000, width: width, height: max(860, maxHeight + 80)),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        window.appearance = appearance
        window.isOpaque = true
        window.contentView = hosting

        var fitHeight: CGFloat = 620
        appearance?.performAsCurrentDrawingAppearance {
            hosting.frame = NSRect(origin: .zero, size: CGSize(width: width, height: max(860, maxHeight + 80)))
            hosting.layoutSubtreeIfNeeded()
            let fitting = hosting.fittingSize
            fitHeight = max(minHeight, min(ceil(fitting.height), maxHeight))
            hosting.frame = NSRect(origin: .zero, size: CGSize(width: width, height: fitHeight))
            window.setContentSize(CGSize(width: width, height: fitHeight))
            hosting.layoutSubtreeIfNeeded()
        }

        let targetSize = CGSize(width: width, height: fitHeight)
        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: Int(targetSize.width * 2),
            pixelsHigh: Int(targetSize.height * 2),
            bitsPerSample: 8,
            samplesPerPixel: 4,
            hasAlpha: true,
            isPlanar: false,
            colorSpaceName: .deviceRGB,
            bytesPerRow: 0,
            bitsPerPixel: 0
        ) else {
            return nil
        }
        rep.size = targetSize

        appearance?.performAsCurrentDrawingAppearance {
            hosting.cacheDisplay(in: hosting.bounds, to: rep)
        }
        window.close()
        return rep.representation(using: .png, properties: [:])
    }

    private static func menuBarDisplay(
        phase: DaemonPhase,
        stats: ProxyStatsResponse?
    ) -> (text: String, accessibilityText: String) {
        switch phase {
        case .stopped:
            return ("Off", "Fiche daemon stopped")
        case .starting:
            return ("Starting", "Fiche daemon starting")
        case .paused:
            return ("Paused", "Fiche compression paused")
        case .live:
            guard let stats else { return ("fiche", "Fiche active, waiting for statistics") }
            guard stats.compressedRequests > 0 || stats.savedInputTokens != 0 ||
                  stats.rawSavedTokens != 0 || stats.savedUsd != 0 else {
                return ("fiche", "Fiche active, no compressed turns yet")
            }

            let change: String
            if abs(stats.savedPct) >= 0.5 {
                change = Fmt.signedPctDelta(stats.savedPct)
            } else if stats.savedInputTokens != 0 {
                change = Fmt.signedTokenDelta(stats.savedInputTokens)
            } else {
                change = "\(stats.compressedRequests) req"
            }

            let price: String
            if stats.allRequestsUnpriced {
                price = "unpriced"
            } else if stats.savedUsd < 0 || stats.savedInputTokens < 0 {
                price = Fmt.savingsUsd(stats.savedUsd)
            } else {
                price = Fmt.usd(stats.savedUsd)
            }
            return ("\(change) · \(price)", stats.menuBarSummary)
        }
    }
}

@main
struct FicheBarApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    var body: some Scene {
        Settings {
            EmptyView()
        }
    }
}
