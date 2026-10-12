# Internal test signing key — TEST ONLY

**This key is public to anyone with access to this repository. Never use it for the Play Store or any public release.**

Why it is committed: every internal build must be signed with the *same* key so a new APK installs over the previous one and
keeps the rider's rides (PHASE2_PLAN §4.4). It protects nothing; it only gives builds a stable identity.

| File | What |
|---|---|
| `internal-test.keystore` | PKCS12, RSA 2048, SHA384withRSA, valid 30 years, alias `ridebuddy-internal` |
| `internal-test.properties` | read by `app/plugins/withInternalSigning.js` at Gradle time (PKCS12: key password = store password) |
| `internal-test.sha256` | certificate SHA-256, apksigner format (lowercase hex, no colons); CI fails the build if the APK differs |
| `internal-test.sha1` | certificate SHA-1, keytool format — use it to restrict the Google Maps API key to `com.ridebuddy.app` |

A future Play release uses a new upload key kept in GitHub secrets (`RB_SIGNING_PROPERTIES` points the build at it) plus Play App Signing.
That key cannot update internal builds: testers export their data (Settings → Privacy) and reinstall.
