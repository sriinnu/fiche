import Foundation

/// P5: Single app-version helper reading Info.plist metadata injected by `bundle.sh`.
public enum FicheAppVersion {
    public static func shortVersion(bundle: Bundle = .main) -> String {
        let raw = (bundle.infoDictionary?["CFBundleShortVersionString"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if let raw, !raw.isEmpty {
            return raw
        }
        return "dev"
    }

    public static func buildNumber(bundle: Bundle = .main) -> String? {
        let raw = (bundle.infoDictionary?["CFBundleVersion"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard let raw, !raw.isEmpty else { return nil }
        return raw
    }

    public static func displayVersion(daemonVersion: String?, bundle: Bundle = .main) -> String {
        let appVer = shortVersion(bundle: bundle)
        if let daemonVersion, !daemonVersion.isEmpty {
            return daemonVersion
        }
        return appVer
    }
}
