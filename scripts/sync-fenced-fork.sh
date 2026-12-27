#!/usr/bin/env bash
set -euo pipefail

# Sync feat/fenced-threads onto latest upstream/main (pingdotgg/t3code),
# run fencing + update-guardrail tests, build P3 Code artifacts, and
# optionally deploy across the entire Tailnet fleet.
#
# Usage:
#   ./scripts/sync-fenced-fork.sh                  # rebase, test, build desktop bundle
#   ./scripts/sync-fenced-fork.sh --dmg            # also build macOS arm64 DMG
#   ./scripts/sync-fenced-fork.sh --deploy         # rebase, test, build macOS+Linux, deploy fleet
#   ./scripts/sync-fenced-fork.sh --deploy --bots  # also deploy the 5 fleet Hermes bot servers
#   ./scripts/sync-fenced-fork.sh --no-sync --deploy
#                                                  # skip git rebase; build + deploy current HEAD
#   ./scripts/sync-fenced-fork.sh --install-local  # install latest built DMG into /Applications/P3 Code.app
#   ./scripts/sync-fenced-fork.sh --restart-local  # wait until P3 Code is idle, cleanly quit, install latest DMG, and reopen
#   ./scripts/sync-fenced-fork.sh --probe-hosts    # print reachable non-sudo fleet hosts within an 8s hard timeout
#   ./scripts/sync-fenced-fork.sh --ultra-desktop  # build & install native Linux P3-Code.AppImage on plebdev-ultra
#   ./scripts/sync-fenced-fork.sh --skip-ultra-desktop
#                                                  # skip Ultra desktop AppImage during --deploy
#   ./scripts/sync-fenced-fork.sh --push           # force-with-lease push feat/fenced-threads to origin
#   ./scripts/sync-fenced-fork.sh --hosts "mac-mini beelink" --no-sync --deploy
#                                                  # deploy to a subset of hosts/bots
#                                                  # valid targets: mac-mini plebdev-ultra plebdevthink plebdevpro pleb-cloud beelink tower plebdevgcp
#                                                  #                minibot ultrabot beebot towerbot maxbot

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BRANCH="feat/fenced-threads"
NODE_SEA_VERSION="26.15.1"
NODE_SEA_DIR="$HOME/.cache/p3code-node/node-v${NODE_SEA_VERSION}-darwin-arm64"
DEFAULT_NON_SUDO_HOSTS="mac-mini plebdev-ultra plebdevthink plebdevpro pleb-cloud beelink tower"
DEFAULT_HOSTS="$DEFAULT_NON_SUDO_HOSTS plebdevgcp"
DEFAULT_BOTS="minibot ultrabot beebot towerbot maxbot"

DO_SYNC=1
BUILD_DMG=0
DO_DEPLOY=0
INCLUDE_BOTS=0
SKIP_BUILD=0
INSTALL_LOCAL_ONLY=0
RESTART_LOCAL_ONLY=0
RESTART_DELAY=30
RESTART_IDLE_TIMEOUT=300
PROBE_HOSTS_ONLY=0
PROBE_TIMEOUT=8
HOSTS_EXPLICIT=0
ULTRA_DESKTOP_ONLY=0
SKIP_ULTRA_DESKTOP=0
PUSH_ORIGIN=0
HOSTS="$DEFAULT_HOSTS"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-sync) DO_SYNC=0 ;;
    --skip-build) SKIP_BUILD=1 ;;
    --dmg) BUILD_DMG=1 ;;
    --deploy)
      DO_DEPLOY=1
      BUILD_DMG=1
      ;;
    --bots)
      INCLUDE_BOTS=1
      DO_DEPLOY=1
      BUILD_DMG=1
      ;;
    --install-local) INSTALL_LOCAL_ONLY=1 ;;
    --restart-local) RESTART_LOCAL_ONLY=1 ;;
    --probe-hosts) PROBE_HOSTS_ONLY=1 ;;
    --delay)
      shift
      RESTART_DELAY="${1:-}"
      if ! [[ "$RESTART_DELAY" =~ ^[0-9]+$ ]]; then
        echo "--delay requires a non-negative integer (seconds)" >&2
        exit 1
      fi
      ;;
    --ultra-desktop) ULTRA_DESKTOP_ONLY=1 ;;
    --skip-ultra-desktop) SKIP_ULTRA_DESKTOP=1 ;;
    --push) PUSH_ORIGIN=1 ;;
    --hosts)
      shift
      HOSTS="${1:-}"
      HOSTS_EXPLICIT=1
      if [[ -z "$HOSTS" ]]; then
        echo "--hosts requires a non-empty value" >&2
        exit 1
      fi
      ;;
    -h|--help)
      sed -n '4,24p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
  shift
done

if [[ "$INCLUDE_BOTS" -eq 1 ]]; then
  for bot in $DEFAULT_BOTS; do
    if [[ " $HOSTS " != *" $bot "* ]]; then
      HOSTS="$HOSTS $bot"
    fi
  done
fi

cd "$REPO_ROOT"

ensure_sea_node() {
  if [[ ! -x "$NODE_SEA_DIR/bin/node" ]]; then
    echo "==> Downloading official Node v${NODE_SEA_VERSION} (with SEA enabled)..."
    mkdir -p "$(dirname "$NODE_SEA_DIR")"
    local tmp_tar="/tmp/node-v${NODE_SEA_VERSION}-darwin-arm64.tar.gz"
    curl -fsSL "https://nodejs.org/dist/v${NODE_SEA_VERSION}/node-v${NODE_SEA_VERSION}-darwin-arm64.tar.gz" -o "$tmp_tar"
    tar -xzf "$tmp_tar" -C "$(dirname "$NODE_SEA_DIR")"
    rm -f "$tmp_tar"
  fi
  export PATH="$REPO_ROOT/node_modules/.bin:$NODE_SEA_DIR/bin:$PATH"
}

is_local_app_running() {
  # On macOS pgrep -f can miss Electron even when ps shows the executable.
  local executable="/Applications/P3 Code.app/Contents/MacOS/P3 Code" running
  if ! running="$(ps -axo comm=)"; then
    return 2
  fi
  if grep -Fx "$executable" <<<"$running" >/dev/null || pgrep -f "$executable" >/dev/null 2>&1; then
    return 0
  fi
  return 1
}

install_local_app() {
  local dmg="$1"
  if [[ ! -f "$dmg" ]]; then
    echo "DMG not found: $dmg" >&2
    exit 1
  fi
  local running_rc=0
  is_local_app_running || running_rc=$?
  if [[ "$running_rc" -eq 2 ]]; then
    echo "==> Could not check running apps. Skipping local install."
    return 0
  fi
  if [[ "$running_rc" -eq 0 ]]; then
    echo "==> P3 Code.app is currently running locally; skipping live overwrite of /Applications/P3 Code.app."
    echo "    Quit P3 Code.app, then run:"
    echo "      $REPO_ROOT/scripts/sync-fenced-fork.sh --install-local"
    return 0
  fi
  echo "==> Installing /Applications/P3 Code.app from $dmg..."
  local mnt="/tmp/p3code-dmg-install-$$"
  mkdir -p "$mnt"
  hdiutil attach -nobrowse -readonly -mountpoint "$mnt" "$dmg" >/dev/null
  trap 'hdiutil detach "'"$mnt"'" -quiet >/dev/null 2>&1 || true; rmdir "'"$mnt"'" 2>/dev/null || true' RETURN
  rm -rf "/Applications/P3 Code.app"
  cp -R "$mnt/P3 Code.app" "/Applications/P3 Code.app"
  echo "    Installed /Applications/P3 Code.app"
}

