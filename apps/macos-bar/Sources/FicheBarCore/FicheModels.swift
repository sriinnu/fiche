import Foundation

// MARK: - Dynamic CodingKey & Resilient Decoding Helpers

public struct DynamicCodingKey: CodingKey, Hashable {
    public var stringValue: String
    public var intValue: Int?

    public init?(stringValue: String) {
        self.stringValue = stringValue
        self.intValue = nil
    }

    public init?(intValue: Int) {
        self.stringValue = String(intValue)
        self.intValue = intValue
    }

    public init(_ string: String) {
        self.stringValue = string
        self.intValue = nil
    }
}

public extension KeyedDecodingContainer where Key == DynamicCodingKey {
    func firstString(_ keys: String...) -> String? {
        for name in keys {
            let key = DynamicCodingKey(name)
            if let value = try? decodeIfPresent(String.self, forKey: key) {
                return value
            }
        }
        return nil
    }

    func firstBool(_ keys: String...) -> Bool? {
        for name in keys {
            let key = DynamicCodingKey(name)
            if let value = try? decodeIfPresent(Bool.self, forKey: key) {
                return value
            }
        }
        return nil
    }

    func firstInt(_ keys: String...) -> Int? {
        for name in keys {
            let key = DynamicCodingKey(name)
            if let value = try? decodeIfPresent(Int.self, forKey: key) {
                return value
            }
            if let doubleVal = try? decodeIfPresent(Double.self, forKey: key), doubleVal.isFinite {
                return Int(doubleVal.rounded())
            }
        }
        return nil
    }

    func firstInt64(_ keys: String...) -> Int64? {
        for name in keys {
            let key = DynamicCodingKey(name)
            if let value = try? decodeIfPresent(Int64.self, forKey: key) {
                return value
            }
            if let doubleVal = try? decodeIfPresent(Double.self, forKey: key), doubleVal.isFinite {
                return Int64(doubleVal.rounded())
            }
        }
        return nil
    }

    func firstDouble(_ keys: String...) -> Double? {
        for name in keys {
            let key = DynamicCodingKey(name)
            if let value = try? decodeIfPresent(Double.self, forKey: key), value.isFinite {
                return value
            }
        }
        return nil
    }

    func firstStringArray(_ keys: String...) -> [String]? {
        for name in keys {
            let key = DynamicCodingKey(name)
            if let value = try? decodeIfPresent([String].self, forKey: key) {
                return value
            }
        }
        return nil
    }
}

// MARK: - Daemon State

public enum DaemonPhase: String, Sendable, Equatable {
    case stopped
    case starting
    case paused
    case live
}

// MARK: - GET /api/health

public struct RuntimeOverlayInfo: Decodable, Sendable, Equatable {
    public let snapshot: String?
    public let addedModels: Int
    public let updatedModels: Int

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        self.snapshot = c.firstString("snapshot")
        self.addedModels = c.firstInt("added_models", "addedModels") ?? 0
        self.updatedModels = c.firstInt("updated_models", "updatedModels") ?? 0
    }
}

public struct HealthResponse: Decodable, Sendable, Equatable {
    public let ok: Bool
    public let name: String?
    public let version: String?
    public let pid: Int?
    public let host: String?
    public let port: Int?
    public let uptimeSec: Double?
    public let compressionEnabled: Bool?
    public let priceMode: String?
    public let runtimeOverlay: RuntimeOverlayInfo?
    public let allowedModels: [String]?
    public let enabledProviders: [String]?
    public let eventsFile: String?
    public let activeRequests: Int?

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        self.ok = c.firstBool("ok") ?? true
        self.name = c.firstString("name")
        self.version = c.firstString("version")
        self.pid = c.firstInt("pid")
        self.host = c.firstString("host")
        self.port = c.firstInt("port")
        self.uptimeSec = c.firstDouble("uptime_sec", "uptimeSec")
        self.compressionEnabled = c.firstBool("compression_enabled", "compressionEnabled")
        self.priceMode = c.firstString("price_mode", "priceMode")
        self.runtimeOverlay = (try? c.decodeIfPresent(RuntimeOverlayInfo.self, forKey: DynamicCodingKey("runtime_overlay")))
            ?? (try? c.decodeIfPresent(RuntimeOverlayInfo.self, forKey: DynamicCodingKey("runtimeOverlay")))
        self.allowedModels = c.firstStringArray("allowed_models", "allowedModels")
        self.enabledProviders = c.firstStringArray("enabled_providers", "enabledProviders")
        self.eventsFile = c.firstString("events_file", "eventsFile")
        self.activeRequests = c.firstInt("active_requests", "activeRequests")
    }
}

// MARK: - GET /proxy-stats

public struct RenderCacheStats: Decodable, Sendable, Equatable {
    public let entries: Int
    public let bytes: Int64
    public let maxBytes: Int64
    public let hits: Int
    public let misses: Int
    public let evictions: Int
    public let oversized: Int

    public var hitRatePct: Double? {
        let total = hits + misses
        guard total > 0 else { return nil }
        return (Double(hits) / Double(total)) * 100.0
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        self.entries = c.firstInt("entries") ?? 0
        self.bytes = c.firstInt64("bytes") ?? 0
        self.maxBytes = c.firstInt64("max_bytes", "maxBytes") ?? 0
        self.hits = c.firstInt("hits") ?? 0
        self.misses = c.firstInt("misses") ?? 0
        self.evictions = c.firstInt("evictions") ?? 0
        self.oversized = c.firstInt("oversized") ?? 0
    }
}

public struct PricingAssumptions: Decodable, Sendable, Equatable {
    public let priceMode: String?
    public let priceSnapshot: String?
    public let inputPerMtok: Double?
    public let source: String?
    public let usdPricedRequests: Int?
    public let usdUnpricedRequests: Int?

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        self.priceMode = c.firstString("price_mode", "priceMode")
        self.priceSnapshot = c.firstString("price_snapshot", "priceSnapshot")
        self.inputPerMtok = c.firstDouble("input_per_mtok", "inputPerMtok")
        self.source = c.firstString("source")
        self.usdPricedRequests = c.firstInt("usd_priced_requests", "usdPricedRequests")
        self.usdUnpricedRequests = c.firstInt("usd_unpriced_requests", "usdUnpricedRequests")
    }
}

public struct BucketModelSlice: Decodable, Sendable, Equatable, Hashable, Identifiable {
    public let model: String
    public let requests: Int
    public let savedTokens: Double
    public let savedUsd: Double

    public var id: String { model }

    public init(model: String, requests: Int, savedTokens: Double, savedUsd: Double) {
        self.model = model
        self.requests = requests
        self.savedTokens = savedTokens
        self.savedUsd = savedUsd
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        self.model = c.firstString("model") ?? "unknown"
        self.requests = c.firstInt("requests") ?? 0
        self.savedTokens = c.firstDouble("saved_tokens", "savedTokens") ?? 0
        self.savedUsd = c.firstDouble("saved_usd", "savedUsd") ?? 0
    }
}

public struct DailySavingsPoint: Decodable, Identifiable, Sendable, Equatable {
    public let date: String
    public let requests: Int
    public let compressed: Int
    public let imaged: Int
    public let textCompressed: Int
    public let baselineInputWeighted: Double
    public let actualInputWeighted: Double
    public let savedTokens: Double
    public let rawSavedTokens: Double
    public let savedPct: Double
    public let savedUsd: Double
    public let cliffSavedUsd: Double
    public let isToday: Bool
    public let topModels: [BucketModelSlice]

    public var id: String { date }

    public var shortDateLabel: String {
        if isToday { return "Today" }
        let parts = date.split(separator: "-")
        guard parts.count == 3, let month = Int(parts[1]), let day = Int(parts[2]), (1...12).contains(month) else {
            return date
        }
        let months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
        return "\(months[month - 1]) \(day)"
    }

