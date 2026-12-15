#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT_DIR="${1:-$REPO_ROOT/sources/chromium-158.0.8127.36/out/AgentDev}"
DIST_DIR="${2:-$REPO_ROOT/dist/gador}"

if [ ! -x "$OUT_DIR/chrome" ]; then
  echo "[ERR] Missing built Chromium binary at $OUT_DIR/chrome" >&2
  echo "      Build it first with: ninja -C \"$OUT_DIR\" chrome" >&2
  exit 1
fi

# 防止打包开启 DCHECK_ALWAYS_ON 的调试断言产物（会导致复杂站点如 Bilibili 触发开发断言而 SIGSEGV）
if [ "${GADOR_ALLOW_DCHECK:-0}" != "1" ] && [ -f "$OUT_DIR/obj/base/base.ninja" ]; then
  if grep -q -- '-DDCHECK_ALWAYS_ON=1' "$OUT_DIR/obj/base/base.ninja"; then
    echo "[ERR] Refusing to package a DCHECK_ALWAYS_ON=1 build from $OUT_DIR" >&2
    echo "      Set dcheck_always_on = false in $OUT_DIR/args.gn and rebuild chrome (or pass GADOR_ALLOW_DCHECK=1 for debug)." >&2
    exit 1
  fi
fi

echo "[PACKAGE] Incrementally assembling gador distribution into $DIST_DIR ..."
mkdir -p "$DIST_DIR/bin" "$DIST_DIR/lib/gador-engine" "$DIST_DIR/clients/skills"

sync_path() {
  local src="${1%/}"
  local dst="${2%/}"
  mkdir -p "$dst"
  if command -v rsync >/dev/null 2>&1; then
    rsync -a --delete "$src/" "$dst/"
  else
    cp -au --remove-destination "$src/." "$dst/"
  fi
}

# 1. Incrementally sync Chromium runtime artifacts (binary, shared libs, pak/dat/icudtl/locales)
if command -v rsync >/dev/null 2>&1; then
  rsync -a "$OUT_DIR/chrome" "$DIST_DIR/lib/gador-engine/gador-bin"
else
  cp -au --remove-destination "$OUT_DIR/chrome" "$DIST_DIR/lib/gador-engine/gador-bin"
fi
for item in \
  *.so *.so.* *.pak *.bin *.dat *.json \
  chrome_crashpad_handler locales resources swiftshader MEIPreload; do
  shopt -s nullglob
  for f in "$OUT_DIR"/$item; do
    if [ -e "$f" ]; then
      if command -v rsync >/dev/null 2>&1; then
        rsync -a "$f" "$DIST_DIR/lib/gador-engine/"
      else
        cp -au --remove-destination "$f" "$DIST_DIR/lib/gador-engine/"
      fi
    fi
  done
  shopt -u nullglob
done

# 2. Incrementally sync MCP server, CLI, UI console shell, native AI lightfield extension, universal plugin SDK, protocol schema, site plugins, and gador Agent Skill
sync_path "$REPO_ROOT/clients/protocol/" "$DIST_DIR/clients/protocol/"
sync_path "$REPO_ROOT/clients/mcp-server/" "$DIST_DIR/clients/mcp-server/"
sync_path "$REPO_ROOT/clients/cli/" "$DIST_DIR/clients/cli/"
sync_path "$REPO_ROOT/clients/ui/" "$DIST_DIR/clients/ui/"
sync_path "$REPO_ROOT/clients/extension/" "$DIST_DIR/clients/extension/"
sync_path "$REPO_ROOT/clients/plugin/" "$DIST_DIR/clients/plugin/"
sync_path "$REPO_ROOT/clients/site-plugins/" "$DIST_DIR/clients/site-plugins/"
sync_path "$REPO_ROOT/clients/skills/gador/" "$DIST_DIR/clients/skills/gador/"
if [[ -d "$REPO_ROOT/clients/tray" ]]; then
  sync_path "$REPO_ROOT/clients/tray/" "$DIST_DIR/clients/tray/"
fi
sync_path "$REPO_ROOT/modules/" "$DIST_DIR/modules/"
if [ -d "$REPO_ROOT/assets" ]; then
  mkdir -p "$DIST_DIR/assets"
  sync_path "$REPO_ROOT/assets/" "$DIST_DIR/assets/"
fi

# 3. Create top-level `gador` launcher (symlink-safe; isolated ~/.config/gador profile + CHROME_DESKTOP=gador.desktop so it NEVER activates system Chromium)
cat > "$DIST_DIR/bin/gador" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
SELF="$(readlink -f "$0")"
ROOT="$(cd "$(dirname "$SELF")/.." && pwd)"
export LD_LIBRARY_PATH="$ROOT/lib/gador-engine${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
export CHROME_DESKTOP="gador.desktop"
export CHROME_VERSION_EXTRA="Gador"

# Guard against Linux 108-byte AF_UNIX sun_path limit when spawned with a deep TMPDIR
if [ -n "${TMPDIR:-}" ] && [ "${#TMPDIR}" -gt 48 ]; then
  export TMPDIR="/tmp"
fi

export GADOR_DATA_DIR="${GADOR_DATA_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/gador}"
GADOR_SHELL_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/gador-shell"
mkdir -p "$GADOR_DATA_DIR" "$GADOR_SHELL_DIR"