probe_hosts() {
  local target_hosts="$1"
  local tmp_dir
  tmp_dir="$(mktemp -d /tmp/p3code-probe-hosts.XXXXXX)"
  trap 'rm -rf "'"$tmp_dir"'"' RETURN

  local pids=()
  local idx=0
  local host
  for host in $target_hosts; do
    case "$host" in
      frostr|frostr-edge-1) host=plebdevgcp ;;
    esac
    idx=$((idx + 1))
    (
      if perl -e 'alarm shift; exec @ARGV' "$PROBE_TIMEOUT" \
        ssh -o BatchMode=yes -o ConnectTimeout=5 -o ConnectionAttempts=1 \
            -o ServerAliveInterval=3 -o ServerAliveCountMax=1 \
            "$host" true >/dev/null 2>&1; then
        printf '%s\n' "$host" > "$tmp_dir/$(printf '%03d' "$idx")"
      fi
    ) &
    pids+=("$!")
  done

  local pid
  for pid in "${pids[@]}"; do
    wait "$pid" || true
  done

  local reachable=()
  local f
  for f in "$tmp_dir"/*; do
    [[ -f "$f" ]] || continue
    reachable+=("$(cat "$f")")
  done
  if [[ ${#reachable[@]} -gt 0 ]]; then
    echo "${reachable[*]}"
  fi
}

active_local_runs_count() {
  local db="$HOME/.t3/userdata/statev2.sqlite"
  if [[ ! -f "$db" ]]; then
    return 2
  fi
  local count
  if ! count="$(sqlite3 -readonly -cmd ".timeout 3000" "$db" "SELECT COUNT(*) FROM orchestration_v2_projection_runs r JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id WHERE r.status IN ('running','queued','starting','pending') AND t.deleted_at IS NULL;" 2>/dev/null)"; then
    return 2
  fi
  if ! [[ "$count" =~ ^[0-9]+$ ]]; then
    return 2
  fi
  echo "$count"
  return 0
}

restart_local_app() {
  local dmg="$1"
  if [[ ! -f "$dmg" ]]; then
    echo "DMG not found: $dmg" >&2
    exit 1
  fi
  if [[ "$RESTART_DELAY" -gt 0 ]]; then
    echo "==> Waiting ${RESTART_DELAY}s before checking P3 Code idle state..."
    sleep "$RESTART_DELAY"
  fi
  local waited_idle=0 quiet_streak=0 active_count=""
  while [[ "$waited_idle" -lt "$RESTART_IDLE_TIMEOUT" ]]; do
    if ! active_count="$(active_local_runs_count)"; then
      echo "==> Could not verify idle runs in statev2.sqlite; skipping local restart." >&2
      exit 1
    fi
    if [[ "$active_count" -eq 0 ]]; then
      quiet_streak=$((quiet_streak + 1))
      if [[ "$quiet_streak" -ge 2 ]]; then
        break
      fi
    else
      quiet_streak=0
    fi
    sleep 5
    waited_idle=$((waited_idle + 5))
  done
  if [[ "$quiet_streak" -lt 2 ]]; then
    echo "==> P3 Code still has active runs (${active_count:-unknown}) after ${RESTART_IDLE_TIMEOUT}s; skipping local restart." >&2
    exit 1
  fi
  local running_rc=0
  is_local_app_running || running_rc=$?
  if [[ "$running_rc" -eq 2 ]]; then
    echo "==> Could not check running apps. Skipping local restart." >&2
    exit 1
  fi
  if [[ "$running_rc" -eq 0 ]]; then
    echo "==> Requesting clean quit of P3 Code.app..."
    osascript -e 'tell application "P3 Code" to quit' >/dev/null 2>&1 || true
    local waited=0
    while [[ "$waited" -lt 30 ]]; do
      running_rc=0
      is_local_app_running || running_rc=$?
      if [[ "$running_rc" -eq 1 ]]; then
        break
      fi
      sleep 1
      waited=$((waited + 1))
    done
    if [[ "$running_rc" -ne 1 ]]; then
      echo "==> P3 Code.app did not exit within 30s; skipping overwrite (never force-killing)." >&2
      exit 1
    fi
  fi
  install_local_app "$dmg"
  echo "==> Reopening /Applications/P3 Code.app..."
  open -a "/Applications/P3 Code.app"
}

if [[ "$PROBE_HOSTS_ONLY" -eq 1 ]]; then
  if [[ "$HOSTS_EXPLICIT" -eq 1 ]]; then
    probe_hosts "$HOSTS"
  else
    probe_hosts "$DEFAULT_NON_SUDO_HOSTS"
  fi
  exit 0
fi

if [[ "$INSTALL_LOCAL_ONLY" -eq 1 ]]; then
  VERSION="$(node -p "require('./apps/server/package.json').version")"
  install_local_app "$REPO_ROOT/release/P3-Code-${VERSION}-arm64.dmg"
  exit 0
fi

if [[ "$RESTART_LOCAL_ONLY" -eq 1 ]]; then
  VERSION="$(node -p "require('./apps/server/package.json').version")"
  restart_local_app "$REPO_ROOT/release/P3-Code-${VERSION}-arm64.dmg"
  exit 0
fi

deploy_linux_desktop_host() {
  local host="$1"
  local arch="$2"
  local client_only="$3"
  local version="${4:-$(node -p "require('./apps/server/package.json').version")}"
  local head_sha
  head_sha="$(git rev-parse HEAD)"
  local short_sha="${head_sha:0:10}"
  echo "==> Building & installing native Linux P3-Code.AppImage on ${host} (${arch}, v${version} @ ${short_sha})..."

  local remote_has_commit=0
  if [[ "$(git rev-parse origin/"$BRANCH" 2>/dev/null || true)" == "$head_sha" ]]; then
    remote_has_commit=1
  fi

  local bundle_path=""
  if [[ "$remote_has_commit" -eq 0 ]]; then
    bundle_path="/tmp/p3code-${host}-head-$$.bundle"
    git bundle create "$bundle_path" HEAD >/dev/null
    ssh "$host" "mkdir -p ~/.cache/p3code-build"
    scp "$bundle_path" "${host}:~/.cache/p3code-build/head.bundle" >/dev/null
    rm -f "$bundle_path"
  fi

  ssh "$host" "HOST_NAME='$host' ARCH='$arch' CLIENT_ONLY='$client_only' VERSION='$version' HEAD_SHA='$head_sha' BRANCH='$BRANCH' REMOTE_HAS_COMMIT='$remote_has_commit' bash -s" <<'REMOTE'
set -euo pipefail
BUILD_ROOT="$HOME/.cache/p3code-build"
REPO_DIR="$BUILD_ROOT/p3code"
APP_DIR="$HOME/.local/share/t3code"
APPIMAGE="$APP_DIR/P3-Code.AppImage"
ICON_DIR="$HOME/.local/share/icons/hicolor"
APPS_DIR="$HOME/.local/share/applications"
DESKTOP_SETTINGS="$HOME/.t3/userdata/desktop-settings.json"

mkdir -p "$BUILD_ROOT" "$APP_DIR" "$APPS_DIR"

if [ ! -d "$REPO_DIR/.git" ]; then
  git clone --depth 1 --branch "$BRANCH" https://github.com/AustinKelsay/p3code.git "$REPO_DIR"
fi

cd "$REPO_DIR"
if [ "$REMOTE_HAS_COMMIT" -eq 1 ]; then
  git fetch --depth 1 origin "$BRANCH"
  git reset --hard FETCH_HEAD
else
  git fetch "$BUILD_ROOT/head.bundle" HEAD
  git reset --hard FETCH_HEAD
  rm -f "$BUILD_ROOT/head.bundle"
fi
git clean -fd -e node_modules -e native/resource-monitor/target -e native/hyprland-snap-shot/target >/dev/null 2>&1 || true

ACTUAL_SHA="$(git rev-parse HEAD)"
if [ "$ACTUAL_SHA" != "$HEAD_SHA" ]; then
  echo "$HOST_NAME build repo SHA mismatch: got $ACTUAL_SHA, expected $HEAD_SHA" >&2
  exit 1
fi

HOST_GLIBC="$(ldd --version | awk 'NR==1 { print $NF }')"
[[ "$HOST_GLIBC" =~ ^[0-9]+\.[0-9]+$ ]] || HOST_GLIBC="2.44"
STAGE_TMP="$BUILD_ROOT/tmp"
rm -rf "$STAGE_TMP"
mkdir -p "$STAGE_TMP"
trap 'rm -rf "$STAGE_TMP"' EXIT
export PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:$HOME/.cargo/bin:$PATH"
rm -f "$REPO_DIR/release"/P3-Code-*.AppImage

BUILD_CMD="
set -euo pipefail
export PATH=\"\$PWD/node_modules/.bin:\$HOME/.local/bin:\$HOME/.local/share/mise/shims:\$HOME/.cargo/bin:\$PATH\"
pnpm install --frozen-lockfile
vp run build:desktop
rm -rf apps/server/dist/client
cp -R apps/web/dist apps/server/dist/client
TMPDIR='$STAGE_TMP' T3CODE_LINUX_GLIBC_CEILING='$HOST_GLIBC' T3CODE_LINUX_SKIP_DEB=1 \
  node scripts/build-desktop-artifact.ts --platform linux --target AppImage --arch '$ARCH' --output-dir release --skip-build
"

if pnpm --version >/dev/null 2>&1 && cargo --version >/dev/null 2>&1; then
  bash -c "$BUILD_CMD"
else
  mise exec pnpm@latest rust@stable -- bash -c "$BUILD_CMD"
fi

SRC="$(find "$REPO_DIR/release" -maxdepth 1 -name "P3-Code-${VERSION}-*.AppImage" | head -n 1)"
if [ -z "$SRC" ] || [ ! -f "$SRC" ]; then
  echo "Expected AppImage not found under $REPO_DIR/release for v${VERSION} (${ARCH})" >&2
  exit 1
fi

cp -f "$SRC" "$APPIMAGE.new"
chmod 755 "$APPIMAGE.new"
mv -f "$APPIMAGE.new" "$APPIMAGE"

work="$(mktemp -d)"
trap 'rm -rf "$work" "$STAGE_TMP"' EXIT
(
  cd "$work"
  "$APPIMAGE" --appimage-extract "*.desktop" >/dev/null 2>&1 || true
  "$APPIMAGE" --appimage-extract "usr/share/icons/hicolor/*/apps/*" >/dev/null 2>&1 || true
)

for icon in "$work"/squashfs-root/usr/share/icons/hicolor/*/apps/*; do
  [ -f "$icon" ] || continue
  rel="${icon#"$work/squashfs-root/usr/share/icons/hicolor/"}"
  install -Dm644 "$icon" "$ICON_DIR/$rel"
done
gtk-update-icon-cache "$ICON_DIR" &>/dev/null || true

DESKTOP_SRC="$(find "$work/squashfs-root" -maxdepth 1 -name '*.desktop' | head -n 1)"
sed \
  -e "s|^Exec=.*|Exec=\"$APPIMAGE\" %U\nTryExec=$APPIMAGE|" \
  -e "s|^Name=.*|Name=P3 Code|" \
  -e "/^X-AppImage-Version=/d" \
  "$DESKTOP_SRC" > "$work/p3code.desktop"
install -Dm755 "$work/p3code.desktop" "$APPS_DIR/p3code.desktop"
rm -f "$APPS_DIR/P3 Code.desktop"
update-desktop-database "$APPS_DIR" &>/dev/null || true
xdg-mime default p3code.desktop x-scheme-handler/t3code-dev 2>/dev/null || true

if [ "$CLIENT_ONLY" = "1" ]; then
  # Preserve client-only desktop mode so the app never fights t3code.service for ~/.t3.
  mkdir -p "$(dirname "$DESKTOP_SETTINGS")"
  python3 - "$DESKTOP_SETTINGS" <<'PY'
import json, os, sys
p = sys.argv[1]
data = {}
if os.path.exists(p):
    try:
        loaded = json.load(open(p))
        if isinstance(loaded, dict):
            data = loaded
    except Exception:
        data = {}
if data.get("localEnvironmentEnabled") is not False:
    data["localEnvironmentEnabled"] = False
    tmp = p + ".tmp"
    with open(tmp, "w") as f:
        json.dump(data, f, indent=2)
        f.write("\n")
    os.chmod(tmp, 0o600)
    os.replace(tmp, p)
PY
fi

if pgrep -f "$APPIMAGE" >/dev/null 2>&1; then
  echo "    $HOST_NAME desktop verified: installed $APPIMAGE (v${VERSION}, ${ARCH}); P3 Code is currently running — quit and reopen to pick up the new AppImage."
else
  echo "    $HOST_NAME desktop verified: installed $APPIMAGE (v${VERSION}, ${ARCH}); ready to launch."
fi
REMOTE
}

deploy_ultra_desktop() {
  deploy_linux_desktop_host "plebdev-ultra" "x64" "1" "${1:-}"
}

check_privacy_coverage() {
  node --test scripts/check-fencing-coverage.test.mjs
  node scripts/check-fencing-coverage.mjs
}

if [[ "$ULTRA_DESKTOP_ONLY" -eq 1 ]]; then
  check_privacy_coverage
  deploy_ultra_desktop
  exit 0
fi

if [[ "$DO_SYNC" -eq 1 ]]; then
  if [[ -n "$(git status --porcelain)" ]]; then
    echo "Working tree is dirty. Commit or stash changes before syncing (or pass --no-sync)." >&2
    exit 1
  fi

  echo "==> Fetching upstream (pingdotgg/t3code)..."
  git fetch upstream main

  echo "==> Checking out $BRANCH..."
  git checkout "$BRANCH"

  BEFORE_LOCK_SHA="$(git rev-parse HEAD:pnpm-lock.yaml 2>/dev/null || true)"

  echo "==> Rebasing $BRANCH onto upstream/main..."
  git rebase upstream/main

  AFTER_LOCK_SHA="$(git rev-parse HEAD:pnpm-lock.yaml 2>/dev/null || true)"
  if [[ "$BEFORE_LOCK_SHA" != "$AFTER_LOCK_SHA" ]]; then
    echo "==> pnpm-lock.yaml changed; running pnpm install..."
    pnpm install
  fi
fi

ensure_sea_node
check_privacy_coverage
VERSION="$(node -p "require('./apps/server/package.json').version")"
DMG_PATH="$REPO_ROOT/release/P3-Code-${VERSION}-arm64.dmg"

if [[ "$SKIP_BUILD" -eq 0 ]]; then
  echo "==> Building P3 Code v${VERSION} at $(git rev-parse --short HEAD)..."

  echo "==> Running fencing, telemetry, MCP, and update guardrail test suites..."
  if [[ -x "$HOME/.local/bin/ardia-automation" ]]; then
    export CHROME_BIN="$HOME/.local/bin/ardia-automation"
  fi
  vp test run apps/server/src/orchestration-v2/runtimeLayer.test.ts -t 'ThreadWorkspaceService fencing'
  vp test run \
    packages/shared/src/fencingPolicy.test.ts \
    apps/server/src/textGeneration/CodexTextGeneration.test.ts \
    apps/server/src/textGeneration/TextGeneration.test.ts \
    apps/server/src/orchestration-v2/ThreadLaunchService.test.ts \
    apps/server/src/auth/EnvironmentAuth.test.ts \
    apps/server/src/fencing/FencingService.test.ts \
    apps/web/src/state/fencing.test.ts \
    apps/server/src/textGeneration/TextGeneration.fencing.test.ts \
    apps/web/src/components/chat/useComposerMenuItems.fencing.test.ts \
    apps/server/src/speech/postProcessing.test.ts \
    apps/server/src/speech/http.test.ts \
    apps/web/src/speech/useEnvironmentSpeechInput.browser.test.tsx \
    packages/client-runtime/src/readAloud.fencing.test.ts \
    packages/provider-core/src/server/instanceEnvironment.test.ts \
    apps/server/src/policy/managedUpdates.test.ts \
    apps/desktop/src/updates/DesktopUpdates.test.ts \
    apps/server/src/telemetry/AnalyticsService.test.ts \
    packages/shared/src/otelEnvironment.test.ts \
    apps/server/src/cloud/relayTracing.test.ts \
    apps/server/src/cloud/publicConfig.test.ts \
    apps/server/src/cloud/http.test.ts \
    apps/server/src/cloud/selfUpdate.test.ts \
    apps/server/src/cli/up.test.ts \
    apps/server/src/cli/up.connect.test.ts \
    apps/server/src/cli/update.test.ts \
    apps/web/src/cloud/publicConfig.test.ts \
    apps/web/src/components/cloud/HostRequests.fencing.browser.test.tsx \
    apps/web/src/components/settings/SavedEnvironmentRows.browser.test.tsx \
    apps/web/src/components/settings/settingsSearch.test.ts \
    apps/desktop/src/ipc/methods/window.test.ts \
    apps/server/src/feedback/FeedbackService.test.ts \
    apps/web/src/components/sidebar/threadGroupFencing.logic.test.ts \
    apps/web/src/components/chat/fencedContextReferences.logic.test.ts \
    apps/web/src/components/chat/useDraftEnvironmentRouting.browser.test.tsx \
    apps/web/src/lib/moveDraftToProject.test.ts \
    apps/web/src/lib/newThreadProject.fencing.test.ts \
    apps/web/src/components/Sidebar.browser.test.tsx \
    apps/web/src/components/settings/ProjectSettingsPanel.browser.test.tsx \
    apps/web/src/components/settings/ScheduledTasksSettings.browser.test.tsx \
    apps/web/src/components/settings/PrivacySettings.browser.test.tsx \
    apps/server/src/mcp/AgentMcpServers.test.ts \
    apps/server/src/mcp/McpServerIcons.test.ts \
    apps/server/src/mcpApps/McpSignIn.test.ts \
    apps/server/src/peer/PeerForwarding.test.ts \
    apps/server/src/peer/RemoteDelegation.test.ts \
    apps/server/src/orchestration-v2/AgentHome.test.ts \
    packages/client-runtime/src/state/agentHome.test.ts \
    apps/server/src/orchestration-v2/BackgroundCompaction.test.ts \
    apps/server/src/orchestration-v2/IdleCompaction.test.ts \
    apps/server/src/orchestration-v2/ProviderSessionManager.test.ts \
    apps/server/src/provider/ProviderInstanceRegistry.test.ts \
    apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.test.ts \
    packages/provider-pi/src/server/mcpInjection.test.ts \
    packages/provider-pi/src/server/adapter.test.ts \
    apps/server/src/mcp/McpGateway.test.ts \
    apps/server/src/mcp/McpHttpServer.test.ts \
    apps/server/src/mcp/OrchestratorMcpService.test.ts \
    apps/server/src/mcp/resolveAgentTools.test.ts \
    apps/server/src/mcp/mcpGatewayPolicy.test.ts \
    apps/server/src/mcp/spawnGroup.fencing.test.ts \
    apps/server/src/mcp/toolkits/project/handlers.test.ts \
    apps/server/src/mcp/toolkits/environment/handlers.test.ts \
    apps/server/src/mcp/toolkits/homeWidgets/handlers.fencing.test.ts \
    apps/server/src/relay/AgentAwarenessRelay.test.ts \
    apps/server/src/orchestration-v2/ThreadManagementService.test.ts \
    apps/server/src/peer/handoff/ThreadHandoff.test.ts \
    apps/server/src/provider/AgentContextBudget.test.ts

  echo "==> Typechecking server and web fork surfaces..."
  effect-tsgo tsrs --noEmit -p apps/server/tsconfig.json
  web_typecheck_out="$(effect-tsgo tsrs --noEmit -p apps/web/tsconfig.json 2>&1 || true)"
  web_app_errors="$(printf '%s\n' "$web_typecheck_out" | grep -E '^apps/web/' || true)"
  if [[ -n "$web_app_errors" ]]; then
    printf '%s\n' "$web_app_errors" >&2
    echo "Web typecheck failed with errors under apps/web/." >&2
    exit 1
  fi

  echo "==> Building desktop, server, and web bundles..."
  vp run build:desktop

  rm -rf apps/server/dist/client
  cp -R apps/web/dist apps/server/dist/client

  if [[ "$BUILD_DMG" -eq 1 ]]; then
    local_mac_identity="${P3CODE_MAC_SIGN_IDENTITY:-P3 Code Local Signing}"
    if [[ "$(uname -s)" == "Darwin" ]] && security find-identity -v -p codesigning 2>/dev/null | grep -Fq "\"${local_mac_identity}\""; then
      echo "==> Building macOS arm64 DMG ($DMG_PATH) signed with '${local_mac_identity}'..."
      P3CODE_MAC_SIGN_IDENTITY="$local_mac_identity" \
        node scripts/build-desktop-artifact.ts --platform mac --target dmg --arch arm64 --output-dir release --skip-build
    else
      echo "==> Building macOS arm64 DMG ($DMG_PATH) (ad-hoc signed; '${local_mac_identity}' cert not found in Keychain)..."
      node scripts/build-desktop-artifact.ts --platform mac --target dmg --arch arm64 --output-dir release --skip-build
    fi
  fi
fi

SHORT_SHA="$(git rev-parse --short HEAD)"

# Determine required target platform builds
NEED_MAC_CLI=0
NEED_LINUX=0
if [[ "$DO_DEPLOY" -eq 1 ]]; then
  for h in $HOSTS; do
    case "$h" in
      mac-mini|minibot|maxbot) NEED_MAC_CLI=1 ;;
      plebdevthink|plebdevpro) ;; # native Linux desktop AppImage built & installed on host
      *) NEED_LINUX=1 ;;
    esac
  done
fi

# Build macOS arm64 standalone CLI archive (for mac-mini, minibot, and maxbot)
MAC_ARCHIVE="$REPO_ROOT/release/t3-${VERSION}-p3code-darwin-arm64.tar.gz"
if [[ "$NEED_MAC_CLI" -eq 1 && ( "$SKIP_BUILD" -eq 0 || ! -f "$MAC_ARCHIVE" ) ]]; then
  echo "==> Building macOS arm64 standalone executable + CLI archive ($MAC_ARCHIVE)..."
  MAC_RESMON="$REPO_ROOT/native/resource-monitor/target/aarch64-apple-darwin/release/t3-resource-monitor"
  if [[ ! -x "$MAC_RESMON" ]]; then
    MAC_RESMON="$REPO_ROOT/native/resource-monitor/target/release/t3-resource-monitor"
  fi
  if [[ ! -x "$MAC_RESMON" ]]; then
    (cd "$REPO_ROOT/native/resource-monitor" && cargo build --release)
    MAC_RESMON="$REPO_ROOT/native/resource-monitor/target/release/t3-resource-monitor"
  fi
  mkdir -p "$REPO_ROOT/apps/server/dist/resource-monitor/darwin-arm64"
  cp -f "$MAC_RESMON" "$REPO_ROOT/apps/server/dist/resource-monitor/darwin-arm64/t3-resource-monitor"
  (cd "$REPO_ROOT/apps/server" && node scripts/cli.ts build-exe --target darwin-arm64)
  node scripts/build-cli-archive.ts --platform mac --arch arm64 --version "${VERSION}-p3code" --output-dir release
fi

# Cross-build Linux x64 standalone executable + clean web client tarball (for Linux hosts)
CLIENT_TAR="/tmp/p3code-client-$$.tar.gz"
LINUX_BIN="$REPO_ROOT/apps/server/dist-exe/t3-linux-x64"
cleanup_tmp() {
  rm -f "$CLIENT_TAR"
}
trap cleanup_tmp EXIT

if [[ "$NEED_LINUX" -eq 1 ]]; then
  if [[ "$SKIP_BUILD" -eq 0 || ! -x "$LINUX_BIN" ]]; then
    echo "==> Cross-building Linux x64 standalone executable..."
    (cd "$REPO_ROOT/apps/server" && node scripts/cli.ts build-exe --target linux-x64)
  fi
  echo "==> Packing web client bundle..."
  COPYFILE_DISABLE=1 tar -czf "$CLIENT_TAR" -C "$REPO_ROOT/apps/server/dist" client
fi

# Do not publish a new head before all requested platform builds have passed.
if [[ "$PUSH_ORIGIN" -eq 1 ]]; then
  echo "==> Pushing $BRANCH to origin..."
  git push --force-with-lease -u origin "$BRANCH"
fi

if [[ "$DO_DEPLOY" -eq 0 ]]; then
  echo "==> Done at $SHORT_SHA."
  exit 0
fi

deploy_mac_mini() {
  echo "==> Deploying to mac-mini..."
  local remote_app_state="unknown"
  remote_app_state="$(ssh mac-mini '
    executable="/Applications/P3 Code.app/Contents/MacOS/P3 Code"
    running="$(ps -axo comm=)" || exit 2
    if grep -Fx "$executable" <<<"$running" >/dev/null || pgrep -f "$executable" >/dev/null 2>&1; then
      echo "running"
    else
      echo "stopped"
    fi
  ' 2>/dev/null || echo "unknown")"
  if [[ "$remote_app_state" == "stopped" ]]; then
    local mnt="/tmp/p3code-dmg-macmini-$$"
    mkdir -p "$mnt"
    hdiutil attach -nobrowse -readonly -mountpoint "$mnt" "$DMG_PATH" >/dev/null
    rsync -az --delete "$mnt/P3 Code.app/" "mac-mini:'/Applications/P3 Code.app/'"
    hdiutil detach "$mnt" -quiet >/dev/null 2>&1 || true
    rmdir "$mnt" 2>/dev/null || true
  elif [[ "$remote_app_state" == "running" ]]; then
    echo "==> P3 Code.app is currently running on mac-mini; skipping live overwrite of /Applications/P3 Code.app."
  else
    echo "==> Could not check running apps on mac-mini; skipping live overwrite of /Applications/P3 Code.app."
  fi

  ssh mac-mini "mkdir -p ~/.cache/p3code"
  scp "$MAC_ARCHIVE" "mac-mini:~/.cache/p3code/t3-darwin-arm64.tar.gz"
  ssh mac-mini "VERSION='$VERSION' bash -s" <<'REMOTE'
set -euo pipefail
VERS_DIR="$HOME/.t3/runtime/versions"
DEST="$VERS_DIR/$VERSION"
TMP_DIR="$VERS_DIR/.staging-$VERSION-$$"
PLIST="$HOME/Library/LaunchAgents/com.t3tools.t3code.service.plist"
STATE="$HOME/.t3/runtime/service-state.json"
BIN="$HOME/.local/bin/t3"
UID_NUM=$(id -u)

rm -rf "$TMP_DIR"
mkdir -p "$TMP_DIR"
tar -xzf ~/.cache/p3code/t3-darwin-arm64.tar.gz --strip-components=1 -C "$TMP_DIR"
printf "%s\n" "$VERSION" > "$TMP_DIR/.install-complete"

launchctl bootout "gui/$UID_NUM/com.t3tools.t3code.service" 2>/dev/null || true
for _ in 1 2 3 4 5 6 7 8 9 10; do
  launchctl print "gui/$UID_NUM/com.t3tools.t3code.service" >/dev/null 2>&1 || break
  sleep 1
done

rm -rf "$DEST.old"
[ -d "$DEST" ] && mv "$DEST" "$DEST.old"
mv "$TMP_DIR" "$DEST"
rm -rf "$DEST.old"

[ -f "$PLIST.pre-p3code.bak" ] || cp -a "$PLIST" "$PLIST.pre-p3code.bak"
sed -E "s|runtime/versions/[^/<]+/t3|runtime/versions/$VERSION/t3|g" "$PLIST" > "$PLIST.tmp"
mv "$PLIST.tmp" "$PLIST"
plutil -lint "$PLIST" >/dev/null

[ -f "$STATE.pre-p3code.bak" ] || cp -a "$STATE" "$STATE.pre-p3code.bak"
printf '{"protocol":4,"activeVersion":"%s"}\n' "$VERSION" > "$STATE"
chmod 600 "$STATE"

[ -f "$BIN.pre-p3code.bak" ] || cp -a "$BIN" "$BIN.pre-p3code.bak"
printf "#!/bin/sh\nexec '%s/t3' \"\$@\"\n" "$DEST" > "$BIN"
chmod 755 "$BIN"

rm -f "$HOME/.t3/runtime/.service-stopping" ~/.cache/p3code/t3-darwin-arm64.tar.gz

launchctl bootstrap "gui/$UID_NUM" "$PLIST" 2>/dev/null || true
launchctl kickstart -k "gui/$UID_NUM/com.t3tools.t3code.service"

for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
  if [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:3773/api/fencing || true)" = "401" ]; then
    break
  fi
  sleep 1
done

CODE=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:3773/api/fencing)
TITLE=$(curl -s --max-time 5 http://127.0.0.1:3773/ | grep -o '<title>[^<]*</title>' | head -n 1 || true)
echo "    mac-mini verified: fencing_http=$CODE web_title=$TITLE"
[ "$CODE" = "401" ]
REMOTE
}

deploy_linux_user_host() {
  local host="$1"
  echo "==> Deploying to $host..."
  ssh "$host" "mkdir -p ~/.cache/p3code"
  scp "$LINUX_BIN" "${host}:~/.cache/p3code/t3-linux-x64"
  scp "$CLIENT_TAR" "${host}:~/.cache/p3code/client.tar.gz"
  ssh "$host" "VERSION='$VERSION' HOST_NAME='$host' bash -s" <<'REMOTE'
set -euo pipefail
VERS_DIR="$HOME/.t3/runtime/versions"
DEST="$VERS_DIR/$VERSION"
TMP_DIR="$VERS_DIR/.staging-$VERSION-$$"
UNIT="$HOME/.config/systemd/user/t3code.service"
STATE="$HOME/.t3/runtime/service-state.json"
BIN="$HOME/.local/bin/t3"

# Pick an existing runtime to carry over native deps (lib/, node_modules/, resource-monitor/)
BASE_DIR="$DEST"
if [ ! -d "$BASE_DIR/node_modules" ]; then
  BASE_DIR=$(ls -dt "$VERS_DIR"/* 2>/dev/null | head -n 1)
fi
if [ -z "${BASE_DIR:-}" ] || [ ! -d "$BASE_DIR/node_modules" ]; then
  echo "No existing runtime base found in $VERS_DIR on $HOST_NAME" >&2
  exit 1
fi

rm -rf "$TMP_DIR"
mkdir -p "$TMP_DIR"
for item in lib node_modules resource-monitor; do
  [ -e "$BASE_DIR/$item" ] && cp -a "$BASE_DIR/$item" "$TMP_DIR/$item"
done
mv ~/.cache/p3code/t3-linux-x64 "$TMP_DIR/t3"
chmod 755 "$TMP_DIR/t3"
mkdir -p "$TMP_DIR/client"
tar -xzf ~/.cache/p3code/client.tar.gz --strip-components=1 -C "$TMP_DIR/client"
rm -f ~/.cache/p3code/client.tar.gz
printf "%s\n" "$VERSION" > "$TMP_DIR/.install-complete"

"$TMP_DIR/t3" --version

systemctl --user stop t3code.service || true
rm -rf "$DEST.old"
[ -d "$DEST" ] && mv "$DEST" "$DEST.old"
mv "$TMP_DIR" "$DEST"
rm -rf "$DEST.old"

[ -f "$UNIT.pre-p3code.bak" ] || cp -a "$UNIT" "$UNIT.pre-p3code.bak"
sed -E "s|runtime/versions/[^/]+/t3|runtime/versions/$VERSION/t3|g" "$UNIT" > "$UNIT.tmp"
mv "$UNIT.tmp" "$UNIT"

[ -f "$STATE.pre-p3code.bak" ] || cp -a "$STATE" "$STATE.pre-p3code.bak"
printf '{"protocol":4,"activeVersion":"%s"}\n' "$VERSION" > "$STATE"
chmod 600 "$STATE"

[ -f "$BIN.pre-p3code.bak" ] || cp -a "$BIN" "$BIN.pre-p3code.bak"
printf "#!/bin/sh\nexec '%s/t3' \"\$@\"\n" "$DEST" > "$BIN"
chmod 755 "$BIN"

rm -f "$HOME/.t3/runtime/.service-stopping"
systemctl --user daemon-reload
systemctl --user reset-failed t3code.service 2>/dev/null || true
systemctl --user start t3code.service

for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
  if [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:3773/api/fencing || true)" = "401" ]; then
    break
  fi
  sleep 1
done

CODE=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:3773/api/fencing)
TITLE=$(curl -s --max-time 5 http://127.0.0.1:3773/ | grep -o '<title>[^<]*</title>' | head -n 1 || true)
echo "    $HOST_NAME verified: fencing_http=$CODE web_title=$TITLE"
[ "$CODE" = "401" ]
REMOTE
}

deploy_nixos_host() {
  local host="$1"
  echo "==> Deploying to $host (NixOS)..."
  ssh "$host" "mkdir -p ~/.cache/p3code ~/.local/share/p3-code"
  scp "$LINUX_BIN" "${host}:~/.cache/p3code/t3-linux-x64"
  scp "$CLIENT_TAR" "${host}:~/.cache/p3code/client.tar.gz"
  ssh "$host" "VERSION='$VERSION' HOST_NAME='$host' bash -s" <<'REMOTE'
set -euo pipefail
ROOT="$HOME/.local/share/p3-code"
DEST="$ROOT/${VERSION}-p3code-linux-x64"
TMP_DIR="$ROOT/.staging-${VERSION}-$$"
PE=$(ls -d /nix/store/*patchelf*/bin/patchelf | head -n 1)