    public init(
        date: String,
        requests: Int = 0,
        compressed: Int = 0,
        imaged: Int = 0,
        textCompressed: Int = 0,
        baselineInputWeighted: Double = 0,
        actualInputWeighted: Double = 0,
        savedTokens: Double = 0,
        rawSavedTokens: Double = 0,
        savedPct: Double = 0,
        savedUsd: Double = 0,
        cliffSavedUsd: Double = 0,
        isToday: Bool = false,
        topModels: [BucketModelSlice] = []
    ) {
        self.date = date
        self.requests = requests
        self.compressed = compressed
        self.imaged = imaged
        self.textCompressed = textCompressed
        self.baselineInputWeighted = baselineInputWeighted
        self.actualInputWeighted = actualInputWeighted
        self.savedTokens = savedTokens
        self.rawSavedTokens = rawSavedTokens
        self.savedPct = savedPct
        self.savedUsd = savedUsd
        self.cliffSavedUsd = cliffSavedUsd
        self.isToday = isToday
        self.topModels = topModels
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        self.date = c.firstString("date") ?? ""
        self.requests = c.firstInt("requests") ?? 0
        self.compressed = c.firstInt("compressed", "compressed_requests", "compressedRequests") ?? 0
        self.imaged = c.firstInt("imaged", "imaged_requests", "imagedRequests") ?? 0
        self.textCompressed = c.firstInt("text_compressed", "textCompressed", "text_compressed_requests") ?? 0
        let baseline = c.firstDouble("baseline_input_weighted", "baselineInputWeighted") ?? 0
        let actual = c.firstDouble("actual_input_weighted", "actualInputWeighted") ?? 0
        self.baselineInputWeighted = baseline
        self.actualInputWeighted = actual
        self.savedTokens = c.firstDouble("saved_tokens", "savedTokens", "saved_input_tokens") ?? (baseline - actual)
        self.rawSavedTokens = c.firstDouble("raw_saved_tokens", "rawSavedTokens") ?? 0
        self.savedPct = c.firstDouble("saved_pct", "savedPct") ?? 0
        self.savedUsd = c.firstDouble("saved_usd", "savedUsd") ?? 0
        self.cliffSavedUsd = c.firstDouble("cliff_saved_usd", "cliffSavedUsd") ?? 0
        self.isToday = c.firstBool("is_today", "isToday") ?? false
        self.topModels = (try? c.decodeIfPresent([BucketModelSlice].self, forKey: DynamicCodingKey("top_models")))
            ?? (try? c.decodeIfPresent([BucketModelSlice].self, forKey: DynamicCodingKey("topModels")))
            ?? []
    }
}

public struct HourlySavingsPoint: Decodable, Identifiable, Sendable, Equatable {
    public let hour: Int
    public let requests: Int
    public let compressed: Int
    public let imaged: Int
    public let textCompressed: Int
    public let baselineInputWeighted: Double
    public let actualInputWeighted: Double
    public let savedTokens: Double
    public let rawSavedTokens: Double
    public let savedPct: Double
    public let savedUsd: Double
    public let cliffSavedUsd: Double
    public let isCurrentHour: Bool
    public let topModels: [BucketModelSlice]

    public var id: Int { hour }
    public var hourLabel: String { String(format: "%02d:00", hour) }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        self.hour = c.firstInt("hour") ?? 0
        self.requests = c.firstInt("requests") ?? 0
        self.compressed = c.firstInt("compressed", "compressed_requests", "compressedRequests") ?? 0
        self.imaged = c.firstInt("imaged", "imaged_requests", "imagedRequests") ?? 0
        self.textCompressed = c.firstInt("text_compressed", "textCompressed", "text_compressed_requests") ?? 0
        let baseline = c.firstDouble("baseline_input_weighted", "baselineInputWeighted") ?? 0
        let actual = c.firstDouble("actual_input_weighted", "actualInputWeighted") ?? 0
        self.baselineInputWeighted = baseline
        self.actualInputWeighted = actual
        self.savedTokens = c.firstDouble("saved_tokens", "savedTokens", "saved_input_tokens") ?? (baseline - actual)
        self.rawSavedTokens = c.firstDouble("raw_saved_tokens", "rawSavedTokens") ?? 0
        self.savedPct = c.firstDouble("saved_pct", "savedPct") ?? 0
        self.savedUsd = c.firstDouble("saved_usd", "savedUsd") ?? 0
        self.cliffSavedUsd = c.firstDouble("cliff_saved_usd", "cliffSavedUsd") ?? 0
        self.isCurrentHour = c.firstBool("is_current_hour", "isCurrentHour") ?? false
        self.topModels = (try? c.decodeIfPresent([BucketModelSlice].self, forKey: DynamicCodingKey("top_models")))
            ?? (try? c.decodeIfPresent([BucketModelSlice].self, forKey: DynamicCodingKey("topModels")))
            ?? []
    }
}

public struct RollupRelayInfo: Decodable, Sendable, Equatable {
    public let sealedDays: Int
    public let lastSealedDate: String?
    public let liveDate: String
    public let cacheHit: Bool

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        self.sealedDays = c.firstInt("sealed_days", "sealedDays") ?? 0
        self.lastSealedDate = c.firstString("last_sealed_date", "lastSealedDate")
        self.liveDate = c.firstString("live_date", "liveDate") ?? ""
        self.cacheHit = c.firstBool("cache_hit", "cacheHit") ?? false
    }
}

public enum DesktopAppAttachmentState: String, Sendable, Equatable {
    case attached
    case launchedWithoutProxyFlag
    case runningDirect
    case stopped
}

public struct DiscoveredDesktopApp: Identifiable, Sendable, Equatable {
    public let id: String
    public let name: String
    public let displayName: String
    public let bundlePath: String
    public let isElectron: Bool
    public let attachmentState: DesktopAppAttachmentState
    public let attachedPIDs: [Int32]
    public let directPIDs: [Int32]

    public init(
        id: String,
        name: String,
        displayName: String,
        bundlePath: String,
        isElectron: Bool,
        attachmentState: DesktopAppAttachmentState,
        attachedPIDs: [Int32],
        directPIDs: [Int32]
    ) {
        self.id = id
        self.name = name
        self.displayName = displayName
        self.bundlePath = bundlePath
        self.isElectron = isElectron
        self.attachmentState = attachmentState
        self.attachedPIDs = attachedPIDs
        self.directPIDs = directPIDs
    }
}

public struct DiscoveredCLIAgent: Identifiable, Sendable, Equatable {
    public let id: String
    public let name: String
    public let command: String
    public let provider: String
    public let installed: Bool
    public let binaryPath: String?
    public let attachedCount: Int
    public let directCount: Int

    public init(
        id: String,
        name: String,
        command: String,
        provider: String,
        installed: Bool,
        binaryPath: String?,
        attachedCount: Int,
        directCount: Int
    ) {
        self.id = id
        self.name = name
        self.command = command
        self.provider = provider
        self.installed = installed
        self.binaryPath = binaryPath
        self.attachedCount = attachedCount
        self.directCount = directCount
    }
}

public struct ModelStats: Decodable, Sendable, Equatable {
    public let requests: Int
    public let compressedRequests: Int
    public let imagedRequests: Int
    public let textCompressedRequests: Int
    public let baselineInputWeighted: Double
    public let actualInputWeighted: Double
    public let savedInputTokens: Double
    public let rawSavedTokens: Double
    public let savedPct: Double
    public let savedUsd: Double
    public let priced: Bool?
    public let usdPricedRequests: Int?
    public let usdUnpricedRequests: Int?
    public let cliffAvoidedEvents: Int
    public let cliffSavedUsd: Double

