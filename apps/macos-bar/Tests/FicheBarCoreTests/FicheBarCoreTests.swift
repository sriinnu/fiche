import XCTest
@testable import FicheBarCore

final class FicheBarCoreTests: XCTestCase {
    func testHealthResponseDecodesSnakeAndCamelKeysIncludingActiveRequests() throws {
        let json = """
        {
          "ok": true,
          "name": "fiche",
          "version": "0.21.0",
          "pid": 67596,
          "host": "127.0.0.1",
          "port": 47821,
          "uptime_sec": 42.5,
          "compression_enabled": true,
          "price_mode": "kosha",
          "active_requests": 3,
          "allowed_models": ["claude-fable-5", "gemini"],
          "enabled_providers": ["anthropic", "google"]
        }
        """
        let decoded = try JSONDecoder().decode(HealthResponse.self, from: Data(json.utf8))
        XCTAssertTrue(decoded.ok)
        XCTAssertEqual(decoded.version, "0.21.0")
        XCTAssertEqual(decoded.pid, 67596)
        XCTAssertEqual(decoded.activeRequests, 3)
        XCTAssertEqual(decoded.compressionEnabled, true)
        XCTAssertEqual(decoded.allowedModels, ["claude-fable-5", "gemini"])
    }

    func testSelfHealStatusResponseDecodesPendingSoakAndQuarantine() throws {
        let json = """
        {
          "ok": true,
          "action": "soak_pending",
          "reason": "v0.21.0 is healthy and still soaking (42s left)",
          "check_only": true,
          "install_origin": "homebrew",
          "cli_version": "0.21.0",
          "daemon_version": "0.21.0",
          "target_version": "0.21.0",
          "latest_available": "0.21.0",
          "quarantined_versions": ["0.20.9"],
          "pending_soak": {
            "version": "0.21.0",
            "cutover_at_ms": 1700000000000,
            "soak_ms": 60000
          }
        }
        """
        let decoded = try JSONDecoder().decode(SelfHealStatusResponse.self, from: Data(json.utf8))
        XCTAssertTrue(decoded.ok)
        XCTAssertEqual(decoded.action, "soak_pending")
        XCTAssertEqual(decoded.installOrigin, "homebrew")
        XCTAssertEqual(decoded.quarantinedVersions, ["0.20.9"])
        XCTAssertEqual(decoded.pendingSoak?.version, "0.21.0")
        XCTAssertEqual(decoded.pendingSoak?.soakMs, 60_000)
    }

    func testAgentCatalogResponseDecodesTauriClineAndCliWrappers() throws {
        let json = """
        {
          "ok": true,
          "catalog_version": 1,
          "desktop_agents": [
            {
              "id": "cline",
              "name": "Cline",
              "display_name": "Cline",
              "bundle_aliases": ["Cline"],
              "bundle_ids": ["bot.cline.desktop"],
              "framework": "tauri",
              "proxy_flag_supported": false,
              "installed": true,
              "bundle_path": "/Applications/Cline.app",
              "bundle_id": "bot.cline.desktop"
            }
          ],
          "cli_agents": [
            {
              "id": "claude",
              "command": "claude",
              "display_name": "Claude Code",
              "shell_alias": "fclaude",
              "provider_hint": "Anthropic",
              "supports_warp": true,
              "installed": true,
              "binary_path": "/usr/local/bin/claude"
            }
          ]
        }
        """
        let decoded = try JSONDecoder().decode(AgentCatalogResponse.self, from: Data(json.utf8))
        XCTAssertTrue(decoded.ok)
        XCTAssertEqual(decoded.catalogVersion, 1)
        XCTAssertEqual(decoded.desktopAgents.first?.framework, "tauri")
        XCTAssertEqual(decoded.desktopAgents.first?.proxyFlagSupported, false)
        XCTAssertEqual(decoded.cliAgents.first?.shellAlias, "fclaude")
    }

    func testFicheAppVersionDoesNotHardcodeReleaseSemver() {
        let fallback = FicheAppVersion.displayVersion(daemonVersion: nil, bundle: Bundle(for: FicheBarCoreTests.self))
        XCTAssertEqual(fallback, "dev")
        XCTAssertEqual(
            FicheAppVersion.displayVersion(daemonVersion: "0.99.0", bundle: Bundle(for: FicheBarCoreTests.self)),
            "0.99.0"
        )
    }

    func testProxyStatsDecodesImagingHealthAndPricingAssumptions() throws {
        let json = """
        {
          "requests": 10,
          "compressed_requests": 8,
          "imaged_requests": 4,
          "text_compressed_requests": 4,
          "passthrough": 2,
          "baseline_input_weighted": 50000,
          "actual_input_weighted": 20000,
          "saved_input_tokens": 30000,
          "raw_saved_tokens": 45000,
          "saved_pct": 60.0,
          "saved_usd": 0.42,
          "hydration_tokens": 320,
          "pricing_assumptions": {
            "price_mode": "kosha",
            "usd_priced_requests": 8,
            "usd_unpriced_requests": 2
          },
          "imaging_health": [
            {
              "model": "claude-sonnet-5",
              "state": "rejected",
              "consecutive_imaged_4xx": 3,
              "last_imaged_status": 429,
              "reason": "upstream rejected imaged request"
            }
          ]
        }
        """
        let decoded = try JSONDecoder().decode(ProxyStatsResponse.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.requests, 10)
        XCTAssertEqual(decoded.hydrationTokens, 320)
        XCTAssertEqual(decoded.imagingHealth.first?.state, "rejected")
        XCTAssertFalse(decoded.allRequestsUnpriced)
    }
}
