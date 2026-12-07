# Agent Screen Time (`t3x-screen-time`) — Verification & Test Plan

All tests run with Node >= 22 and zero external npm packages via `npm test` (`node tests/test.cjs`).

## 1. Host & Packaging Compliance
- `plugin.json` passes every `t3xCheckManifest` check (`id`, `apiVersion: 7`, `name`, `version`, `locales`, `permissions: ["ui", "agent"]`, `entries.web`, `entries.styles`, no duplicate or invalid paths).
- Concatenated `entries.web` (`logic.js`, `storage.js`, `ui.js`, `web.js`) compiles cleanly inside `new Function("host", '"use strict";\n' + bundle)`.
- Static zero-timer gate: zero occurrences of `setInterval(` or `setTimeout(` in all declared production `entries.web` scripts.

## 2. State Machine & Time Math (`logic.js`)
- `parseThreadIdentity`:
  - Standard `${environmentId}:${threadId}`
  - Colon-containing `threadId` (e.g., `env-1:thread:delegated-task:abc:123`)
  - Missing `environmentId` fallback
  - Empty / non-string `threadKey` -> `null`
- Core foreground lifecycle:
  - Opens only when `target && focused && visible && enabled`.
  - Closes & commits on `threadKey` change, `target -> null` (Settings unmount), `blur`, `visibilitychange -> hidden`, `enabled -> false`, `pagehide`/`beforeunload`.
  - Side chat (`embedded: true`) ignored; mounting/unmounting side chat never interrupts main thread span.
  - Sub-`minSpanMs` (`< 500ms`) glitches discarded with 0 commits.
- Sleep, clock jump, and idle-cap edge cases:
  - System sleep (`wallDelta - monoDelta > 5000ms`): attributes `monoDelta` awake duration anchored at `startedWallMs`, tags `sleep_adjusted`.
  - Backward wall-clock jump (`monoDelta - wallDelta > 5000ms`): attributes `monoDelta`, tags `clock_adjusted`.
  - Mid-span sleep detected inside `noteActivity`: cleanly closes/splits awake segment before resuming fresh anchor.
  - Close-time idle cap (0 timers): when `endMono - lastActivityMono > capMs`, clamps span to `(lastActivityMono - startedMono) + capMs`, tags `idle_capped`; `capMs === 0` disables capping.
  - Passive activity throttling: repeated `noteActivity` within throttle window does not churn state; focus/target-open initializes `lastActivityMonoMs`.
- Calendar & hourly splitting:
  - Single-hour span, multi-hour span, midnight crossing (`23:50 -> 00:15`), multi-day span.
  - DST transitions (spring-forward / fall-back) produce exact sum of slices equal to `durationMs` and valid hour indices `0..23`.
- Formatting & export:
  - `formatDuration` across `0ms`, `<60s`, minutes, hours+minutes in both `zh` and `en`.
  - CSV escaping (quotes, commas, newlines, formula-injection leading `=`, `+`, `-`, `@`, `\t`, `\r`).

## 3. Partitioned Storage (`storage.js`)
- `commitSpan` writes ONLY affected `day:YYYY-MM-DD` bucket(s) and `index`, incrementing `totalFlushes`.
- Zero writes when span discarded or no target active.
- `upsertThreadMeta` is a strict no-op (0 `storage.set` calls) when fields are unchanged; enforces `MAX_META_ENTRIES` LRU eviction.
- `pruneRetention` removes expired `day:*` keys (`storage.set(key, undefined)`) and keeps `index.days` sorted and deduplicated.
- `clearAllData` wipes `day:*`, `index`, `meta` while preserving `prefs`.
- Corrupted/unexpected stored shapes degrade gracefully without throwing.

## 4. End-to-End Mock Host & Low-Power Invariants (`web.js` + `ui.js`)
- Execute the real concatenated bundle in a mock `host` + mock `window`/`document`/`performance` environment.
- Spy on `globalThis.setInterval` and `globalThis.setTimeout`: assert **0** timers scheduled across full lifecycle (mount, focus, activity, thread switches, background streaming, blur, unmount, Settings render, dispose).
- Assert **0** `host.storage.set` calls during static foreground and background streaming re-renders with identical metadata.
- Assert exact storage commits on thread switch / blur / unmount / `pagehide`.
- Assert disposer removes every registered `window`/`document` listener and tolerates post-`deactivate` rejected `host.storage.set` without unhandled promise rejections.