    public var isUnpriced: Bool {
        if let priced {
            return !priced
        }
        if let p = usdPricedRequests, let u = usdUnpricedRequests, p == 0 && u > 0 {
            return true
        }
        return abs(savedInputTokens) >= 0.5 && abs(savedUsd) < 1e-9
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        self.requests = c.firstInt("requests", "turns", "count") ?? 0
        self.compressedRequests = c.firstInt("compressed_requests", "compressedRequests", "compressed") ?? 0
        self.imagedRequests = c.firstInt("imaged", "imaged_requests", "imagedRequests") ?? 0
        self.textCompressedRequests = c.firstInt("text_compressed", "textCompressed", "text_compressed_requests") ?? 0
        let baseline = c.firstDouble("baseline_input_weighted", "baselineInputWeighted", "baseline_tokens", "baselineTokens") ?? 0
        let actual = c.firstDouble("actual_input_weighted", "actualInputWeighted", "actual_tokens", "actualTokens") ?? 0
        let saved = c.firstDouble("saved_input_tokens", "savedInputTokens", "saved_tokens", "savedTokens")
            ?? (baseline - actual)
        self.baselineInputWeighted = baseline
        self.actualInputWeighted = actual
        self.savedInputTokens = saved
        self.rawSavedTokens = c.firstDouble("raw_saved_tokens", "rawSavedTokens") ?? 0
        // Older daemons round the percentage to a tenth even for nonzero savings.
        let pct = c.firstDouble("saved_pct", "savedPct", "saved_pct_input_only") ?? 0
        self.savedPct = pct == 0 && baseline > 0 ? (saved / baseline) * 100 : pct
        self.savedUsd = c.firstDouble("saved_usd", "savedUsd") ?? 0
        self.priced = c.firstBool("priced")
        self.usdPricedRequests = c.firstInt("usd_priced_requests", "usdPricedRequests")
        self.usdUnpricedRequests = c.firstInt("usd_unpriced_requests", "usdUnpricedRequests")
        self.cliffAvoidedEvents = c.firstInt("cliff_avoided_events", "cliffAvoidedEvents") ?? 0
        self.cliffSavedUsd = c.firstDouble("cliff_saved_usd", "cliffSavedUsd") ?? 0
    }
}

public struct ImagingHealthItem: Decodable, Sendable, Equatable {
    public let model: String
    public let state: String
    public let consecutiveImaged4xx: Int
    public let lastImagedStatus: Int?
    public let reason: String?

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        self.model = c.firstString("model") ?? ""
        self.state = c.firstString("state") ?? "ok"
        self.consecutiveImaged4xx = c.firstInt("consecutive_imaged_4xx", "consecutiveImaged4xx") ?? 0
        self.lastImagedStatus = c.firstInt("last_imaged_status", "lastImagedStatus")
        self.reason = c.firstString("reason")
    }
}

public enum ModelStatsScope: String, CaseIterable, Identifiable, Sendable {
    case today = "Today"
    case sevenDays = "7d"
    case all = "All"

    public var id: String { rawValue }
}

public enum MenuBarStyle: String, CaseIterable, Identifiable, Sendable {
    case colorIrisRail
    case colorIris
    case monochrome
    case compactMetric

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .colorIrisRail: return "Iris+Rail"
        case .colorIris: return "Color Iris"
        case .monochrome: return "Mono"
        case .compactMetric: return "Metric"
        }
    }

    public var showsText: Bool {
        self == .compactMetric
    }
}

public enum IrisHealthState: Sendable, Equatable {
    case saving
    case warmingOrBurn
    case cliffGlint
    case paused
    case starting
    case stopped
}

public struct RsiGovernorModelInfo: Decodable, Sendable, Equatable, Identifiable {
    public let model: String
    public let turns: Int
    public let imagedTurns: Int
    public let ficheBustRate: Double
    public let ewmaWeightedSaved: Double
    public let cusumNegativeWtd: Double
    public let opticalDemoted: Bool
    public let demotedUntilMs: Double?
    public let demoteReason: String?
    public let writeReadAsymmetry: Double?
    public let maxPaybackReads: Int
    public let freezeWarmPrefix: Bool

    public var id: String { model }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        self.model = c.firstString("model") ?? ""
        self.turns = c.firstInt("turns") ?? 0
        self.imagedTurns = c.firstInt("imaged_turns", "imagedTurns") ?? 0
        self.ficheBustRate = c.firstDouble("fiche_bust_rate", "ficheBustRate") ?? 0
        self.ewmaWeightedSaved = c.firstDouble("ewma_weighted_saved", "ewmaWeightedSaved") ?? 0
        self.cusumNegativeWtd = c.firstDouble("cusum_negative_wtd", "cusumNegativeWtd") ?? 0
        self.opticalDemoted = c.firstBool("optical_demoted", "opticalDemoted") ?? false
        self.demotedUntilMs = c.firstDouble("demoted_until_ms", "demotedUntilMs")
        self.demoteReason = c.firstString("demote_reason", "demoteReason")
        self.writeReadAsymmetry = c.firstDouble("write_read_asymmetry", "writeReadAsymmetry")
        self.maxPaybackReads = c.firstInt("max_payback_reads", "maxPaybackReads") ?? 0
        self.freezeWarmPrefix = c.firstBool("freeze_warm_prefix", "freezeWarmPrefix") ?? false
    }
}

public struct RsiGovernorSummaryInfo: Decodable, Sendable, Equatable {
    public let trackedModels: Int
    public let demotedModels: Int
    public let models: [RsiGovernorModelInfo]

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        self.trackedModels = c.firstInt("tracked_models", "trackedModels") ?? 0
        self.demotedModels = c.firstInt("demoted_models", "demotedModels") ?? 0
        self.models = (try? c.decodeIfPresent([RsiGovernorModelInfo].self, forKey: DynamicCodingKey("models"))) ?? []
    }
}

public struct ProxyStatsResponse: Decodable, Sendable, Equatable {
    public let requests: Int
    public let compressedRequests: Int
    public let imagedRequests: Int
    public let textCompressedRequests: Int
    public let passthrough: Int
    public let baselineInputWeighted: Double
    public let actualInputWeighted: Double
    public let savedInputTokens: Double
    public let rawSavedTokens: Double
    public let savedPct: Double
    public let savedUsd: Double
    public let cliffAvoidedEvents: Int
    public let cliffSavedUsd: Double
    public let uptimeSec: Double?
    public let compressionEnabled: Bool?
    public let renderCache: RenderCacheStats?
    public let pricingAssumptions: PricingAssumptions?
    public let imagingHealth: [ImagingHealthItem]
    public let hydrationTokens: Int
    public let allowedModels: [String]?
    public let byModel: [String: ModelStats]
    public let byModelToday: [String: ModelStats]?
    public let byModel7d: [String: ModelStats]?
    public let today: DailySavingsPoint?
    public let daily: [DailySavingsPoint]
    public let hourlyToday: [HourlySavingsPoint]
    public let dailyHistory: [DailySavingsPoint]
    public let rollupRelay: RollupRelayInfo?
    public let rsiGovernor: RsiGovernorSummaryInfo?

    public func irisHealthState(phase: DaemonPhase, cliffGlintActive: Bool = false) -> IrisHealthState {
        switch phase {
        case .stopped:
            return .stopped
        case .starting:
            return .starting
        case .paused:
            return .paused
        case .live:
            if cliffGlintActive {
                return .cliffGlint
            }
            if let t = today, t.compressed >= 5, t.savedTokens < 0 {
                return .warmingOrBurn
            }
            return .saving
        }
    }

    public func models(for scope: ModelStatsScope) -> [String: ModelStats] {
        switch scope {
        case .today:
            return byModelToday ?? byModel
        case .sevenDays:
            return byModel7d ?? byModel
        case .all:
            return byModel
        }
    }

    public var allRequestsUnpriced: Bool {
        guard let pa = pricingAssumptions else { return false }
        return (pa.usdPricedRequests ?? 0) == 0 && (pa.usdUnpricedRequests ?? 0) > 0
    }