has_user_data_dir() {
  for arg in "$@"; do
    case "$arg" in
      --user-data-dir|--user-data-dir=*) return 0 ;;
    esac
  done
  return 1
}

extract_user_data_dir() {
  local prev=""
  for arg in "$@"; do
    if [ "$prev" = "--user-data-dir" ]; then
      printf '%s' "$arg"
      return 0
    fi
    case "$arg" in
      --user-data-dir=*)
        printf '%s' "${arg#--user-data-dir=}"
        return 0
        ;;
    esac
    prev="$arg"
  done
  printf '%s' "$GADOR_DATA_DIR"
}

supersede_headless_daemon() {
  local data_dir="$1"
  local sock_path="$2"
  local lock_link="$data_dir/SingletonLock"
  local lock_pid=""
  if [ -L "$lock_link" ]; then
    local target
    target="$(readlink "$lock_link" 2>/dev/null || true)"
    lock_pid="${target##*-}"
    case "$lock_pid" in
      ''|*[!0-9]*) lock_pid="" ;;
    esac
  fi

  # 1) 死锁/无效 PID：直接清理残留 Singleton* 与失效 UDS 套接字
  if [ -L "$lock_link" ] && { [ -z "$lock_pid" ] || ! kill -0 "$lock_pid" 2>/dev/null; }; then
    rm -f "$lock_link" "$data_dir/SingletonSocket" "$data_dir/SingletonCookie" 2>/dev/null || true
    if [ -S "$sock_path" ]; then
      rm -f "$sock_path" 2>/dev/null || true
    fi
    return 0
  fi

  if [ -n "$lock_pid" ] && [ -r "/proc/$lock_pid/cmdline" ]; then
    local cmdline should_supersede=0
    cmdline="$(tr '\0' ' ' < "/proc/$lock_pid/cmdline" 2>/dev/null || true)"
    case "$cmdline" in
      *--ozone-platform=headless*|*--agent-daemon*)
        # 无窗口守护进程占着 SingletonLock，无法打开可见窗口，需优雅接管
        should_supersede=1
        ;;
      *gador-bin*)
        # 若旧桌面进程对应的二进制已被覆盖升级（deleted），或 UDS 控制面已卡死无响应，
        # 继续走 SingletonSocket 转发会导致新窗口永久呼不出/卡死；此时强制清理接管。
        local exe_target=""
        exe_target="$(readlink "/proc/$lock_pid/exe" 2>/dev/null || true)"
        case "$exe_target" in
          *" (deleted)")
            should_supersede=1
            ;;
        esac
        if [ "$should_supersede" -eq 0 ] && [ -f "$ROOT/clients/tray/gador_process.py" ] && command -v python3 >/dev/null 2>&1; then
          case "$cmdline" in
            *--disable-agent-ipc*) ;;
            *)
              if ! python3 -c "import sys; sys.path.insert(0, sys.argv[1]); from gador_process import query_uds_status; res = query_uds_status(sys.argv[2], timeout_sec=1.2); sys.exit(0 if res.get('reachable') else 1)" "$ROOT/clients/tray" "$sock_path" 2>/dev/null; then
                should_supersede=1
              fi
              ;;
          esac
        fi
        ;;
    esac

    if [ "$should_supersede" -eq 1 ]; then
      if [ -f "$ROOT/clients/tray/gador_process.py" ] && command -v python3 >/dev/null 2>&1; then
        python3 -c "import sys; sys.path.insert(0, sys.argv[1]); from gador_process import stop_gador; stop_gador(sys.argv[2], sys.argv[3], graceful=True, timeout_sec=3.0)" "$ROOT/clients/tray" "$data_dir" "$sock_path" >/dev/null 2>&1 || true
      else
        kill -TERM "$lock_pid" 2>/dev/null || true
        for _ in $(seq 1 50); do
          if ! kill -0 "$lock_pid" 2>/dev/null; then
            break
          fi
          sleep 0.1
        done
        if kill -0 "$lock_pid" 2>/dev/null; then
          kill -KILL "$lock_pid" 2>/dev/null || true
          sleep 0.2
        fi
        rm -f "$lock_link" "$data_dir/SingletonSocket" "$data_dir/SingletonCookie" 2>/dev/null || true
        if [ -S "$sock_path" ]; then
          rm -f "$sock_path" 2>/dev/null || true
        fi
      fi
    fi
  fi
}

has_load_extension() {
  for arg in "$@"; do
    case "$arg" in
      --load-extension|--load-extension=*) return 0 ;;
    esac
  done
  return 1
}

has_disable_except() {
  for arg in "$@"; do
    case "$arg" in
      --disable-extensions-except|--disable-extensions-except=*) return 0 ;;
    esac
  done
  return 1
}

is_headless_daemon() {
  local prev=""
  for arg in "$@"; do
    case "$arg" in
      --agent-daemon|--ozone-platform=headless) return 0 ;;
    esac
    if [ "$prev" = "--ozone-platform" ] && [ "$arg" = "headless" ]; then
      return 0
    fi
    prev="$arg"
  done
  return 1
}

# 守护开关：显式要求「无窗口常驻」的调用方参数（扩展 / 内存策略仍只看 is_headless_daemon）。
has_daemon_switch() {
  for arg in "$@"; do
    case "$arg" in
      --agent-daemon|--no-startup-window) return 0 ;;
    esac
  done
  return 1
}