# Pick an existing patched runtime on this host for native deps + NixOS interpreter/rpath
BASE_DIR="$DEST"
if [ ! -x "$BASE_DIR/t3" ]; then
  BASE_DIR=$(ls -dt "$ROOT"/*-p3code-linux-x64 "$HOME/.local/share/t3-nightly"/*/*-linux-x64 2>/dev/null | head -n 1)
fi
if [ -z "${BASE_DIR:-}" ] || [ ! -x "$BASE_DIR/t3" ]; then
  echo "No existing patched Linux runtime found on $HOST_NAME" >&2
  exit 1
fi

INTERP=$("$PE" --print-interpreter "$BASE_DIR/t3")
RPATH=$("$PE" --print-rpath "$BASE_DIR/t3")

rm -rf "$TMP_DIR"
mkdir -p "$TMP_DIR"
for item in lib node_modules resource-monitor; do
  [ -e "$BASE_DIR/$item" ] && cp -a "$BASE_DIR/$item" "$TMP_DIR/$item"
done
mv ~/.cache/p3code/t3-linux-x64 "$TMP_DIR/t3"
chmod 755 "$TMP_DIR/t3"
"$PE" --set-interpreter "$INTERP" --set-rpath "$RPATH" "$TMP_DIR/t3"

mkdir -p "$TMP_DIR/client"
tar -xzf ~/.cache/p3code/client.tar.gz --strip-components=1 -C "$TMP_DIR/client"
rm -f ~/.cache/p3code/client.tar.gz