    public var menuBarSummary: String {
        var lines = [
            "Fiche active. All models, all time.",
            Fmt.rawInputSummary(rawSavedTokens),
            Fmt.weightedInputSummary(savedInputTokens)
        ]
        if allRequestsUnpriced {
            lines.append("Pricing unavailable.")
        } else {
            lines.append(savedUsd == 0 ? "Estimated cost unchanged." : "Estimated \(Fmt.savingsUsd(savedUsd)).")
            if let count = pricingAssumptions?.usdUnpricedRequests, count > 0 {
                lines.append("Excludes \(count) unpriced \(count == 1 ? "request" : "requests").")
            }
        }
        if let rsi = rsiGovernor, rsi.demotedModels > 0 {
            lines.append("RSI Governor: \(rsi.demotedModels) \(rsi.demotedModels == 1 ? "model" : "models") demoted to text.")
        }
        return lines.joined(separator: "\n")
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        let reqs = c.firstInt("requests") ?? 0
        let comp = c.firstInt("compressed_requests", "compressedRequests") ?? 0
        self.requests = reqs
        self.compressedRequests = comp
        self.imagedRequests = c.firstInt("imaged_requests", "imagedRequests") ?? 0
        self.textCompressedRequests = c.firstInt("text_compressed_requests", "textCompressedRequests") ?? 0
        self.passthrough = c.firstInt("passthrough", "passthrough_paid_requests") ?? max(0, reqs - comp)
        self.baselineInputWeighted = c.firstDouble("baseline_input_weighted", "baselineInputWeighted") ?? 0
        self.actualInputWeighted = c.firstDouble("actual_input_weighted", "actualInputWeighted") ?? 0
        self.savedInputTokens = c.firstDouble("saved_input_tokens", "savedInputTokens") ?? 0
        self.rawSavedTokens = c.firstDouble("raw_saved_tokens", "rawSavedTokens") ?? 0
        self.savedPct = c.firstDouble("saved_pct", "saved_pct_input_only", "savedPct") ?? 0
        self.savedUsd = c.firstDouble("saved_usd", "savedUsd") ?? 0
        self.cliffAvoidedEvents = c.firstInt("cliff_avoided_events", "cliffAvoidedEvents") ?? 0
        self.cliffSavedUsd = c.firstDouble("cliff_saved_usd", "cliffSavedUsd") ?? 0
        self.uptimeSec = c.firstDouble("uptime_sec", "uptimeSec")
        self.compressionEnabled = c.firstBool("compression_enabled", "compressionEnabled")
        self.renderCache = try? c.decodeIfPresent(RenderCacheStats.self, forKey: DynamicCodingKey("render_cache"))
        self.pricingAssumptions = try? c.decodeIfPresent(PricingAssumptions.self, forKey: DynamicCodingKey("pricing_assumptions"))
        self.imagingHealth = (try? c.decodeIfPresent([ImagingHealthItem].self, forKey: DynamicCodingKey("imaging_health"))) ?? []
        self.hydrationTokens = c.firstInt("hydration_tokens", "hydrationTokens") ?? 0
        self.allowedModels = c.firstStringArray("allowed_models", "allowedModels")
        self.byModel = (try? c.decodeIfPresent([String: ModelStats].self, forKey: DynamicCodingKey("by_model")))
            ?? (try? c.decodeIfPresent([String: ModelStats].self, forKey: DynamicCodingKey("byModel")))
            ?? [:]
        self.byModelToday = (try? c.decodeIfPresent([String: ModelStats].self, forKey: DynamicCodingKey("by_model_today")))
            ?? (try? c.decodeIfPresent([String: ModelStats].self, forKey: DynamicCodingKey("byModelToday")))
        self.byModel7d = (try? c.decodeIfPresent([String: ModelStats].self, forKey: DynamicCodingKey("by_model_7d")))
            ?? (try? c.decodeIfPresent([String: ModelStats].self, forKey: DynamicCodingKey("byModel7d")))
        self.today = try? c.decodeIfPresent(DailySavingsPoint.self, forKey: DynamicCodingKey("today"))
        self.daily = (try? c.decodeIfPresent([DailySavingsPoint].self, forKey: DynamicCodingKey("daily"))) ?? []
        self.hourlyToday = (try? c.decodeIfPresent([HourlySavingsPoint].self, forKey: DynamicCodingKey("hourly_today")))
            ?? (try? c.decodeIfPresent([HourlySavingsPoint].self, forKey: DynamicCodingKey("hourlyToday")))
            ?? []
        self.dailyHistory = (try? c.decodeIfPresent([DailySavingsPoint].self, forKey: DynamicCodingKey("daily_history")))
            ?? (try? c.decodeIfPresent([DailySavingsPoint].self, forKey: DynamicCodingKey("dailyHistory")))
            ?? []
        self.rollupRelay = (try? c.decodeIfPresent(RollupRelayInfo.self, forKey: DynamicCodingKey("rollup_relay")))
            ?? (try? c.decodeIfPresent(RollupRelayInfo.self, forKey: DynamicCodingKey("rollupRelay")))
        self.rsiGovernor = (try? c.decodeIfPresent(RsiGovernorSummaryInfo.self, forKey: DynamicCodingKey("rsi_governor")))
            ?? (try? c.decodeIfPresent(RsiGovernorSummaryInfo.self, forKey: DynamicCodingKey("rsiGovernor")))
    }
}

// MARK: - GET /api/last-turn.json

public struct LastTurnSnapshot: Decodable, Sendable, Equatable {
    public let ts: String?
    public let model: String?
    public let rawInputTokens: Double?
    public let inputTokens: Double?
    public let savedTokens: Double
    public let weightedSavedTokens: Double?
    public let savedPct: Double?
    public let savedUsd: Double
    public let stages: [String]
    public let hygieneOutcome: String?
    public let rewriteLimitReached: Bool
    public let compressed: Bool
    public let cacheReadTokens: Double?
    public let cacheHitPct: Double?
    public let cliffAvoidedAt: Double?
    public let cliffSavedUsd: Double?
    public let sessionId: String?

    public var stageSummary: String {
        if !stages.isEmpty { return stages.prefix(4).map(Fmt.stageLabel).joined(separator: ", ") }
        if rewriteLimitReached { return "rewrite limit reached" }
        if compressed { return "compressed" }
        switch hygieneOutcome {
        case "no_change": return "text unchanged"
        case "off": return "text off"
        case "not_eligible": return "text skipped"
        case "holdout": return "holdout"
        default: return "passthrough"
        }
    }

    public var savingsSummary: String {
        var lines = ["Latest proxy request across all sessions."]
        if inputTokens == 0 {
            lines.append("Input usage unavailable.")
        } else {
            lines.append(Fmt.rawInputSummary(savedTokens))
            if let weighted = weightedSavedTokens, weighted != 0 {
                lines.append(Fmt.weightedInputSummary(weighted))
            }
        }
        if rewriteLimitReached { lines.append("Rewrite limit reached. Earlier edits were preserved.") }
        if let cacheHitPct {
            lines.append("\(Fmt.pct(cacheHitPct)) of input served from cache.")
        }
        if !stages.isEmpty { lines.append("Stages \(stageSummary)") }
        return lines.joined(separator: "\n")
    }

    public var effectiveSavedPct: Double? {
        if let savedPct { return savedPct }
        let raw = rawInputTokens ?? inputTokens ?? 0
        if raw > 0, savedTokens != 0 {
            let baseline = rawInputTokens != nil ? raw : (raw + savedTokens)
            if baseline > 0 {
                return (savedTokens / baseline) * 100.0
            }
        }
        return nil
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        self.ts = c.firstString("ts")
        self.model = c.firstString("model")
        self.rawInputTokens = c.firstDouble("rawInputTokens", "raw_input_tokens")
        self.inputTokens = c.firstDouble("inputTokens", "input_tokens")
        self.savedTokens = c.firstDouble("savedTokens", "saved_tokens") ?? 0
        self.weightedSavedTokens = c.firstDouble("weightedSavedTokens", "weighted_saved_tokens")
        self.savedPct = c.firstDouble("savedPct", "saved_pct")
        self.savedUsd = c.firstDouble("savedUsd", "saved_usd") ?? 0
        self.stages = c.firstStringArray("stages") ?? []
        self.hygieneOutcome = c.firstString("hygieneOutcome", "hygiene_outcome")
        self.rewriteLimitReached = c.firstBool("rewriteLimitReached", "rewrite_limit_reached") ?? false
        let hasStagesOrSaved = !self.stages.isEmpty || self.savedTokens > 0
        self.compressed = c.firstBool("compressed") ?? hasStagesOrSaved
        self.cacheReadTokens = c.firstDouble("cacheReadTokens", "cache_read_tokens", "cachedTokens", "cached_tokens")
        self.cacheHitPct = c.firstDouble("cacheHitPct", "cache_hit_pct")
        self.cliffAvoidedAt = c.firstDouble("cliffAvoidedAt", "cliff_avoided_at")
        self.cliffSavedUsd = c.firstDouble("cliffSavedUsd", "cliff_saved_usd")
        self.sessionId = c.firstString("sessionId", "session_id")
    }
}

