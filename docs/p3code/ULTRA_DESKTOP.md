# P3 Code on `plebdev-ultra` (Arch / Omarchy Linux)

Canonical architecture and guardrails for running P3 Code on `plebdev-ultra`.

## Architecture

Ultra runs **three** distinct pieces—keep them separate:

1. **Always-on user server (`t3code.service`):**
   - Managed by `systemd --user` (`~/.config/systemd/user/t3code.service`), binary at `~/.t3/runtime/versions/<version>/t3`, data directory `~/.t3/userdata`.
   - Listens on `http://127.0.0.1:3773`, published over Tailscale Serve (tailnet only) at `https://plebdev-ultra.taila60b27.ts.net`.
   - Governed by `/etc/t3code/policy.json` (`"connect": false, "telemetry": false`).
   - CLI shim: `~/.local/bin/t3`.

2. **Native Electron desktop app (`P3-Code.AppImage`, client-only mode):**
   - Installed at `/home/plebdev/.local/share/t3code/P3-Code.AppImage`.
   - Desktop launcher: `/home/plebdev/.local/share/applications/p3code.desktop` (`Name=P3 Code`, `StartupWMClass=com.t3tools.T3Code`).
   - URL handler (`t3code://`): `/home/plebdev/.local/share/applications/com.t3tools.T3Code.desktop` (`NoDisplay=true`).
   - **Client-only mode:** `~/.t3/userdata/desktop-settings.json` MUST keep `"localEnvironmentEnabled": false` so the Electron app does not attempt to spawn a second server or conflict with `t3code.service` for the `~/.t3` home lock.
   - Connects to Ultra's own server over Tailscale (`https://plebdev-ultra.taila60b27.ts.net`) using a `dpop-access-token` session (`plebdev-ultra app (local) | desktop | Linux | Electron`), and can also connect to other tailnet P3 Code environments (MacBook Pro, Mac mini, Beelink, Tower, etc.).

3. **Separate Hermes bot server (`ultrabot-t3.service`):**
   - System service running as user `hermes` from `/usr/local/lib/t3-code-ultrabot`, data dir `/var/lib/t3-code-ultrabot`, bound to `100.75.199.47:3210`.

## Hard Guardrails

- **NEVER run `omarchy-remove-ai-t3-code` on Ultra.** It deletes `~/.local/share/t3code`, `~/.config/t3code-v2`, `~/.local/share/applications/t3code.desktop`, and `~/.t3` (wiping the live database and AppImage).
- **NEVER replace the desktop launcher with a Chromium web app (`omarchy-launch-webapp "http://127.0.0.1:3773/"`).** That only accesses Ultra's single local server over a browser cookie and drops multi-environment support and native Electron features.
- **NEVER enable `localEnvironmentEnabled: true`** in `~/.t3/userdata/desktop-settings.json` while `t3code.service` is active.
- **NEVER force-quit a running `P3-Code.AppImage`** during unattended deploys. Replacing `/home/plebdev/.local/share/t3code/P3-Code.AppImage` atomically with `mv -f` leaves the running FUSE mount intact until the user next restarts P3 Code.

## Rebuilding & Updating Ultra

From `/Users/plebdev/src/t3code` on MacBook Pro (`feat/fenced-threads`):

```bash
# Full deploy (server + native Linux desktop AppImage on plebdev-ultra)
./scripts/sync-fenced-fork.sh --no-sync --deploy --hosts "plebdev-ultra"

# Rebuild & install ONLY Ultra's native Linux desktop AppImage (no macOS DMG build)
./scripts/sync-fenced-fork.sh --ultra-desktop
```

Note: Ultra runs Arch Linux with a newer glibc (e.g. `2.44`) than upstream CI's Ubuntu 24.04 ceiling (`2.39`). `scripts/linux-glibc.ts` supports `T3CODE_LINUX_GLIBC_CEILING` for host-local builds, which `deploy_ultra_desktop` sets automatically from Ultra's `ldd --version`.

## Re-pairing the Native Desktop App on Ultra

If `~/.config/t3code-v2` is ever reset and the desktop app needs to re-pair with Ultra (over Tailscale, never T3 Connect):

```bash
t3 pair --tailscale --label "plebdev-ultra app (local)"
```

Use the printed **`App link:` (`t3code://...`)**—not the `https://...` browser URL—or paste the pairing URL into **Settings → Environments → Add environment → Host**.