# Smoke-test before touching the live runtime or systemd
"$TMP_DIR/t3" --version

rm -rf "$DEST.old"
[ -d "$DEST" ] && mv "$DEST" "$DEST.old"
mv "$TMP_DIR" "$DEST"
rm -rf "$DEST.old"

CONF="$HOME/.config/systemd/user/t3-development.service.d/nightly.conf"
[ -f "$CONF.pre-p3code.bak" ] || cp -a "$CONF" "$CONF.pre-p3code.bak"
cat > "$CONF" <<EOF
# P3 Code ${VERSION} (feat/fenced-threads). Restore nightly.conf.pre-p3code.bak + daemon-reload to roll back.
[Service]
ExecStart=
ExecStart=$DEST/t3 serve --mode desktop --host 127.0.0.1 --port 3773 --base-dir %h/.t3 --no-browser
EOF

systemctl --user daemon-reload
systemctl --user restart t3-development.service

for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
  if [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:3773/api/fencing || true)" = "401" ]; then
    break
  fi
  sleep 1
done

CODE=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:3773/api/fencing)
TITLE=$(curl -s --max-time 5 http://127.0.0.1:3773/ | grep -o '<title>[^<]*</title>' | head -n 1 || true)
echo "    $HOST_NAME verified: fencing_http=$CODE web_title=$TITLE"
[ "$CODE" = "401" ]
REMOTE
}