public struct SessionRollup: Decodable, Sendable, Equatable {
    public let sessionId: String?
    public let turns: Int
    public let turnsWithInput: Int
    public let compressedTurns: Int
    public let savedTokens: Double
    public let weightedSavedTokens: Double?
    public let savedPct: Double?
    public let savedUsd: Double
    public let cliffSavedUsd: Double
    public let avgCacheHitPct: Double?

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        self.sessionId = c.firstString("sessionId", "session_id")
        self.turns = max(0, c.firstInt("turns") ?? 0)
        let missing = c.firstInt("missingInputTurns", "missing_input_turns") ?? 0
        self.turnsWithInput = max(0, turns - max(0, missing))
        self.compressedTurns = c.firstInt("compressedTurns", "compressed_turns") ?? 0
        self.savedTokens = c.firstDouble("savedTokens", "saved_tokens") ?? 0
        self.weightedSavedTokens = c.firstDouble("weightedSavedTokens", "weighted_saved_tokens")
        self.savedPct = c.firstDouble("savedPct", "saved_pct")
        self.savedUsd = c.firstDouble("savedUsd", "saved_usd") ?? 0
        self.cliffSavedUsd = c.firstDouble("cliffSavedUsd", "cliff_saved_usd") ?? 0
        self.avgCacheHitPct = c.firstDouble("avgCacheHitPct", "avg_cache_hit_pct")
    }
}

public struct LastTurnResponse: Decodable, Sendable, Equatable {
    public let eventsFile: String?
    public let hasNewTurn: Bool
    public let lastTurn: LastTurnSnapshot?
    public let session: SessionRollup?

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        self.eventsFile = c.firstString("eventsFile", "events_file")
        self.hasNewTurn = c.firstBool("hasNewTurn", "has_new_turn") ?? false
        self.lastTurn = try? c.decodeIfPresent(LastTurnSnapshot.self, forKey: DynamicCodingKey("lastTurn"))
            ?? c.decodeIfPresent(LastTurnSnapshot.self, forKey: DynamicCodingKey("last_turn"))
        self.session = try? c.decodeIfPresent(SessionRollup.self, forKey: DynamicCodingKey("session"))
    }
}

// MARK: - POST /api/compression

public struct CompressionToggleResponse: Decodable, Sendable {
    public let compressionEnabled: Bool

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        self.compressionEnabled = c.firstBool("compression_enabled", "compressionEnabled", "enabled") ?? true
    }
}

// MARK: - `fiche service self-heal --json`

public struct SelfHealPendingSoak: Decodable, Sendable, Equatable {
    public let version: String
    public let cutoverAtMs: Double
    public let soakMs: Double

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        self.version = c.firstString("version") ?? ""
        self.cutoverAtMs = c.firstDouble("cutover_at_ms", "cutoverAtMs") ?? 0
        self.soakMs = c.firstDouble("soak_ms", "soakMs") ?? 60_000
    }
}

public struct SelfHealStatusResponse: Decodable, Sendable, Equatable {
    public let ok: Bool
    public let action: String
    public let reason: String
    public let checkOnly: Bool
    public let installOrigin: String
    public let cliVersion: String
    public let daemonVersion: String?
    public let targetVersion: String?
    public let latestAvailable: String?
    public let quarantinedVersions: [String]
    public let pendingSoak: SelfHealPendingSoak?

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        self.ok = c.firstBool("ok") ?? false
        self.action = c.firstString("action") ?? "unknown"
        self.reason = c.firstString("reason") ?? ""
        self.checkOnly = c.firstBool("check_only", "checkOnly") ?? true
        self.installOrigin = c.firstString("install_origin", "installOrigin") ?? "unknown"
        self.cliVersion = c.firstString("cli_version", "cliVersion") ?? ""
        self.daemonVersion = c.firstString("daemon_version", "daemonVersion")
        self.targetVersion = c.firstString("target_version", "targetVersion")
        self.latestAvailable = c.firstString("latest_available", "latestAvailable")
        self.quarantinedVersions = c.firstStringArray("quarantined_versions", "quarantinedVersions") ?? []
        self.pendingSoak = try? c.decodeIfPresent(SelfHealPendingSoak.self, forKey: DynamicCodingKey("pending_soak"))
    }
}

// MARK: - GET / POST /api/models

public struct ModelCatalogItem: Decodable, Identifiable, Sendable, Equatable {
    public let id: String
    public let label: String
    public let family: String
    public let hint: String?
    public let engineMode: String?

    public init(id: String, label: String, family: String, hint: String? = nil, engineMode: String? = nil) {
        self.id = id
        self.label = label
        self.family = family
        self.hint = hint
        self.engineMode = engineMode
    }

    public init(from decoder: Decoder) throws {
        if let single = try? decoder.singleValueContainer(), let idStr = try? single.decode(String.self) {
            self.id = idStr
            self.label = idStr
            self.family = ModelCatalogItem.inferFamily(for: idStr)
            self.hint = nil
            self.engineMode = nil
            return
        }
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        let id = c.firstString("id", "model", "name") ?? ""
        self.id = id
        self.label = c.firstString("label", "name", "displayName") ?? id
        self.family = c.firstString("family", "provider") ?? ModelCatalogItem.inferFamily(for: id)
        self.hint = c.firstString("hint", "mode", "description")
        self.engineMode = c.firstString("engine_mode", "engineMode")
    }

    public static func inferFamily(for id: String) -> String {
        let lower = id.lowercased()
        let base = lower.split(separator: "/").last.map(String.init) ?? lower
        if base.hasPrefix("claude") { return "Anthropic" }
        if base.contains("gemini") || base.hasPrefix("gemma") { return "Google" }
        if base.hasPrefix("gpt") || base.hasPrefix("o1") || base.hasPrefix("o3") || base.hasPrefix("o4") {
            return "OpenAI"
        }
        if base.hasPrefix("grok") { return "xAI" }
        if base.hasPrefix("deepseek") { return "DeepSeek" }
        if base.hasPrefix("kimi") || base.contains("moonshot") { return "Moonshot" }
        if base.hasPrefix("glm") || base.hasPrefix("zai-glm") { return "Zhipu" }
        if base.hasPrefix("qwen") { return "Alibaba" }
        if base.hasPrefix("mistral")
            || base.hasPrefix("mixtral")
            || base.hasPrefix("codestral")
            || base.hasPrefix("devstral")
            || base.hasPrefix("ministral")
            || base.hasPrefix("magistral")
            || base.hasPrefix("pixtral")
        {
            return "Mistral"
        }
        if base.hasPrefix("llama") || base.contains("llama") || base.hasPrefix("codellama") {
            return "Meta"
        }
        if base.hasPrefix("minimax") { return "MiniMax" }
        if base.hasPrefix("command-") || base.hasPrefix("c4ai-aya") { return "Cohere" }
        return "Custom"
    }

