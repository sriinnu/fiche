import XCTest
@testable import FicheBarCore

final class FicheBarCoreTests: XCTestCase {
    func testMenuSeparatesRawWeightedAndDollarDirections() throws {
        func summary(_ json: String) throws -> String {
            try JSONDecoder().decode(ProxyStatsResponse.self, from: Data(json.utf8)).menuBarSummary
        }

        let cost = try summary(#"{"saved_input_tokens":729,"raw_saved_tokens":14580,"saved_usd":-0.007}"#)
        XCTAssertTrue(cost.contains("All models, all time"))
        XCTAssertTrue(cost.contains("raw input tokens removed"))
        XCTAssertTrue(cost.contains("729 cache-weighted tokens saved"))
        XCTAssertTrue(cost.contains("$0.007 cost"))

        let saved = try summary(#"{"saved_input_tokens":-55,"raw_saved_tokens":1,"saved_usd":0.301}"#)
        XCTAssertTrue(saved.contains("1 raw input token removed"))
        XCTAssertTrue(saved.contains("55 cache-weighted tokens added"))
        XCTAssertTrue(saved.contains("$0.30 saved"))

        let missing = try summary(#"{"pricing_assumptions":{"usd_unpriced_requests":3}}"#)
        XCTAssertTrue(missing.contains("Pricing unavailable"))
        XCTAssertFalse(missing.contains("$"))
        let partial = try summary(#"{"pricing_assumptions":{"usd_priced_requests":2,"usd_unpriced_requests":1}}"#)
        XCTAssertTrue(partial.contains("Excludes 1 unpriced request."))
    }

    func testSessionCoverageHandlesOlderDaemonsAndPartialReports() throws {
        func count(_ json: String) throws -> Int {
            try JSONDecoder().decode(SessionRollup.self, from: Data(json.utf8)).turnsWithInput
        }
        XCTAssertEqual(try count(#"{"turns":12}"#), 12)
        XCTAssertEqual(try count(#"{"turns":12,"missingInputTurns":3}"#), 9)
        XCTAssertEqual(try count(#"{"turns":12,"missing_input_turns":12}"#), 0)
        XCTAssertEqual(try count(#"{"turns":12,"missingInputTurns":15}"#), 0)
    }

    func testLatestTurnDistinguishesLimitsAndMissingInputFromUnchangedText() throws {
        let decoder = JSONDecoder()
        let limited = try decoder.decode(LastTurnSnapshot.self, from: Data(
            #"{"inputTokens":824,"rewriteLimitReached":true,"hygieneOutcome":"no_change"}"#.utf8
        ))
        XCTAssertEqual(limited.stageSummary, "rewrite limit reached")
        XCTAssertTrue(limited.savingsSummary.contains("Rewrite limit reached"))

        let missing = try decoder.decode(LastTurnSnapshot.self, from: Data(
            #"{"inputTokens":0,"stages":["codex_exec"]}"#.utf8
        ))
        XCTAssertTrue(missing.savingsSummary.contains("Input usage unavailable"))
        XCTAssertFalse(missing.savingsSummary.contains("unchanged"))
        XCTAssertTrue(missing.savingsSummary.contains("EXEC"))
    }

    func testLatestTurnSeparatesRawAndCacheWeightedSavings() throws {
        func decode(_ json: String) throws -> LastTurnSnapshot {
            try JSONDecoder().decode(LastTurnSnapshot.self, from: Data(json.utf8))
        }

        let turn = try decode(#"{"savedTokens":5,"weightedSavedTokens":0.25,"cacheHitPct":94}"#)
        XCTAssertTrue(turn.savingsSummary.contains("5 raw input tokens removed"))
        XCTAssertTrue(turn.savingsSummary.contains("0.25 cache-weighted tokens saved"))
        XCTAssertTrue(turn.savingsSummary.contains("94%"))
        let overhead = try decode(#"{"saved_tokens":-12,"weighted_saved_tokens":-0.005}"#)
        XCTAssertTrue(overhead.savingsSummary.contains("12 raw input tokens added"))
        XCTAssertTrue(overhead.savingsSummary.contains("<0.01 cache-weighted tokens added"))
        let legacy = try decode(#"{"savedTokens":0}"#)
        XCTAssertNil(legacy.weightedSavedTokens)
        XCTAssertTrue(legacy.savingsSummary.contains("unchanged"))
        XCTAssertFalse(legacy.savingsSummary.contains("cache-weighted"))
        XCTAssertEqual(legacy.stageSummary, "passthrough")
        XCTAssertEqual(try decode(#"{"hygieneOutcome":"no_change"}"#).stageSummary, "text unchanged")
        XCTAssertEqual(try decode(#"{"hygieneOutcome":"off"}"#).stageSummary, "text off")
        XCTAssertEqual(try decode(#"{"hygieneOutcome":"not_eligible"}"#).stageSummary, "text skipped")
        XCTAssertEqual(try decode(#"{"hygieneOutcome":"holdout"}"#).stageSummary, "holdout")
        XCTAssertEqual(try decode(#"{"stages":["codex_exec","search_hits"]}"#).stageSummary, "EXEC, SEARCH")
        XCTAssertEqual(Fmt.stageLabel("codex_exec"), "EXEC")
        XCTAssertEqual(Fmt.stageLabel("search_hits"), "SEARCH")
        XCTAssertEqual(Fmt.stageLabel("immutable_prefix"), "STABLE")
    }

    func testSessionSavingsDistinguishesZeroFromMissingUsage() throws {
        func session(_ json: String) throws -> SessionRollup {
            let response = try JSONDecoder().decode(LastTurnResponse.self, from: Data(json.utf8))
            return try XCTUnwrap(response.session)
        }

        let fresh = try session(#"{"session":{"turns":2,"savedTokens":141,"weightedSavedTokens":7.05}}"#)
        XCTAssertEqual(fresh.savedTokens, 141)
        XCTAssertEqual(fresh.weightedSavedTokens, 7.05)
        XCTAssertEqual(try session(#"{"session":{"weightedSavedTokens":0}}"#).weightedSavedTokens, 0)
        XCTAssertNil(try session(#"{"session":{"savedTokens":12}}"#).weightedSavedTokens)
    }

    func testFractionalWeightedTokenDeltasKeepTheirSign() throws {
        XCTAssertEqual(Fmt.tokens(0.25), "0.25")
        XCTAssertEqual(Fmt.tokens(32.9), "32.9")
        XCTAssertEqual(Fmt.tokens(99.95), "99.95")
        XCTAssertEqual(Fmt.tokens(32.999), "33")
        XCTAssertEqual(Fmt.usd(0.000263), "$0.000263")
        XCTAssertEqual(Fmt.usd(-0.000002), "-$0.000002")
        XCTAssertEqual(Fmt.usd(0.0000001), "<$0.000001")
        XCTAssertEqual(Fmt.signedTokenDelta(0.25), "-0.25")
        XCTAssertEqual(Fmt.signedTokenDelta(-0.25), "+0.25")
        XCTAssertEqual(Fmt.savingsTokens(-0.05), "+0.05 cost")
        XCTAssertEqual(Fmt.tokens(0), "0")
        XCTAssertEqual(Fmt.pct(99.5), "99.5%")
        XCTAssertEqual(Fmt.pct(100), "100%")
        XCTAssertEqual(Fmt.savingsPct(0), "0%")
        XCTAssertEqual(Fmt.savingsPct(0.012), "<0.1% saved")
        XCTAssertEqual(Fmt.savingsPct(-0.012), "<0.1% overhead")
        XCTAssertEqual(Fmt.savingsPct(0.7), "0.7% saved")

        let stats = try JSONDecoder().decode(ModelStats.self, from: Data("""
        {"baseline_input_weighted":5000.25,"saved_tokens":0.25,"saved_pct":0,"saved_usd":0.000002}
        """.utf8))
        XCTAssertEqual(Fmt.savingsPct(stats.savedPct), "<0.1% saved")
        XCTAssertFalse(stats.isUnpriced)
    }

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

    func testProxyStatsDecodesWindowedModelScopesAndSavingsFormatters() throws {
        let json = """
        {
          "requests": 10,
          "compressed_requests": 8,
          "by_model": {
            "claude-opus-5-5": { "requests": 10, "compressed": 8, "saved_tokens": -20000, "saved_pct": -50.0, "saved_usd": -1.25 },
            "gemini-4-hydrogen-high": { "requests": 4, "compressed": 4, "saved_tokens": 12000, "saved_pct": 25.0, "saved_usd": 0.45 }
          },
          "by_model_7d": {
            "gemini-4-hydrogen-high": { "requests": 4, "compressed": 4, "saved_tokens": 12000, "saved_pct": 25.0, "saved_usd": 0.45 }
          },
          "by_model_today": {
            "gemini-4-hydrogen-high": { "requests": 1, "compressed": 1, "saved_tokens": 3000, "saved_pct": 20.0, "saved_usd": 0.12 }
          }
        }
        """
        let decoded = try JSONDecoder().decode(ProxyStatsResponse.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.models(for: .all).count, 2)
        XCTAssertEqual(decoded.models(for: .sevenDays).count, 1)
        XCTAssertEqual(decoded.models(for: .today)["gemini-4-hydrogen-high"]?.requests, 1)

        XCTAssertEqual(Fmt.savingsTokens(12_000), "12.0K saved")
        XCTAssertEqual(Fmt.savingsTokens(-20_400), "+20.4K cost")
        XCTAssertEqual(Fmt.savingsTokens(0), "0")
        XCTAssertEqual(Fmt.savingsPct(25), "25% saved")
        XCTAssertEqual(Fmt.savingsPct(-122), "+122% cost")
        XCTAssertEqual(Fmt.savingsUsd(0.45), "$0.45 saved")
        XCTAssertEqual(Fmt.savingsUsd(-81.6), "+$81.60 cost")
        XCTAssertEqual(Fmt.savingsUsd(-123.4), "+$123.4 cost")
    }

    func testPerceptualIntensityAndConsistentCostPrefix() {
        XCTAssertEqual(Fmt.perceptualIntensity(magnitude: 0, maxMagnitude: 100), 0)
        XCTAssertEqual(Fmt.perceptualIntensity(magnitude: -5, maxMagnitude: 100), 0)
        XCTAssertEqual(Fmt.perceptualIntensity(magnitude: .nan, maxMagnitude: 100), 0)
        XCTAssertEqual(Fmt.perceptualIntensity(magnitude: 100, maxMagnitude: 100), 1.0, accuracy: 1e-9)
        let mid = Fmt.perceptualIntensity(magnitude: 10, maxMagnitude: 100)
        XCTAssertGreaterThan(mid, 0.5)
        XCTAssertLessThan(mid, 0.6)
        XCTAssertGreaterThan(
            Fmt.perceptualIntensity(magnitude: 50, maxMagnitude: 100),
            mid
        )
        XCTAssertTrue(Fmt.savingsTokens(-42).hasPrefix("+"))
        XCTAssertTrue(Fmt.savingsPct(-12).hasPrefix("+"))
        XCTAssertTrue(Fmt.savingsUsd(-1.25).hasPrefix("+"))
    }

    func testHealthOverlayBucketModelsAndRsiModelsDecode() throws {
        let healthJson = """
        {
          "ok": true,
          "price_mode": "kosha",
          "runtime_overlay": {
            "snapshot": "kosha schema 1",
            "added_models": 7,
            "updated_models": 5
          }
        }
        """
        let health = try JSONDecoder().decode(HealthResponse.self, from: Data(healthJson.utf8))
        XCTAssertEqual(health.runtimeOverlay?.addedModels, 7)
        XCTAssertEqual(health.runtimeOverlay?.updatedModels, 5)

        let statsJson = """
        {
          "daily_history": [
            {
              "date": "2026-12-27",
              "requests": 10,
              "saved_tokens": -32225,
              "saved_usd": 0.62,
              "top_models": [
                {"model": "claude-opus-5-6", "requests": 6, "saved_tokens": -40000, "saved_usd": -0.35},
                {"model": "gemini-4-argon-high", "requests": 4, "saved_tokens": 7775, "saved_usd": 0.97}
              ]
            }
          ],
          "rsi_governor": {
            "tracked_models": 19,
            "demoted_models": 1,
            "models": [
              {
                "model": "claude-opus-5-6",
                "turns": 40,
                "imaged_turns": 15,
                "fiche_bust_rate": 0.08,
                "ewma_weighted_saved": -1200,
                "cusum_negative_wtd": 0.41,
                "optical_demoted": true,
                "demoted_until_ms": 1800000000000,
                "demote_reason": "negative roi",
                "write_read_asymmetry": 40,
                "max_payback_reads": 4,
                "freeze_warm_prefix": true
              }
            ]
          }
        }
        """
        let stats = try JSONDecoder().decode(ProxyStatsResponse.self, from: Data(statsJson.utf8))
        XCTAssertEqual(stats.dailyHistory.first?.topModels.count, 2)
        XCTAssertEqual(stats.dailyHistory.first?.topModels.first?.model, "claude-opus-5-6")
        XCTAssertEqual(stats.rsiGovernor?.models.first?.opticalDemoted, true)
        XCTAssertEqual(stats.rsiGovernor?.models.first?.writeReadAsymmetry, 40)
        XCTAssertEqual(stats.rsiGovernor?.models.first?.maxPaybackReads, 4)
    }

    func testProxyStatsDecodesHourlyTodayDailyHistoryAndRollupRelay() throws {
        let json = """
        {
          "requests": 15,
          "compressed_requests": 12,
          "hourly_today": [
            {
              "hour": 22,
              "requests": 7,
              "compressed": 6,
              "imaged": 1,
              "text_compressed": 5,
              "baseline_input_weighted": 25000,
              "actual_input_weighted": 18000,
              "saved_tokens": 7000,
              "raw_saved_tokens": 11000,
              "saved_pct": 28.0,
              "saved_usd": 0.09,
              "cliff_saved_usd": 0,
              "is_current_hour": true
            }
          ],
          "daily_history": [
            {
              "date": "2026-11-10",
              "requests": 8,
              "compressed": 6,
              "imaged": 2,
              "text_compressed": 4,
              "baseline_input_weighted": 40000,
              "actual_input_weighted": 28000,
              "saved_tokens": 12000,
              "raw_saved_tokens": 16000,
              "saved_pct": 30.0,
              "saved_usd": 0.14,
              "cliff_saved_usd": 0,
              "is_today": false
            }
          ],
          "rollup_relay": {
            "sealed_days": 14,
            "last_sealed_date": "2026-11-29",
            "live_date": "2026-11-30",
            "cache_hit": true
          }
        }
        """
        let decoded = try JSONDecoder().decode(ProxyStatsResponse.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.hourlyToday.count, 1)
        XCTAssertEqual(decoded.hourlyToday.first?.hourLabel, "22:00")
        XCTAssertEqual(decoded.hourlyToday.first?.isCurrentHour, true)
        XCTAssertEqual(decoded.dailyHistory.count, 1)
        XCTAssertEqual(decoded.dailyHistory.first?.date, "2026-11-10")
        XCTAssertEqual(decoded.rollupRelay?.sealedDays, 14)
        XCTAssertEqual(decoded.rollupRelay?.lastSealedDate, "2026-11-29")
        XCTAssertEqual(decoded.rollupRelay?.cacheHit, true)
    }

    func testMenuBarStyleIrisHealthAndRsiGovernorDecoding() throws {
        XCTAssertEqual(MenuBarStyle.colorIrisRail.showsText, false)
        XCTAssertEqual(MenuBarStyle.colorIris.showsText, false)
        XCTAssertEqual(MenuBarStyle.monochrome.showsText, false)
        XCTAssertEqual(MenuBarStyle.compactMetric.showsText, true)

        let json = """
        {
          "requests": 20,
          "compressed_requests": 10,
          "saved_input_tokens": -5000,
          "today": {
            "date": "2026-12-27",
            "requests": 10,
            "compressed": 8,
            "imaged": 0,
            "text_compressed": 8,
            "baseline_input_weighted": 10000,
            "actual_input_weighted": 15000,
            "saved_tokens": -5000,
            "raw_saved_tokens": 2000,
            "saved_pct": -50.0,
            "saved_usd": -0.02,
            "cliff_saved_usd": 0,
            "is_today": true
          },
          "rsi_governor": {
            "tracked_models": 5,
            "demoted_models": 1
          }
        }
        """
        let decoded = try JSONDecoder().decode(ProxyStatsResponse.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.rsiGovernor?.trackedModels, 5)
        XCTAssertEqual(decoded.rsiGovernor?.demotedModels, 1)
        XCTAssertEqual(decoded.irisHealthState(phase: .live), .warmingOrBurn)
        XCTAssertEqual(decoded.irisHealthState(phase: .live, cliffGlintActive: true), .cliffGlint)
        XCTAssertEqual(decoded.irisHealthState(phase: .paused), .paused)
        XCTAssertEqual(decoded.irisHealthState(phase: .stopped), .stopped)
        XCTAssertTrue(decoded.menuBarSummary.contains("RSI Governor: 1 model demoted to text."))
    }
}
