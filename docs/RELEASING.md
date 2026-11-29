# Releasing Fiche & FicheBar

This runbook documents the end-to-end release sequence for `@sriinnu/fiche` (npm + Homebrew Formula) and `FicheBar.app` (signed & notarized macOS app + Homebrew Cask).

## 1. Version Bump & Verification
1. Bump the version in `package.json`, source fallback literals (`src/node.ts`, `src/mcp/server.ts`, `src/dashboard.ts`), macOS bundle (`apps/macos-bar/bundle.sh`, `AboutView.swift`, `FicheBarApp.swift`, `PopoverView.swift`, `DaemonController.swift`, `apps/macos-bar/BUILD_NUMBER`), and add the new release section to `CHANGELOG.md`.
2. Run the full verification gate:
   ```zsh
   (! grep -rnE "from ['\"]node:|require\(['\"]node:|\bBuffer\." src/core/)
   npm run build && npx tsc --noEmit && npx vitest run --maxWorkers=2 --reporter=dot
   swift build --package-path apps/macos-bar
   git add -A && omit gate --json
   ```
3. Commit with Titan hardware signing (`git commit -S`), push the branch, open a PR against `main`, wait for CI to pass, and squash-merge.

## 2. Signed Release Tag (`release.yml`)
1. Pull `main` and rebuild:
   ```zsh
   git checkout main && git pull github main && npm run build
   ```
2. Create and push the signed annotated tag:
   ```zsh
   git tag -s "vX.Y.Z" -m "Fiche vX.Y.Z"
   git push github "vX.Y.Z"
   ```
3. Watch `.github/workflows/release.yml`:
   - `publish` computes `--tag` explicitly via `scripts/release-dist-tag.mjs` (`next` for prereleases such as `-rc.1`, `latest` for stable releases) and refuses non-monotonic versions.
   - `npm stage publish --access public --provenance --tag "$DIST_TAG"` stages the tarball on npm with SLSA provenance.
   - `release`, `build-macos`, and `release-macos` create the GitHub Release and upload signed/notarized `FicheBar-X.Y.Z.zip` + `.sha256`.

## 3. Approve Staged npm Release (Ordering Gate)
Never run raw `npm stage approve` without checking `dist-tags` first — approving an older staged build moves `latest` backwards. Use the gate script:
```zsh
node scripts/release-approve.mjs X.Y.Z
```
- Refuses any version `<= dist-tags.latest` or superseded by a higher staged version (unless `--as <dist-tag>` is passed explicitly).
- Prompts for 2FA browser confirmation via `npm stage approve <uuid>`.
- Verifies `dist-tags` after approval and offers to reject any older superseded staged builds.

## 4. Update Homebrew Tap (`sriinnu/homebrew-tap`)
```zsh
scripts/update-homebrew-tap.sh X.Y.Z
```
- Cask only (before npm approval): `scripts/update-homebrew-tap.sh X.Y.Z --cask-only`.
- Formula only (after `release-approve.mjs`): `scripts/update-homebrew-tap.sh X.Y.Z --formula-only`.
- **Tarball CDN propagation delay**: `registry.npmjs.org` sometimes takes ~4–5 minutes after `npm stage approve` before `/-/fiche-X.Y.Z.tgz` stops returning `404` even though the packument is already `200`. `update-homebrew-tap.sh` verifies the packument first, polls with bounded backoff (`TARBALL_POLL_MAX_SEC`, default `600s`) on `404`/`5xx`, and validates the tarball's SHA-512 against `dist.integrity` before updating `Formula/fiche.rb`.

## 5. Install Local FicheBar & Re-Install Daemon Plist
1. Download and verify `FicheBar-X.Y.Z.zip` + `.sha256` from the GitHub Release (`shasum -a 256 -c`, `codesign --verify --deep --strict`, `spctl -a -vv`), replace `/Applications/FicheBar.app`, and launch it.
2. Refresh the launchd plist so it points at Homebrew's stable `/opt/homebrew/opt/...` / `/usr/local/opt/...` path rather than a versioned `Cellar` path:
   ```zsh
   fiche service install
   fiche service status
   ```
   Confirm `fiche service status` shows no missing/version-pinned paths and matching daemon/CLI versions.