# 调用方是否已经显式指定了 Ozone 平台（--ozone-platform=x 或 --ozone-platform x）。
has_explicit_ozone_platform() {
  local prev=""
  for arg in "$@"; do
    case "$arg" in
      --ozone-platform|--ozone-platform=*) return 0 ;;
    esac
    if [ "$prev" = "--ozone-platform" ]; then
      return 0
    fi
    prev="$arg"
  done
  return 1
}

# Headless daemon keeps only AI-relevant extensions (decided 2026-12-13):
#   --disable-extensions-except  exempts only the module extensions, so profile-installed
#                                third-party extensions are not loaded (component extensions always load)
#   --disable-component-extensions-with-background-pages  drops Glic / Contextual Tasks / NTP component
# Desktop mode is unaffected. GADOR_DAEMON_FULL_EXTENSIONS=1 restores everything.
DAEMON_EXT_FLAGS=()
daemon_ext_flags() {
  # $1: comma-separated extension paths to exempt; rest: launcher args (to respect a caller-provided flag)
  local exempt="$1"
  shift
  DAEMON_EXT_FLAGS=()
  if [ "${GADOR_DAEMON_FULL_EXTENSIONS:-0}" = "1" ]; then
    return 0
  fi
  # 模块扩展必须始终保留：调用方自带 --load-extension 时，把模块扩展并入豁免列表，
  # 否则它们既不会被 --load-extension 加载，又会被豁免列表显式禁用。
  if [ -n "$exempt" ] && [ -n "$MOD_EXTS" ] && [ "$exempt" != "$MOD_EXTS" ]; then
    exempt="${exempt},${MOD_EXTS}"
  fi
  DAEMON_EXT_FLAGS=(--disable-component-extensions-with-background-pages)
  if ! has_disable_except "$@"; then
    DAEMON_EXT_FLAGS+=(--disable-extensions-except="$exempt")
  fi
}

load_extension_value() {
  local prev=""
  for arg in "$@"; do
    if [ "$prev" = "--load-extension" ]; then
      printf '%s' "$arg"
      return 0
    fi
    case "$arg" in
      --load-extension=*) printf '%s' "${arg#--load-extension=}"; return 0 ;;
    esac
    prev="$arg"
  done
  printf '%s' "$MOD_EXTS"
}

# 无头守护模式的内存档位（2026-12-13）：
#   GADOR_DAEMON_MEMORY=trim（默认）  关闭后台网络 / 组件更新 / 同步 / 崩溃上报 / 默认应用，静音
#   GADOR_DAEMON_MEMORY=aggressive     另加 --enable-low-end-device-mode 与 --in-process-gpu
#                                      （重页面可能因 V8 堆上限 256 MB 加载失败；GPU 不再独立沙箱）
#   GADOR_DAEMON_MEMORY=off            不加任何内存开关
# 桌面模式不受影响。
MEM_TRIM_FLAGS=(
  --disable-background-networking
  --disable-component-update
  --disable-sync
  --disable-breakpad
  --metrics-recording-only
  --no-pings
  --mute-audio
  --disable-default-apps
)
DAEMON_MEM_FLAGS=()
daemon_mem_flags() {
  case "${GADOR_DAEMON_MEMORY:-trim}" in
    off)
      DAEMON_MEM_FLAGS=()
      ;;
    aggressive)
      DAEMON_MEM_FLAGS=("${MEM_TRIM_FLAGS[@]}" --enable-low-end-device-mode --in-process-gpu)
      ;;
    trim)
      DAEMON_MEM_FLAGS=("${MEM_TRIM_FLAGS[@]}")
      ;;
    *)
      echo "[gador] unknown GADOR_DAEMON_MEMORY=${GADOR_DAEMON_MEMORY}, falling back to trim" >&2
      DAEMON_MEM_FLAGS=("${MEM_TRIM_FLAGS[@]}")
      ;;
  esac
}

