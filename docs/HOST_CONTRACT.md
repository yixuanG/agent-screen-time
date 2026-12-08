# Verified `t3code-extensions` Host Contract (`apiVersion: 7`)

Reference notes verified directly against `ZiHao256/t3code-extensions` (`main`, T3 Code `0.1.14`).

## Execution & Concatenation
- `entries.web` files are concatenated with `"\n;\n"` and wrapped as:
  `function (host) { "use strict"; <code...> }`
- No ES `import`/`export` syntax in `entries.web`.
- Top-level `return () => { ... }` registers a synchronous disposer invoked on disable/reload/uninstall.
- **Important**: `deactivate(rec)` sets `rec.life.alive = false` *before* calling disposers. Any `host.storage.set()` called inside a disposer rejects (`"The extension is disabled"`). Always flush active spans on UI/DOM transitions (`blur`, `visibilitychange`, `pagehide`, `beforeunload`, `threadKey` change, `chat.overlay` unmount) while `life.alive === true`, and catch/ignore rejected promises during teardown.

## `chat.overlay` Props
`threadKey`, `environmentId`, `projectId`, `embedded` (`true` for side chat), `awaiting` (`"approval" | "input" | null`), `working`, `error`, `runStatus`, `providerInstanceId`, `driver`, `providers` (`Array<{ instanceId, driver, displayName, enabled, status, models }>`), `model`, `subagents`, `context` (`{ usedTokens, totalProcessedTokens, maxTokens, usedPercentage, autoCompactThreshold, inputTokens, cachedInputTokens, lastCachedInputTokens, outputTokens, compactsAutomatically, updatedAt } | null` — note `hC()` sets `compactsAutomatically: true` and `totalProcessedTokens: null` on the live `tokenUsage` branch, whereas `mC()` post-compaction snapshots populate `totalProcessedTokens` with `beforeTokenCount` and null out breakdown fields), `compacting`.

## `host.storage`
- `get(key, fallback)` — synchronous read from host in-memory cache.
- `set(key, value)` — synchronous cache update + subscriber notification, async IndexedDB write (`value === undefined` deletes key); returns `Promise<void>`.
- `subscribe(key, fn)` — returns unsubscribe function (auto-cleaned on deactivate).
- `use(key, fallback)` — React hook backed by `useSyncExternalStore`.

## `host.agent` (`permissions: ["agent"]`, `apiVersion: 7`)
- `providers()` -> `Array<{ instanceId, driver, name, enabled, status, models }>` (configured provider instances from the active environment)
- `useThreads({ allEnvironments: true })` -> `Array<{ environmentId, threadId, projectId, title, instanceId, model, runtimeMode, interactionMode, running, lastError, lastRunCompletedAt, archived, needs, branch, runStatus, lastRunStatus, runStartedAt, limitResetAt, updatedAt, lastVisitedAt, pinned, settled, snoozedUntil, child }>`
- `useProjects({ allEnvironments: true })` -> `Array<{ environmentId, projectId, title, scratch }>`
- `open({ environmentId, threadId })` -> sets `location.hash = "#/" + encodeURIComponent(environmentId) + "/" + encodeURIComponent(threadId)`.

## `host.settings` Native `ui` Props
- `ui.Section`: `{ title }`
- `ui.Row`: `{ title, description?, control }`
- `ui.Switch`: `{ checked, disabled?, onCheckedChange, "aria-label" }`
- `ui.Button`: `{ size: "xs" | "sm", variant?: "outline" | "ghost" | "destructive", disabled?, onClick }`
- `ui.Badge`: `{ variant?: "outline" }`
- `ui.Select`: `{ value, onValueChange }` with `ui.SelectTrigger` (`{ size: "sm", className, "aria-label" }`), `ui.SelectValue`, `ui.SelectPopup` (`{ align: "end", alignItemWithTrigger: false }`), `ui.SelectItem` (`{ key, value }`).
- `ui.toast.add({ type: "success" | "error" | "info" | "warning", title })`
- `host.confirm(message, { variant?: "destructive" })` -> `Promise<boolean>` (first line ending with `?` / `？` is title, remaining lines are description).
- `host.openSettings()` -> navigates to `#/settings/extensions` and opens this extension's settings panel.
- `host.useLang()` -> `"zh" | "en"`; `host.t(zh, en)` -> localized string.

## T3 Theme CSS Variables
`--foreground`, `--muted-foreground`, `--background`, `--card`, `--muted`, `--border`, `--input`, `--ring`, plus `html.dark` selector for dark-mode overrides.