    public static let curatedDefaults: [ModelCatalogItem] = [
        ModelCatalogItem(id: "claude-fable-5", label: "Claude Fable 5", family: "Anthropic", hint: "Optical + 4-layer"),
        ModelCatalogItem(id: "claude-opus-5-6", label: "Claude Opus 5.6", family: "Anthropic", hint: "4-layer text"),
        ModelCatalogItem(id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6", family: "Anthropic", hint: "4-layer text"),
        ModelCatalogItem(id: "claude-opus-5-5", label: "Claude Opus 5.5", family: "Anthropic", hint: "4-layer text"),
        ModelCatalogItem(id: "gemini", label: "Gemini (all)", family: "Google", hint: "Optical + 4-layer"),
        ModelCatalogItem(id: "gemini-helium", label: "Gemini Helium", family: "Google", hint: "4-layer text"),
        ModelCatalogItem(id: "gpt-6.3-astra", label: "GPT-6.3 Astra", family: "OpenAI", hint: "4-layer text"),
        ModelCatalogItem(id: "gpt-6.2-astra", label: "GPT-6.2 Astra", family: "OpenAI", hint: "4-layer text"),
        ModelCatalogItem(id: "gpt-6-astra", label: "GPT-6 Astra", family: "OpenAI", hint: "4-layer text"),
        ModelCatalogItem(id: "gpt-6-sol", label: "GPT-6 Sol", family: "OpenAI", hint: "14px optical"),
        ModelCatalogItem(id: "gpt-6.1-sol", label: "GPT-6.1 Sol", family: "OpenAI", hint: "14px optical"),
        ModelCatalogItem(id: "gpt-6.2-sol", label: "GPT-6.2 Sol", family: "OpenAI", hint: "14px optical"),
        ModelCatalogItem(id: "gpt-6.1-terra", label: "GPT-6.1 Terra", family: "OpenAI", hint: "Optical + 4-layer"),
        ModelCatalogItem(id: "gpt-6-luna", label: "GPT-6 Luna", family: "OpenAI", hint: "Optical + 4-layer"),
        ModelCatalogItem(id: "deepseek", label: "DeepSeek", family: "DeepSeek", hint: "4-layer text"),
        ModelCatalogItem(id: "deepseek-v4.1-flash", label: "DeepSeek v4.1 Flash", family: "DeepSeek", hint: "4-layer text"),
        ModelCatalogItem(id: "kimi-k3.1-pro", label: "Kimi K3.1 Pro", family: "Moonshot", hint: "4-layer text"),
        ModelCatalogItem(id: "kimi", label: "Kimi", family: "Moonshot", hint: "4-layer text"),
        ModelCatalogItem(id: "glm", label: "GLM", family: "Zhipu", hint: "4-layer text"),
        ModelCatalogItem(id: "grok", label: "Grok", family: "xAI", hint: "4-layer text"),
    ]
}

public struct ModelsResponse: Decodable, Sendable {
    public let allowedModels: [String]
    public let configuredModels: [String]
    public let catalog: [ModelCatalogItem]
    public let compressionEnabled: Bool?

    public init(from decoder: Decoder) throws {
        if let single = try? decoder.singleValueContainer(), let list = try? single.decode([String].self) {
            self.allowedModels = list
            self.configuredModels = list
            self.catalog = []
            self.compressionEnabled = nil
            return
        }
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        let allowed = c.firstStringArray("allowed_models", "allowedModels", "models", "active") ?? []
        self.allowedModels = allowed
        self.configuredModels = c.firstStringArray("configured_models", "configuredModels") ?? allowed
        self.catalog = (try? c.decodeIfPresent([ModelCatalogItem].self, forKey: DynamicCodingKey("catalog")))
            ?? (try? c.decodeIfPresent([ModelCatalogItem].self, forKey: DynamicCodingKey("available")))
            ?? []
        self.compressionEnabled = c.firstBool("compression_enabled", "compressionEnabled")
    }
}

public struct KoshaSyncResponse: Decodable, Sendable {
    public let ok: Bool
    public let applied: Bool
    public let replace: Bool
    public let source: String
    public let providers: [String]
    public let providersMatched: [String]
    public let scannedModels: Int
    public let matchedModels: Int
    public let discoveredCount: Int
    public let added: [String]
    public let models: [String]
    public let saved: Bool
    public let synced: Bool

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        self.ok = c.firstBool("ok") ?? true
        self.applied = c.firstBool("applied") ?? false
        self.replace = c.firstBool("replace") ?? false
        self.source = c.firstString("source") ?? "kosha"
        self.providers = c.firstStringArray("providers") ?? []
        self.providersMatched = c.firstStringArray("providersMatched", "providers_matched") ?? []
        self.scannedModels = c.firstInt("scannedModels", "scanned_models") ?? 0
        self.matchedModels = c.firstInt("matchedModels", "matched_models") ?? 0
        self.discoveredCount = c.firstInt("discoveredCount", "discovered_count") ?? 0
        self.added = c.firstStringArray("added") ?? []
        self.models = c.firstStringArray("models") ?? []
        self.saved = c.firstBool("saved") ?? false
        self.synced = c.firstBool("synced") ?? false
    }
}

// MARK: - GET /api/mmu/stats & /api/calibration

public struct MmuStatsSnapshot: Decodable, Sendable, Equatable {
    public let pagesStored: Int
    public let pagesEvicted: Int
    public let activePages: Int
    public let activeBytes: Int64
    public let tailHydrations: Int
    public let tailHydrationTokens: Int
    public let markovFolds: Int
    public let skillsStubbed: Int
    public let densityPrunedBlocks: Int

    public init(
        pagesStored: Int = 0,
        pagesEvicted: Int = 0,
        activePages: Int = 0,
        activeBytes: Int64 = 0,
        tailHydrations: Int = 0,
        tailHydrationTokens: Int = 0,
        markovFolds: Int = 0,
        skillsStubbed: Int = 0,
        densityPrunedBlocks: Int = 0
    ) {
        self.pagesStored = pagesStored
        self.pagesEvicted = pagesEvicted
        self.activePages = activePages
        self.activeBytes = activeBytes
        self.tailHydrations = tailHydrations
        self.tailHydrationTokens = tailHydrationTokens
        self.markovFolds = markovFolds
        self.skillsStubbed = skillsStubbed
        self.densityPrunedBlocks = densityPrunedBlocks
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        self.pagesStored = c.firstInt("pagesStored", "pages_stored") ?? 0
        self.pagesEvicted = c.firstInt("pagesEvicted", "pages_evicted") ?? 0
        self.activePages = c.firstInt("activePages", "active_pages") ?? 0
        self.activeBytes = c.firstInt64("activeBytes", "active_bytes") ?? 0
        self.tailHydrations = c.firstInt("tailHydrations", "tail_hydrations") ?? 0
        self.tailHydrationTokens = c.firstInt("tailHydrationTokens", "tail_hydration_tokens") ?? 0
        self.markovFolds = c.firstInt("markovFolds", "markov_folds") ?? 0
        self.skillsStubbed = c.firstInt("skillsStubbed", "skills_stubbed") ?? 0
        self.densityPrunedBlocks = c.firstInt("densityPrunedBlocks", "density_pruned_blocks") ?? 0
    }
}

public struct MmuLimitsSnapshot: Decodable, Sendable, Equatable {
    public let maxPages: Int
    public let maxBytes: Int64
    public let persisted: Bool

    public init(maxPages: Int = 512, maxBytes: Int64 = 16 * 1024 * 1024, persisted: Bool = false) {
        self.maxPages = maxPages
        self.maxBytes = maxBytes
        self.persisted = persisted
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        self.maxPages = c.firstInt("maxPages", "max_pages") ?? 512
        self.maxBytes = c.firstInt64("maxBytes", "max_bytes") ?? Int64(16 * 1024 * 1024)
        self.persisted = c.firstBool("persisted") ?? false
    }
}

public struct PrefixTapeSnapshot: Decodable, Sendable, Equatable {
    public let stage2Entries: Int
    public let stage2Hits: Int
    public let stage2Misses: Int
    public let sealSessions: Int
    public let totalSeals: Int
    public let sealHits: Int
    public let casiEntries: Int
    public let casiHits: Int
    public let casiMisses: Int

    public init(
        stage2Entries: Int,
        stage2Hits: Int,
        stage2Misses: Int,
        sealSessions: Int,
        totalSeals: Int,
        sealHits: Int,
        casiEntries: Int,
        casiHits: Int,
        casiMisses: Int
    ) {
        self.stage2Entries = stage2Entries
        self.stage2Hits = stage2Hits
        self.stage2Misses = stage2Misses
        self.sealSessions = sealSessions
        self.totalSeals = totalSeals
        self.sealHits = sealHits
        self.casiEntries = casiEntries
        self.casiHits = casiHits
        self.casiMisses = casiMisses
    }