# 守护模式显示策略（2026-12-14）：守护进程默认以「可显示」的无窗口态运行，
# 这样 AI 之后可以按需热挂载出真实窗口；检测不到显示器时回退 headless。
#   GADOR_DAEMON_DISPLAY=auto（默认） WAYLAND_DISPLAY 已设 → Wayland；
#                              否则 $XDG_RUNTIME_DIR 里恰好存在一个 wayland-* socket
#                              （socket 文件，忽略 .lock）→ 导出该 WAYLAND_DISPLAY 与
#                              XDG_RUNTIME_DIR 并用 Wayland；XDG_RUNTIME_DIR 未设置时
#                              回退扫描 /run/user/<uid>（显式设置时只认该值，不回退）；
#                              否则 DISPLAY 已设 → X11；否则回退 headless（stderr 一行告警）
#   headless                   与旧行为完全一致
#   wayland / x11              强制对应平台
# 调用方显式给出的 --ozone-platform 永远优先（本函数只在没有显式平台时被调用）。
DAEMON_DISPLAY_FLAGS=()
daemon_display_flags() {
  DAEMON_DISPLAY_FLAGS=()
  local mode="${GADOR_DAEMON_DISPLAY:-auto}"
  case "$mode" in
    auto | headless | wayland | x11) ;;
    *)
      echo "[gador] unknown GADOR_DAEMON_DISPLAY=${mode}, falling back to auto" >&2
      mode="auto"
      ;;
  esac

  local platform="$mode"
  if [ "$mode" = "auto" ]; then
    platform=""
    if [ -n "${WAYLAND_DISPLAY:-}" ]; then
      platform="wayland"
    else
      # XDG_RUNTIME_DIR 完全未设置（精简环境 / 非 systemd --user 会话）时回退到
      # /run/user/<uid>；只要调用方显式设置了 XDG_RUNTIME_DIR（哪怕是空串或测试用
      # 临时目录），就只认它，绝不回退，避免误用别的会话的 Wayland socket。
      local runtime
      if [ -z "${XDG_RUNTIME_DIR+x}" ]; then
        runtime="/run/user/$(id -u)"
      else
        runtime="${XDG_RUNTIME_DIR}"
      fi
      local count=0
      local found=""
      local entry
      if [ -n "$runtime" ] && [ -d "$runtime" ]; then
        for entry in "$runtime"/wayland-*; do
          case "$entry" in
            *.lock) continue ;;
          esac
          [ -S "$entry" ] || continue
          count=$((count + 1))
          found="${entry##*/}"
        done
      fi
      if [ "$count" -eq 1 ]; then
        export WAYLAND_DISPLAY="$found"
        export XDG_RUNTIME_DIR="$runtime"
        platform="wayland"
      elif [ -n "${DISPLAY:-}" ]; then
        platform="x11"
      fi
    fi
  fi

  case "$platform" in
    wayland)
      DAEMON_DISPLAY_FLAGS=(--ozone-platform=wayland --enable-wayland-ime --wayland-text-input-version=3)
      ;;
    x11)
      DAEMON_DISPLAY_FLAGS=(--ozone-platform=x11)
      ;;
    *)
      DAEMON_DISPLAY_FLAGS=(--ozone-platform=headless)
      if [ "$mode" = "auto" ]; then
        echo "[gador] no usable Wayland/X11 display detected, falling back to headless daemon (set GADOR_DAEMON_DISPLAY=wayland|x11|headless to override)" >&2
      fi
      ;;
  esac
}

# 守护模式隐私与功能精简策略（2026-12-14）：
#   GADOR_DAEMON_PRIVACY=on（默认） 关闭 Autofill 服务端通信/填充/地址导入与 Chromium 内置
#                                   ActorLogin/ActorFormFilling，同时补齐 --no-first-run 与
#                                   --no-default-browser-check（若调用方未传）。
#   GADOR_DAEMON_PRIVACY=off        还原为不注入隐私精简特征与首次运行/默认浏览器开关。
# 桌面模式不受影响；绝不注入 --enable-automation / --password-store / --headless / --import-passwords。
DAEMON_PRIVACY_ENABLE_FEATURES=""
DAEMON_PRIVACY_DISABLE_FEATURES=""
DAEMON_PRIVACY_EXTRA_FLAGS=()
daemon_privacy_flags() {
  DAEMON_PRIVACY_ENABLE_FEATURES=""
  DAEMON_PRIVACY_DISABLE_FEATURES=""
  DAEMON_PRIVACY_EXTRA_FLAGS=()
  local mode="${GADOR_DAEMON_PRIVACY:-on}"
  case "$mode" in
    off)
      return 0
      ;;
    on) ;;
    *)
      echo "[gador] unknown GADOR_DAEMON_PRIVACY=${mode}, falling back to on" >&2
      ;;
  esac
  DAEMON_PRIVACY_ENABLE_FEATURES="AutofillDisableFilling,AutofillDisableAddressImport"
  DAEMON_PRIVACY_DISABLE_FEATURES="AutofillServerCommunication,ActorLogin,ActorLoginConflictingPermissionCleanup,ActorLoginLocalClassificationModel,ActorLoginSyncsPasswordPermissions,ActorFormFillingServiceEnableAddress,ActorFormFillingServiceEnableCreditCard,AutofillActorMode"
  local has_no_first_run=0
  local has_no_default_check=0
  local arg
  for arg in "$@"; do
    case "$arg" in
      --no-first-run) has_no_first_run=1 ;;
      --no-default-browser-check) has_no_default_check=1 ;;
    esac
  done
  if [ "$has_no_first_run" -eq 0 ]; then
    DAEMON_PRIVACY_EXTRA_FLAGS+=(--no-first-run)
  fi
  if [ "$has_no_default_check" -eq 0 ]; then
    DAEMON_PRIVACY_EXTRA_FLAGS+=(--no-default-browser-check)
  fi
}

# Chromium 的 CommandLine 对重复 --enable-features / --disable-features 采用后覆盖前。
# 守护路径将 IPv6 策略、守护隐私精简与调用方传入的特征列表合并去重，保证每种开关最多出现一次。
join_unique_csv() {
  local seen=","
  local result=""
  local chunk item
  local -a parts=()
  for chunk in "$@"; do
    [ -n "$chunk" ] || continue
    IFS=',' read -r -a parts <<< "$chunk"
    for item in "${parts[@]}"; do
      [ -n "$item" ] || continue
      case "$seen" in
        *,"$item",*) ;;
        *)
          seen="${seen}${item},"
          if [ -n "$result" ]; then
            result="${result},${item}"
          else
            result="$item"
          fi
          ;;
      esac
    done
  done
  printf '%s' "$result"
}

