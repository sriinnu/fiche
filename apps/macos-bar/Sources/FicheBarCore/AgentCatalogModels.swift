import Foundation

// MARK: - P9: `fiche agents --json` Shared Agent Catalog

public struct CatalogDesktopAgent: Decodable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let displayName: String
    public let bundleAliases: [String]
    public let bundleIds: [String]
    public let framework: String
    public let proxyFlagSupported: Bool
    public let installed: Bool
    public let bundlePath: String?
    public let bundleId: String?
    public let notes: String?

    public init(
        id: String,
        name: String,
        displayName: String,
        bundleAliases: [String],
        bundleIds: [String] = [],
        framework: String,
        proxyFlagSupported: Bool,
        installed: Bool = false,
        bundlePath: String? = nil,
        bundleId: String? = nil,
        notes: String? = nil
    ) {
        self.id = id
        self.name = name
        self.displayName = displayName
        self.bundleAliases = bundleAliases
        self.bundleIds = bundleIds
        self.framework = framework
        self.proxyFlagSupported = proxyFlagSupported
        self.installed = installed
        self.bundlePath = bundlePath
        self.bundleId = bundleId
        self.notes = notes
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        let name = c.firstString("name") ?? ""
        self.id = c.firstString("id") ?? name.lowercased()
        self.name = name
        self.displayName = c.firstString("display_name", "displayName") ?? name
        self.bundleAliases = c.firstStringArray("bundle_aliases", "bundleAliases") ?? (name.isEmpty ? [] : [name])
        self.bundleIds = c.firstStringArray("bundle_ids", "bundleIds") ?? []
        self.framework = c.firstString("framework") ?? "electron"
        self.proxyFlagSupported = c.firstBool("proxy_flag_supported", "proxyFlagSupported") ?? (self.framework == "electron" || self.framework == "codex")
        self.installed = c.firstBool("installed") ?? false
        self.bundlePath = c.firstString("bundle_path", "bundlePath")
        self.bundleId = c.firstString("bundle_id", "bundleId")
        self.notes = c.firstString("notes")
    }
}

public struct CatalogCliAgent: Decodable, Sendable, Equatable, Identifiable {
    public let id: String
    public let command: String
    public let displayName: String
    public let shellAlias: String
    public let providerHint: String
    public let supportsWarp: Bool
    public let installed: Bool
    public let binaryPath: String?

    public init(
        id: String,
        command: String,
        displayName: String,
        shellAlias: String,
        providerHint: String,
        supportsWarp: Bool = true,
        installed: Bool = false,
        binaryPath: String? = nil
    ) {
        self.id = id
        self.command = command
        self.displayName = displayName
        self.shellAlias = shellAlias
        self.providerHint = providerHint
        self.supportsWarp = supportsWarp
        self.installed = installed
        self.binaryPath = binaryPath
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        let cmd = c.firstString("command") ?? ""
        self.id = c.firstString("id") ?? cmd
        self.command = cmd
        self.displayName = c.firstString("display_name", "displayName") ?? cmd
        self.shellAlias = c.firstString("shell_alias", "shellAlias") ?? ""
        self.providerHint = c.firstString("provider_hint", "providerHint", "provider") ?? "Multi"
        self.supportsWarp = c.firstBool("supports_warp", "supportsWarp") ?? true
        self.installed = c.firstBool("installed") ?? false
        self.binaryPath = c.firstString("binary_path", "binaryPath")
    }
}

public struct AgentCatalogResponse: Decodable, Sendable, Equatable {
    public let ok: Bool
    public let catalogVersion: Int
    public let desktopAgents: [CatalogDesktopAgent]
    public let cliAgents: [CatalogCliAgent]

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        self.ok = c.firstBool("ok") ?? true
        self.catalogVersion = c.firstInt("catalog_version", "catalogVersion") ?? 1
        self.desktopAgents = (try? c.decodeIfPresent([CatalogDesktopAgent].self, forKey: DynamicCodingKey("desktop_agents")))
            ?? (try? c.decodeIfPresent([CatalogDesktopAgent].self, forKey: DynamicCodingKey("desktopAgents")))
            ?? []
        self.cliAgents = (try? c.decodeIfPresent([CatalogCliAgent].self, forKey: DynamicCodingKey("cli_agents")))
            ?? (try? c.decodeIfPresent([CatalogCliAgent].self, forKey: DynamicCodingKey("cliAgents")))
            ?? []
    }
}