    public var totalHits: Int { stage2Hits + sealHits + casiHits }
    public var totalLookups: Int { totalHits + stage2Misses + casiMisses }
    public var hitPct: Double? {
        guard totalLookups > 0 else { return nil }
        return (Double(totalHits) / Double(totalLookups)) * 100.0
    }
}

public struct MmuStatsResponse: Decodable, Sendable, Equatable {
    public let stats: MmuStatsSnapshot
    public let pageCount: Int
    public let limits: MmuLimitsSnapshot?
    public let prefixTape: PrefixTapeSnapshot?

    public init(
        stats: MmuStatsSnapshot,
        pageCount: Int,
        limits: MmuLimitsSnapshot?,
        prefixTape: PrefixTapeSnapshot?
    ) {
        self.stats = stats
        self.pageCount = pageCount
        self.limits = limits
        self.prefixTape = prefixTape
    }
}

public struct CalibratedModelProfile: Decodable, Identifiable, Sendable, Equatable {
    public var id: String { model }
    public let model: String
    public let band: String
    public let cols: Int
    public let maxHeightPx: Int
    public let calibratedAtIso: String
    public let source: String
    public let overallScore: Double
    public let passed: Bool

    public var shortBandLabel: String {
        switch band.lowercased() {
        case "spleen-5x8": return "5×8"
        case "spleen-5x10": return "5×10"
        case "jetbrains-mono-12": return "12px"
        case "jetbrains-mono-14": return "14px"
        case "text-only": return "TEXT"
        default: return band
        }
    }

    public init(
        model: String,
        band: String,
        cols: Int,
        maxHeightPx: Int,
        calibratedAtIso: String = "",
        source: String = "probe",
        overallScore: Double = 1.0,
        passed: Bool = true
    ) {
        self.model = model
        self.band = band
        self.cols = cols
        self.maxHeightPx = maxHeightPx
        self.calibratedAtIso = calibratedAtIso
        self.source = source
        self.overallScore = overallScore
        self.passed = passed
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        self.model = c.firstString("model", "id") ?? ""
        self.band = c.firstString("band") ?? "text-only"
        self.cols = c.firstInt("cols") ?? 0
        self.maxHeightPx = c.firstInt("maxHeightPx", "max_height_px") ?? 0
        self.calibratedAtIso = c.firstString("calibratedAtIso", "calibrated_at_iso") ?? ""
        self.source = c.firstString("source") ?? "probe"
        let scores = try? c.nestedContainer(keyedBy: DynamicCodingKey.self, forKey: DynamicCodingKey("scores"))
        self.overallScore = scores?.firstDouble("overallScore", "overall_score") ?? 1.0
        self.passed = scores?.firstBool("passed") ?? true
    }
}

public struct CalibrationResponse: Decodable, Sendable, Equatable {
    public let profiles: [CalibratedModelProfile]
}

// MARK: - GET / POST /api/providers

public struct ProviderDescriptor: Identifiable, Codable, Sendable, Equatable {
    public let id: String
    public let label: String
    public let tier: String
    public let hosts: [String]
    public var enabled: Bool

    public init(id: String, label: String, tier: String, hosts: [String], enabled: Bool) {
        self.id = id
        self.label = label
        self.tier = tier
        self.hosts = hosts
        self.enabled = enabled
    }

    public var isFirstParty: Bool {
        tier == "first-party"
    }

    public var hostsSubtitle: String {
        hosts.joined(separator: ", ")
    }

    public static let fallbackDefaults: [ProviderDescriptor] = [
        ProviderDescriptor(id: "anthropic", label: "Anthropic / Claude", tier: "first-party", hosts: ["api.anthropic.com"], enabled: true),
        ProviderDescriptor(id: "openai", label: "OpenAI / Codex", tier: "first-party", hosts: ["api.openai.com", "chatgpt.com"], enabled: true),
        ProviderDescriptor(id: "google", label: "Google / Gemini", tier: "first-party", hosts: ["generativelanguage.googleapis.com", "cloudcode-pa.googleapis.com", "daily-cloudcode-pa.googleapis.com"], enabled: true),
    ]
}

public struct ProvidersResponse: Decodable, Sendable {
    public let providers: [ProviderDescriptor]
    public let enabled: [String]

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        self.providers = (try? c.decodeIfPresent([ProviderDescriptor].self, forKey: DynamicCodingKey("providers"))) ?? []
        self.enabled = c.firstStringArray("enabled") ?? self.providers.filter(\.enabled).map(\.id)
    }
}

// MARK: - GET / POST /api/plugins

public enum PluginKind: String, Sendable, Equatable {
    case stage
    case plugin
    case skill

    public var badgeTitle: String {
        switch self {
        case .stage: return "STAGE"
        case .plugin: return "PLUGIN"
        case .skill: return "SKILL"
        }
    }

    public init(rawKind: String?) {
        switch rawKind?.lowercased() {
        case "stage", "builtin", "compiler", "pipeline": self = .stage
        case "skill": self = .skill
        default: self = .plugin
        }
    }
}

public struct PluginDescriptor: Decodable, Identifiable, Sendable, Equatable {
    public let id: String
    public let name: String
    public let description: String?
    public let kind: PluginKind
    public let source: String?
    public let enabled: Bool
    public let mutable: Bool
    public let path: String?

    public init(
        id: String,
        name: String,
        description: String?,
        kind: PluginKind,
        source: String?,
        enabled: Bool,
        mutable: Bool = true,
        path: String? = nil
    ) {
        self.id = id
        self.name = name
        self.description = description
        self.kind = kind
        self.source = source
        self.enabled = enabled
        self.mutable = mutable
        self.path = path
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        let id = c.firstString("id", "slug", "name") ?? UUID().uuidString
        self.id = id
        self.name = c.firstString("name", "title", "label") ?? id
        self.description = c.firstString("description", "summary", "detail")
        let parsedKind = PluginKind(rawKind: c.firstString("kind", "type", "category"))
        self.kind = parsedKind
        self.source = c.firstString("source", "origin")
        self.enabled = c.firstBool("enabled", "active", "on") ?? true
        self.mutable = c.firstBool("mutable", "toggleable", "canToggle", "configurable") ?? (parsedKind != .stage)
        self.path = c.firstString("path", "file")
    }

    public func withKind(_ overrideKind: PluginKind) -> PluginDescriptor {
        PluginDescriptor(
            id: id,
            name: name,
            description: description,
            kind: overrideKind,
            source: source,
            enabled: enabled,
            mutable: mutable,
            path: path
        )
    }

    public func withEnabled(_ nextEnabled: Bool) -> PluginDescriptor {
        PluginDescriptor(
            id: id,
            name: name,
            description: description,
            kind: kind,
            source: source,
            enabled: nextEnabled,
            mutable: mutable,
            path: path
        )
    }
}

public struct PluginsResponse: Decodable, Sendable {
    public let items: [PluginDescriptor]
    public let pluginsDir: String?

    public init(from decoder: Decoder) throws {
        if let single = try? decoder.singleValueContainer(), let list = try? single.decode([PluginDescriptor].self) {
            self.items = list
            self.pluginsDir = nil
            return
        }
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        self.pluginsDir = c.firstString("pluginsDir", "plugins_dir", "dir")

        var combined: [PluginDescriptor] = []
        var seen = Set<String>()

        func appendList(_ list: [PluginDescriptor]?, defaultKind: PluginKind?) {
            guard let list else { return }
            for item in list where !seen.contains(item.id) {
                seen.insert(item.id)
                if let defaultKind, item.kind == .plugin && defaultKind != .plugin {
                    combined.append(item.withKind(defaultKind))
                } else {
                    combined.append(item)
                }
            }
        }

        appendList(try? c.decodeIfPresent([PluginDescriptor].self, forKey: DynamicCodingKey("stages")), defaultKind: .stage)
        appendList(try? c.decodeIfPresent([PluginDescriptor].self, forKey: DynamicCodingKey("plugins")), defaultKind: nil)
        appendList(try? c.decodeIfPresent([PluginDescriptor].self, forKey: DynamicCodingKey("skills")), defaultKind: .skill)
        appendList(try? c.decodeIfPresent([PluginDescriptor].self, forKey: DynamicCodingKey("items")), defaultKind: nil)

        self.items = combined
    }
}

