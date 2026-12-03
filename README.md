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

## Android App Flavors
- **Play Store safe**: `./gradlew assemblePlaystoreRelease` (or `bundlePlaystoreRelease` for AAB)
- **Full (Overlay + Accessibility Lock Guard)**: `./gradlew assembleFullRelease`

## Device Setup Instructions

### 📺 Android TV Setup
1. Install and open **Screen Time Control** on your Android TV.
2. Select **Grant Display Over Apps** and turn it **ON** (allows locking over YouTube & Netflix).
3. *(Optional)* Tap **Enable TV Screenshot** for live parent previews, or **Enable Lock Guard** (`full` flavor) for Accessibility enforcement.
4. Open `https://tv.playz.id` on your phone, sign in with Google, tap **+ Add Device → Android TV**, and enter the 6-digit code shown on the TV.

### 📱 Android Smartphone / Tablet Setup
1. Install and open **Screen Time Control** on the child's Android smartphone or tablet (the app automatically detects Phone mode).
2. Tap **Grant Display Over Apps** and allow permission.
3. In Android **Settings → Apps → Screen Time Control → Battery**, choose **Unrestricted** so Android does not kill the background timer.
4. *(Optional)* Enable **Lock Guard (Accessibility)** (`full` flavor) and **Enable TV Screenshot**.
5. On your parent phone at `https://tv.playz.id`, tap **+ Add Device → Android Phone / Tablet** and enter the 6-digit code.