MERGED_FEATURE_FLAGS=()
FILTERED_CALLER_ARGS=()
merge_daemon_feature_flags() {
  MERGED_FEATURE_FLAGS=()
  FILTERED_CALLER_ARGS=()
  local -a caller_enables=()
  local -a caller_disables=()
  local expect=""
  local passthrough=0
  local arg
  for arg in "$@"; do
    if [ "$passthrough" -eq 1 ]; then
      FILTERED_CALLER_ARGS+=("$arg")
      continue
    fi
    if [ -n "$expect" ]; then
      if [ "$expect" = "enable" ]; then
        caller_enables+=("$arg")
      else
        caller_disables+=("$arg")
      fi
      expect=""
      continue
    fi
    case "$arg" in
      --)
        passthrough=1
        FILTERED_CALLER_ARGS+=("$arg")
        ;;
      --enable-features=*)
        caller_enables+=("${arg#--enable-features=}")
        ;;
      --enable-features)
        expect="enable"
        ;;
      --disable-features=*)
        caller_disables+=("${arg#--disable-features=}")
        ;;
      --disable-features)
        expect="disable"
        ;;
      *)
        FILTERED_CALLER_ARGS+=("$arg")
        ;;
    esac
  done

  local merged_enable merged_disable
  merged_enable="$(join_unique_csv "$IPV6_ENABLE_FEATURES" "$DAEMON_PRIVACY_ENABLE_FEATURES" ${caller_enables[@]+"${caller_enables[@]}"})"
  merged_disable="$(join_unique_csv "$IPV6_DISABLE_FEATURES" "$DAEMON_PRIVACY_DISABLE_FEATURES" ${caller_disables[@]+"${caller_disables[@]}"})"
  if [ -n "$merged_enable" ]; then
    MERGED_FEATURE_FLAGS+=(--enable-features="$merged_enable")
  fi
  if [ -n "$merged_disable" ]; then
    MERGED_FEATURE_FLAGS+=(--disable-features="$merged_disable")
  fi
}

MOD_EXTS="$(node "$ROOT/modules/cli.mjs" extensions 2>/dev/null || true)"
MOD_EXT_FLAGS=()
if [ -n "$MOD_EXTS" ]; then
  MOD_EXT_FLAGS=(--load-extension="$MOD_EXTS")
fi

# IPv6 optimization (disabled by default; opt-in on demand via GADOR_IPV6_POLICY=auto|prefer_ipv4
# or browser-scope VPN profile ipv6Policy): prevents AAAA probe stalls and IPv6 leaks.
GADOR_IPV6_MODE="${GADOR_IPV6_POLICY:-}"
if [ -z "$GADOR_IPV6_MODE" ] && [ -f "$GADOR_DATA_DIR/vpn/profiles.json" ]; then
  GADOR_IPV6_MODE="$(GADOR_DATA_DIR="$GADOR_DATA_DIR" node -e '
    const fs = require("fs");
    const path = require("path");
    try {
      const doc = JSON.parse(fs.readFileSync(path.join(process.env.GADOR_DATA_DIR, "vpn", "profiles.json"), "utf8"));
      const p = (doc.profiles || []).find((x) => x && x.scope === "browser");
      if (p && ["disable", "prefer_ipv4", "auto"].includes(p.ipv6Policy)) {
        process.stdout.write(p.ipv6Policy);
      }
    } catch {}
  ' 2>/dev/null || true)"
fi
case "$GADOR_IPV6_MODE" in
  auto)
    IPV6_ENABLE_FEATURES="HappyEyeballsV3,EnableIPv6ReachabilityOverride"
    IPV6_DISABLE_FEATURES=""
    IPV6_OPT_FLAGS=(--enable-features=HappyEyeballsV3,EnableIPv6ReachabilityOverride)
    ;;
  prefer_ipv4)
    IPV6_ENABLE_FEATURES="HappyEyeballsV3"
    IPV6_DISABLE_FEATURES="EnableIPv6ReachabilityOverride"
    IPV6_OPT_FLAGS=(--enable-features=HappyEyeballsV3 --disable-features=EnableIPv6ReachabilityOverride)
    ;;
  *)
    # Default ("disable"): IPv6 off unless explicitly requested; HappyEyeballsV3 avoids dual-stack stalls.
    IPV6_ENABLE_FEATURES="HappyEyeballsV3"
    IPV6_DISABLE_FEATURES="EnableIPv6ReachabilityOverride"
    IPV6_OPT_FLAGS=(--enable-features=HappyEyeballsV3 --disable-features=EnableIPv6ReachabilityOverride)
    ;;
esac

# Configure Ozone Wayland + IME flags for desktop/interactive launches so CJK
# input methods (e.g. Fcitx5 over Wayland text-input-v3 on Niri/wlroots) work
# reliably even when XWayland DISPLAY is also set or XDG_SESSION_TYPE is unset.
DESKTOP_IME_FLAGS=()
configure_desktop_ime() {
  DESKTOP_IME_FLAGS=()
  local explicit_platform=""
  local disable_wayland_ime=0
  local has_text_input_ver=0
  local is_headless=0
  local prev=""
  for arg in "$@"; do
    if [ "$prev" = "--ozone-platform" ]; then
      explicit_platform="$arg"
    fi
    case "$arg" in
      --ozone-platform=*)
        explicit_platform="${arg#--ozone-platform=}"
        ;;
      --agent-daemon)
        is_headless=1
        ;;
      --disable-wayland-ime)
        disable_wayland_ime=1
        ;;
      --wayland-text-input-version=*)
        has_text_input_ver=1
        ;;
    esac
    prev="$arg"
  done
  if [ "$is_headless" = "1" ] || [ "$explicit_platform" = "headless" ]; then
    return 0
  fi
  if [ -n "${WAYLAND_DISPLAY:-}" ] && [ "$explicit_platform" != "x11" ]; then
    if [ -z "$explicit_platform" ]; then
      DESKTOP_IME_FLAGS+=(--ozone-platform=wayland)
    fi
    if [ "$disable_wayland_ime" = "0" ] && [ "$has_text_input_ver" = "0" ]; then
      DESKTOP_IME_FLAGS+=(--enable-wayland-ime --wayland-text-input-version=3)
    fi
  else
    # X11 / explicit XWayland fallback: ensure GTK IM module connects to Fcitx
    # when XMODIFIERS points to fcitx but GTK_IM_MODULE was left unset.
    if [ -z "${GTK_IM_MODULE:-}" ] && [[ "${XMODIFIERS:-}" == *fcitx* ]]; then
      export GTK_IM_MODULE="fcitx"
    fi
  fi
}

