# CI research — GitHub Actions for Ride Buddy (Phase 2)

Status: research note, 2026-10-05. Owner: CI workstream (`.github/workflows/**`, `app/credentials/**`,
`app/plugins/withInternalSigning.js`, `docs/INSTALL_ANDROID.md`). Read with `docs/PHASE2_PLAN.md` §4 (binding), which this
note refines. Where this note proposes a change to §4, it is listed in §3 with the reason.

Nothing here was run on GitHub yet. The "facts" below come from the sources in §8: the runner-image README and GitHub docs
sources (read in full from `raw.githubusercontent.com`, because `docs.github.com` is blocked by the session proxy), the npm
tarballs of the exact SDK 57 packages, and `git ls-remote` against the action repos. Items marked *(snippet)* rest on search-result
snippets only.

---

## 1. Facts that shape the design

### 1.1 Repository state (checked with `gh api` / `git ls-remote`, 2026-10-05)

| Fact | Consequence |
|---|---|
| `DeV-Parekh/Ride-Buddy` is a **private, user-owned** repo. **The default branch is `main`**, and it holds only `Initial commit` (1 file, no `.github/`). All work is on `claude/eager-ride-r298wf`, 17 commits ahead | (a) `workflow_dispatch` only shows up and works once the workflow file is **on the default branch** ([GitHub docs](#sources)). (b) `gradle/actions/setup-gradle` only **writes** its cache on the default branch by default, so on our branch it would never cache. (c) Actions caches written on a feature branch are visible only to that branch, while caches from `main` are visible to every branch |
| No releases, no tags yet | The first release run creates `internal-latest` |
| `gh api …/actions/*` is blocked by the session proxy (HTTP 403) | Use the GitHub MCP tools (`mcp__github__actions_list`, `get_job_logs`) to read runs and logs. This session can't read the repo's Actions settings (default `GITHUB_TOKEN` permissions), so the workflows set `permissions:` explicitly |

### 1.2 Runner: `ubuntu-24.04` image `20260927.320.1` (runner-images README, read in full)

| Item | Value | Note for us |
|---|---|---|
| Private-repo standard runner | **2 vCPU, 8 GB RAM, 14 GB SSD** (github/docs source; an older snippet said 7 GB) | Public repos get 4 vCPU / 16 GB. We are private, so the APK build is CPU-bound on 2 cores. Memory settings must fit in 8 GB (§2.6) |
| Java | Temurin 8, 11, **17.0.20 (default, `JAVA_HOME_17_X64`)**, **21.0.12 (`JAVA_HOME_21_X64`)**, 25 | Both JDKs we need are preinstalled. `setup-java` is still used, to pin the distribution and to put them on known env vars |
| Node | 22.23.3 (+ 24.21 cached) | `setup-node` with `node-version: 22` |
| pnpm | not installed | `pnpm/action-setup` |
| Android SDK | `ANDROID_HOME=/usr/local/lib/android/sdk`; cmdline-tools 12.0; **platforms android-34…37.2 (incl. android-36)**; **build-tools 34.0.0, 35.0.x, 36.0.0, 36.1.0, 37.0.0**; CMake 3.31.5, 4.1.2 | RN 0.86 needs compileSdk 36 + build-tools 36.0.0, and both are present |
| NDK | **27.3.13750724 (default)**, 28.2, 29.0 | **RN 0.86.3 pins `ndkVersion = "27.1.12297006"`** (`react-native/gradle/libs.versions.toml`). Expo's root-project plugin takes it from there (`ExpoRootProjectPlugin.kt`: `setIfNotExist("ndkVersion") { versionCatalogs…("ndkVersion", "27.1.12297006") }`), and `expo-build-properties@57.0.22` has **no `ndkVersion` option**. 27.1 is not on the image, so CI must install it (§2.6) |
| CMake for native libs | `expo-modules-core`, `@shopify/react-native-skia`, reanimated/worklets declare `externalNativeBuild { cmake { path … } }` **without a version** | AGP picks its default CMake. Developer docs say AGP ≥ 4.2 auto-installs a missing NDK/CMake if the SDK licences are accepted *(snippet)*. CI pre-installs `cmake;3.22.1` (AGP 8's usual default, **unverified**) so the build doesn't depend on that. The first CI log confirms which version is used |
| PostgreSQL | 16.15 installed from PGDG, service disabled; **the PGDG apt source is removed after install** (`install-postgresql.sh`) | PG16 extensions come from the Ubuntu noble archive. PG17 needs the PGDG repo re-added (§2.4) |
| `gh` CLI | 2.101.0 | Release step uses `gh`, no third-party action |

### 1.3 Expo SDK 57 Android template (from `expo-template-bare-minimum@57.0.28`, which prebuild uses)

- Gradle wrapper **9.3.1**; `org.gradle.jvmargs=-Xmx2048m -XX:MaxMetaspaceSize=512m`; `org.gradle.parallel=true`;
  `reactNativeArchitectures=armeabi-v7a,arm64-v8a,x86,x86_64`; `newArchEnabled=true`; `hermesEnabled=true`.
- `android/app/build.gradle`: `versionCode 1`, `versionName "1.0"`. **Both `debug` and `release` build types use
  `signingConfig signingConfigs.debug`**, and only a `debug` signingConfig (`debug.keystore`, `android`/`androiddebugkey`) is defined. Without our
  plugin, a release APK is signed with the template's shared debug key.
- `enableMinifyInReleaseBuilds` comes from the gradle property `android.enableMinifyInReleaseBuilds` (default false).
- `ndkVersion rootProject.ext.ndkVersion`, `buildToolsVersion rootProject.ext.buildToolsVersion`.
- Hermes compiler comes from the `hermes-compiler` npm package (`hermesc/%OS-BIN%`), so it needs no extra download on Linux.

### 1.4 Billing (github/docs source, read in full)

- GitHub Free (user): **2,000 min/month, 500 MB storage** (Pro: 3,000 / 1 GB). Private repos only. The founder's plan is not
  visible from here, so this note assumes **Free**.
- **Each job is rounded up to a whole minute.** Linux standard runner = 1× multiplier.
- **Storage (artifacts + Packages) is billed as GB-hours accrued over the month.** The 500 MB is an average, and deleting an
  artifact does not refund hours already accrued. **The Actions cache is a separate 10 GB per repo** and isn't counted.
- **Release assets are not Actions storage.** No total-size or bandwidth limit applies, each file must be < 2 GiB, and a release holds at most 1,000 assets.
- Price cuts for hosted runners took effect on 2026-01-01; the free quotas are unchanged *(snippet)*. The self-hosted platform fee was
  postponed *(snippet)*. Neither affects us.

### 1.5 Current action versions (`git ls-remote --tags`, 2026-10-05)

| Action | Latest | Commit SHA to pin | Notable changes |
|---|---|---|---|
| `actions/checkout` | v7.0.1 | `3d3c42e5aac5ba805825da76410c181273ba90b1` | v6: Node 24, credentials persisted to a separate file. v7: blocks checking out fork PRs on `pull_request_target`/`workflow_run` |
| `actions/setup-node` | v7.0.0 | `820762786026740c76f36085b0efc47a31fe5020` | v6: **auto npm cache when `packageManager` is npm**. v7: dropped the dummy `NODE_AUTH_TOKEN` |
| `actions/setup-java` | v6.0.1 | `de7274f081f381c8f8158605e0321c36c376e2e6` | ESM, renamed `*-env-var` inputs, `adopt` removed (use `temurin`). Multi-line `java-version`, where **the last one becomes `JAVA_HOME`** and the others are `JAVA_HOME_<v>_X64` |
| `actions/cache` | v6.1.0 | `55cc8345863c7cc4c66a329aec7e433d2d1c52a9` | — |
| `actions/upload-artifact` | v7.0.1 | `043fb46d1a93c77aae656e7c1c64a875d1fc6a0a` | v7: `archive: false` uploads **one file un-zipped** (named after the file) |
| `actions/download-artifact` | v8.0.1 | `3e5f45b2cfb9172054b4087a40e8e0b5a5461e7c` | v8 is needed for non-zipped artifacts |
| `gradle/actions` (`/setup-gradle`) | v6.4.0 | `3f5f9adaf7d9fecd50b5935e54106014257a94e6` | v6: the default `cache-provider: enhanced` is a **proprietary library, a "Free Preview" for private repos**. `basic` is MIT (`@actions/cache`) |
| `pnpm/action-setup` | v6.1.0 | `ea17c68df8912ef543352723c149a84f56e3d413` | Reads `packageManager` and **errors if `version:` is also given and differs**. Its successor `pnpm/setup` targets pnpm ≥ 11, and we use 10.28 |
| `softprops/action-gh-release` | v3.0.3 | `efb35369e0ad2afab669f228072c1b0d510eae64` | v3 = Node 24 runtime (not used, see §4) |
| `dorny/paths-filter` | v4.0.3 | `ceb8a2b8f2d89434be7ff52d3de7ec3738c5cc9d` | Not used (see §4) |

Node 20 action runtimes were removed in summer 2026 *(snippet)*. All the versions above run on Node 24.

---

## 2. Recommended approach (concrete)

### 2.1 Conventions for all five workflows

```yaml
on:
  push:
    branches: [main, claude/eager-ride-r298wf]
    paths: [...]            # per workflow, always including the workflow file itself
  pull_request:
    branches: [main]
    paths: [...]
  workflow_dispatch:
permissions:
  contents: read
concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: true
jobs:
  <job>:
    runs-on: ubuntu-24.04     # pinned, not ubuntu-latest (it will move to 26.04)
    timeout-minutes: 20       # android build: 60. The default is 360 min; one hung job could use 18 % of the monthly quota
```

- **Path filters are native `on.<event>.paths`, one workflow per module** (as in PHASE2_PLAN §4.1). A skipped workflow uses **0 minutes**.
  GitHub's rules: pushes to an existing branch use a two-dot diff (before..after). A new branch is diffed against the parent of the
  deepest pushed commit. A push with more than 1,000 commits, or one whose diff times out, **always runs**. A diff with more than 3,000 files may **not run**.
  Order matters for `!` patterns (put `!**/*.md` last). Filters are ignored for tag pushes. `workflow_dispatch` ignores them.
- **Pin every action to the full commit SHA with a `# vX.Y.Z` comment** (table §1.5), including `actions/*`. GitHub can
  enforce SHA pinning by policy since 2025-08 *(snippet)*. Keeping pins fresh needs `.github/dependabot.yml` with the
  `github-actions` ecosystem. That file is outside the CI area (`.github/workflows/**`), so it is a **request to the orchestrator**
  (§7). Dependabot understands the SHA + comment format.
- `actions/checkout` with `persist-credentials: false` everywhere. No job pushes with git (§2.7).
- Common env: `CI=1`, `EXPO_NO_TELEMETRY=1`, `EXPO_NO_GIT_STATUS=1`, `WRANGLER_SEND_METRICS=false`.
  Secrets are put into `env` only on the step that needs them.

### 2.2 `core.yml`: `core/**`, `docs/fixtures/**`, itself

`checkout` → `setup-java` (temurin, `21`) → `setup-gradle` (§2.6 cache settings) → `cd core && ./gradlew check --no-daemon`
→ on failure, `upload-artifact` of `core/build/reports/tests/**` (retention 7 d, small).

Core has `jvmToolchain(21)` and no foojay toolchain resolver, so Gradle must find JDK 21 itself. Running with `JAVA_HOME` = JDK 21 does that,
because the running JVM satisfies the toolchain. The `core/gradle.properties` heap is `-Xmx2g`, and tests run with `maxHeapSize = "3g"`. That fits in 8 GB.
Local reference: `./gradlew check` took 1 m 27 s on the 4-core session machine (`core-final.log`). Expect about 2–4 min on a 2-core runner.

### 2.3 `worker.yml`: `backend/worker/**`, itself

`checkout` → `pnpm/action-setup` (**no `version:`**; it reads `packageManager: pnpm@10.28.0` from `backend/worker/package.json`,
`package_json_file: backend/worker/package.json`) → `setup-node` 22, `cache: pnpm`, `cache-dependency-path: backend/worker/pnpm-lock.yaml`
→ `pnpm install --frozen-lockfile` → `pnpm run check` (typecheck, lint, unit vitest, workerd vitest).

- `workerd` is a native npm binary fetched by its postinstall. pnpm 10 runs install scripts only for packages in
  `pnpm.onlyBuiltDependencies`, which already lists `esbuild` and `workerd`. Ubuntu 24.04's glibc 2.39 is new enough for workerd.
- `@cloudflare/vitest-plugin` (the renamed `vitest-pool-workers`) needs no Cloudflare account or network. The config has no remote bindings.
- On small CI machines, pool-workers can hit `Timeout calling "resolveId"` *(snippet, third-party write-up)*. If that happens, raise
  `testTimeout` in `vitest.workers.config.ts`. That file belongs to the worker team, so CI would ask for the change. `--max-workers=1 --no-isolate` is already set.
- Local reference: 98 tests, about 30 s.

### 2.4 `db.yml`: `backend/db/**`, `docs/fixtures/**`, itself; **matrix `pg: [16, 17]`**, `fail-fast: false`

`backend/db/harness/run-tests.sh` creates its **own throwaway cluster with `initdb`** on a Unix socket, then runs `pg_prove` and
splinter. So it needs local server binaries, PostGIS, pgTAP and `pg_prove`, and **not** a Postgres service.

- PG 16: `sudo apt-get update && sudo apt-get install -y postgresql-16 postgresql-16-postgis-3 postgresql-16-pgtap
  libtap-parser-sourcehandler-pgtap-perl`. PG16 is noble's default major, so PostGIS (3.4.2 in noble, the same as local dev) and
  pgTAP come from the Ubuntu archive, even though the image's PG16 server came from PGDG.
- PG 17 (Supabase's major for new projects, db research §1): first `sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y`
  (the helper shipped in `postgresql-common` that adds PGDG), then the same packages with `-17-`, then `PG_MAJOR=17 backend/db/harness/run-tests.sh`.
  PGDG ships a newer PostGIS (3.5/3.6) than Supabase's 3.3.7. The db research note already says to avoid functions newer than 3.3.
- Exit code 2 (prerequisites missing) **fails the job**. It is never treated as a skip.
- `actions/cache` for `backend/db/harness/.cache` (the pinned splinter SQL), key `splinter-<commit>` from the script.
- The job runs as the `runner` user, not root, so the harness calls `initdb` directly (its `runuser` path is for root only).

### 2.5 `app-js.yml`: `app/**`, `docs/fixtures/**`, `core/src/commonMain/**/StyleProfile.kt`, itself

`checkout` → `setup-node` 22 (`cache: npm`, `cache-dependency-path: app/package-lock.json`. Auto-cache only triggers when
`packageManager` says npm, so set it explicitly) → `npm ci` → `npm run typecheck` → `npm run lint` → `npm test -- --ci`
(scripts per PHASE2_PLAN §4.3). Expect about 3–4 min.

### 2.6 `android.yml`, build job (`push` + `workflow_dispatch` only, see §3 item 5)

Paths: `app/**`, `core/**`, `.github/workflows/android.yml`, `!**/*.md`. `timeout-minutes: 60`. `permissions: contents: read`.

1. `checkout` (`persist-credentials: false`).
2. `setup-java` temurin with `java-version: |` `21` `17`. **17 is listed last, so it becomes the default `JAVA_HOME`.** Gradle 9.3.1 / AGP 8.12 / RN 0.86 run on 17,
   and 21 is reachable as `JAVA_HOME_21_X64`.
3. `setup-node` 22, npm cache on `app/package-lock.json`.
4. `setup-gradle` with
   ```yaml
   cache-provider: basic          # MIT; avoids the proprietary "Free Preview" provider on a private repo
   cache-read-only: ${{ github.ref != 'refs/heads/main' && github.ref != 'refs/heads/claude/eager-ride-r298wf' }}
   ```
   Without the second line, our branch never writes the cache, because `main` is the default branch. setup-gradle also validates the Gradle wrapper
   checksums. Don't also use `setup-java` `cache: gradle`: the setup-gradle docs warn that the two interfere.
5. **Gradle memory for a 2-core / 8 GB machine.** Write `~/.gradle/gradle.properties` **after** setup-gradle.
   Gradle reads `GRADLE_USER_HOME` properties ahead of the project `gradle.properties`, so this overrides what prebuild generates without touching app files:
   ```properties
   org.gradle.jvmargs=-Xmx3g -XX:MaxMetaspaceSize=1g -XX:+HeapDumpOnOutOfMemoryError -Dfile.encoding=UTF-8
   kotlin.daemon.jvmargs=-Xmx1536m
   org.gradle.workers.max=2
   org.gradle.caching=true
   ```
   Budget: Gradle 3 g + Kotlin daemon 1.5 g + Metro/Hermes (node) about 1–1.5 g + 2 clang processes about 1 g ≈ 7 GB. Leave the configuration cache **off**,
   because the RN/Expo Gradle plugins don't fully support it. If the build hits OOM, the first fallback is
   `kotlin.compiler.execution.strategy=in-process`, which drops the separate Kotlin daemon.
6. **Native toolchain:**
   ```bash
   NDK=$(sed -nE 's/^ndkVersion = "(.*)"/\1/p' app/node_modules/react-native/gradle/libs.versions.toml)   # after npm ci
   yes | "$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" --licenses >/dev/null
   "$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" --install "ndk;$NDK" "cmake;3.22.1"
   ```
   The version is read from the installed RN, so an SDK bump can't drift. Expect about 1–2 min to download from dl.google.com (to be measured). If that's slow,
   cache `$ANDROID_HOME/ndk/$NDK` with `actions/cache`. Do **not** point the build at the preinstalled 27.3: RN is built and tested against 27.1.
7. Core jar: `cd core && JAVA_HOME=$JAVA_HOME_21_X64 ./gradlew publishAllPublicationsToEngineLocalRepository --no-daemon`.
8. `cd app && npm ci`. Don't use `--ignore-scripts`: native packages such as Skia rely on install scripts or postinstall layout.
9. Prebuild: `npx expo prebuild --platform android --clean --no-install`, with env `RB_VERSION_CODE`, `RB_VERSION_NAME`,
   `RB_BUILD_SHA`, `RB_CHANNEL=internal`, `SENTRY_DISABLE_AUTO_UPLOAD=true`, and the optional secrets `GOOGLE_MAPS_API_KEY` and `SENTRY_DSN`
   (`${{ secrets.X }}` is an empty string when unset). Log only `maps=$([ -n "$GOOGLE_MAPS_API_KEY" ] && echo on || echo off)`.
10. Engine JVM tests: `cd app/android && ./gradlew :ride-engine:testReleaseUnitTest --no-daemon`. First run
    `./gradlew projects | grep -q "ride-engine"`, and fail if the project is missing (PHASE2_PLAN: never skip silently). Expo autolinking names local
    modules after the module's package name, which is the engine team's to confirm.
11. Build: `./gradlew :app:assembleRelease -PreactNativeArchitectures=arm64-v8a,armeabi-v7a --no-daemon --build-cache`.
    The POCO X5 Pro is arm64. armeabi-v7a stays for friends' low-end phones that run 32-bit-only userspace. Dropping it would cut native compile
    time roughly in half; that is a lever if the budget gets tight.
12. Verify, with `BT=$ANDROID_HOME/build-tools/36.0.0`:
    - `$BT/apksigner verify --print-certs --verbose app-release.apk`. Require `Verified using v2 scheme (APK Signature Scheme v2): true`
      and `Signer #1 certificate SHA-256 digest: <hex>` equal to `app/credentials/internal-test.sha256`. **Format: lowercase hex, no colons**, which is
      apksigner's format (keytool prints uppercase with colons).
    - `$BT/aapt2 dump badging app-release.apk | head -1` → `package: name='com.ridebuddy.app' versionCode='…' versionName='…'`.
      Assert the package name and versionCode.
    - minSdk 29 means AGP drops v1 (JAR) signing, which is expected.
13. `df -h /` and `du -sh ~/.gradle app/node_modules` into the log, to track the 14 GB disk.
14. Rename to `RideBuddy-<versionName>-<sha7>.apk` → `upload-artifact@v7` with **`archive: false`** (downloads as a bare `.apk`,
    no zip) and **`retention-days: 1`** (see §2.9 storage). On failure, upload `app/android/app/build/reports/**`, any `hs_err_pid*.log`
    and `*.hprof` (retention 3 d).

### 2.7 `android.yml`, release job

`needs: build`, `if: github.event_name != 'pull_request'`, `permissions: contents: write`,
`concurrency: { group: release-internal, cancel-in-progress: false }`. **No checkout and no npm.** The only code that runs with a write token is
`gh` plus a few lines of shell, while the build job (hundreds of npm postinstall scripts) keeps a read-only token.

1. `download-artifact@v8` with the APK by name.
2. **Tag strategy:** create `internal-latest` **once**, pointing at the default branch, and **never move it**:
   `gh release view internal-latest || gh release create internal-latest --target main --prerelease --latest=false --title "Ride Buddy internal (latest)" --notes-file notes.md`.
   After that, `gh release edit internal-latest --notes-file notes.md --prerelease`. The notes carry the real commit, branch,
   versionCode/Name, date, `maps: on/off`, `sentry: on/off` and the "TEST BUILD — not for Play Store" notice.
   Why not force-move the tag to `$GITHUB_SHA` (PHASE2_PLAN step 9): a `GITHUB_TOKEN` cannot get the `workflows` permission, and there are
   community reports of `refusing to allow a GitHub App/bot to create or update workflow` **when pushing tags onto commits whose
   workflow files differ** *(snippet; github.community is blocked here)*. Our branch's workflows differ from `main`, which has none. Downloads only
   need the asset, not the tag's commit. If the founder later wants the tag to track the build commit, try `gh api -X PATCH
   repos/$GITHUB_REPOSITORY/git/refs/tags/internal-latest -f sha=$GITHUB_SHA -F force=true` and keep the pinned tag as a fallback when it is refused.
3. **versionCode guard:** read `versionCode: N` from the current release body (`gh release view --json body`). Fail if the new
   code isn't greater. This catches a `run_number` reset (§5).
4. Upload: `gh release upload internal-latest RideBuddy-internal.apk RideBuddy-<ver>-<sha7>.apk --clobber`. The first file is a copy under
   the fixed name, which gives the stable link `…/releases/download/internal-latest/RideBuddy-internal.apk`.
5. **Prune:** keep the last 5 versioned APKs (`gh release view --json assets`, then `gh release delete-asset … -y` on older ones) as rollback copies.
   Release assets don't count against Actions storage, but a release holds at most 1,000 assets.
6. Never mark it "latest". It is a pre-release.

A tag or release created with `GITHUB_TOKEN` does not start new workflow runs (only `workflow_dispatch`/`repository_dispatch` do), so there is no loop.
**Immutable releases** (GA 2025-10) must stay **off** for this repo: with them on, assets can't be replaced and tags can't be moved after publishing.

### 2.8 Signing: committed internal-test keystore

**Generation (once, CI team, JDK 21 keytool):**
```bash
keytool -genkeypair -storetype PKCS12 -keystore app/credentials/internal-test.keystore \
  -alias ridebuddy-internal -keyalg RSA -keysize 2048 -validity 10950 \
  -storepass "$PW" -dname "CN=Ride Buddy Internal Test (NOT FOR RELEASE), O=Ride Buddy, C=IN"
```
Tested locally in scratch with JDK 21: **PKCS12 ignores a different `-keypass`** ("Different store and key passwords not supported
for PKCS12 KeyStores. Ignoring user-specified -keypass value"). So `internal-test.properties` must set `keyPassword` = `storePassword`.
The store uses PBES2/AES-256 + HMAC-SHA256 and the cert is SHA384withRSA. Both work with AGP's apksig on JDK 17. JDK 8-era tools can't open it, which doesn't matter here.
Commit `internal-test.sha256` (apksigner format: lowercase hex, no colons) and `internal-test.sha1` (keytool format with colons, for the
Google Maps API key restriction), plus `README.md` with the TEST-ONLY warning.

**Config plugin `app/plugins/withInternalSigning.js`** (`withAppBuildGradle` from `expo/config-plugins`):
- Inserts into `signingConfigs { … }` a `release { … }` block that, **at Gradle time**, loads the properties file from
  `System.getenv("RB_SIGNING_PROPERTIES") ?: "${rootDir}/../credentials/internal-test.properties"`. `rootDir` is `app/android`, and `storeFile`
  is resolved relative to the properties file's folder. If the file is missing, it **throws a `GradleException`** for any task that needs the release
  signing config, and **never falls back to the debug key**.
- Replaces `signingConfig signingConfigs.debug` **inside the `release { }` build type only**, matching on the template text in §1.3.
  Uses `mergeContents`-style tagged blocks so a second prebuild is idempotent. **Throws at prebuild if an anchor isn't found**, so an Expo
  template change fails loudly instead of quietly shipping a debug-signed APK.
- The CI `apksigner` SHA-256 check (§2.6 step 12) is the second guard.
- This beats putting `MYAPP_UPLOAD_*` gradle properties into `~/.gradle/gradle.properties` (the RN/Expo docs' route). That needs the same
  `build.gradle` edit anyway, and local `expo run:android --variant release` on the founder's laptop would then depend on CI-only setup.

### 2.9 versionCode, storage and minutes

- `RB_VERSION_CODE = 100 + github.run_number`, `RB_VERSION_NAME = 0.2.<run_number>` (PHASE2_PLAN). `run_number` "does not change if
  you re-run", so a re-run rebuilds the same code. Android accepts reinstalling an equal versionCode and rejects only lower ones.
  The guard in §2.7 step 3 protects against resets.
- **Storage:** an APK with 2 ABIs is estimated at 50–90 MB (Hermes, Skia, Maps, Reanimated), to be measured on the first build. With PHASE2_PLAN's 30-day
  retention and around 2 builds/day, about 60 artifacts × ~70 MB ≈ 4 GB would be stored at any time, **8× the 500 MB average quota**, and uploads stop.
  With `retention-days: 1`, about 2 × 70 MB ≈ 140 MB is stored on average, which fits. The release keeps the APKs permanently and outside the quota.
- **Minutes (estimates until §6 measures them):**

  | Push touching… | Jobs run (billed, rounded up) | ≈ min |
  |---|---|---|
  | `app/src/**` only | app-js 4 + android 20 + release 1 | 25 |
  | `core/**` | core 4 + android 20 + release 1 | 25 |
  | `backend/worker/**` | worker 3 | 3 |
  | `backend/db/**` | db 2 × 4 | 8 |
  | docs only | — | 0 |

  2,000 min ≈ **80 APK-producing pushes/month**. Multi-agent sessions push often, so this matters:
  (1) `cancel-in-progress` kills superseded APK builds (the minutes used until cancellation are still billed); (2) put `[skip ci]` in commit
  messages of intermediate pushes, which GitHub honours for `push` events; (3) the founder should set an Actions **budget of $0 with "stop usage"**, so
  an overrun pauses CI instead of billing.

---

## 3. Proposed changes to PHASE2_PLAN §4 (for the architect/orchestrator)

1. **setup-gradle `cache-read-only` expression** covering `claude/eager-ride-r298wf`, and **`cache-provider: basic`**. Without these, the default
   is read-only on our branch, so nothing is ever cached.
2. **Explicit NDK 27.1 + CMake install** before the build. The plan's toolchain row says "NDK 27.1", but the image has 27.3.
3. **Gradle memory via `~/.gradle/gradle.properties`** in CI (the template default is 2 g heap / 512 m metaspace, which is tight for New-Arch builds).
4. **Artifact retention 1 day**, not 30, and `archive: false`. With 30 days the 500 MB storage quota is exceeded.
5. **`android.yml` doesn't run on `pull_request`.** A PR from our branch to `main` would build the same code twice (push + PR), about 20 min each time.
   The cheap check workflows keep `pull_request`.
6. **Release job without checkout or tag push.** Pin `internal-latest` at creation and put the build commit in the notes, which avoids the
   `workflows`-permission refusal and keeps the write token away from npm scripts. Add the versionCode guard and asset pruning.
7. **db.yml runs PG 16 and 17** (db research §6 already asks for PG17).
8. **`timeout-minutes`** on every job.
9. **`workflow_dispatch` only works once the workflows are on `main`** (the default branch). Until then CI starts from pushes only. Merging to
   `main` (or making the work branch the default) is a founder/orchestrator decision.

---

## 4. Alternatives considered and rejected

| Alternative | Why not |
|---|---|
| **EAS Build** (cloud or `eas build --local`) | Needs an Expo account/token, and `api.expo.dev` is blocked in the session. The brief says no EAS. Plain `expo prebuild` + Gradle is fully reproducible on the runner |
| `ubuntu-latest` | Will move to 26.04 (already listed as a label), which would silently change Java/NDK/PG |
| `reactivecircus/android-emulator-runner` / instrumented tests | An emulator on a 2-core runner without KVM acceleration for private repos is slow and costly. On-device behaviour is covered by the field protocol |
| `setup-java` `cache: gradle` instead of setup-gradle | setup-gradle also validates wrappers and handles two Gradle builds (8.14.3 core + 9.3.1 app) in one home. Using both caches interferes |
| setup-gradle **enhanced** provider | Proprietary "Free Preview" terms on private repos. Basic is MIT and sufficient for one branch |
| Composite build of core into the app | Rejected by PHASE2_PLAN D5. CI follows the published-jar approach |
| `dorny/paths-filter` in one big workflow | Adds a third-party action with read access to the code. Native `paths` per workflow skips whole workflows at 0 minutes. dorny would only matter for **required status checks** (a skipped workflow leaves a required check "pending"). No branch protection exists today. If it is added later, use one `ci.yml` with dorny + an always-running `ci-ok` aggregator job |
| `softprops/action-gh-release` | Works (v3, Node 24), but `gh` is preinstalled, first-party, and handles `--clobber` and asset deletion. One less third-party action holding a write token |
| A new release per build (`internal-<n>` tags) | 80+ releases/month of clutter, each one creating a tag (same `workflows`-permission risk). A single pre-release with a fixed URL plus the last 5 versioned assets gives rollback |
| Keystore from a base64 secret | The point of this key is to be **fixed and shared** so builds install over each other. A secret adds setup for the founder with no security gain for a test-only key. The future Play upload key **will** be a secret (`RB_SIGNING_PROPERTIES` seam) |
| Postgres **service container** (`postgis/postgis:16-3.5` / `17-3.5`) | The harness runs its own `initdb` cluster and needs `pg_prove` + pgTAP next to the server binaries. A service container would need pgTAP installed inside it and a rewritten harness. apt on the runner reproduces the local environment exactly |
| Self-hosted runner / larger runners | Larger runners aren't free. A self-hosted runner needs the founder's machine to be online |
| `--ignore-scripts` on `npm ci` in the build job | Breaks native packages that set up files at install. Isolation goes through the token split (§2.7) instead |

---

## 5. Pitfalls

1. **Default branch = `main` (empty).** `workflow_dispatch` is invisible until the workflow files are on `main`. setup-gradle's default won't cache on our branch.
   Caches from our branch are invisible to `main` runs.
2. **NDK mismatch:** the image has 27.3, while RN 0.86 wants 27.1.12297006. Without an install step, the build depends on AGP's licence-gated auto-download.
3. **Release build signed with the debug key** if the plugin's anchor doesn't match (Expo template change). The plugin throws, and the apksigner check catches it.
4. **PKCS12 `keyPassword` must equal `storePassword`** (verified locally).
5. **SHA format mismatch:** apksigner prints lowercase hex with no colons, while keytool prints uppercase with colons. Store and compare the apksigner form for the
   gate, and the keytool SHA-1 for Google Cloud.
6. **`run_number` is per workflow.** Renaming or re-creating `android.yml` is very likely to restart it at 1 (inference from the docs definition "for each run of a
   particular workflow"; not tested). Phones would then refuse the "downgrade". The guard fails the release. The fix is a higher base offset.
7. **Artifact storage quota** (500 MB average, GB-hours) with large APKs and long retention. Uploads start failing with unclear errors *(snippet)*.
8. **Double runs** for push + pull_request on the same commits.
9. **Memory:** 8 GB on private runners. Gradle + Kotlin daemon + Metro + clang can OOM. Watch for `Metaspace` and `Gradle build daemon disappeared unexpectedly`.
10. **Kotlin 2.2.21 override** (PHASE2_PLAN §0.1). Expo's autolinking plugin has a KSP lookup and **rejects Kotlin ≥ 2.3.0**
    (`ExpoRootProjectPlugin.kt`). 2.2.21 is accepted. If the build fails on Kotlin metadata, the fallback is in PHASE2_PLAN §6.3.
11. **Secrets in the APK:** the Maps key ends up in the manifest (normal for Maps SDK). It is protected only by package + SHA-1 restriction, **and the
    SHA-1 key is committed**, so anyone with repo access could sign an app that uses the key quota. That's acceptable for a 15-tester beta, and the Phase 3
    Play build uses a different key. Never echo secrets. `${{ secrets.X }}` is empty for unset secrets, so the build must treat empty as "absent".
12. **Path-filter edge cases:** a first push of a new branch with more than 1,000 commits always runs everything; a diff with more than 3,000 files may skip.
    A failed run is not retried when the next push touches only other paths.
13. **`cancel-in-progress` in the release job** must stay false, so an upload is never interrupted halfway. The default `queue: single` replaces an older
    *pending* release with the newer one, which is what we want.
14. **Immutable releases** (if someone enables them) break `--clobber` and tag moves.
15. **Android developer verification:** from 2026-09-30, installs from unregistered developers are blocked on certified devices in BR/ID/SG/TH,
    with global rollout in 2027. **India is not in the first wave** *(snippet)*. Phase 2 sideloading in 2026 is unaffected. Before 2027, register the package under a
    free "limited distribution" account (up to 20 devices) *(snippet)*, or switch to the Play internal testing track.
16. **Downloading on the phone:** the repo is private, so release asset URLs need a signed-in GitHub session (browser or the GitHub Android app, which
    lists release assets *(snippet)*). Friends get the file from the founder (PHASE2_PLAN §4.5).
17. **zizmor's `cache-poisoning` audit** will flag restoring caches in a job that produces a released artifact. Accepted risk: a private repo, only
    trusted writers, and caches are branch-scoped. Recorded so it isn't "fixed" by disabling caches.

---

## 6. Validation plan

**Locally (this session):**
- `actionlint` 1.7.12 (release binary, downloadable here; verified it runs) on all workflow files: syntax, expressions, shellcheck of `run:`.
- `zizmor` 1.30.1 (pip wheel available) for security lints: unpinned actions, excessive permissions, template injection, `persist-credentials`.
- Generate the keystore. Check `keytool -list -v` against the committed `.sha1`/`.sha256`, and the properties file for equal passwords.
- Plugin unit test (jest in `app/`, coordinated with the app team): run `withInternalSigning` on the SDK 57 template `app/build.gradle` (from
  `expo-template-bare-minimum@57.0.28`). Assert the release block is inserted, `release` uses `signingConfigs.release`, it is idempotent, and it throws
  on a mutated template.
- Run the shell snippets (NDK parse, versionCode guard, apksigner SHA compare, asset prune selection) against fixtures with `bash -n` + a small test script.
- **Not possible locally:** Gradle Android builds (dl.google.com blocked, no SDK), `apksigner`, `sdkmanager`, runner behaviour.

**On GitHub (after push, read with the GitHub MCP tools):**
1. First push: all five workflows run (new workflow files). Record per-job wall time and billed minutes into this note (§2.9 table).
2. Check that the android log shows: NDK 27.1 installed and used, CMake version, `:ride-engine:testReleaseUnitTest` executed with N tests,
   apksigner digest equal to the committed one, aapt2 badging versionCode `100 + run_number`, `maps=off` without the secret.
3. Second push (no Gradle file changes): setup-gradle reports a cache hit, and the android job time drops.
4. Release: `internal-latest` exists as a pre-release, has both assets, the notes contain the commit SHA, and the guard passes. On the next run, `--clobber`
   replaced the fixed-name asset and pruning keeps at most 5 versioned ones.
5. Negative checks (once, via a throwaway commit or dispatch input): a wrong expected SHA-256 fails the job; a missing `ride-engine` project fails it.
6. The founder downloads the APK on the POCO X5 Pro from the fixed link, installs it, then installs the next build over it and data survives (PHASE2_PLAN §4.5).

---

## 7. Requests to other workstreams / founder

- **App team:** register `./plugins/withInternalSigning` in `app.config.ts`. Read `RB_VERSION_CODE`/`RB_VERSION_NAME`/`RB_BUILD_SHA`/`RB_CHANNEL`,
  `GOOGLE_MAPS_API_KEY`, `SENTRY_DSN` (empty = absent). Provide the §4.3 npm scripts. Set `"packageManager": "npm@…"` in `app/package.json`
  (setup-node auto-cache). Allow a jest test for the signing plugin (§6).
- **Engine team:** confirm the Gradle project path of the engine module after autolinking (`:ride-engine`?) and that `testReleaseUnitTest` exists.
- **Orchestrator:** `.github/dependabot.yml` (ecosystem `github-actions`, weekly) is outside `.github/workflows/**`. Decide on merging to `main`.
- **Founder:** set an Actions budget of $0 / stop usage. Keep "Immutable releases" off. Optional secrets `GOOGLE_MAPS_API_KEY` (restricted to
  `com.ridebuddy.app` + the committed SHA-1) and `SENTRY_DSN`.

---

## 8. Sources <a id="sources"></a>

Read in full (raw text):
- [actions/runner-images: Ubuntu 24.04 README (image 20260927.320.1)](https://github.com/actions/runner-images/blob/main/images/ubuntu/Ubuntu2404-Readme.md)
- [actions/runner-images: install-postgresql.sh](https://github.com/actions/runner-images/blob/main/images/ubuntu/scripts/build/install-postgresql.sh)
- GitHub docs sources (repo `github/docs`, because docs.github.com is blocked): [workflow syntax: paths filters](https://github.com/github/docs/blob/main/data/reusables/actions/workflows/triggering-a-workflow-paths5.md), [paths1](https://github.com/github/docs/blob/main/data/reusables/actions/workflows/triggering-a-workflow-paths1.md), [concurrency](https://github.com/github/docs/blob/main/data/reusables/actions/actions-group-concurrency.md), [run_number](https://github.com/github/docs/blob/main/data/reusables/actions/run_number_description.md), [GITHUB_TOKEN does not trigger workflows](https://github.com/github/docs/blob/main/data/reusables/actions/actions-do-not-trigger-workflows.md), [workflow_dispatch needs default branch](https://github.com/github/docs/blob/main/content/actions/reference/workflows-and-actions/events-that-trigger-workflows.md), [runner hardware](https://github.com/github/docs/blob/main/data/reusables/actions/supported-github-runners.md), [Actions billing](https://github.com/github/docs/blob/main/content/billing/concepts/product-billing/github-actions.md), [included usage per plan](https://github.com/github/docs/blob/main/content/billing/reference/product-usage-included.md), [per-job minute rounding](https://github.com/github/docs/blob/main/content/billing/reference/actions-runner-pricing.md), [About releases (2 GiB, no total limit)](https://github.com/github/docs/blob/main/content/repositories/releasing-projects-on-github/about-releases.md), [Immutable releases](https://github.com/github/docs/blob/main/content/code-security/concepts/supply-chain-security/immutable-releases.md)
- [gradle/actions docs/setup-gradle.md @ v6.4.0](https://github.com/gradle/actions/blob/v6.4.0/docs/setup-gradle.md)
- [actions/checkout CHANGELOG](https://github.com/actions/checkout/blob/main/CHANGELOG.md), [actions/setup-node README](https://github.com/actions/setup-node/blob/main/README.md), [actions/setup-java README](https://github.com/actions/setup-java/blob/main/README.md), [actions/download-artifact README](https://github.com/actions/download-artifact/blob/main/README.md)
- [React Native docs: signed APK](https://github.com/facebook/react-native-website/blob/main/docs/signed-apk-android.md); Expo docs: [local production builds](https://github.com/expo/expo/blob/main/docs/pages/guides/local-app-production.mdx), [Expo CLI env vars](https://github.com/expo/expo/blob/main/docs/pages/more/expo-cli.mdx)
- npm tarballs read locally: `react-native@0.86.3` (`gradle/libs.versions.toml`), `expo-template-bare-minimum@57.0.28` (android template),
  `expo-build-properties@57.0.22` (`pluginConfig.d.ts`), `expo-modules-autolinking@57.0.13` (`ExpoRootProjectPlugin.kt`,
  `ExpoAutolinkingSettingsExtension.kt`), `expo-modules-core@57.0.20`, `@shopify/react-native-skia@2.6.2`, `react-native-reanimated@4.5.1`,
  `react-native-worklets@0.13.0` (CMake blocks)
- `git ls-remote --tags` for every action in §1.5 (2026-10-05); `gh api repos/DeV-Parekh/Ride-Buddy` (default branch, visibility)
- Local experiments: JDK 21 `keytool` PKCS12 generation; `actionlint` 1.7.12 binary runs; `zizmor` 1.30.1 wheel downloadable

Search snippets only (page not opened):
- [GitHub changelog: simpler Actions pricing (2025-12-16)](https://github.blog/changelog/2025-12-16-coming-soon-simpler-pricing-and-a-better-experience-for-github-actions/), [IT Brief: price cuts / postponed fee](https://itbrief.news/story/github-cuts-actions-runner-prices-adds-new-usage-fee)
- [GitHub changelog: non-zipped artifacts (2026-02-26)](https://github.blog/changelog/2026-02-26-github-actions-now-supports-uploading-and-downloading-non-zipped-artifacts/) (confirmed by the download-artifact README)
- [GitHub changelog: SHA pinning policy (2025-08-15)](https://github.blog/changelog/2025-08-15-github-actions-policy-now-supports-blocking-and-sha-pinning-actions/)
- [GitHub changelog: immutable releases GA (2025-10-28)](https://github.blog/changelog/2025-10-28-immutable-releases-are-now-generally-available/)
- [Community: "refusing to allow a bot to create or update workflow" when pushing tags](https://github.community/t/refusing-to-allow-a-bot-to-create-or-update-workflow-when-pushing-tags-on-older-commits/17786), [workflows vs actions permission](https://github.community/t/workflows-vs-actions-which-permission-is-correct/178137)
- [Community: "Artifact storage quota has been hit"](https://github.com/orgs/community/discussions/169789), [dev.to: 500 MB quota](https://dev.to/morinaga/four-github-actions-artifact-storage-moves-after-hitting-the-500mb-free-quota-bah)
- [Android developers: install/configure NDK, licence pre-acceptance](https://developer.android.com/studio/projects/install-ndk), [configure AGP NDK](https://developer.android.com/studio/projects/configure-agp-ndk)
- [runner-images issue: NDK 27 default (2026-01)](https://github.com/actions/runner-images/issues/13467)
- [Node 24 migration timeline (Tenki)](https://tenki.cloud/blog/migrate-github-actions-node-24); [softprops v3 changelog](https://git.phyllo.me/devops/action-gh-release/src/tag/v3/CHANGELOG.md); [pnpm/action-setup README](https://gitea.wp-staging.com/pnpm/action-setup/raw/tag/v6.0.10/README.md)
- [vitest-pool-workers CI timeouts (third-party skill note)](https://tessl.io/registry/skills/github/jezweb/claude-skills/cloudflare-workflows)
- [postgis/docker-postgis](https://github.com/postgis/docker-postgis)
- [XDA: GitHub Mobile downloads release assets](https://www.xda-developers.com/github-mobile-app-now-supports-browsing-downloading-releases/)
- Android developer verification: [Android Authority timeline](https://www.androidauthority.com/android-sideloading-changes-timeline-3679204/), [first-wave rollout](https://androidauthority.com/android-sideloading-developer-verification-first-wave-rollout-3717921)
- [Expo blog: EAS Workflows + GitHub Actions](https://expo.dev/blog/how-to-integrate-eas-workflows-with-github-actions) (context for the rejected EAS option)

---

## 9. Measured on GitHub (2026-10-12, first runs)

| Workflow | Result | Wall time |
|---|---|---|
| db (PG 16 + 17) | green | ≈ 1 min |
| worker | green | ≈ 2 min |
| app-js, core, engine | green | ≈ 4–9 min |
| android (build + release) | green on the 3rd run | build ≈ 39 min (unit tests ≈ 7 min, assembleRelease ≈ 28 min), release ≈ 15 s |

- APK with arm64-v8a + armeabi-v7a: **111 MB** (estimate was 50–90 MB).
- Run 1 failed in `:ride-engine:testReleaseUnitTest` (NoSuchMethodError, JDK 21 API in core; fixed with `-Xjdk-release=17`).
  Run 2 died with **"No space left on device"** during `assembleRelease`; the job log was never finalised (404), the cause was in the
  check-run annotations. Fixed with the free-disk step and `org.gradle.caching=false`.
- Budget: ≈ 45 min billed per APK-producing push → ≈ 40 such pushes per month on the free 2,000 minutes. Use `[skip ci]` on intermediate
  pushes; dropping armeabi-v7a would roughly halve the native compile time if minutes get tight.