// MARK: - Formatting Helpers

public enum Fmt {
    fileprivate static func rawInputSummary(_ saved: Double) -> String {
        guard saved != 0 else { return "Raw input unchanged." }
        let unit = abs(saved) == 1 ? "token" : "tokens"
        return "\(tokens(abs(saved))) raw input \(unit) \(saved > 0 ? "removed" : "added")."
    }

    fileprivate static func weightedInputSummary(_ saved: Double) -> String {
        guard saved != 0 else { return "Cache-weighted input unchanged." }
        let unit = abs(saved) == 1 ? "token" : "tokens"
        return "Estimate of \(tokens(abs(saved))) cache-weighted \(unit) \(saved > 0 ? "saved" : "added")."
    }

    public static func tokens(_ raw: Double) -> String {
        guard raw.isFinite else { return "0" }
        let absVal = abs(raw)
        if absVal == 0 { return "0" }
        let sign = raw < 0 ? "-" : ""
        if absVal < 0.01 { return "\(sign)<0.01" }
        if absVal < 100 && absVal != absVal.rounded() {
            let hundredths = (raw * 100).rounded() / 100
            if hundredths != hundredths.rounded() { return String(hundredths) }
        }
        if absVal >= 1_000_000 {
            let val = absVal / 1_000_000
            return "\(sign)\(val >= 10 ? String(format: "%.1f", val) : String(format: "%.2f", val))M"
        }
        if absVal >= 1_000 {
            let val = absVal / 1_000
            return "\(sign)\(val >= 100 ? String(format: "%.0f", val) : String(format: "%.1f", val))K"
        }
        return "\(sign)\(Int(absVal.rounded()))"
    }

    public static func tokens(_ raw: Int) -> String {
        tokens(Double(raw))
    }

    /// Formats a token saving delta where >0 is reduction (`-1.2K`) and <0 is overhead (`+1.2K`).
    public static func signedTokenDelta(_ raw: Double) -> String {
        guard raw.isFinite, raw != 0 else { return "0" }
        let mag = tokens(abs(raw))
        return raw > 0 ? "-\(mag)" : "+\(mag)"
    }

    /// Formats a percentage saving delta where >0 is reduction (`-45%`) and <0 is overhead (`+12%`).
    public static func signedPctDelta(_ raw: Double) -> String {
        guard raw.isFinite, abs(raw) >= 0.5 else { return "0%" }
        let mag = pct(abs(raw))
        return raw > 0 ? "-\(mag)" : "+\(mag)"
    }

    /// Unambiguous token delta (`"1.2K saved"` when >0, `"+1.2K cost"` when <0).
    public static func savingsTokens(_ saved: Double) -> String {
        guard saved.isFinite, saved != 0 else { return "0" }
        let mag = tokens(abs(saved))
        return saved > 0 ? "\(mag) saved" : "+\(mag) cost"
    }

    /// Unambiguous percentage delta (`"45% saved"` when >0, `"+12% cost"` when <0).
    public static func savingsPct(_ savedPct: Double) -> String {
        guard savedPct.isFinite, savedPct != 0 else { return "0%" }
        let value = abs(savedPct)
        if value < 0.1 { return savedPct < 0 ? "<0.1% overhead" : "<0.1% saved" }
        let mag = pct(value)
        return savedPct > 0 ? "\(mag) saved" : "+\(mag) cost"
    }

    /// Unambiguous dollar delta (`"$1.20 saved"` when >0, `"+$1.20 cost"` when <0).
    public static func savingsUsd(_ savedUsd: Double) -> String {
        guard savedUsd.isFinite, savedUsd != 0 else { return "$0.00" }
        let mag = usd(abs(savedUsd))
        return savedUsd > 0 ? "\(mag) saved" : "+\(mag) cost"
    }

    /// Maps `magnitude` against `maxMagnitude` on a perceptual `log1p` curve in `[0, 1]`,
    /// preventing a single outlier bucket from washing out normal days/hours.
    public static func perceptualIntensity(magnitude: Double, maxMagnitude: Double) -> Double {
        guard magnitude.isFinite, maxMagnitude.isFinite, magnitude > 0, maxMagnitude > 0 else { return 0 }
        let den = log1p(maxMagnitude)
        guard den > 0 else { return 0 }
        return min(1.0, max(0.0, log1p(magnitude) / den))
    }

    public static func usd(_ raw: Double) -> String {
        guard raw.isFinite else { return "$0.00" }
        let absVal = abs(raw)
        if absVal == 0 { return "$0.00" }
        if absVal < 0.000001 { return raw < 0 ? "-<$0.000001" : "<$0.000001" }
        let prefix = raw < 0 ? "-$" : "$"
        if absVal < 0.001 { return "\(prefix)\(String(format: "%.6f", absVal))" }
        if absVal < 0.01 { return "\(prefix)\(String(format: "%.3f", absVal))" }
        if absVal < 100 { return "\(prefix)\(String(format: "%.2f", absVal))" }
        return "\(prefix)\(String(format: "%.1f", absVal))"
    }

    public static func pct(_ raw: Double) -> String {
        guard raw.isFinite else { return "0%" }
        return String(format: raw == raw.rounded() ? "%.0f%%" : "%.1f%%", raw)
    }

    public static func uptime(_ seconds: Double?) -> String {
        guard let seconds, seconds >= 0, seconds.isFinite else { return "—" }
        let total = Int(seconds)
        let days = total / 86_400
        let hours = (total % 86_400) / 3_600
        let mins = (total % 3_600) / 60
        let secs = total % 60
        if days > 0 { return "\(days)d \(hours)h" }
        if hours > 0 { return "\(hours)h \(mins)m" }
        if mins > 0 { return "\(mins)m \(secs)s" }
        return "\(secs)s"
    }

    public static func megabytes(_ bytes: Int64) -> String {
        let mb = Double(max(0, bytes)) / (1024.0 * 1024.0)
        if mb >= 100 { return String(format: "%.0f", mb) }
        if mb >= 10 { return String(format: "%.1f", mb) }
        return String(format: "%.1f", mb)
    }

    public static func compactBytes(_ bytes: Int64) -> String {
        let clamped = max(0, bytes)
        if clamped < 1024 { return "\(clamped) B" }
        let kb = Double(clamped) / 1024.0
        if kb < 1024 { return String(format: "%.0f KB", kb) }
        let mb = kb / 1024.0
        if mb >= 10 { return String(format: "%.1f MB", mb) }
        return String(format: "%.2f MB", mb)
    }

    public static func stageLabel(_ stage: String) -> String {
        switch stage.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "image", "optical", "microfiche": return "OPTICAL"
        case "hybrid_slab_optical": return "HYBRID"
        case "hybrid_tool_optical": return "TOOL OPTICAL"
        case "hybrid_user_optical": return "USER OPTICAL"
        case "dir_tree": return "DIR TREE"
        case "json", "json_compact": return "JSON"
        case "tscg": return "TSCG"
        case "schema_dag": return "DAG"
        case "toon": return "TOON"
        case "casi", "casi_delta", "casi_dup", "casi_slice": return "CASI"
        case "acdc", "acdc_epoch": return "ACDC"
        case "lsm_l1": return "L1"
        case "lsm_l2_cold": return "L2"
        case "mmu_page": return "MMU"
        case "mmu_hydrate": return "HYDRATE"
        case "markov_fold": return "MARKOV"
        case "skill_linker": return "SKILLS"
        case "density_prune": return "PRUNE"
        case "codex_exec": return "EXEC"
        case "search_hits": return "SEARCH"
        case "immutable_prefix": return "STABLE"
        default: return stage.uppercased()
        }
    }

    public static func compactModelName(_ model: String?) -> String {
        guard let model, !model.isEmpty else { return "No turns yet" }
        return model
            .replacingOccurrences(of: "claude-", with: "")
            .replacingOccurrences(of: "-202", with: " 202")
    }
}