# Optional auto-apply of user's active browser-level VPN profile (and isolated private sidecar).
# Private VPN configs live strictly in ~/.config/gador/vpn/ and are NEVER bundled in the repo.
maybe_autostart_vpn() {
  if [ "${GADOR_VPN_NO_AUTO:-0}" = "1" ]; then
    return 0
  fi
  if [ ! -f "$GADOR_DATA_DIR/vpn/profiles.json" ]; then
    return 0
  fi
  local sock="${AGENT_KERNEL_SOCKET:-${XDG_RUNTIME_DIR:-/tmp}/gador/ctl.sock}"
  (node "$ROOT/clients/cli/gador-ctl.mjs" vpn auto-apply --socket "$sock" >/dev/null 2>&1 &)
}

maybe_autostart_bg_tray() {
  local target_data_dir="$1"
  local sock_path="$2"
  shift 2 || true
  if [ "${GADOR_BG_TRAY:-1}" = "0" ]; then
    return 0
  fi
  if [ ! -x "$ROOT/bin/gador-bg" ] || [ ! -f "$ROOT/clients/tray/gador-bg-window.py" ]; then
    return 0
  fi
  local flag prev=""
  for flag in ${DAEMON_DISPLAY_FLAGS[@]+"${DAEMON_DISPLAY_FLAGS[@]}"}; do
    if [ "$flag" = "--ozone-platform=headless" ]; then
      return 0
    fi
  done
  for flag in "$@"; do
    if [ "$flag" = "--ozone-platform=headless" ]; then
      return 0
    fi
    if [ "$prev" = "--ozone-platform" ] && [ "$flag" = "headless" ]; then
      return 0
    fi
    prev="$flag"
  done
  if [ -z "${WAYLAND_DISPLAY:-}" ] && [ -z "${DISPLAY:-}" ]; then
    return 0
  fi
  if command -v setsid >/dev/null 2>&1; then
    (setsid -f "$ROOT/bin/gador-bg" --tray --data-dir "$target_data_dir" --socket "$sock_path" </dev/null >/dev/null 2>&1 &)
  else
    (nohup "$ROOT/bin/gador-bg" --tray --data-dir "$target_data_dir" --socket "$sock_path" </dev/null >/dev/null 2>&1 &)
  fi
}

