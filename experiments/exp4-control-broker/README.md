# Exp-4: Control Broker + Warm-Resume State Injection Benchmark

Zero-dependency Node.js (`v26`) implementation and benchmark validating transparent, zero-disconnect switching between Gador `headless` (`--agent-daemon`) and `desktop` (`--raw-desktop`) backends with Warm-Resume state preservation, strict multi-agent isolation, and anti-privilege-escalation enforcement.

## Files

- `backend-manager.mjs`: Launches and gracefully stops isolated `headless` and `desktop` Gador backends (`wayland-1-agent` primary using `XDG_RUNTIME_DIR` / `/run/user/<uid>`, `gamescope --backend headless` fallback with child `gador` SIGTERM-first graceful flush), handles spawn errors and stream cleanup, removes lock files and crash markers, and collects real `/proc` RSS/PSS telemetry (both process-tree and single-process).
- `state-snapshot.mjs`: Captures Space-level deduplicated cookies (filtering expired cookies, supporting host-only and `__Host-`/`__Secure-` prefixes), URL/origin, `sessionStorage`, authoritative `localStorage` overwrite (including key deletion), `CSS.escape()`-safe form values (dual-side `password`/`file` exclusion and `radio` value/index matching), scroll offsets, and viewport via the Broker's unregistered control upstream (`fromHost: true`), with 50ms `rAF` timeout fallback and `Page.navigate` `errorText` checking.
- `broker.mjs`: UDS Control Broker (`0700` runtime directory + `0600` `broker.sock`) with:
  - 1:1 downstream-to-upstream isolation and `ownerAgentId` exclusive page lease restoration via `page.assign` after backend switches;
  - Stripping of downstream `fromHost` / `callerAgentId` / `callerRole` with forced `callerRole: "agent"` and monotonic `wasLatchedAgent` latch;
  - Monotonic logical ID counters, targeted protocol-only field rewriting (never mutating `cdpParams` or `cdp.send` payloads), and `ERR_NOT_FOUND` rejection for unknown/closed IDs;
  - `READY -> SWITCHING -> READY/DEGRADED/FAILED` state machine with `attachGeneration` race protection, bounded FIFO buffering (`maxBufferSize=256`, `ERR_OVERLOADED`), in-flight `pending` cleanup, per-session/per-page fault isolation, concurrent `Promise.allSettled` capture/restore, and rollback on target backend launch failure.
- `run-e2e.mjs`: 3-page × 3-round (`headless <-> desktop`, 6 switches total) benchmark and verification suite covering Gates **G1–G6** in a fully isolated `/tmp/gador-exp4-<pid>-<ts>/` directory with re-entrant-safe `cleanupPromise`.

## How to Run

```bash
node experiments/exp4-control-broker/run-e2e.mjs
# Override gador binary if running from a worktree without dist/:
# GADOR_BIN=/path/to/gador node experiments/exp4-control-broker/run-e2e.mjs
```

## Benchmark Workload (Exp-2 Parity)

Local `127.0.0.1:0` server with 3 routes (plus `/api/login` called **once** during initialization; `GET /auth` never emits `Set-Cookie`):

1. **`/auth`**: `HttpOnly` session cookie (`exp_httponly_sess=tok_987`) + persistent cookie (`exp_persist=v1`), `localStorage.auth_ls` updated each round (`ls_r1` → `ls_r2` → `ls_r3`) to verify authoritative overwrite without rollback, and `sessionStorage.auth_ss="ss_ok"`.
2. **`/live`**: `EventSource("/sse")` pushing incrementing `seq` every 250ms; honestly verifies reload boundary (`window.__bootId` changes, `window.__memCounter` resets from `42` to `0`, SSE automatically reconnects and resumes incrementing).
3. **`/form`**: `2400px` tall page with Chinese text draft (`#draft`), `scrollY=650`, and `<input id="secret-pw" type="password">` filled before each switch to verify passwords are never captured or restored (`""` after every switch).

## Measured Results (3 Pages × 3 Rounds = 6 Switches)

- **Display Backend (Desktop)**: `wayland-1-agent` (hidden niri agent Wayland compositor)
- **Baseline**: Broker alone `65.38 MiB` RSS / `22.77 MiB` PSS (`22` FDs); Headless backend `845.71 MiB` RSS / `307.77 MiB` PSS

| Round | H→D (ms) | D→H (ms) | Desktop PSS / RSS (MiB) | Headless PSS / RSS (MiB) | Broker PSS / RSS (MiB) | Broker FDs |
| :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| R1 | 6899 | 3836 | 787.24 / 2944.70 | 564.36 / 2406.20 | 28.67 / 72.29 | 38 → 38 |
| R2 | 6811 | 3227 | 762.15 / 2641.69 | 562.82 / 2399.35 | 30.95 / 74.58 | 38 → 38 |
| R3 | 6407 | 4304 | 759.79 / 2643.01 | 563.40 / 2399.18 | 28.90 / 72.71 | 38 → 38 |

### Gate Verification

- **G1 (Zero-Disconnect 6 Switches & Stable Logical IDs)**: **PASS** (`disconnectCountA=0`, `disconnectCountB=0`, `logicalPageIds=["pg_1","pg_2","pg_3"]`)
- **G2 (Strict FIFO Buffering & Concurrent Switch Rejection)**: **PASS** (`[1,2,3]` strict FIFO across all 3 rounds; concurrent `broker.switchMode` rejected with `ERR_INTERNAL`)
- **G3 (3-Page State Fidelity & Honest Boundaries)**: **PASS** (`/api/login` called once; cookies/localStorage/sessionStorage/draft/scrollY preserved; `__memCounter` resets to `0`; SSE reconnects; password input stays `""`; `sessionStorageMode: "post_load_eval"`)
- **G4 (Multi-Agent Exclusive Lease Isolation & Anti-Privilege-Escalation)**: **PASS** (`agentB` sees `0` exclusive pages and gets `ERR_PAGE_LOCKED_BY_OTHER_AGENT`; `untrusted` forged `fromHost: true` sees `0` pages and gets `ERR_HOST_ONLY_METHOD`)
- **G5 (3-Round Memory & FD Stability)**: **PASS** (Broker baseline `65.38 MiB`, peak `74.58 MiB < 80 MiB`; FD trend `[22, 38, 38, 38, 38, 38, 38]`)
- **G6 (Strict Isolation & Clean Teardown)**: **PASS** (`0` leftover processes, `/tmp/gador-exp4-*` removed, `~/.config/gador` untouched)
