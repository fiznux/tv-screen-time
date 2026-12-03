# Screen Time Control (`tv.playz.id`)

Multi-user, multi-TV Screen Time Control system:
- **100% browser-based parent dashboard** (`https://tv.playz.id`) authenticated with **Firebase Google Sign-In** (`tv-easy-control`).
- **Households & Invites**: Share control across parents via `/<workspace-slug>` and `/invite/<token>`.
- **Multi-TV Pairing & Live Controls**: Pair any Android TV with a 6-digit code + QR code, view live status (`online`/`offline`, `awake`/`asleep`, `locked`, countdown), and control (`10 min`, `Custom`, `+5 min`, `Pause`, `Lock Now`, `Unlock`).
- **Docker + Cloudflare Tunnel + GitHub Actions CI/CD**: Powered by Doppler (`DOPPLER_TOKEN`, `SERVER_HOST`, `SERVER_SSH_KEY`, `SERVER_USER`, `TUNNEL_TOKEN`).
- **Android TV App (`android-tv/`)**: Supports both **Play-Store-safe** (`playstore` flavor using `SYSTEM_ALERT_WINDOW` + prominent disclosure + activity re-pinning) and **Full Accessibility** (`full` flavor adding `ScreenTimeAccessibilityService`).

## Quick Local Run (Docker)
```bash
TUNNEL_TOKEN=your-cloudflare-tunnel-token docker compose up -d --build
```

## Android TV Flavors
- **Play Store safe**: `./gradlew assemblePlaystoreRelease` (or `bundlePlaystoreRelease` for AAB)
- **Full (Overlay + Accessibility Lock Guard)**: `./gradlew assembleFullRelease`