# Default to desktop windowless daemon mode unless --desktop or explicit engine flags are passed
if [ $# -eq 0 ]; then
  maybe_autostart_vpn
  daemon_ext_flags "$(load_extension_value)"
  daemon_mem_flags
  daemon_display_flags
  daemon_privacy_flags
  merge_daemon_feature_flags
  SOCK="${AGENT_KERNEL_SOCKET:-${XDG_RUNTIME_DIR:-/tmp}/gador/ctl.sock}"
  maybe_autostart_bg_tray "$GADOR_DATA_DIR" "$SOCK"
  exec "$ROOT/lib/gador-engine/gador-bin" \
    --agent-daemon \
    "${DAEMON_DISPLAY_FLAGS[@]}" \
    --user-data-dir="$GADOR_DATA_DIR" \
    --class=gador \
    "${MERGED_FEATURE_FLAGS[@]}" \
    "${MOD_EXT_FLAGS[@]}" \
    "${DAEMON_EXT_FLAGS[@]}" \
    "${DAEMON_MEM_FLAGS[@]}" \
    "${DAEMON_PRIVACY_EXTRA_FLAGS[@]}"
elif [[ "${1:-}" == "--bg" || "${1:-}" == "--monitor" ]]; then
  shift
  exec "$ROOT/bin/gador-bg" "$@"
elif [[ "${1:-}" == "--promote" ]]; then
  shift
  exec node "$ROOT/clients/cli/gador-promote.mjs" --launcher "$SELF" "$@"
elif [ "${1:-}" = "--desktop" ]; then
  shift
  SOCK="${AGENT_KERNEL_SOCKET:-${XDG_RUNTIME_DIR:-/tmp}/gador/ctl.sock}"
  UI_PORT="${GADOR_UI_PORT:-43118}"
  UI_URL="http://127.0.0.1:${UI_PORT}"
  EXT_DIR="$ROOT/clients/extension"
  TARGET_DATA_DIR="$(extract_user_data_dir "$@")"
  mkdir -p "$TARGET_DATA_DIR"

  # 0) If a headless --agent-daemon holds SingletonLock on this profile, stop it
  #    cleanly before launching desktop mode so ProcessSingleton does not forward
  #    the new-window request into an invisible headless Ozone compositor.
  supersede_headless_daemon "$TARGET_DATA_DIR" "$SOCK"

  # 1) Ensure local Gador Optical Bridge & Console server is running on loopback (for AI lightfield overlay + Settings)
  if ! node -e "fetch('${UI_URL}/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then
    AGENT_KERNEL_SOCKET="$SOCK" GADOR_UI_PORT="$UI_PORT" node "$ROOT/clients/ui/server.mjs" >/dev/null 2>&1 &
    for _ in $(seq 1 40); do
      if node -e "fetch('${UI_URL}/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then
        break
      fi
      sleep 0.1
    done
  fi

  # 2) Launch REAL NATIVE Gador Browser directly in Gador's OWN ~/.config/gador profile (NEVER touches ~/.config/chromium!)
  #    - Single-layer native C++ Views UI: native AI concentric halo + Stop-AI + Vertical Sidebar/Top Tab Bar + Incognito + R Settings
  #    - Opens cleanly onto Gador's New Tab Page (zero double-chrome, zero 127.0.0.1 in address bar)
  #    - Suppresses stale "Chromium 未正确关闭" crash-restore bubble on unclean restarts
  #    - Hosts AgentIpcServer on $SOCK in the same process for seamless AI MCP/Skill integration
  if ! pgrep -f "gador-bin.*--user-data-dir=${TARGET_DATA_DIR}" >/dev/null 2>&1; then
    GADOR_DATA_DIR="$TARGET_DATA_DIR" node -e '
      const fs = require("fs");
      const path = require("path");
      const p = path.join(process.env.GADOR_DATA_DIR, "Default", "Preferences");
      if (fs.existsSync(p)) {
        try {
          const j = JSON.parse(fs.readFileSync(p, "utf8"));
          let dirty = false;
          if (j.profile && j.profile.exit_type === "Crashed") {
            j.profile.exit_type = "Normal";
            dirty = true;
          }
          if (
            j.profile &&
            (j.profile.name === "您的 Chromium" ||
              j.profile.name === "Your Chromium" ||
              j.profile.name === "Chromium")
          ) {
            j.profile.name = "您的 Gador";
            dirty = true;
          }
          if (dirty) fs.writeFileSync(p, JSON.stringify(j), { mode: 0o600 });
        } catch {}
      }
      const lsPath = path.join(process.env.GADOR_DATA_DIR, "Local State");
      if (fs.existsSync(lsPath)) {
        try {
          const ls = JSON.parse(fs.readFileSync(lsPath, "utf8"));
          const cache = ls.profile && ls.profile.info_cache;
          let dirty = false;
          if (cache && typeof cache === "object") {
            for (const entry of Object.values(cache)) {
              if (
                entry &&
                (entry.name === "您的 Chromium" ||
                  entry.name === "Your Chromium" ||
                  entry.name === "Chromium")
              ) {
                entry.name = "您的 Gador";
                dirty = true;
              }
            }
          }
          if (dirty) fs.writeFileSync(lsPath, JSON.stringify(ls), { mode: 0o600 });
        } catch {}
      }
    ' 2>/dev/null || true
  fi
  EXT_FLAGS=()
  EXT_LIST=""
  if [ -d "$EXT_DIR" ]; then
    EXT_LIST="$EXT_DIR"
  fi
  if [ -n "$MOD_EXTS" ]; then
    if [ -n "$EXT_LIST" ]; then
      EXT_LIST="${EXT_LIST},${MOD_EXTS}"
    else
      EXT_LIST="$MOD_EXTS"
    fi
  fi
  if [ -n "$EXT_LIST" ]; then
    EXT_FLAGS=(--load-extension="$EXT_LIST")
  fi
  maybe_autostart_vpn
  DATA_DIR_FLAG=()
  if ! has_user_data_dir "$@"; then
    DATA_DIR_FLAG=(--user-data-dir="$TARGET_DATA_DIR")
  fi
  if has_load_extension "$@"; then
    EXT_FLAGS=()
  fi
  configure_desktop_ime "$@"
  exec "$ROOT/lib/gador-engine/gador-bin" \
    "${DATA_DIR_FLAG[@]}" \
    --class=gador \
    "${DESKTOP_IME_FLAGS[@]}" \
    "${IPV6_OPT_FLAGS[@]}" \
    "${EXT_FLAGS[@]}" \
    --hide-crash-restore-bubble \
    --no-first-run \
    --no-default-browser-check \
    "$@"
elif [ "${1:-}" = "--raw-desktop" ]; then
  shift
  EXTRA_EXT=()
  if ! has_load_extension "$@" && [ "${#MOD_EXT_FLAGS[@]}" -gt 0 ]; then
    EXTRA_EXT=("${MOD_EXT_FLAGS[@]}")
  fi
  configure_desktop_ime "$@"
  maybe_autostart_vpn
  if has_user_data_dir "$@"; then
    exec "$ROOT/lib/gador-engine/gador-bin" --class=gador "${DESKTOP_IME_FLAGS[@]}" "${IPV6_OPT_FLAGS[@]}" "${EXTRA_EXT[@]}" "$@"
  else
    exec "$ROOT/lib/gador-engine/gador-bin" --user-data-dir="$GADOR_DATA_DIR" --class=gador "${DESKTOP_IME_FLAGS[@]}" "${IPV6_OPT_FLAGS[@]}" "${EXTRA_EXT[@]}" "$@"
  fi
else
  EXTRA_EXT=()
  if ! has_load_extension "$@" && [ "${#MOD_EXT_FLAGS[@]}" -gt 0 ]; then
    EXTRA_EXT=("${MOD_EXT_FLAGS[@]}")
  fi
  if has_daemon_switch "$@" && ! has_explicit_ozone_platform "$@"; then
    # 守护模式且调用方没有指定平台：由显示策略决定（桌面 IME 注入不再参与，避免平台参数互相打架）
    daemon_display_flags
  else
    configure_desktop_ime "$@"
  fi
  if is_headless_daemon "$@"; then
    daemon_ext_flags "$(load_extension_value "$@")" "$@"
    daemon_mem_flags
    daemon_privacy_flags "$@"
    merge_daemon_feature_flags "$@"
    FEATURE_FLAGS=("${MERGED_FEATURE_FLAGS[@]}")
    CALLER_ARGS=("${FILTERED_CALLER_ARGS[@]}")
    TARGET_DATA_DIR="$(extract_user_data_dir "$@")"
    SOCK="${AGENT_KERNEL_SOCKET:-${XDG_RUNTIME_DIR:-/tmp}/gador/ctl.sock}"
    maybe_autostart_bg_tray "$TARGET_DATA_DIR" "$SOCK" "$@"
  else
    FEATURE_FLAGS=("${IPV6_OPT_FLAGS[@]}")
    CALLER_ARGS=("$@")
  fi
  maybe_autostart_vpn
  if has_user_data_dir "$@"; then
    exec "$ROOT/lib/gador-engine/gador-bin" --class=gador "${DESKTOP_IME_FLAGS[@]}" "${FEATURE_FLAGS[@]}" "${EXTRA_EXT[@]}" "${DAEMON_EXT_FLAGS[@]}" "${DAEMON_MEM_FLAGS[@]}" "${DAEMON_DISPLAY_FLAGS[@]}" "${DAEMON_PRIVACY_EXTRA_FLAGS[@]}" "${CALLER_ARGS[@]}"
  else
    exec "$ROOT/lib/gador-engine/gador-bin" --user-data-dir="$GADOR_DATA_DIR" --class=gador "${DESKTOP_IME_FLAGS[@]}" "${FEATURE_FLAGS[@]}" "${EXTRA_EXT[@]}" "${DAEMON_EXT_FLAGS[@]}" "${DAEMON_MEM_FLAGS[@]}" "${DAEMON_DISPLAY_FLAGS[@]}" "${DAEMON_PRIVACY_EXTRA_FLAGS[@]}" "${CALLER_ARGS[@]}"
  fi
fi
EOF
chmod +x "$DIST_DIR/bin/gador"

# 4. Create symlink-safe `gador-mcp`, `gador-ctl`, and `gador-ui` launchers
cat > "$DIST_DIR/bin/gador-mcp" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
SELF="$(readlink -f "$0")"
ROOT="$(cd "$(dirname "$SELF")/.." && pwd)"
exec node "$ROOT/clients/mcp-server/index.mjs" "$@"
EOF
chmod +x "$DIST_DIR/bin/gador-mcp"

cat > "$DIST_DIR/bin/gador-ctl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
SELF="$(readlink -f "$0")"
ROOT="$(cd "$(dirname "$SELF")/.." && pwd)"
exec node "$ROOT/clients/cli/gador-ctl.mjs" "$@"
EOF
chmod +x "$DIST_DIR/bin/gador-ctl"

cat > "$DIST_DIR/bin/gador-ui" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
SELF="$(readlink -f "$0")"
ROOT="$(cd "$(dirname "$SELF")/.." && pwd)"
exec node "$ROOT/clients/ui/server.mjs" "$@"
EOF
chmod +x "$DIST_DIR/bin/gador-ui"

cat > "$DIST_DIR/bin/gador-mod" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
SELF="$(readlink -f "$0")"
ROOT="$(cd "$(dirname "$SELF")/.." && pwd)"
exec node "$ROOT/modules/cli.mjs" "$@"
EOF
chmod +x "$DIST_DIR/bin/gador-mod"

cat > "$DIST_DIR/bin/gador-bg" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
SELF="$(readlink -f "$0")"
ROOT="$(cd "$(dirname "$SELF")/.." && pwd)"
exec python3 "$ROOT/clients/tray/gador-bg-window.py" "$@"
EOF
chmod +x "$DIST_DIR/bin/gador-bg"

echo "[OK] Packaged gador at: $DIST_DIR"
echo "  - Windowless daemon: $DIST_DIR/bin/gador            (default: --agent-daemon)"
echo "  - Desktop UI mode:   $DIST_DIR/bin/gador --desktop"
echo "  - Web Console Shell: $DIST_DIR/bin/gador-ui         (http://127.0.0.1:43118)"
echo "  - MCP Server:        $DIST_DIR/bin/gador-mcp"
echo "  - Shell CLI:         $DIST_DIR/bin/gador-ctl"
echo "  - Module Manager:    $DIST_DIR/bin/gador-mod        (custom modules & settings)"
echo "  - Background Control:$DIST_DIR/bin/gador-bg         (tray & process control)"
echo "  - Agent Plugin:      $DIST_DIR/clients/plugin/plugin.json"
echo "  - Agent Skill:       $DIST_DIR/clients/skills/gador/SKILL.md"
