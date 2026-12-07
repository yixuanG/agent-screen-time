# Agent Screen Time (`agent-screen-time`) — Finalized Architecture & Design Spec

*(Incorporates all 24 revisions from Opus 5.5 design audit against `ZiHao256/t3code-extensions` commit `235e18d`.)*

## 1. Goals & Invariants

- **Target host**: [`ZiHao256/t3code-extensions`](https://github.com/ZiHao256/t3code-extensions) (`apiVersion: 7` as host `>= 0.8.0` floor for `allEnvironments` support in `host.agent.useThreads`/`useProjects`; `permissions: ["ui", "agent"]`).
- **Core requirement**: Record accurate foreground screen time spent by the user in each T3 Code agent conversation window/thread, with thread / project / model breakdowns and JSON/CSV export. Token metering is intentionally excluded (not required, avoids write amplification).
- **Hard invariants**:
  1. **Zero timers**: No `setInterval`, `setTimeout`, `setImmediate`, `requestAnimationFrame`, or `requestIdleCallback` anywhere in production `entries.web` scripts.
  2. **Zero OS permissions / zero extra processes**: Runs purely inside T3 Code's renderer; no Accessibility/Screen Recording prompt, no sidecar daemon.
  3. **Zero friction ("用户无感")**: Default `showCornerPill: false` renders `null` in `chat.overlay` (0 DOM nodes in chat). Dashboard & settings live in `Settings → Extensions → Agent Screen Time`.
  4. **Minimal write amplification**:
     - Never touches `statev2.sqlite`.
     - Per-day IndexedDB buckets (`day:YYYY-MM-DD`).
     - **Exactly 1 write per normal commit** (`commits` counter lives inside each `day:*` bucket; `index` is written ONLY when the `days` array changes!).
     - Zero writes while idle, unfocused, or while an agent streams in foreground/background.
     - Zero `useThreads` subscriptions in `chat.overlay`.
  5. **Zero build step & zero runtime dependencies**: Root `plugin.json` + plain JS files concatenated with `"\n;\n"` inside `function (host) { "use strict"; ... }`, directly tested under Node >= 22 (`node tests/test.cjs`).
  6. **Immutable storage reads**: `host.storage` caches object references directly; never mutate objects returned by `storage.get()` or passed to `storage.set()`.

---

## 2. Host Contract Notes

- **Scoped disable**: `t3code-extensions` filters `chat.overlay` via `enabledAt` per project/environment. Disabling this extension for a project/environment cleanly unmounts the overlay for those threads and closes any open span.
- **Deactivation ordering**: `deactivate()` sets `life.alive = false` *before* calling disposers, and React unmounts `chat.overlay` asynchronously afterwards. Therefore `web.js` disposer MUST call `engine.dispose()`, which drops any open span without attempting `storage.set()` and turns all subsequent engine methods (including late React unmount `clearTarget`) into safe no-ops.
- **Route fallback**: `host.agent.open` sets `location.hash = "#/" + encodeURIComponent(env) + "/" + encodeURIComponent(threadId)`. `web.js` also listens to `hashchange` so navigating away from a thread route (e.g. `#/settings/...`) marks target ineligible even if the chat view ever stayed mounted.

---

## 3. Module Contracts

Each module uses an IIFE namespace (`ScreenTimeLogic`, `ScreenTimeStorage`, `ScreenTimeUI`) so concatenation inside `function (host)` has zero top-level collisions while Node tests can `require()` each module directly.

### 3.1 `logic.js` (`ScreenTimeLogic`)

1. **`parseThreadIdentity({ threadKey, environmentId, projectId, routeHash })`**:
   - Extracts `threadId` in strict order (NO blind split on first `:`):
     1. Parse `routeHash` matching `#/<encEnv>/<encThread>` (ignoring query/trailing segments, safely `decodeURIComponent`); if decoded `env === environmentId` (or if `environmentId` was absent and decoded `env` is non-empty), use decoded `threadId` (and `env`).
     2. Else if `environmentId` is non-empty and `threadKey` starts with `environmentId + ":"`, `threadId = threadKey.slice(environmentId.length + 1)`.
     3. Else `threadId = null`.
   - Canonical storage key (`key`):
     - If both `environmentId` and `threadId` are non-empty: `${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`
     - Else if `threadKey` is non-empty: `raw:${threadKey}`
     - Else return `null`.
   - `openable = !!(environmentId && threadId)`.
   - Returns `{ key, threadKey, environmentId, threadId, projectId, openable }`.

2. **`createTrackerEngine(options)`** — Pure zero-timer event-driven state machine:
   - Constants: `DEFAULT_MIN_SPAN_MS = 500`, `DEFAULT_SLEEP_DRIFT_MS = 5000`, `DEFAULT_ACTIVITY_THROTTLE_MS = 10000`, `DEFAULT_CHECKPOINT_MS = 300000` (5 min timer-free checkpoint on events), `VALID_IDLE_CAP_MINUTES = [15, 30, 60, 120]`, `DEFAULT_IDLE_CAP_MINUTES = 30`.
   - **Single eligibility rule**:
     `eligible = enabled && focused && visible && target != null && !suspended && !disposed`
     - Initial `focused` / `visible` MUST be explicitly passed from `document.hasFocus()` and `document.visibilityState === "visible"` (engine defaults `focused: false, visible: false` if omitted — fixes T4!).
   - **Open span shape**:
     `{ key, identity, model, offsetMs, startMono, lastSeenMono, lastActivityMono, continuation }`
     where `offsetMs = wall - mono` captured at open. Wall start is always `startMono + offsetMs`.
   - **Unified `observe(nowWall, nowMono)`** (runs at the start of EVERY public method before applying the mutation, except `dispose()`):
     - If no `openSpan` or `disposed`, return.
     - Guard non-finite timestamps; treat `nowMono < openSpan.lastSeenMono` as discontinuity.
     - **Discontinuity / sleep check (T2, T7)**:
       If `nowMono < openSpan.lastSeenMono` OR `Math.abs((nowWall - nowMono) - openSpan.offsetMs) > sleepDriftMs`:
       - Close current span at `endMono = openSpan.lastSeenMono` (with idle cap applied: `endMono = Math.min(endMono, openSpan.lastActivityMono + capMs)`), `dur = Math.max(0, endMono - openSpan.startMono)`, placed at `startWall = openSpan.startMono + openSpan.offsetMs`, reason `"clock_jump"`.
       - Reopen immediately at `(nowWall, nowMono)` with fresh `offsetMs = nowWall - nowMono`, `lastActivityMono = nowMono`, `continuation: true`.
       - Return.
     - Otherwise update `openSpan.lastSeenMono = nowMono`.
     - **Timer-free 5-min checkpoint (R4)**:
       If `nowMono - openSpan.startMono >= checkpointMs`:
       - Compute capped close: if `capMs > 0 && (nowMono - openSpan.lastActivityMono) > capMs`, do NOT let checkpoint lose the idle-cap semantics — close at `Math.min(nowMono, openSpan.lastActivityMono + capMs)` with `"idle_capped"` and reopen with `continuation: false` & `lastActivityMono = nowMono` (or if still within cap, close at `nowMono` with `"checkpoint"` and reopen at `nowMono` with `continuation: true`, **preserving `openSpan.lastActivityMono`**!).
   - **`noteActivity(nowWall, nowMono)` (T1 fix)**:
     - Calls `observe(nowWall, nowMono)`.
     - If `!openSpan`, return.
     - **BEFORE** updating `lastActivityMono`: if `capMs > 0 && (nowMono - openSpan.lastActivityMono) > capMs`:
       - Close at `openSpan.lastActivityMono + capMs` with reason `"idle_capped"`.
       - Reopen at `(nowWall, nowMono)` as a **new visit** (`continuation: false`, `lastActivityMono: nowMono`).
       - Return.
     - Otherwise update `openSpan.lastActivityMono = nowMono` only when `nowMono - openSpan.lastActivityMono >= activityThrottleMs`.
   - **Design decision on R11 (Agent streaming progress vs human activity)**:
     - We intentionally do **NOT** treat background/autonomous agent streaming progress as human activity. In T3 Code, users frequently run long autonomous tasks (`/goal`) and step away without locking their screen; keeping `lastActivityMono` driven strictly by human input (`pointerdown`, `keydown`, `wheel`, `touchstart`, `focus`, target switch) prevents unattended multi-hour runs from inflating human screen time AND keeps tracker CPU work strictly **0** while an agent streams. Users who read hands-off longer than 30 min can select `60` or `120` min cap.
   - **Owner tokens (R7)**:
     - `setTarget(ownerId, identity, model, nowWall, nowMono)`
     - `clearTarget(ownerId, nowWall, nowMono)` — only clears if `activeOwnerId === ownerId`.
     - `setModel(ownerId, model, nowWall, nowMono)` — if `activeOwnerId === ownerId` and `model` changed while `openSpan` is active, flush current span (`"model_change"`) and reopen with new `model`, `continuation: true`, preserving `lastActivityMono`!
   - **Other methods**:
     - `setFocused(focused, nowWall, nowMono)` (focus also clears `suspended`)
     - `setVisible(visible, nowWall, nowMono)`
     - `setEnabled(enabled, nowWall, nowMono)`
     - `setSuspended(suspended, nowWall, nowMono)` (`pagehide`/`beforeunload` set `true` and flush; `pageshow`/`focus`/activity clear `false`)
     - `setRouteActive(routeActive, nowWall, nowMono)` (for `hashchange` guard; leaving thread route closes open span)
     - `flush(reason, nowWall, nowMono)` (commits current span and reopens as `continuation: true` preserving `lastActivityMono` if eligible)
     - `dispose()` (sets `disposed = true`, drops `openSpan` without committing; all subsequent calls are no-ops)
     - `getState()` / `getLiveElapsedMs(nowMono)` (read-only snapshot for CornerPill & diagnostics).
   - **Safety**: `onCommit` is always wrapped in `try / catch` so engine never throws out of DOM event handlers.
   - **Visits (T5 / R9)**: Committed payload includes `isNewVisit: !openSpan.continuation`. `visits += 1` ONLY for `isNewVisit === true` spans that pass `minSpanMs`, credited ONLY to the **first** day slice (start day). Continuation spans (checkpoint / clock_jump / model_change) and later-day slices add `ms` only.

3. **DST-safe local calendar & hourly splitting (`splitSpanByLocalDay`, `dayRangeKeys`)**:
   - Compute local day key `YYYY-MM-DD` via `new Date(ms)` local getters.
   - Next local midnight: `new Date(y, m, d + 1, 0, 0, 0, 0).getTime()`.
   - Next local hour step (handles 23h/25h DST AND 30-min DST offsets like `Australia/Lord_Howe`):
     - Floor current `t` to start of its local clock hour, step to `min(nextLocalMidnight, floorLocalHour(t) + 3_600_000)` with a forward-only guard (`stepEnd > t`) and iteration cap.
     - Invariants: `sum(slice.durationMs) === durationMs` and per day `sum(hourlyMs) === totalMs`.
   - `dayRangeKeys(range, todayKey, indexedDays)`: uses calendar date arithmetic `new Date(y, m, d - i)` — never subtracting `86_400_000`.

4. **DayBucket shape & Aggregation (`applySliceToDayBucket`, `aggregateBuckets`)**:
   - `DayBucket`:
     ```js
     {
       day: "YYYY-MM-DD",
       totalMs: number,
       commits: number,
       threads: {
         [key]: { ms: number, visits: number, firstAt: number, lastAt: number }
       },
       models: {
         [modelName]: number
       },
       hourlyMs: number[24]
     }
     ```
   - `formatDuration(ms, lang)`: rounds **down** (`Math.floor`):
     - `< 60s` -> `"45s"` / `"45秒"` (0 -> `"0s"` / `"0秒"`)
     - `< 1h` -> `"12m"` / `"12分钟"`
     - `>= 1h` -> `"1h 24m"` / `"1小时24分"` (when minutes == 0: `"2h"` / `"2小时"`)
   - Daily average divides by calendar days in the selected range, bounded from the first tracked day (never inflating average across empty pre-install days).

5. **Export (`buildJsonExport`, `buildCsvExport`)**:
   - JSON: `{ schema: 1, exportedAt, timeZone, prefs, days, buckets, meta }`.
   - CSV: UTF-8 BOM (`\uFEFF`), CRLF (`\r\n`), RFC 4180 double-quote escaping on all string cells, leading `'` prefix on string cells starting with `=`, `+`, `-`, `@`, `\t`, or `\r`.
   - Columns: `day,environmentId,threadId,projectId,projectTitle,threadTitle,model,ms,minutes,visits,firstAt,lastAt` (`firstAt`/`lastAt` in ISO-8601).

### 3.2 `storage.js` (`ScreenTimeStorage`)
- Keys: `prefs`, `index` (`{ version: 1, days: string[] }`), `day:YYYY-MM-DD`, `meta` (max 500 entries, insertion-order LRU eviction on insert only).
- **1 write per commit**: `commitSpan` updates affected `day:*` bucket(s) (incrementing `bucket.commits`), writes `index` ONLY if a new day key was added, and runs `pruneRetention` ONLY on activation or when a new day is first added to `index`.
- **Activation self-heal (`reconcileIndexOnStartup`)**: scans synchronous in-memory `storage.get("day:...")` from `today - Math.max(retentionDays || 400, 400)` to `today + 1` and folds any orphan day keys into `index`, then prunes expired days if `retentionDays > 0`.
- **Slim `meta`**: `{ environmentId, threadId, projectId, title?, projectTitle?, model?, driver? }` (NO tokens, NO `updatedAt` churn!).
  - `upsertThreadMeta` (called by overlay): only writes when `environmentId`, `threadId`, `projectId`, `model`, or `driver` actually changed!
  - `batchSyncMetaTitles` (called by Settings dashboard): merges live `useThreads`/`useProjects` titles & projectTitles into `meta` in **at most ONE batched write** (0 writes if unchanged!).
- **Read-only & repair**: never mutates stored objects; validates & repairs bucket/index/prefs/meta shapes safely; never throws; every `storage.set(...)` attaches `.catch(() => {})` where caller doesn't await.
- **Retention reduction safety**: helper `countExpiredDays(storage, todayKey, newRetentionDays)` so Settings UI prompts `host.confirm(..., { variant: "destructive" })` before shrinking retention if existing days would be deleted.

### 3.3 `ui.js` (`ScreenTimeUI`) & `web.js`
- **Controller change notification**: `web.js` maintains `{ version, subscribe(fn), notify() }` bumped on commit / clear / prune / prefs change. Settings dashboard subscribes via `React.useSyncExternalStore` (no variable-length `host.storage.use("day:*")` hook loops!).
- **Overlay (`web.js`)**:
  - Returns `null` immediately when `props.embedded === true`.
  - Uses stable per-mount `ownerId` token (`React.useState(() => Symbol("overlay"))`).
  - Effect 1 (`[threadKey, environmentId, projectId]`): calls `engine.setTarget(ownerId, identity, model, ...)` and `Storage.upsertThreadMeta(...)` (only writes if changed). Cleanup calls `engine.clearTarget(ownerId, ...)`.
  - Effect 2 (`[model, driver]`): calls `engine.setModel(ownerId, model, ...)` and updates meta if changed.
  - NEVER calls `host.agent.useThreads`.
  - When `prefs.showCornerPill` is `true`, renders `CornerPill` displaying saved today ms + live open-span elapsed computed at render (0 timers!); click calls `host.openSettings()`.
- **Listeners (`web.js`)**:
  - `window`: `focus`, `blur`, `pagehide`, `pageshow`, `beforeunload`, `hashchange`.
  - `document`: `visibilitychange`, plus `{ capture: true, passive: true }` listeners for `pointerdown`, `keydown`, `wheel`, `touchstart` (NO `pointermove`).
  - Disposer removes every listener, revokes any cached export Blob URL, unsubscribes storage, and calls `engine.dispose()`.
- **Settings Dashboard (`ui.js`)**:
  - Uses verified compound `ui.Select` (`Select`, `SelectTrigger`, `SelectValue`, `SelectPopup`, `SelectItem`), `ui.Switch` (`checked`, `onCheckedChange`), `ui.Section`, `ui.Row`, `ui.Button`, `ui.Badge`, `host.confirm`.
  - Range switcher (`Today / 7d / 30d / All`), KPI cards, 24h/daily CSS bar chart, Group switcher (`Threads / Projects / Models`), clickable openable rows wrapped in `try/catch` around `host.agent.open(...)`, non-openable rows labeled `"草稿 / 不可打开"` / `"Draft / unavailable"`.
  - Export download via Blob + `<a download>` (revoking previous Blob URL on next export or dispose), with fallback to `navigator.clipboard.writeText`, then read-only `<textarea>`.

---

## 4. Known Limits (Documented by Design)
1. Assumes a single renderer window per local T3 profile (multiple concurrent windows sharing one IndexedDB cache could overwrite the same day bucket).
2. Traveling across time zones does not retroactively re-key historical `day:YYYY-MM-DD` buckets.
3. Interacting inside the embedded side chat while the main chat window is focused continues attributing foreground time to the main thread.