deploy_frostr() {
  echo "==> Deploying to plebdevgcp (Ubuntu GCP server, frostrbot-t3.service)..."
  ssh plebdevgcp "mkdir -p ~/.cache/p3code"
  scp "$LINUX_BIN" "plebdevgcp:~/.cache/p3code/t3-linux-x64"
  scp "$CLIENT_TAR" "plebdevgcp:~/.cache/p3code/client.tar.gz"
  ssh plebdevgcp "cat > ~/.cache/p3code/deploy-frostr.sh && chmod 700 ~/.cache/p3code/deploy-frostr.sh" <<'REMOTE'
#!/usr/bin/env bash
set -euo pipefail
DEST="/usr/local/lib/t3-code-frostrbot"
CACHE="$(dirname "$0")"
TMP_BIN="$DEST/t3.new.$$"
TMP_CLIENT="$DEST/client.new.$$"

cp "$CACHE/t3-linux-x64" "$TMP_BIN"
chmod 755 "$TMP_BIN"
chown root:root "$TMP_BIN"
"$TMP_BIN" --version

rm -rf "$TMP_CLIENT"
mkdir -p "$TMP_CLIENT"
tar -xzf "$CACHE/client.tar.gz" --strip-components=1 -C "$TMP_CLIENT"
chown -R root:root "$TMP_CLIENT"

systemctl stop frostrbot-t3.service || true

mv "$TMP_BIN" "$DEST/t3"
rm -rf "$DEST/client.old"
[ -d "$DEST/client" ] && mv "$DEST/client" "$DEST/client.old"
mv "$TMP_CLIENT" "$DEST/client"
rm -rf "$DEST/client.old" "$DEST"/._* "$DEST/client"/._*

systemctl start frostrbot-t3.service

for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
  if [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://100.101.214.92:3210/api/fencing || true)" = "401" ]; then
    break
  fi
  sleep 1
done

CODE=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://100.101.214.92:3210/api/fencing)
TITLE=$(curl -s --max-time 5 http://100.101.214.92:3210/ | grep -o '<title>[^<]*</title>' | head -n 1 || true)
echo "    plebdevgcp verified: fencing_http=$CODE web_title=$TITLE"
[ "$CODE" = "401" ]
rm -f "$CACHE/t3-linux-x64" "$CACHE/client.tar.gz" "$CACHE/deploy-frostr.sh"
REMOTE
  ssh -t plebdevgcp 'sudo bash "$HOME/.cache/p3code/deploy-frostr.sh"'
}

deploy_minibot() {
  echo "==> Deploying to minibot (mac-mini LaunchDaemon ai.plebdevs.minibot-t3)..."
  ssh mac-mini "mkdir -p ~/.cache/p3code"
  scp "$MAC_ARCHIVE" "mac-mini:~/.cache/p3code/t3-minibot-darwin-arm64.tar.gz"
  ssh mac-mini "cat > ~/.cache/p3code/deploy-minibot.sh && chmod 700 ~/.cache/p3code/deploy-minibot.sh" <<'REMOTE'
#!/usr/bin/env bash
set -euo pipefail
DEST="/usr/local/lib/t3-code-minibot"
PLIST="/Library/LaunchDaemons/ai.plebdevs.minibot-t3.plist"
CACHE="/Users/plebdev/.cache/p3code"
STAGE="/tmp/p3code-minibot-stage-$$"
trap 'rm -rf "$STAGE"' EXIT

rm -rf "$STAGE"
mkdir -p "$STAGE"
tar -xzf "$CACHE/t3-minibot-darwin-arm64.tar.gz" --strip-components=1 -C "$STAGE"
[ -x "$STAGE/t3" ] && [ -f "$STAGE/client/index.html" ]
[ -e "$STAGE/node_modules" ] || ln -s "$DEST/node_modules" "$STAGE/node_modules"
"$STAGE/t3" --version

launchctl bootout system/ai.plebdevs.minibot-t3 2>/dev/null || true
for _ in 1 2 3 4 5 6 7 8 9 10; do
  launchctl print system/ai.plebdevs.minibot-t3 >/dev/null 2>&1 || break
  sleep 1
done

[ -x "$DEST/t3" ] && cp -a "$DEST/t3" "$DEST/t3.prev"
# Replace via a fresh inode + ad-hoc re-sign so macOS Apple Silicon does not kill
# the LaunchDaemon with OS_REASON_CODESIGNING from overwriting an existing executable in place.
rm -f "$DEST/t3.new"
cp "$STAGE/t3" "$DEST/t3.new"
xattr -c "$DEST/t3.new" 2>/dev/null || true
chmod 755 "$DEST/t3.new"
chown root:wheel "$DEST/t3.new"
codesign --force --sign - "$DEST/t3.new" >/dev/null 2>&1
mv -f "$DEST/t3.new" "$DEST/t3"

rm -rf "$DEST/client.old"
[ -d "$DEST/client" ] && mv "$DEST/client" "$DEST/client.old"
cp -R "$STAGE/client" "$DEST/client"
chown -R root:wheel "$DEST/client"
rm -rf "$DEST/client.old" "$DEST"/._* "$DEST/client"/._*

launchctl bootstrap system "$PLIST" 2>/dev/null || true
launchctl kickstart -k system/ai.plebdevs.minibot-t3

for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
  if [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://100.121.44.62:3210/api/fencing || true)" = "401" ]; then
    break
  fi
  sleep 1
done

CODE=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://100.121.44.62:3210/api/fencing)
TITLE=$(curl -s --max-time 5 http://100.121.44.62:3210/ | grep -o '<title>[^<]*</title>' | head -n 1 || true)
echo "    minibot verified: fencing_http=$CODE web_title=$TITLE"
[ "$CODE" = "401" ]
rm -f "$CACHE/t3-minibot-darwin-arm64.tar.gz" "$CACHE/deploy-minibot.sh"
REMOTE
  ssh -t mac-mini "sudo bash /Users/plebdev/.cache/p3code/deploy-minibot.sh"
}

deploy_maxbot() {
  echo "==> Deploying to maxbot (local MacBook LaunchDaemon ai.plebdevs.maxbot-t3)..."
  local plist="/Library/LaunchDaemons/ai.plebdevs.maxbot-t3.plist"
  if [[ ! -f "$plist" ]]; then
    echo "Maxbot LaunchDaemon plist not found at $plist" >&2
    return 1
  fi

  local deploy_script
  deploy_script="$(mktemp /tmp/deploy-maxbot.XXXXXX.sh)"
  trap 'rm -f "$deploy_script"' RETURN
  cat > "$deploy_script" <<'REMOTE'
#!/usr/bin/env bash
set -euo pipefail
MAC_ARCHIVE="$1"
VERSION="$2"
SHORT_SHA="$3"
BASE_DIR="/Users/hermes/.t3-maxbot"
DEST="$BASE_DIR/server"
PREV="$BASE_DIR/server.prev"
PLIST="/Library/LaunchDaemons/ai.plebdevs.maxbot-t3.plist"
STAGE="/tmp/p3code-maxbot-stage-${VERSION}-${SHORT_SHA}-$$"
trap 'rm -rf "$STAGE"' EXIT

rm -rf "$STAGE"
mkdir -p "$STAGE"
tar -xzf "$MAC_ARCHIVE" --strip-components=1 -C "$STAGE"
if [[ ! -x "$STAGE/t3" || ! -f "$STAGE/client/index.html" ]]; then
  echo "Staged Maxbot archive missing t3 or client/index.html" >&2
  exit 1
fi
rm -rf "$STAGE"/._* "$STAGE/client"/._*
xattr -cr "$STAGE/t3" 2>/dev/null || true
chmod 755 "$STAGE/t3"
codesign --force --sign - "$STAGE/t3" >/dev/null 2>&1
"$STAGE/t3" --version

launchctl bootout system/ai.plebdevs.maxbot-t3 2>/dev/null || true
for _ in 1 2 3 4 5 6 7 8 9 10; do
  launchctl print system/ai.plebdevs.maxbot-t3 >/dev/null 2>&1 || break
  sleep 1
done

rm -rf "$PREV"
if [[ -d "$DEST" ]]; then
  mv "$DEST" "$PREV"
fi
mkdir -p "$BASE_DIR"
mv "$STAGE" "$DEST"
chown -R hermes:hermes "$DEST"

launchctl bootstrap system "$PLIST" 2>/dev/null || true
launchctl kickstart -k system/ai.plebdevs.maxbot-t3

for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
  if [[ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://100.93.167.23:3210/api/fencing || true)" == "401" ]]; then
    break
  fi
  sleep 1
done

CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://100.93.167.23:3210/api/fencing)"
TITLE="$(curl -s --max-time 5 http://100.93.167.23:3210/ | grep -o '<title>[^<]*</title>' | head -n 1 || true)"
echo "    maxbot verified: fencing_http=$CODE web_title=$TITLE"
[[ "$CODE" == "401" ]]
REMOTE
  chmod 700 "$deploy_script"
  sudo bash "$deploy_script" "$MAC_ARCHIVE" "$VERSION" "$SHORT_SHA"
}

deploy_ultrabot() {
  echo "==> Deploying to ultrabot (plebdev-ultra systemd ultrabot-t3.service)..."
  ssh plebdev-ultra "mkdir -p ~/.cache/p3code"
  scp "$LINUX_BIN" "plebdev-ultra:~/.cache/p3code/t3-ultrabot-linux-x64"
  scp "$CLIENT_TAR" "plebdev-ultra:~/.cache/p3code/client-ultrabot.tar.gz"
  ssh plebdev-ultra "cat > ~/.cache/p3code/deploy-ultrabot.sh && chmod 700 ~/.cache/p3code/deploy-ultrabot.sh" <<'REMOTE'
#!/usr/bin/env bash
set -euo pipefail
DEST="/usr/local/lib/t3-code-ultrabot"
CACHE="/home/plebdev/.cache/p3code"
STAGE="/tmp/p3code-ultrabot-stage-$$"
trap 'rm -rf "$STAGE"' EXIT

rm -rf "$STAGE"
mkdir -p "$STAGE/client"
cp "$CACHE/t3-ultrabot-linux-x64" "$STAGE/t3"
chmod 755 "$STAGE/t3"
ln -s "$DEST/node_modules" "$STAGE/node_modules"
"$STAGE/t3" --version

tar -xzf "$CACHE/client-ultrabot.tar.gz" --strip-components=1 -C "$STAGE/client"
[ -f "$STAGE/client/index.html" ]

systemctl stop ultrabot-t3.service || true

cp -f "$STAGE/t3" "$DEST/t3.new"
chmod 755 "$DEST/t3.new"
chown root:root "$DEST/t3.new"
mv "$DEST/t3.new" "$DEST/t3"

rm -rf "$DEST/client.old"
[ -d "$DEST/client" ] && mv "$DEST/client" "$DEST/client.old"
cp -R "$STAGE/client" "$DEST/client"
chown -R root:root "$DEST/client"
rm -rf "$DEST/client.old" "$DEST"/._* "$DEST/client"/._*

systemctl start ultrabot-t3.service

for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
  if [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://100.75.199.47:3210/api/fencing || true)" = "401" ]; then
    break
  fi
  sleep 1
done

CODE=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://100.75.199.47:3210/api/fencing)
TITLE=$(curl -s --max-time 5 http://100.75.199.47:3210/ | grep -o '<title>[^<]*</title>' | head -n 1 || true)
echo "    ultrabot verified: fencing_http=$CODE web_title=$TITLE"
[ "$CODE" = "401" ]
rm -f "$CACHE/t3-ultrabot-linux-x64" "$CACHE/client-ultrabot.tar.gz" "$CACHE/deploy-ultrabot.sh"
REMOTE
  ssh -t plebdev-ultra "sudo bash /home/plebdev/.cache/p3code/deploy-ultrabot.sh"
}

deploy_nixos_bot() {
  local host="$1"
  local bot="$2"
  local service="$3"
  local bind_ip="$4"
  echo "==> Deploying to $bot ($host NixOS systemd $service)..."
  ssh "$host" "mkdir -p ~/.cache/p3code"
  scp "$LINUX_BIN" "${host}:~/.cache/p3code/t3-${bot}-linux-x64"
  scp "$CLIENT_TAR" "${host}:~/.cache/p3code/client-${bot}.tar.gz"
  ssh "$host" "cat > ~/.cache/p3code/deploy-${bot}.sh && chmod 700 ~/.cache/p3code/deploy-${bot}.sh" <<REMOTE
#!/usr/bin/env bash
set -euo pipefail
ROOT="/opt/p3-code"
BASE_DIR="\$ROOT/current"
DEST="\$ROOT/${VERSION}-p3code-linux-x64-${SHORT_SHA}"
TMP_DIR="\$ROOT/.staging-${VERSION}-${SHORT_SHA}-\$\$"
CACHE="/home/plebdevs/.cache/p3code"
SERVICE="${service}"
BIND_IP="${bind_ip}"
BOT="${bot}"

if [ ! -x "\$BASE_DIR/t3" ]; then
  echo "No existing runtime at \$BASE_DIR on \$BOT" >&2
  exit 1
fi

rm -rf "\$TMP_DIR"
mkdir -p "\$TMP_DIR/client"
for item in lib node_modules resource-monitor; do
  [ -e "\$BASE_DIR/\$item" ] && cp -a "\$BASE_DIR/\$item" "\$TMP_DIR/\$item"
done

cp "\$CACHE/t3-\${BOT}-linux-x64" "\$TMP_DIR/t3"
chmod 755 "\$TMP_DIR/t3"
if ! "\$TMP_DIR/t3" --version >/dev/null 2>&1; then
  PE=\$(ls -d /nix/store/*patchelf*/bin/patchelf 2>/dev/null | head -n 1 || true)
  if [ -z "\$PE" ]; then
    echo "Binary failed --version and patchelf not found on \$BOT" >&2
    exit 1
  fi
  INTERP=\$("\$PE" --print-interpreter "\$BASE_DIR/t3")
  RPATH=\$("\$PE" --print-rpath "\$BASE_DIR/t3")
  "\$PE" --set-interpreter "\$INTERP" --set-rpath "\$RPATH" "\$TMP_DIR/t3"
fi
"\$TMP_DIR/t3" --version

tar -xzf "\$CACHE/client-\${BOT}.tar.gz" --strip-components=1 -C "\$TMP_DIR/client"
[ -f "\$TMP_DIR/client/index.html" ]
rm -rf "\$TMP_DIR"/._* "\$TMP_DIR/client"/._*
chown -R root:root "\$TMP_DIR"

systemctl stop "\$SERVICE" || true
rm -rf "\$DEST.old"
[ -d "\$DEST" ] && mv "\$DEST" "\$DEST.old"
mv "\$TMP_DIR" "\$DEST"
ln -sfn "\$DEST" "\$ROOT/current"
rm -rf "\$DEST.old"

systemctl start "\$SERVICE"

for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
  if [ "\$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "http://\${BIND_IP}:3210/api/fencing" || true)" = "401" ]; then
    break
  fi
  sleep 1
done

CODE=\$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://\${BIND_IP}:3210/api/fencing")
TITLE=\$(curl -s --max-time 5 "http://\${BIND_IP}:3210/" | grep -o '<title>[^<]*</title>' | head -n 1 || true)
echo "    \${BOT} verified: fencing_http=\$CODE web_title=\$TITLE"
[ "\$CODE" = "401" ]
rm -f "\$CACHE/t3-\${BOT}-linux-x64" "\$CACHE/client-\${BOT}.tar.gz" "\$CACHE/deploy-\${BOT}.sh"
REMOTE
  ssh -t "$host" "sudo bash /home/plebdevs/.cache/p3code/deploy-${bot}.sh"
}

for h in $HOSTS; do
  case "$h" in
    mac-mini) deploy_mac_mini ;;
    plebdev-ultra)
      deploy_linux_user_host "$h"
      if [[ "$SKIP_ULTRA_DESKTOP" -eq 0 ]]; then
        deploy_ultra_desktop "$VERSION"
      fi
      ;;
    plebdevthink) deploy_linux_desktop_host "plebdevthink" "x64" "0" "$VERSION" ;;
    plebdevpro) deploy_linux_desktop_host "plebdevpro" "arm64" "0" "$VERSION" ;;
    pleb-cloud) deploy_linux_user_host "$h" ;;
    beelink|tower) deploy_nixos_host "$h" ;;
    plebdevgcp|frostr|frostr-edge-1) deploy_frostr ;;
    minibot) deploy_minibot ;;
    maxbot) deploy_maxbot ;;
    ultrabot) deploy_ultrabot ;;
    beebot) deploy_nixos_bot "beelink" "beebot" "beebot-t3.service" "100.73.248.46" ;;
    towerbot) deploy_nixos_bot "tower" "towerbot" "towerbot-t3.service" "100.103.138.119" ;;
    *)
      echo "Unknown host in --hosts: $h" >&2
      exit 1
      ;;
  esac
done

install_local_app "$DMG_PATH"

echo "==> Fleet sync & deploy complete at $(git rev-parse --short HEAD)."