public enum BuiltinAgentCatalog {
    public static let desktopAgents: [CatalogDesktopAgent] = [
        CatalogDesktopAgent(id: "antigravity", name: "Antigravity", displayName: "Antigravity", bundleAliases: ["Antigravity"], framework: "electron", proxyFlagSupported: true),
        CatalogDesktopAgent(id: "antigravity-ide", name: "Antigravity IDE", displayName: "Antigravity IDE", bundleAliases: ["Antigravity IDE"], framework: "electron", proxyFlagSupported: true),
        CatalogDesktopAgent(id: "cursor", name: "Cursor", displayName: "Cursor", bundleAliases: ["Cursor"], framework: "electron", proxyFlagSupported: true),
        CatalogDesktopAgent(id: "claude", name: "Claude", displayName: "Claude", bundleAliases: ["Claude"], framework: "electron", proxyFlagSupported: true),
        CatalogDesktopAgent(id: "windsurf", name: "Windsurf", displayName: "Windsurf", bundleAliases: ["Windsurf"], framework: "electron", proxyFlagSupported: true),
        CatalogDesktopAgent(id: "vscode", name: "Visual Studio Code", displayName: "Visual Studio Code", bundleAliases: ["Visual Studio Code"], framework: "electron", proxyFlagSupported: true),
        CatalogDesktopAgent(id: "vscode-insiders", name: "Visual Studio Code - Insiders", displayName: "VS Code Insiders", bundleAliases: ["Visual Studio Code - Insiders"], framework: "electron", proxyFlagSupported: true),
        CatalogDesktopAgent(id: "zed", name: "Zed", displayName: "Zed", bundleAliases: ["Zed"], framework: "native", proxyFlagSupported: false),
        CatalogDesktopAgent(id: "opencode", name: "OpenCode", displayName: "OpenCode", bundleAliases: ["OpenCode"], framework: "electron", proxyFlagSupported: true),
        CatalogDesktopAgent(id: "chatgpt", name: "ChatGPT", displayName: "ChatGPT (Codex)", bundleAliases: ["ChatGPT"], framework: "codex", proxyFlagSupported: true),
        CatalogDesktopAgent(id: "codex", name: "Codex", displayName: "Codex", bundleAliases: ["Codex"], framework: "codex", proxyFlagSupported: true),
        CatalogDesktopAgent(id: "deepseek-harness", name: "DeepSeek Harness", displayName: "DeepSeek Harness", bundleAliases: ["DeepSeek Harness"], framework: "electron", proxyFlagSupported: true),
        CatalogDesktopAgent(id: "kimi-code", name: "Kimi Code", displayName: "Kimi Code", bundleAliases: ["Kimi Code"], framework: "electron", proxyFlagSupported: true),
        CatalogDesktopAgent(id: "minimax-code", name: "MiniMax Code", displayName: "MiniMax Code", bundleAliases: ["MiniMax Code"], framework: "electron", proxyFlagSupported: true),
        CatalogDesktopAgent(id: "cline", name: "Cline", displayName: "Cline", bundleAliases: ["Cline"], framework: "tauri", proxyFlagSupported: false),
        CatalogDesktopAgent(id: "runic", name: "Runic", displayName: "Runic", bundleAliases: ["Runic"], framework: "electron", proxyFlagSupported: true),
    ]

    public static let cliAgents: [CatalogCliAgent] = [
        CatalogCliAgent(id: "claude", command: "claude", displayName: "Claude Code", shellAlias: "fclaude", providerHint: "Anthropic"),
        CatalogCliAgent(id: "codex", command: "codex", displayName: "OpenAI Codex CLI", shellAlias: "fcodex", providerHint: "OpenAI / ChatGPT"),
        CatalogCliAgent(id: "ribhu", command: "ribhu", displayName: "Ribhu", shellAlias: "fribhu", providerHint: "Multi-provider"),
        CatalogCliAgent(id: "kimi", command: "kimi", displayName: "Kimi CLI", shellAlias: "fkimi", providerHint: "Moonshot Kimi"),
        CatalogCliAgent(id: "agy", command: "agy", displayName: "Antigravity CLI", shellAlias: "fagy", providerHint: "Google / CloudCode"),
        CatalogCliAgent(id: "gemini", command: "gemini", displayName: "Gemini CLI", shellAlias: "fgemini", providerHint: "Google Gemini"),
        CatalogCliAgent(id: "opencode", command: "opencode", displayName: "OpenCode", shellAlias: "fopencode", providerHint: "Multi-provider"),
        CatalogCliAgent(id: "cursor-agent", command: "cursor-agent", displayName: "Cursor Agent", shellAlias: "fcursor", providerHint: "Cursor / Multi-provider"),
        CatalogCliAgent(id: "amp", command: "amp", displayName: "Amp CLI", shellAlias: "famp", providerHint: "Anthropic / OpenAI"),
        CatalogCliAgent(id: "pi", command: "pi", displayName: "Pi CLI", shellAlias: "fpi", providerHint: "Multi-provider"),
        CatalogCliAgent(id: "aider", command: "aider", displayName: "Aider", shellAlias: "faider", providerHint: "Multi-provider"),
    ]
}
