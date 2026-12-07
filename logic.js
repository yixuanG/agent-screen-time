// Pure domain logic and zero-timer event-driven state machine for Agent Screen Time.
// Concatenated inside function (host) { "use strict"; ... } by T3 Code Extensions,
// and directly require()-able in Node >= 22 tests.

const ScreenTimeLogic = (() => {
  const DEFAULT_MIN_SPAN_MS = 500;
  const DEFAULT_SLEEP_DRIFT_MS = 5000;
  const DEFAULT_ACTIVITY_THROTTLE_MS = 10000;
  const DEFAULT_CHECKPOINT_MS = 300000; // 5 min timer-free checkpoint on events
  const VALID_IDLE_CAP_MINUTES = Object.freeze([15, 30, 60, 120]);
  const DEFAULT_IDLE_CAP_MINUTES = 30;
  const VALID_RETENTION_DAYS = Object.freeze([30, 90, 365, 0]);
  const DEFAULT_RETENTION_DAYS = 90;

  /**
   * Parse route hash "#/<encEnv>/<encThread>" -> { environmentId, threadId } | null.
   */
  function parseThreadRouteHash(routeHash) {
    // TODO(implement)
    void routeHash;
    return null;
  }

  /**
   * Parse canonical thread identity safely (no blind split on first ':').
   * Priority for threadId:
   *   1) routeHash "#/<env>/<thread>" when decoded env matches environmentId (or environmentId missing)
   *   2) strip `${environmentId}:` prefix from threadKey
   *   3) null
   * Canonical key: `${encodeURIComponent(env)}/${encodeURIComponent(threadId)}` when both known, else `raw:${threadKey}`.
   */
  function parseThreadIdentity(input) {
    // TODO(implement)
    if (!input || typeof input.threadKey !== "string" || !input.threadKey.trim()) return null;
    const threadKey = input.threadKey.trim();
    const environmentId = typeof input.environmentId === "string" && input.environmentId ? input.environmentId : null;
    const projectId = typeof input.projectId === "string" && input.projectId ? input.projectId : null;
    return {
      key: `raw:${threadKey}`,
      threadKey,
      environmentId,
      threadId: null,
      projectId,
      openable: false,
    };
  }

  /**
   * Format a wall-clock ms timestamp as local YYYY-MM-DD.
   */
  function localDayKey(wallMs) {
    const d = new Date(wallMs);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  /**
   * Shift a YYYY-MM-DD key by deltaDays using local calendar arithmetic (never +-86400000).
   */
  function shiftLocalDayKey(dayKey, deltaDays) {
    // TODO(implement)
    void deltaDays;
    return dayKey;
  }

  /**
   * Split [startedWallMs, startedWallMs + durationMs] into DST-safe per-local-day slices
   * with per-hour (0..23) millisecond breakdowns.
   * Invariants:
   *   sum(slice.durationMs) === durationMs
   *   for each slice: sum(hourlyDeltas ms) === slice.durationMs
   */
  function splitSpanByLocalDay(startedWallMs, durationMs) {
    // TODO(implement)
    void startedWallMs;
    void durationMs;
    return [];
  }

  /**
   * Immutably apply one day slice to a DayBucket (never mutates input bucket).
   * @param {object|null} bucket
   * @param {string} key canonical thread storage key
   * @param {{ day: string, durationMs: number, firstAt: number, lastAt: number, hourlyDeltas: Array<[number, number]> }} slice
   * @param {{ isVisit?: boolean, model?: string|null, incrementCommits?: boolean }} [opts]
   */
  function applySliceToDayBucket(bucket, key, slice, opts) {
    // TODO(implement)
    void bucket;
    void key;
    void opts;
    return { day: slice.day, totalMs: 0, commits: 0, threads: {}, models: {}, hourlyMs: new Array(24).fill(0) };
  }

  /**
   * Create the zero-timer, event-driven screen time state machine.
   * Initial focused/visible default to false unless explicitly passed from DOM.
   */
  function createTrackerEngine(options) {
    // TODO(implement)
    const state = {
      ownerId: null,
      target: null,
      model: null,
      focused: options?.initialFocused === true,
      visible: options?.initialVisible === true,
      enabled: options?.initialEnabled !== false,
      routeActive: options?.initialRouteActive !== false,
      suspended: false,
      disposed: false,
      openSpan: null,
    };
    return {
      setTarget() {},
      clearTarget() {},
      setModel() {},
      setFocused() {},
      setVisible() {},
      setEnabled() {},
      setSuspended() {},
      setRouteActive() {},
      noteActivity() {},
      flush() {},
      dispose() {
        state.disposed = true;
        state.openSpan = null;
      },
      getLiveElapsedMs: () => 0,
      getState: () => ({ ...state }),
    };
  }

  /**
   * Resolve sorted day keys included in range ("today" | "7d" | "30d" | "all") using calendar arithmetic.
   */
  function dayRangeKeys(range, todayKey, indexedDays) {
    // TODO(implement)
    void range;
    void todayKey;
    return Array.isArray(indexedDays) ? [...indexedDays] : [];
  }

  /**
   * Aggregate DayBuckets + meta + live threads/projects into dashboard view models.
   */
  function aggregateBuckets(buckets, metaMap, liveThreads, liveProjects, opts) {
    // TODO(implement)
    void buckets;
    void metaMap;
    void liveThreads;
    void liveProjects;
    void opts;
    return {
      totalMs: 0,
      avgDailyMs: 0,
      activeDays: 0,
      calendarDaysInRange: 0,
      threadCount: 0,
      totalCommits: 0,
      dailySeries: [],
      hourlySeries: new Array(24).fill(0),
      byThread: [],
      byProject: [],
      byModel: [],
    };
  }

  /**
   * Format milliseconds rounding DOWN:
   *   <60s -> "45s" / "45秒"
   *   <1h  -> "12m" / "12分钟"
   *   >=1h -> "1h 24m" / "1小时24分" (0m -> "2h" / "2小时")
   */
  function formatDuration(ms, lang) {
    // TODO(implement)
    void lang;
    return `${Math.max(0, Math.floor((ms || 0) / 1000))}s`;
  }

  function buildJsonExport(payload) {
    return JSON.stringify(payload, null, 2);
  }

  /**
   * Build RFC 4180 CSV with UTF-8 BOM, CRLF line endings, quoted string cells,
   * and leading single-quote neutralization for cells starting with = + - @ \t \r.
   */
  function buildCsvExport(rows) {
    // TODO(implement)
    void rows;
    return "\uFEFF";
  }

  return {
    DEFAULT_MIN_SPAN_MS,
    DEFAULT_SLEEP_DRIFT_MS,
    DEFAULT_ACTIVITY_THROTTLE_MS,
    DEFAULT_CHECKPOINT_MS,
    VALID_IDLE_CAP_MINUTES,
    DEFAULT_IDLE_CAP_MINUTES,
    VALID_RETENTION_DAYS,
    DEFAULT_RETENTION_DAYS,
    parseThreadRouteHash,
    parseThreadIdentity,
    localDayKey,
    shiftLocalDayKey,
    splitSpanByLocalDay,
    applySliceToDayBucket,
    createTrackerEngine,
    dayRangeKeys,
    aggregateBuckets,
    formatDuration,
    buildJsonExport,
    buildCsvExport,
  };
})();

if (typeof module === "object" && module.exports) module.exports = ScreenTimeLogic;
