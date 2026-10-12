# Installing Ride Buddy on Android (internal test builds)

Every push to `main` or a `claude/**` branch that changes the app or core builds a new APK on GitHub Actions and publishes it
on the pre-release **Ride Buddy internal (latest)**. These are **test builds, not for the Play Store**.

## First install (founder)

1. On the phone, sign in to GitHub (the GitHub app or a browser) — the repository is private, so the download needs your login.
2. Open **DeV-Parekh/Ride-Buddy → Releases → Ride Buddy internal (latest)** and download **`RideBuddy-internal.apk`**.
   Fixed link (needs the login): `https://github.com/DeV-Parekh/Ride-Buddy/releases/download/internal-latest/RideBuddy-internal.apk`
3. Open the file. Android asks once to **allow installs from this app** (browser / Files / GitHub) — allow it.
   - HyperOS / MIUI: accept the security scan prompt.
   - Play Protect "unrecognised developer" → **More details → Install anyway**.
4. Open Ride Buddy and go through onboarding, **including the battery guide** (on the POCO X5 Pro: Autostart on, Battery saver →
   No restrictions, lock Ride Buddy in Recents). Then run **Settings → Battery → Self-check** once.

## Updating

Download the newer `RideBuddy-internal.apk` the same way and install it **over** the old one.

**Never uninstall.** Rides are stored only on the phone; uninstalling deletes them unless you exported them first
(Settings → Privacy → Export my data). Every internal build is signed with the same test key, so updates install over each other.
If Android ever says the update "conflicts with an existing package", stop and ask the developer — do not uninstall.

## Friends (no GitHub access)

Send them the APK file (WhatsApp, Drive). They follow steps 3–4 and run the battery guide for their own phone brand.

## After a test ride

History → the ride → ⋯ → **Export debug bundle**, add notes (trip meter start/end, where the phone was, anything odd) and share
it with the developer. It contains your precise route and times — share it only with the developer.

## Older builds

The release keeps the last 5 builds as `RideBuddy-0.2.N-<commit>.apk` for rollback. Installing an *older* build over a newer one
is refused by Android (lower versionCode); that needs an uninstall, which deletes rides — export first.
