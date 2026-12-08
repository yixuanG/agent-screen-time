// Pure domain logic and zero-timer event-driven state machine for Agent Screen Time.
// Concatenated inside function (host) { "use strict"; ... } by T3 Code Extensions,
// and directly require()-able in Node >= 22 tests.

const ScreenTimeLogic = (() => {
  const DEFAULT_MIN_SPAN_MS = 500;
  const DEFAULT_SLEEP_DRIFT_MS = 5000;
  const DEFAULT_ACTIVITY_THROTTLE_MS = 0;
  const DEFAULT_CHECKPOINT_MS = 300000; // 5 min timer-free checkpoint on events
  const DEFAULT_INACTIVITY_PAUSE_MS = 60000; // 1 min auto-pause without user actions
  const DEFAULT_INACTIVITY_PAUSE_ENABLED = true;
  const DEFAULT_SHOW_CACHE_TIMER = false;
  const DEFAULT_CACHE_ANCHOR_MARGIN_MS = 60000; // conservative margin when anchor is turn/stream end
  const MAX_CACHE_SCHEDULE_SLOTS = 16;
  const MAX_SCREEN_TIME_SLOTS = 96;
  const MAX_CACHE_TTL_OVERRIDE_MINUTES = 1440;
  const MAX_CACHE_TTL_OVERRIDE_ENTRIES = 64;
  const FORBIDDEN_OVERRIDE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
  const VALID_IDLE_CAP_MINUTES = Object.freeze([15, 30, 60, 120]);
  const DEFAULT_IDLE_CAP_MINUTES = 30;
  const VALID_RETENTION_DAYS = Object.freeze([30, 90, 365, 0]);
  const DEFAULT_RETENTION_DAYS = 90;

  const DAY_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
  const FORMULA_PREFIX_RE = /^(?:\s*[=+\-@]|[\t\r])/;
  const MAX_SPLIT_STEPS = 100000;
  const MAX_ALL_RANGE_DAYS = 3660;
  const RESERVED_NON_THREAD_ROUTES = new Set([
    "settings",
    "draft",
    "usage",
    "projects",
    "threads",
    "linked",
    "workflows",
    "pull-requests",
    "issues",
    "new",
    "welcome",
    "pair",
    "guest",
    "connect",
    "connect-agent",
    "approve-agent",
  ]);
  const HAS_OWN = Object.prototype.hasOwnProperty;

  function hasOwn(obj, key) {
    return obj != null && typeof obj === "object" && HAS_OWN.call(obj, key);
  }

  function safeGetOwn(obj, key) {
    return hasOwn(obj, key) ? obj[key] : undefined;
  }

  function safeSetOwn(obj, key, value) {
    Object.defineProperty(obj, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    return obj;
  }

  function safeAddCount(obj, key, delta) {
    const prevRaw = hasOwn(obj, key) ? obj[key] : 0;
    const prev = Number.isFinite(prevRaw) ? prevRaw : 0;
    return safeSetOwn(obj, key, prev + delta);
  }

  function parseDayKeyParts(dayKey) {
    if (typeof dayKey !== "string") return null;
    const m = DAY_KEY_RE.exec(dayKey);
    if (!m) return null;
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    // Validate civil YYYY-MM-DD in UTC so skipped local civil dates (e.g. Pacific/Apia 2011-12-30) stay valid.
    const dt = new Date(Date.UTC(y, mo - 1, d));
    dt.setUTCFullYear(y, mo - 1, d);
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
      return null;
    }
    return { y, m: mo - 1, d };
  }

  function isValidDayKey(dayKey) {
    return parseDayKeyParts(dayKey) !== null;
  }

  /**
   * Parse current location hash + pathname into a structured route descriptor:
   *   - "#/<env>/<thread>" (non-reserved) -> { kind: "thread", environmentId, threadId, key }
   *   - "#/draft/<draftId>" (or "#/draft") -> { kind: "draft", draftId }
   *   - "#/settings...", "#/usage...", "#", "#/", empty hash after navigation, or non-thread pathname -> { kind: "non_thread" }
   *   - Empty hash before navigation on root/file pathname -> null (unconstrained)
   */
  function parseRoute(routeHash, pathname, opts) {
    const afterNavigation =
      opts === true || (Boolean(opts) && typeof opts === "object" && opts.afterNavigation === true);
    const trimmed = typeof routeHash === "string" ? routeHash.trim() : "";

    if (trimmed.length > 0) {
      if (!trimmed.startsWith("#/")) {
        return { kind: "non_thread" };
      }
      const cleanPath = trimmed.slice(2).split(/[?#]/)[0];
      if (!cleanPath) {
        return { kind: "non_thread" };
      }
      const segments = cleanPath.split("/");
      let seg0;
      try {
        seg0 = decodeURIComponent(segments[0] || "").trim();
      } catch {
        return { kind: "non_thread" };
      }
      if (!seg0) {
        return { kind: "non_thread" };
      }
      const seg0Lower = seg0.toLowerCase();
      if (seg0Lower === "draft") {
        const rawDraft = segments.length >= 2 ? segments[1] : "";
        let draftId = "";
        if (rawDraft) {
          try {
            draftId = decodeURIComponent(rawDraft).trim();
          } catch {
            return { kind: "non_thread" };
          }
        }
        return { kind: "draft", draftId };
      }
      if (RESERVED_NON_THREAD_ROUTES.has(seg0Lower)) {
        return { kind: "non_thread" };
      }
      if (segments.length < 2 || !segments[1]) {
        return { kind: "non_thread" };
      }
      let threadId;
      try {
        threadId = decodeURIComponent(segments[1]).trim();
      } catch {
        return { kind: "non_thread" };
      }
      if (!threadId) {
        return { kind: "non_thread" };
      }
      return {
        kind: "thread",
        environmentId: seg0,
        threadId,
        key: `${encodeURIComponent(seg0)}/${encodeURIComponent(threadId)}`,
      };
    }

    const cleanPathname = typeof pathname === "string" ? pathname.trim().split(/[?#]/)[0] : "";
    if (cleanPathname && cleanPathname !== "/" && !/\.html?$/i.test(cleanPathname)) {
      return { kind: "non_thread" };
    }
    if (afterNavigation) {
      return { kind: "non_thread" };
    }
    return null;
  }

  /**
   * Parse route hash "#/<encEnv>/<encThread>" -> { environmentId, threadId } | null.
   * Ignores query parameters and trailing segments; rejects reserved non-thread routes (e.g. #/settings/..., #/draft/..., #/usage/...).
   */
  function parseThreadRouteHash(routeHash) {
    const parsed = parseRoute(routeHash);
    if (parsed && parsed.kind === "thread") {
      return {
        environmentId: parsed.environmentId,
        threadId: parsed.threadId,
      };
    }
    return null;
  }

  /**
   * Parse canonical thread identity safely (no blind split on first ':').
   * Priority for threadId:
   *   0) routeHash "#/draft/<draftId>" -> draft identity (threadId: null, openable: false)
   *   1) routeHash "#/<env>/<thread>" when decoded env matches environmentId (or environmentId missing)
   *   2) strip `${environmentId}:` prefix from threadKey
   *   3) null
   * Canonical key: `${encodeURIComponent(env)}/${encodeURIComponent(threadId)}` when both known, else `raw:${threadKey}`.
   */
  function parseThreadIdentity(input) {
    if (!input || typeof input !== "object" || typeof input.threadKey !== "string") return null;
    const threadKey = input.threadKey.trim();
    if (!threadKey) return null;

    let environmentId =
      typeof input.environmentId === "string" && input.environmentId.trim()
        ? input.environmentId.trim()
        : null;
    const projectId =
      typeof input.projectId === "string" && input.projectId.trim()
        ? input.projectId.trim()
        : null;

    const parsedRoute = parseRoute(input.routeHash);
    if (parsedRoute && parsedRoute.kind === "draft") {
      if (parsedRoute.draftId) {
        return {
          key: `raw:draft:${parsedRoute.draftId}`,
          threadKey,
          environmentId,
          threadId: null,
          draftId: parsedRoute.draftId,
          projectId,
          openable: false,
        };
      }
      return {
        key: `raw:${threadKey}`,
        threadKey,
        environmentId,
        threadId: null,
        projectId,
        openable: false,
      };
    }

    let threadId = null;
    const parsedHash =
      parsedRoute && parsedRoute.kind === "thread"
        ? { environmentId: parsedRoute.environmentId, threadId: parsedRoute.threadId }
        : null;
    if (parsedHash) {
      const expectedComposite = `${parsedHash.environmentId}:${parsedHash.threadId}`;
      if (environmentId && parsedHash.environmentId === environmentId) {
        if (threadKey === expectedComposite || threadKey === parsedHash.threadId) {
          threadId = parsedHash.threadId;
        }
      } else if (!environmentId && parsedHash.environmentId) {
        if (threadKey === expectedComposite || threadKey === parsedHash.threadId) {
          environmentId = parsedHash.environmentId;
          threadId = parsedHash.threadId;
        }
      }
    }

    if (!threadId && environmentId && threadKey.startsWith(`${environmentId}:`)) {
      const rest = threadKey.slice(environmentId.length + 1);
      if (rest.length > 0) {
        threadId = rest;
      }
    }

    let key;
    if (environmentId && threadId) {
      key = `${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;
    } else if (threadKey) {
      key = `raw:${threadKey}`;
    } else {
      return null;
    }

    const openable = Boolean(environmentId && threadId);
    return {
      key,
      threadKey,
      environmentId,
      threadId,
      projectId,
      openable,
    };
  }

  function decodeCanonicalKey(key) {
    if (typeof key !== "string" || !key || key.startsWith("raw:")) {
      return { environmentId: null, threadId: null };
    }
    const slashIdx = key.indexOf("/");
    if (slashIdx <= 0 || slashIdx >= key.length - 1) {
      return { environmentId: null, threadId: null };
    }
    try {
      const environmentId = decodeURIComponent(key.slice(0, slashIdx));
      const threadId = decodeURIComponent(key.slice(slashIdx + 1));
      if (!environmentId || !threadId) return { environmentId: null, threadId: null };
      return { environmentId, threadId };
    } catch {
      return { environmentId: null, threadId: null };
    }
  }

  /**
   * Format a wall-clock ms timestamp as local YYYY-MM-DD.
   */
  function localDayKey(wallMs) {
    const d = new Date(wallMs);
    if (!Number.isFinite(d.getTime())) return "1970-01-01";
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  /**
   * Shift a YYYY-MM-DD key by deltaDays using pure Gregorian UTC civil-date arithmetic
   * (immune to DST transitions and skipped local civil dates such as Pacific/Apia 2011-12-30).
   */
  function shiftLocalDayKey(dayKey, deltaDays) {
    const parts = parseDayKeyParts(dayKey);
    if (!parts || !Number.isFinite(deltaDays)) return dayKey;
    const dt = new Date(Date.UTC(parts.y, parts.m, parts.d + Math.trunc(deltaDays)));
    dt.setUTCFullYear(parts.y, parts.m, parts.d + Math.trunc(deltaDays));
    const y = dt.getUTCFullYear();
    const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
    const d = String(dt.getUTCDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  function calendarDayDiffInclusive(startKey, endKey) {
    const a = parseDayKeyParts(startKey);
    const b = parseDayKeyParts(endKey);
    if (!a || !b) return 0;
    const utcA = Date.UTC(a.y, a.m, a.d);
    const utcB = Date.UTC(b.y, b.m, b.d);
    if (utcB < utcA) return 0;
    return Math.round((utcB - utcA) / 86400000) + 1;
  }

  /**
   * Split [startedWallMs, startedWallMs + durationMs] into DST-safe per-local-day slices
   * with per-hour (0..23) millisecond breakdowns (handles 23h/25h and 30m/45m DST transitions).
   * Invariants:
   *   sum(slice.durationMs) === durationMs
   *   for each slice: sum(hourlyDeltas ms) === slice.durationMs
   */
  function splitSpanByLocalDay(startedWallMs, durationMs) {
    if (!Number.isFinite(startedWallMs) || !Number.isFinite(durationMs)) return [];
    const startMs = Math.round(startedWallMs);
    const totalDur = Math.round(durationMs);
    if (totalDur <= 0) return [];

    const endMs = startMs + totalDur;
    const slices = [];
    let curSlice = null;
    let t = startMs;
    let steps = 0;

    while (t < endMs && steps < MAX_SPLIT_STEPS) {
      steps += 1;
      const d = new Date(t);
      const curYear = d.getFullYear();
      const curMonth = d.getMonth();
      const curDate = d.getDate();
      const curHour = d.getHours();
      const curOffset = d.getTimezoneOffset();
      const dayKey = `${curYear}-${String(curMonth + 1).padStart(2, "0")}-${String(curDate).padStart(2, "0")}`;

      const elapsedInClockHour =
        d.getMinutes() * 60000 + d.getSeconds() * 1000 + d.getMilliseconds();
      const remInClockHour = 3600000 - elapsedInClockHour;
      const nextLocalMidnight = new Date(curYear, curMonth, curDate + 1, 0, 0, 0, 0).getTime();

      let candidateEnd = t + remInClockHour;
      if (Number.isFinite(nextLocalMidnight) && nextLocalMidnight > t && nextLocalMidnight < candidateEnd) {
        candidateEnd = nextLocalMidnight;
      }
      if (candidateEnd > endMs) {
        candidateEnd = endMs;
      }

      // Verify the entire [t, candidateEnd) interval stays within the same local (year, month, date, hour, tzOffset).
      // Handles mid-hour DST transitions (e.g. 30-min or 45-min offset jumps) cleanly via monotone binary search.
      let stepEnd = candidateEnd;
      if (stepEnd - 1 > t) {
        const dp = new Date(stepEnd - 1);
        if (
          dp.getTimezoneOffset() !== curOffset ||
          dp.getHours() !== curHour ||
          dp.getDate() !== curDate ||
          dp.getMonth() !== curMonth ||
          dp.getFullYear() !== curYear
        ) {
          let lo = t + 1;
          let hi = stepEnd;
          while (lo < hi) {
            const mid = Math.floor((lo + hi) / 2);
            const dm = new Date(mid);
            if (
              dm.getTimezoneOffset() === curOffset &&
              dm.getHours() === curHour &&
              dm.getDate() === curDate &&
              dm.getMonth() === curMonth &&
              dm.getFullYear() === curYear
            ) {
              lo = mid + 1;
            } else {
              hi = mid;
            }
          }
          stepEnd = Math.min(endMs, lo);
        }
      }

      if (stepEnd <= t) {
        stepEnd = Math.min(endMs, t + 1);
      }

      const chunkMs = stepEnd - t;
      if (!curSlice || curSlice.day !== dayKey) {
        curSlice = {
          day: dayKey,
          durationMs: 0,
          firstAt: t,
          lastAt: stepEnd,
          hourlyMs: new Array(24).fill(0),
          hourlyDeltas: [],
        };
        slices.push(curSlice);
      }

      curSlice.durationMs += chunkMs;
      curSlice.lastAt = stepEnd;
      curSlice.hourlyMs[curHour] += chunkMs;
      t = stepEnd;
    }

    // Safety fallback if MAX_SPLIT_STEPS was ever reached on multi-decade synthetic input
    if (t < endMs) {
      const rem = endMs - t;
      const d = new Date(t);
      const dayKey = localDayKey(t);
      const hr = d.getHours();
      if (!curSlice || curSlice.day !== dayKey) {
        curSlice = {
          day: dayKey,
          durationMs: 0,
          firstAt: t,
          lastAt: endMs,
          hourlyMs: new Array(24).fill(0),
          hourlyDeltas: [],
        };
        slices.push(curSlice);
      }
      curSlice.durationMs += rem;
      curSlice.lastAt = endMs;
      curSlice.hourlyMs[hr] += rem;
    }

    for (const s of slices) {
      const deltas = [];
      for (let h = 0; h < 24; h += 1) {
        if (s.hourlyMs[h] > 0) {
          deltas.push([h, s.hourlyMs[h]]);
        }
      }
      s.hourlyDeltas = deltas;
    }

    return slices;
  }

  /**
   * Immutably apply one day slice to a DayBucket (never mutates input bucket).
   * @param {object|null} bucket
   * @param {string} key canonical thread storage key
   * @param {{ day: string, durationMs: number, firstAt: number, lastAt: number, hourlyDeltas?: Array<[number, number]>, hourlyMs?: number[] }} slice
   * @param {{ isVisit?: boolean, model?: string|null, incrementCommits?: boolean }} [opts]
   */
  function applySliceToDayBucket(bucket, key, slice, opts) {
    const day = slice?.day || "1970-01-01";
    const dur = Number.isFinite(slice?.durationMs) && slice.durationMs > 0 ? Math.round(slice.durationMs) : 0;
    const src = bucket && typeof bucket === "object" && !Array.isArray(bucket) ? bucket : null;

    const prevTotalMs = Number.isFinite(src?.totalMs) && src.totalMs >= 0 ? Math.round(src.totalMs) : 0;
    const prevCommits = Number.isFinite(src?.commits) && src.commits >= 0 ? Math.trunc(src.commits) : 0;

    const hourlyMs = new Array(24).fill(0);
    if (Array.isArray(src?.hourlyMs)) {
      for (let h = 0; h < 24; h += 1) {
        const v = src.hourlyMs[h];
        if (Number.isFinite(v) && v >= 0) hourlyMs[h] = Math.round(v);
      }
    }

    const sliceHourlyPairs = [];
    if (Array.isArray(slice?.hourlyDeltas)) {
      for (const pair of slice.hourlyDeltas) {
        if (Array.isArray(pair)) {
          const h = pair[0];
          const ms = pair[1];
          if (Number.isInteger(h) && h >= 0 && h < 24 && Number.isFinite(ms) && ms > 0) {
            const rounded = Math.round(ms);
            hourlyMs[h] += rounded;
            sliceHourlyPairs.push([h, rounded]);
          }
        }
      }
    } else if (Array.isArray(slice?.hourlyMs)) {
      for (let h = 0; h < 24; h += 1) {
        const ms = slice.hourlyMs[h];
        if (Number.isFinite(ms) && ms > 0) {
          const rounded = Math.round(ms);
          hourlyMs[h] += rounded;
          sliceHourlyPairs.push([h, rounded]);
        }
      }
    }

    const modelKey =
      typeof opts?.model === "string" && opts.model.trim() ? opts.model.trim() : "unknown";

    function cloneHourlyMap(rawHourly) {
      const out = {};
      if (rawHourly && typeof rawHourly === "object" && !Array.isArray(rawHourly)) {
        for (const [hKey, hMs] of Object.entries(rawHourly)) {
          const cleanKey = typeof hKey === "string" ? hKey.trim() : "";
          const hNum = cleanKey ? Number(cleanKey) : NaN;
          if (
            Number.isInteger(hNum) &&
            hNum >= 0 &&
            hNum < 24 &&
            String(hNum) === cleanKey &&
            Number.isFinite(hMs) &&
            hMs > 0
          ) {
            safeAddCount(out, cleanKey, Math.round(hMs));
          }
        }
      }
      return out;
    }

    const nextThreads = {};
    if (src?.threads && typeof src.threads === "object" && !Array.isArray(src.threads)) {
      for (const [k, entry] of Object.entries(src.threads)) {
        if (entry && typeof entry === "object" && !Array.isArray(entry)) {
          const entryModels = {};
          if (entry.models && typeof entry.models === "object" && !Array.isArray(entry.models)) {
            for (const [mName, mMs] of Object.entries(entry.models)) {
              if (typeof mName === "string" && mName.trim() && Number.isFinite(mMs) && mMs > 0) {
                safeAddCount(entryModels, mName.trim(), Math.round(mMs));
              }
            }
          }
          const entryHourly = cloneHourlyMap(entry.hourly);
          safeSetOwn(nextThreads, k, {
            ms: Number.isFinite(entry.ms) && entry.ms >= 0 ? Math.round(entry.ms) : 0,
            visits: Number.isFinite(entry.visits) && entry.visits >= 0 ? Math.trunc(entry.visits) : 0,
            firstAt: Number.isFinite(entry.firstAt) && entry.firstAt > 0 ? Math.round(entry.firstAt) : 0,
            lastAt: Number.isFinite(entry.lastAt) && entry.lastAt > 0 ? Math.round(entry.lastAt) : 0,
            models: entryModels,
            hourly: entryHourly,
          });
        }
      }
    }

    if (typeof key === "string" && key && dur > 0) {
      const prev = safeGetOwn(nextThreads, key);
      const visitInc = opts?.isVisit === true ? 1 : 0;
      const sliceFirst = Number.isFinite(slice?.firstAt) ? Math.round(slice.firstAt) : 0;
      const sliceLast = Number.isFinite(slice?.lastAt) ? Math.round(slice.lastAt) : sliceFirst + dur;
      const prevModels = {};
      if (prev?.models && typeof prev.models === "object" && !Array.isArray(prev.models)) {
        for (const [mName, mMs] of Object.entries(prev.models)) {
          if (typeof mName === "string" && mName.trim() && Number.isFinite(mMs) && mMs > 0) {
            safeAddCount(prevModels, mName.trim(), Math.round(mMs));
          }
        }
      }
      safeAddCount(prevModels, modelKey, dur);
      const prevHourly = cloneHourlyMap(prev?.hourly);
      for (const [h, hMs] of sliceHourlyPairs) {
        safeAddCount(prevHourly, String(h), hMs);
      }
      safeSetOwn(nextThreads, key, {
        ms: (prev ? prev.ms : 0) + dur,
        visits: (prev ? prev.visits : 0) + visitInc,
        firstAt: prev && prev.firstAt > 0 ? Math.min(prev.firstAt, sliceFirst) : sliceFirst,
        lastAt: prev && prev.lastAt > 0 ? Math.max(prev.lastAt, sliceLast) : sliceLast,
        models: prevModels,
        hourly: prevHourly,
      });
    }

    const nextModels = {};
    if (src?.models && typeof src.models === "object" && !Array.isArray(src.models)) {
      for (const [mName, mMs] of Object.entries(src.models)) {
        if (typeof mName === "string" && mName.trim() && Number.isFinite(mMs) && mMs >= 0) {
          safeAddCount(nextModels, mName.trim(), Math.round(mMs));
        }
      }
    }

    if (dur > 0) {
      safeAddCount(nextModels, modelKey, dur);
    }

    const commitInc = opts?.incrementCommits !== false && dur > 0 ? 1 : 0;

    return {
      day,
      totalMs: prevTotalMs + dur,
      commits: prevCommits + commitInc,
      threads: nextThreads,
      models: nextModels,
      hourlyMs,
    };
  }

  /**
   * Create the zero-timer, event-driven screen time state machine.
   * Initial focused/visible default to false unless explicitly passed from DOM.
   */
  function createTrackerEngine(options) {
    const opts = options && typeof options === "object" ? options : {};
    const minSpanMs =
      Number.isFinite(opts.minSpanMs) && opts.minSpanMs >= 0 ? opts.minSpanMs : DEFAULT_MIN_SPAN_MS;
    const sleepDriftMs =
      Number.isFinite(opts.sleepDriftMs) && opts.sleepDriftMs > 0
        ? opts.sleepDriftMs
        : DEFAULT_SLEEP_DRIFT_MS;
    const activityThrottleMs =
      Number.isFinite(opts.activityThrottleMs) && opts.activityThrottleMs >= 0
        ? opts.activityThrottleMs
        : DEFAULT_ACTIVITY_THROTTLE_MS;
    const checkpointMs =
      Number.isFinite(opts.checkpointMs) && opts.checkpointMs > 0
        ? opts.checkpointMs
        : DEFAULT_CHECKPOINT_MS;
    const onCommit = typeof opts.onCommit === "function" ? opts.onCommit : null;

    function resolveCapMs(idleCapMinutes, explicitCapMs) {
      if (Number.isFinite(explicitCapMs) && explicitCapMs >= 0) return explicitCapMs;
      if (idleCapMinutes === 0) return 0;
      if (Number.isFinite(idleCapMinutes) && idleCapMinutes > 0) return idleCapMinutes * 60000;
      return DEFAULT_IDLE_CAP_MINUTES * 60000;
    }

    function resolveInactivityPauseMs(rawMs) {
      if (rawMs === 0 || rawMs === false || rawMs === null || rawMs === undefined) return 0;
      if (Number.isFinite(rawMs) && rawMs > 0) return Math.round(rawMs);
      return 0;
    }

    function effectiveIdleMs() {
      if (inactivityPauseMs > 0 && capMs > 0) {
        return Math.min(inactivityPauseMs, capMs);
      }
      return inactivityPauseMs > 0 ? inactivityPauseMs : capMs;
    }

    function isInactivityPauseDriven() {
      return inactivityPauseMs > 0 && (capMs === 0 || inactivityPauseMs <= capMs);
    }

    function idleCloseReason() {
      return isInactivityPauseDriven() ? "inactivity_pause" : "idle_capped";
    }

    function normalizeRoute(rawRoute) {
      if (rawRoute === null || rawRoute === undefined) return null;
      if (typeof rawRoute !== "object" || Array.isArray(rawRoute)) {
        return { kind: "non_thread" };
      }
      if (rawRoute.kind === "non_thread") {
        return { kind: "non_thread" };
      }
      if (rawRoute.kind === "draft") {
        return {
          kind: "draft",
          draftId: typeof rawRoute.draftId === "string" ? rawRoute.draftId.trim() : "",
        };
      }
      if (rawRoute.kind === "thread") {
        const envId =
          typeof rawRoute.environmentId === "string" && rawRoute.environmentId.trim()
            ? rawRoute.environmentId.trim()
            : null;
        const tId =
          typeof rawRoute.threadId === "string" && rawRoute.threadId.trim()
            ? rawRoute.threadId.trim()
            : null;
        const key =
          typeof rawRoute.key === "string" && rawRoute.key.trim()
            ? rawRoute.key.trim()
            : envId && tId
              ? `${encodeURIComponent(envId)}/${encodeURIComponent(tId)}`
              : null;
        if (!key) return { kind: "non_thread" };
        return {
          kind: "thread",
          environmentId: envId,
          threadId: tId,
          key,
        };
      }
      return { kind: "non_thread" };
    }

    function isRouteCompatibleWithTarget(route, target) {
      if (!target) return false;
      if (!route) return true;
      if (route.kind === "non_thread") return false;
      if (route.kind === "thread") return target.key === route.key;
      if (route.kind === "draft") {
        return Boolean(route.draftId) && target.key === `raw:draft:${route.draftId}`;
      }
      return false;
    }

    let capMs = resolveCapMs(opts.maxIdleCapMinutes, opts.idleCapMs);
    let inactivityPauseMs = resolveInactivityPauseMs(opts.inactivityPauseMs);
    let lastHumanMono = null;
    let lastTargetKey = null;
    // Identity of the newest valid target. Like lastTargetKey it survives clearTarget, so a
    // remount can be recognised as the same conversation even when its key changed.
    let lastTargetIdentity = null;
    // Tracks an in-place inactivity pause on the current focused/visible thread so resuming
    // before the long-session cap (`capMs`) continues the same visit instead of inflating visits.
    let pausedVisitKey = null;
    let pausedVisitContinued = false;
    // Tracks whether a draft promotion (either unmount-before-flush or immediate React key swap
    // after promoteDraftTarget) already committed a visit so the remounted saved overlay continues
    // that visit without double-counting.
    let lastClearedVisitContinued = false;
    let promotedFromDraftKey = null;
    let spanSeq = 0;

    function clearPausedVisit() {
      pausedVisitKey = null;
      pausedVisitContinued = false;
    }

    function clearLastClearedVisit() {
      lastClearedVisitContinued = false;
      promotedFromDraftKey = null;
    }

    function isDraftMatchingSaved(draftIdentity, savedEnv, savedThreadId, savedThreadKey) {
      if (!draftIdentity || draftIdentity.openable) return false;
      if (typeof draftIdentity.threadKey !== "string" || !draftIdentity.threadKey) return false;
      if (draftIdentity.environmentId && savedEnv && draftIdentity.environmentId !== savedEnv) {
        return false;
      }
      if (savedThreadKey && draftIdentity.threadKey === savedThreadKey) return true;
      if (savedEnv && savedThreadId) {
        return (
          draftIdentity.threadKey === `${savedEnv}:${savedThreadId}` ||
          draftIdentity.threadKey === savedThreadId
        );
      }
      return false;
    }

    function isRouteSameConversation(route, targetIdentity) {
      if (!route || !targetIdentity) return false;
      if (isRouteCompatibleWithTarget(route, targetIdentity)) return true;
      return Boolean(
        route.kind === "thread" &&
          route.environmentId &&
          route.threadId &&
          isDraftMatchingSaved(targetIdentity, route.environmentId, route.threadId, null),
      );
    }

    function rekeyOpenSpanOnPromote(prevKey, identity, nextModel, ts) {
      if (pausedVisitKey === prevKey) {
        pausedVisitKey = identity.key;
      }
      if (state.openSpan && state.openSpan.key === prevKey) {
        state.openSpan.key = identity.key;
        state.openSpan.identity = { ...identity };
        if (!isEligible()) {
          const wasContinuation = state.openSpan.continuation;
          const committed = closeOpenSpan(ts.mono, "route_leave", false);
          if (state.awaitingHumanResume && isInactivityPauseDriven()) {
            pausedVisitKey = identity.key;
            pausedVisitContinued = Boolean(wasContinuation || committed);
          } else {
            clearPausedVisit();
          }
        } else if (state.openSpan.model !== nextModel) {
          const prevActivity = state.openSpan.lastActivityMono;
          const wasContinuation = state.openSpan.continuation;
          const committed = closeOpenSpan(ts.mono, "model_change", false);
          if (isEligible()) {
            openNewSpan(ts.wall, ts.mono, wasContinuation || committed, prevActivity);
          } else if (state.awaitingHumanResume && isInactivityPauseDriven()) {
            pausedVisitKey = identity.key;
            pausedVisitContinued = Boolean(wasContinuation || committed);
          }
        }
        return true;
      }
      return false;
    }

    function rememberLastTarget(identity) {
      lastTargetKey = identity.key;
      lastTargetIdentity = {
        key: identity.key,
        threadKey: identity.threadKey || null,
        environmentId: identity.environmentId || null,
        openable: Boolean(identity.openable),
      };
    }
    const initialRoute =
      opts.initialRoute !== undefined
        ? normalizeRoute(opts.initialRoute)
        : opts.initialRouteActive === false
          ? { kind: "non_thread" }
          : null;

    const state = {
      ownerId: null,
      target: null,
      model: null,
      focused: opts.initialFocused === true,
      visible: opts.initialVisible === true,
      enabled: opts.initialEnabled !== false,
      route: initialRoute,
      routeActive: initialRoute?.kind !== "non_thread",
      suspended: false,
      awaitingHumanResume: false,
      disposed: false,
      openSpan: null,
    };

    function resolveTimestamps(rawWall, rawMono) {
      if (rawWall !== undefined && !Number.isFinite(rawWall)) return null;
      if (rawMono !== undefined && !Number.isFinite(rawMono)) return null;
      const wall = rawWall !== undefined ? rawWall : Date.now();
      const mono =
        rawMono !== undefined
          ? rawMono
          : typeof performance !== "undefined" && typeof performance.now === "function"
            ? performance.now()
            : wall;
      if (!Number.isFinite(wall) || !Number.isFinite(mono)) return null;
      return { wall, mono };
    }

    function isEligible() {
      return (
        !state.disposed &&
        state.enabled &&
        state.focused &&
        state.visible &&
        !state.suspended &&
        !state.awaitingHumanResume &&
        state.target !== null &&
        isRouteCompatibleWithTarget(state.route, state.target)
      );
    }

    function safeEmitCommit(payload) {
      if (!onCommit) return;
      try {
        onCommit(payload);
      } catch {
        // Never allow storage/listener errors to escape into DOM event handlers
      }
    }

    function openNewSpan(wall, mono, continuation, lastActivityMono) {
      if (!isEligible()) return;
      const effActivity = Number.isFinite(lastActivityMono) ? lastActivityMono : mono;
      if (lastHumanMono === null) {
        lastHumanMono = effActivity;
      }
      state.openSpan = {
        id: ++spanSeq,
        key: state.target.key,
        identity: { ...state.target },
        model: state.model,
        offsetMs: wall - mono,
        startMono: mono,
        lastSeenMono: mono,
        lastActivityMono: effActivity,
        continuation: Boolean(continuation),
      };
    }

    function closeOpenSpan(rawEndMono, reason, preserveReasonOnCap) {
      const span = state.openSpan;
      if (!span) return false;
      state.openSpan = null;

      const idleLimit = effectiveIdleMs();
      if (idleLimit > 0 && rawEndMono - span.lastActivityMono >= idleLimit) {
        state.awaitingHumanResume = true;
      }

      let endMono = Math.max(span.startMono, rawEndMono);
      let finalReason = reason;

      if (idleLimit > 0 && rawEndMono - span.lastActivityMono > idleLimit) {
        endMono = Math.max(span.startMono, Math.min(endMono, span.lastActivityMono + idleLimit));
        if (!preserveReasonOnCap) {
          finalReason = idleCloseReason();
        }
      }

      const durationMs = Math.max(0, Math.round(endMono - span.startMono));
      if (durationMs < minSpanMs) {
        return false;
      }

      const startedWallMs = Math.round(span.startMono + span.offsetMs);
      safeEmitCommit({
        key: span.key,
        identity: { ...span.identity },
        model: span.model,
        startedWallMs,
        endedWallMs: startedWallMs + durationMs,
        durationMs,
        reason: finalReason,
        isNewVisit: !span.continuation,
        continuation: Boolean(span.continuation),
      });
      return true;
    }

    /**
     * Unified discontinuity + inactivity auto-pause + 5-min timer-free checkpoint observer.
     * Runs at the beginning of every public state mutation / activity call (except dispose).
     */
    function observe(wall, mono) {
      if (state.disposed || !state.openSpan) return;
      const span = state.openSpan;
      const idleLimit = effectiveIdleMs();

      const currentOffset = wall - mono;
      const isMonoBackward = mono < span.lastSeenMono;
      const isClockDrift = Math.abs(currentOffset - span.offsetMs) > sleepDriftMs;

      if (isMonoBackward || isClockDrift) {
        const prevActivityMono = span.lastActivityMono;
        const wasContinuation = span.continuation;
        if (!isMonoBackward) {
          const currentIdleAge = Math.max(0, mono - prevActivityMono);
          const closeEnd =
            idleLimit > 0 ? Math.min(span.lastSeenMono, prevActivityMono + idleLimit) : span.lastSeenMono;
          const committed = closeOpenSpan(closeEnd, "clock_jump", true);
          if (idleLimit > 0 && currentIdleAge >= idleLimit) {
            state.awaitingHumanResume = true;
            clearPausedVisit();
            return;
          }
          if (isEligible()) {
            openNewSpan(wall, mono, wasContinuation || committed, prevActivityMono);
          }
          return;
        }

        const ageBeforeJump = Math.max(0, span.lastSeenMono - prevActivityMono);
        const closeEnd =
          idleLimit > 0 ? Math.min(span.lastSeenMono, prevActivityMono + idleLimit) : span.lastSeenMono;
        const committed = closeOpenSpan(closeEnd, "clock_jump", true);
        lastHumanMono = mono - ageBeforeJump;
        if (idleLimit > 0 && ageBeforeJump >= idleLimit) {
          state.awaitingHumanResume = true;
          clearPausedVisit();
          return;
        }
        if (isEligible()) {
          openNewSpan(wall, mono, wasContinuation || committed, mono - ageBeforeJump);
        }
        return;
      }

      span.lastSeenMono = mono;

      // Inactivity auto-pause / idle-cap expiry: close immediately once past the active idle limit
      // even before the 5-min checkpoint so non-human events can never extend or revive an idle span.
      if (idleLimit > 0 && mono - span.lastActivityMono > idleLimit) {
        const preservedActivityMono = span.lastActivityMono;
        const wasContinuation = span.continuation;
        const pausedKey = span.key;
        const closeEnd = preservedActivityMono + idleLimit;
        const committed = closeOpenSpan(closeEnd, idleCloseReason(), true);
        state.awaitingHumanResume = true;
        if (isInactivityPauseDriven()) {
          pausedVisitKey = pausedKey;
          pausedVisitContinued = Boolean(wasContinuation || committed);
        } else {
          clearPausedVisit();
        }
        return;
      }

      if (mono - span.startMono >= checkpointMs) {
        const preservedActivityMono = span.lastActivityMono;
        const wasContinuation = span.continuation;
        const pausedKey = span.key;
        const exceededCap = idleLimit > 0 && mono - preservedActivityMono >= idleLimit;
        const closeEnd = exceededCap ? Math.min(mono, preservedActivityMono + idleLimit) : mono;
        const closeReason =
          idleLimit > 0 && mono - preservedActivityMono > idleLimit
            ? idleCloseReason()
            : "checkpoint";
        const committed = closeOpenSpan(closeEnd, closeReason, true);
        if (exceededCap) {
          state.awaitingHumanResume = true;
          if (isInactivityPauseDriven()) {
            pausedVisitKey = pausedKey;
            pausedVisitContinued = Boolean(wasContinuation || committed);
          } else {
            clearPausedVisit();
          }
          return;
        }
        // Preserve lastActivityMono so non-human events never grant fresh human time;
        // human noteActivity immediately splits into a fresh visit when idle cap elapsed.
        if (isEligible()) {
          openNewSpan(wall, mono, wasContinuation || committed, preservedActivityMono);
        }
      }
    }

    function syncEligibilityOnEnable(wall, mono) {
      if (isEligible() && !state.openSpan) {
        clearPausedVisit();
        lastHumanMono = mono;
        openNewSpan(wall, mono, false, mono);
      }
    }

    function syncEligibilityPreservingIdle(wall, mono, continuation) {
      if (!isEligible() || state.openSpan) return;
      const idleLimit = effectiveIdleMs();
      if (lastHumanMono !== null && mono >= lastHumanMono) {
        if (idleLimit > 0 && mono - lastHumanMono >= idleLimit) {
          state.awaitingHumanResume = true;
          return;
        }
        openNewSpan(wall, mono, Boolean(continuation), lastHumanMono);
        return;
      }
      lastHumanMono = mono;
      openNewSpan(wall, mono, Boolean(continuation), mono);
    }

    function setTarget(ownerId, identity, model, nowWall, nowMono) {
      if (state.disposed) return;
      const isValidIdentity =
        Boolean(identity) &&
        typeof identity === "object" &&
        typeof identity.key === "string" &&
        identity.key.length > 0;
      if (!isValidIdentity) {
        if (state.ownerId !== ownerId) return;
        const ts = resolveTimestamps(nowWall, nowMono);
        if (!ts) return;
        observe(ts.wall, ts.mono);
        let clearedContinued = Boolean(
          state.target && pausedVisitKey === state.target.key && pausedVisitContinued,
        );
        if (state.openSpan) {
          const wasCont = state.openSpan.continuation;
          const committed = closeOpenSpan(ts.mono, "target_clear", false);
          clearedContinued = Boolean(clearedContinued || wasCont || committed);
        }
        lastClearedVisitContinued = clearedContinued;
        clearPausedVisit();
        state.ownerId = null;
        state.target = null;
        state.model = null;
        return;
      }

      const ts = resolveTimestamps(nowWall, nowMono);
      if (!ts) return;
      observe(ts.wall, ts.mono);

      const nextModel = typeof model === "string" && model.trim() ? model.trim() : null;
      const prevTarget = state.target;
      const prevKey = prevTarget ? prevTarget.key : null;
      const sameKey = prevKey === identity.key;
      // Direct draft -> saved handoff while the draft target is still active (e.g. a new saved
      // overlay takes ownership before the old draft overlay unmounts).
      const isDirectDraftPromotion = Boolean(
        !sameKey &&
          prevTarget &&
          identity.openable &&
          isDraftMatchingSaved(prevTarget, identity.environmentId, identity.threadId, identity.threadKey),
      );
      // A draft overlay that unmounted before its promotion was flushed remounts under the saved
      // key of the same conversation: compatible threadKey/threadId, draft -> openable, compatible env.
      const isDraftPromotionRemount = Boolean(
        !sameKey &&
          prevKey === null &&
          identity.openable &&
          isDraftMatchingSaved(
            lastTargetIdentity,
            identity.environmentId,
            identity.threadId,
            identity.threadKey,
          ),
      );
      const isPromotedKeyRemount = Boolean(
        !sameKey && prevKey === null && promotedFromDraftKey === identity.key,
      );
      const isSameThreadRemount =
        (!sameKey && prevKey === null && lastTargetKey === identity.key) ||
        isDraftPromotionRemount ||
        isDirectDraftPromotion;
      const sameModel = state.model === nextModel;

      rememberLastTarget(identity);
      state.ownerId = ownerId;
      state.target = { ...identity };

      if (!sameKey) {
        state.model = nextModel;
        if (isDirectDraftPromotion) {
          clearLastClearedVisit();
          promotedFromDraftKey = identity.key;
          if (rekeyOpenSpanOnPromote(prevKey, identity, nextModel, ts)) {
            return;
          }
          if (state.openSpan) {
            closeOpenSpan(ts.mono, "target_change", false);
          }
          syncEligibilityPreservingIdle(ts.wall, ts.mono, false);
          return;
        }
        if (state.openSpan) {
          closeOpenSpan(ts.mono, "target_change", false);
        }
        const carryContinuation = Boolean(
          (isDraftPromotionRemount || isPromotedKeyRemount) && lastClearedVisitContinued,
        );
        clearLastClearedVisit();
        if (!isSameThreadRemount) {
          clearPausedVisit();
        } else if (carryContinuation && state.awaitingHumanResume && isInactivityPauseDriven()) {
          pausedVisitKey = identity.key;
          pausedVisitContinued = true;
        }
        // Route/target changes alone are not human input: preserve awaitingHumanResume and
        // remaining idle age across programmatic navigation; genuine user clicks/shortcuts
        // clear the idle latch and refresh lastHumanMono via noteActivity().
        syncEligibilityPreservingIdle(ts.wall, ts.mono, carryContinuation);
        return;
      }

      if (state.openSpan) {
        state.openSpan.identity = { ...identity };
      }

      if (!sameModel) {
        state.model = nextModel;
        if (state.openSpan) {
          const prevActivity = state.openSpan.lastActivityMono;
          const wasContinuation = state.openSpan.continuation;
          const prevKey = state.openSpan.key;
          const committed = closeOpenSpan(ts.mono, "model_change", false);
          if (isEligible()) {
            openNewSpan(ts.wall, ts.mono, wasContinuation || committed, prevActivity);
          } else if (state.awaitingHumanResume && isInactivityPauseDriven()) {
            pausedVisitKey = prevKey;
            pausedVisitContinued = Boolean(wasContinuation || committed);
          }
        }
      } else if (isEligible() && !state.openSpan) {
        syncEligibilityPreservingIdle(ts.wall, ts.mono, false);
      }
    }

    function promoteDraftTarget(ownerId, identity, model, nowWall, nowMono, nextRoute) {
      if (state.disposed) return false;
      if (state.ownerId !== ownerId || !state.target || state.target.openable) return false;
      const isValidIdentity =
        Boolean(identity) &&
        typeof identity === "object" &&
        typeof identity.key === "string" &&
        identity.key.length > 0;
      if (!isValidIdentity) return false;
      const ts = resolveTimestamps(nowWall, nowMono);
      if (!ts) return false;
      observe(ts.wall, ts.mono);

      if (nextRoute !== undefined) {
        state.route = normalizeRoute(nextRoute);
        state.routeActive = state.route?.kind !== "non_thread";
      }

      const prevKey = state.target.key;
      const nextModel = typeof model === "string" && model.trim() ? model.trim() : null;
      rememberLastTarget(identity);
      state.target = { ...identity };
      state.model = nextModel;
      clearLastClearedVisit();
      promotedFromDraftKey = identity.key;

      // Re-key an active draft openSpan in-place so pressing Send never resets the live timer,
      // drops sub-minSpanMs composing time, or splits one visit into an orphaned draft entry.
      if (rekeyOpenSpanOnPromote(prevKey, identity, nextModel, ts)) {
        return true;
      }

      if (state.openSpan) {
        closeOpenSpan(ts.mono, "target_change", false);
      }
      syncEligibilityPreservingIdle(ts.wall, ts.mono, false);
      return true;
    }

    function clearTarget(ownerId, nowWall, nowMono) {
      if (state.disposed) return;
      if (state.ownerId !== ownerId) return;
      const ts = resolveTimestamps(nowWall, nowMono);
      if (!ts) return;
      observe(ts.wall, ts.mono);
      let clearedContinued = Boolean(
        state.target && pausedVisitKey === state.target.key && pausedVisitContinued,
      );
      if (state.openSpan) {
        const wasCont = state.openSpan.continuation;
        const committed = closeOpenSpan(ts.mono, "target_clear", false);
        clearedContinued = Boolean(clearedContinued || wasCont || committed);
      }
      lastClearedVisitContinued = clearedContinued;
      clearPausedVisit();
      state.ownerId = null;
      state.target = null;
      state.model = null;
    }

    function setModel(ownerId, model, nowWall, nowMono) {
      if (state.disposed) return;
      if (state.ownerId !== ownerId) return;
      const ts = resolveTimestamps(nowWall, nowMono);
      if (!ts) return;
      observe(ts.wall, ts.mono);

      const nextModel = typeof model === "string" && model.trim() ? model.trim() : null;
      if (state.model === nextModel) return;
      state.model = nextModel;

      if (state.openSpan) {
        const prevActivity = state.openSpan.lastActivityMono;
        const wasContinuation = state.openSpan.continuation;
        const prevKey = state.openSpan.key;
        const committed = closeOpenSpan(ts.mono, "model_change", false);
        if (isEligible()) {
          openNewSpan(ts.wall, ts.mono, wasContinuation || committed, prevActivity);
        } else if (state.awaitingHumanResume && isInactivityPauseDriven()) {
          pausedVisitKey = prevKey;
          pausedVisitContinued = Boolean(wasContinuation || committed);
        }
      }
    }

    function setFocused(focused, nowWall, nowMono) {
      if (state.disposed) return;
      const ts = resolveTimestamps(nowWall, nowMono);
      if (!ts) return;
      observe(ts.wall, ts.mono);

      const wasFocused = state.focused;
      const next = Boolean(focused);
      if (next) {
        state.suspended = false;
        if (!wasFocused) {
          state.awaitingHumanResume = false;
          lastHumanMono = ts.mono;
        }
      }
      state.focused = next;

      if (!isEligible()) {
        if (state.openSpan) closeOpenSpan(ts.mono, "blur", false);
        if (!next) {
          clearPausedVisit();
          clearLastClearedVisit();
        }
      } else if (!wasFocused && next) {
        syncEligibilityOnEnable(ts.wall, ts.mono);
      } else {
        syncEligibilityPreservingIdle(ts.wall, ts.mono);
      }
    }

    function setVisible(visible, nowWall, nowMono) {
      if (state.disposed) return;
      const ts = resolveTimestamps(nowWall, nowMono);
      if (!ts) return;
      observe(ts.wall, ts.mono);

      const wasVisible = state.visible;
      const next = Boolean(visible);
      if (!wasVisible && next) {
        state.awaitingHumanResume = false;
        lastHumanMono = ts.mono;
      }
      state.visible = next;
      if (!isEligible()) {
        if (state.openSpan) closeOpenSpan(ts.mono, "hidden", false);
        if (!next) {
          clearPausedVisit();
          clearLastClearedVisit();
        }
      } else if (!wasVisible && next) {
        syncEligibilityOnEnable(ts.wall, ts.mono);
      } else {
        syncEligibilityPreservingIdle(ts.wall, ts.mono);
      }
    }

    function setEnabled(enabled, nowWall, nowMono) {
      if (state.disposed) return;
      const ts = resolveTimestamps(nowWall, nowMono);
      if (!ts) return;
      observe(ts.wall, ts.mono);

      const wasEnabled = state.enabled;
      const next = Boolean(enabled);
      if (!wasEnabled && next) {
        state.awaitingHumanResume = false;
        lastHumanMono = ts.mono;
      }
      state.enabled = next;
      if (!isEligible()) {
        if (state.openSpan) closeOpenSpan(ts.mono, "disabled", false);
        if (!next) {
          clearPausedVisit();
          clearLastClearedVisit();
        }
      } else if (!wasEnabled && next) {
        syncEligibilityOnEnable(ts.wall, ts.mono);
      } else {
        syncEligibilityPreservingIdle(ts.wall, ts.mono);
      }
    }

    function setSuspended(suspended, nowWall, nowMono) {
      if (state.disposed) return;
      const ts = resolveTimestamps(nowWall, nowMono);
      if (!ts) return;
      observe(ts.wall, ts.mono);

      const next = Boolean(suspended);
      state.suspended = next;
      if (!isEligible()) {
        if (state.openSpan) closeOpenSpan(ts.mono, "suspended", false);
        if (next) {
          clearPausedVisit();
          clearLastClearedVisit();
        }
      } else {
        syncEligibilityPreservingIdle(ts.wall, ts.mono);
      }
    }

    function setRoute(route, nowWall, nowMono) {
      if (state.disposed) return;
      const ts = resolveTimestamps(nowWall, nowMono);
      if (!ts) return;
      observe(ts.wall, ts.mono);

      state.route = normalizeRoute(route);
      state.routeActive = state.route?.kind !== "non_thread";
      if (
        !state.routeActive ||
        (lastTargetIdentity && state.route && !isRouteSameConversation(state.route, lastTargetIdentity))
      ) {
        clearLastClearedVisit();
      }
      if (
        !isEligible() ||
        (state.openSpan && !isRouteCompatibleWithTarget(state.route, state.openSpan.identity))
      ) {
        if (state.openSpan) closeOpenSpan(ts.mono, "route_leave", false);
        if (!state.routeActive || (state.target && !isRouteCompatibleWithTarget(state.route, state.target))) {
          clearPausedVisit();
        }
      }
      if (isEligible()) {
        syncEligibilityPreservingIdle(ts.wall, ts.mono);
      }
    }

    function setRouteActive(routeActive, nowWall, nowMono) {
      setRoute(routeActive ? null : { kind: "non_thread" }, nowWall, nowMono);
    }

    function closeOnIdlePolicyChange(mono, nextCapMs, nextPauseMs) {
      if (!state.openSpan) return;
      const oldIdle = effectiveIdleMs();
      const nextIdle =
        nextPauseMs > 0 && nextCapMs > 0
          ? Math.min(nextPauseMs, nextCapMs)
          : nextPauseMs > 0
            ? nextPauseMs
            : nextCapMs;
      const idleAge = mono - state.openSpan.lastActivityMono;
      const oldExpired = oldIdle > 0 && idleAge >= oldIdle;
      const nextExpired = nextIdle > 0 && idleAge >= nextIdle;
      if (!oldExpired && !nextExpired) return;

      const span = state.openSpan;
      const wasContinuation = span.continuation;
      const pausedKey = span.key;
      const closeEnd = oldExpired ? Math.min(mono, span.lastActivityMono + oldIdle) : mono;
      const nextPauseDriven = nextPauseMs > 0 && (nextCapMs === 0 || nextPauseMs <= nextCapMs);
      const reason = oldExpired
        ? idleCloseReason()
        : nextPauseDriven
          ? "inactivity_pause"
          : "idle_capped";
      const committed = closeOpenSpan(closeEnd, reason, true);
      state.awaitingHumanResume = true;
      if (oldExpired ? isInactivityPauseDriven() : nextPauseDriven) {
        pausedVisitKey = pausedKey;
        pausedVisitContinued = Boolean(wasContinuation || committed);
      } else {
        clearPausedVisit();
      }
    }

    function setIdleCapMinutes(minutes, nowWall, nowMono) {
      if (state.disposed) return;
      const nextCapMs = resolveCapMs(minutes, undefined);
      const ts = resolveTimestamps(nowWall, nowMono);
      if (ts) {
        observe(ts.wall, ts.mono);
        closeOnIdlePolicyChange(ts.mono, nextCapMs, inactivityPauseMs);
      }
      capMs = nextCapMs;
    }

    function setInactivityPauseMs(ms, nowWall, nowMono) {
      if (state.disposed) return;
      const nextPauseMs = resolveInactivityPauseMs(ms);
      const ts = resolveTimestamps(nowWall, nowMono);
      if (ts) {
        observe(ts.wall, ts.mono);
        closeOnIdlePolicyChange(ts.mono, capMs, nextPauseMs);
      }
      inactivityPauseMs = nextPauseMs;
    }

    function noteActivity(nowWall, nowMono) {
      if (state.disposed) return;
      if (!state.focused || !state.visible) return;
      const ts = resolveTimestamps(nowWall, nowMono);
      if (!ts) return;
      observe(ts.wall, ts.mono);

      const prevHumanMono = lastHumanMono;
      const wasSuspended = state.suspended;
      const wasAwaiting = state.awaitingHumanResume;
      const exceededSessionCap =
        capMs > 0 && prevHumanMono !== null && ts.mono >= prevHumanMono && ts.mono - prevHumanMono >= capMs;
      const sameVisitResume =
        !wasSuspended &&
        pausedVisitKey !== null &&
        state.target !== null &&
        state.target.key === pausedVisitKey &&
        !exceededSessionCap;
      const resumedContinuation = sameVisitResume ? pausedVisitContinued : false;

      lastHumanMono = ts.mono;
      clearPausedVisit();
      if (wasSuspended) state.suspended = false;
      if (wasAwaiting) state.awaitingHumanResume = false;
      if ((wasSuspended || wasAwaiting) && isEligible() && !state.openSpan) {
        openNewSpan(ts.wall, ts.mono, resumedContinuation, ts.mono);
        return;
      }

      if (!state.openSpan) return;

      const idleLimit = effectiveIdleMs();
      // Split idle gap BEFORE updating lastActivityMono so returning after idle never wipes out the pause/cap
      if (idleLimit > 0 && ts.mono - state.openSpan.lastActivityMono > idleLimit) {
        const prevActivity = state.openSpan.lastActivityMono;
        const wasContinuation = state.openSpan.continuation;
        const cappedEnd = prevActivity + idleLimit;
        const committed = closeOpenSpan(cappedEnd, idleCloseReason(), true);
        state.awaitingHumanResume = false;
        const longCapExceeded = capMs > 0 && ts.mono - prevActivity >= capMs;
        const nextCont = isInactivityPauseDriven() && !longCapExceeded ? wasContinuation || committed : false;
        if (isEligible()) {
          openNewSpan(ts.wall, ts.mono, nextCont, ts.mono);
        }
        return;
      }

      if (ts.mono - state.openSpan.lastActivityMono >= activityThrottleMs) {
        state.openSpan.lastActivityMono = ts.mono;
      }
    }

    function isWindowActive() {
      return !state.disposed && state.focused && state.visible;
    }

    function isAwaitingHumanResume() {
      return !state.disposed && state.awaitingHumanResume;
    }

    function isIdlePaused(nowMono) {
      if (
        state.disposed ||
        !state.enabled ||
        !state.focused ||
        !state.visible ||
        state.suspended ||
        !state.target ||
        !isRouteCompatibleWithTarget(state.route, state.target)
      ) {
        return false;
      }
      if (state.awaitingHumanResume) return true;
      if (!state.openSpan) return false;
      const idleLimit = effectiveIdleMs();
      if (idleLimit <= 0) return false;
      const mono =
        nowMono !== undefined
          ? nowMono
          : typeof performance !== "undefined" && typeof performance.now === "function"
            ? performance.now()
            : state.openSpan.lastSeenMono;
      if (!Number.isFinite(mono)) return false;
      return mono - state.openSpan.lastActivityMono >= idleLimit;
    }

    function flush(reason, nowWall, nowMono) {
      if (state.disposed) return;
      const ts = resolveTimestamps(nowWall, nowMono);
      if (!ts) return;
      observe(ts.wall, ts.mono);
      if (!state.openSpan) return;

      const prevActivity = state.openSpan.lastActivityMono;
      const wasContinuation = state.openSpan.continuation;
      const prevKey = state.openSpan.key;
      const flushReason = typeof reason === "string" && reason ? reason : "flush";
      const committed = closeOpenSpan(ts.mono, flushReason, false);
      if (isEligible()) {
        openNewSpan(ts.wall, ts.mono, wasContinuation || committed, prevActivity);
      } else if (state.awaitingHumanResume && isInactivityPauseDriven()) {
        pausedVisitKey = prevKey;
        pausedVisitContinued = Boolean(wasContinuation || committed);
      }
    }

    function dispose() {
      state.disposed = true;
      state.openSpan = null;
      clearPausedVisit();
    }

    function getLiveElapsedMs(nowMono, keyFilter) {
      if (state.disposed || !state.openSpan) return 0;
      if (typeof keyFilter === "string" && keyFilter && state.openSpan.key !== keyFilter) {
        return 0;
      }
      const mono =
        nowMono !== undefined
          ? nowMono
          : typeof performance !== "undefined" && typeof performance.now === "function"
            ? performance.now()
            : state.openSpan.lastSeenMono;
      if (!Number.isFinite(mono) || mono <= state.openSpan.startMono) return 0;
      const idleLimit = effectiveIdleMs();
      const effectiveEnd =
        idleLimit > 0 ? Math.min(mono, state.openSpan.lastActivityMono + idleLimit) : mono;
      return Math.max(0, Math.round(effectiveEnd - state.openSpan.startMono));
    }

    function getLiveTodayElapsedMs(nowWall, nowMono, keyFilter) {
      if (state.disposed || !state.openSpan) return 0;
      const span = state.openSpan;
      if (typeof keyFilter === "string" && keyFilter && span.key !== keyFilter) {
        return 0;
      }
      const wall = nowWall !== undefined ? nowWall : Date.now();
      const mono =
        nowMono !== undefined
          ? nowMono
          : typeof performance !== "undefined" && typeof performance.now === "function"
            ? performance.now()
            : span.lastSeenMono;
      if (!Number.isFinite(wall) || !Number.isFinite(mono) || mono <= span.startMono) {
        return 0;
      }
      const idleLimit = effectiveIdleMs();
      const effectiveEndMono =
        idleLimit > 0 ? Math.min(mono, span.lastActivityMono + idleLimit) : mono;
      const durationMs = Math.max(0, Math.round(effectiveEndMono - span.startMono));
      if (durationMs <= 0) return 0;

      const startedWallMs = Math.round(span.startMono + span.offsetMs);
      const endedWallMs = startedWallMs + durationMs;
      const nowDate = new Date(wall);
      const y = nowDate.getFullYear();
      const m = nowDate.getMonth();
      const d = nowDate.getDate();
      const todayStartWallMs = new Date(y, m, d, 0, 0, 0, 0).getTime();
      const tomorrowStartWallMs = new Date(y, m, d + 1, 0, 0, 0, 0).getTime();
      const clippedStart = Math.max(startedWallMs, todayStartWallMs);
      const clippedEnd = Math.min(endedWallMs, tomorrowStartWallMs);
      return Math.max(0, Math.round(clippedEnd - clippedStart));
    }

    function getState() {
      return {
        ...state,
        inactivityPauseMs,
        effectiveIdleMs: effectiveIdleMs(),
        route: state.route ? { ...state.route } : null,
        target: state.target ? { ...state.target } : null,
        openSpan: state.openSpan
          ? {
              ...state.openSpan,
              identity: state.openSpan.identity ? { ...state.openSpan.identity } : null,
            }
          : null,
      };
    }

    return {
      setTarget,
      promoteDraftTarget,
      clearTarget,
      setModel,
      setFocused,
      setVisible,
      setEnabled,
      setSuspended,
      setRoute,
      setRouteActive,
      setIdleCapMinutes,
      setInactivityPauseMs,
      noteActivity,
      isWindowActive,
      isAwaitingHumanResume,
      isIdlePaused,
      flush,
      dispose,
      getLiveElapsedMs,
      getLiveTodayElapsedMs,
      getState,
    };
  }

  /**
   * Resolve sorted day keys included in range ("today" | "7d" | "30d" | "all") using calendar arithmetic.
   */
  function dayRangeKeys(range, todayKey, indexedDays) {
    const safeToday = isValidDayKey(todayKey) ? todayKey : localDayKey(Date.now());
    if (range === "today") {
      return [safeToday];
    }
    if (range === "7d") {
      const out = [];
      for (let i = 6; i >= 0; i -= 1) {
        out.push(shiftLocalDayKey(safeToday, -i));
      }
      return out;
    }
    if (range === "30d") {
      const out = [];
      for (let i = 29; i >= 0; i -= 1) {
        out.push(shiftLocalDayKey(safeToday, -i));
      }
      return out;
    }

    // "all" (or fallback)
    const validIndexed = (Array.isArray(indexedDays) ? indexedDays : [])
      .filter(isValidDayKey)
      .sort();
    if (validIndexed.length === 0) {
      return [safeToday];
    }
    const startKey = validIndexed[0];
    const lastIndexed = validIndexed[validIndexed.length - 1];
    const endKey = lastIndexed > safeToday ? lastIndexed : safeToday;
    const spanCount = calendarDayDiffInclusive(startKey, endKey);

    if (spanCount > 0 && spanCount <= MAX_ALL_RANGE_DAYS) {
      const out = [];
      for (let i = 0; i < spanCount; i += 1) {
        out.push(shiftLocalDayKey(startKey, i));
      }
      return out;
    }

    return Array.from(new Set([...validIndexed, safeToday])).sort();
  }

  function normalizeBucketMap(buckets) {
    const map = new Map();
    if (Array.isArray(buckets)) {
      for (const b of buckets) {
        if (b && typeof b === "object" && isValidDayKey(b.day)) {
          map.set(b.day, b);
        }
      }
    } else if (buckets && typeof buckets === "object") {
      for (const [k, b] of Object.entries(buckets)) {
        const day = isValidDayKey(b?.day) ? b.day : k;
        if (b && typeof b === "object" && isValidDayKey(day)) {
          map.set(day, b);
        }
      }
    }
    return map;
  }

  function isNonEmptyBucket(b) {
    if (!b || typeof b !== "object") return false;
    if (Number.isFinite(b.totalMs) && b.totalMs > 0) return true;
    if (Number.isFinite(b.commits) && b.commits > 0) return true;
    if (b.threads && typeof b.threads === "object" && !Array.isArray(b.threads)) {
      for (const entry of Object.values(b.threads)) {
        if (entry && typeof entry === "object" && ((entry.ms || 0) > 0 || (entry.visits || 0) > 0)) {
          return true;
        }
      }
    }
    if (Array.isArray(b.hourlyMs) && b.hourlyMs.some((v) => Number.isFinite(v) && v > 0)) {
      return true;
    }
    return false;
  }

  const PROJECT_COLOR_COUNT = 8;
  const MAX_VISIBLE_CHART_PROJECTS = 6;
  const UNASSIGNED_PROJECT_KEY = "__unassigned__";
  const OTHER_PROJECT_KEY = "__other__";
  const LEGACY_SERIES_KEY = "__legacy__";
  const NICE_DURATION_STEPS_MS = Object.freeze([
    60_000,          // 1m
    120_000,         // 2m
    300_000,         // 5m
    600_000,         // 10m
    900_000,         // 15m
    1_200_000,       // 20m
    1_800_000,       // 30m
    3_600_000,       // 1h
    7_200_000,       // 2h
    10_800_000,      // 3h
    14_400_000,      // 4h
    21_600_000,      // 6h
    28_800_000,      // 8h
    43_200_000,      // 12h
    57_600_000,      // 16h
    86_400_000,      // 24h
    129_600_000,     // 36h
    172_800_000,     // 48h
    259_200_000,     // 72h
    345_600_000,     // 96h
    432_000_000,     // 120h
    604_800_000,     // 168h
    864_000_000,     // 240h
    1_296_000_000,   // 360h
    1_800_000_000,   // 500h
    2_592_000_000,   // 720h
  ]);

  function buildThreadLookup(metaMap, liveThreads, liveProjects) {
    const meta = metaMap && typeof metaMap === "object" && !Array.isArray(metaMap) ? metaMap : {};
    const liveThreadsByKey = new Map();
    if (Array.isArray(liveThreads)) {
      for (const lt of liveThreads) {
        if (
          lt &&
          typeof lt.environmentId === "string" &&
          lt.environmentId &&
          typeof lt.threadId === "string" &&
          lt.threadId
        ) {
          const k = `${encodeURIComponent(lt.environmentId)}/${encodeURIComponent(lt.threadId)}`;
          liveThreadsByKey.set(k, lt);
        }
      }
    }

    const liveProjByEnvAndId = new Map();
    const liveProjById = new Map();
    if (Array.isArray(liveProjects)) {
      for (const lp of liveProjects) {
        if (lp && typeof lp.projectId === "string" && lp.projectId) {
          if (typeof lp.environmentId === "string" && lp.environmentId) {
            liveProjByEnvAndId.set(`${lp.environmentId}\0${lp.projectId}`, lp);
          }
          if (!liveProjById.has(lp.projectId)) {
            liveProjById.set(lp.projectId, lp);
          }
        }
      }
    }
    return { meta, liveThreadsByKey, liveProjByEnvAndId, liveProjById };
  }

  function resolveThreadProject(tKey, lookup) {
    const lt = lookup.liveThreadsByKey.get(tKey) || null;
    const rawMe = safeGetOwn(lookup.meta, tKey);
    const me = rawMe && typeof rawMe === "object" ? rawMe : null;
    const decoded = decodeCanonicalKey(tKey);

    const environmentId =
      (typeof lt?.environmentId === "string" && lt.environmentId) ||
      (typeof me?.environmentId === "string" && me.environmentId) ||
      decoded.environmentId ||
      null;
    const threadId =
      (typeof lt?.threadId === "string" && lt.threadId) ||
      (typeof me?.threadId === "string" && me.threadId) ||
      decoded.threadId ||
      null;
    const projectId =
      (typeof lt?.projectId === "string" && lt.projectId) ||
      (typeof me?.projectId === "string" && me.projectId) ||
      null;

    const lp =
      (environmentId && projectId
        ? lookup.liveProjByEnvAndId.get(`${environmentId}\0${projectId}`)
        : null) ||
      (projectId ? lookup.liveProjById.get(projectId) : null) ||
      null;

    const projectTitle =
      (typeof lp?.title === "string" && lp.title.trim()) ||
      (typeof me?.projectTitle === "string" && me.projectTitle.trim()) ||
      projectId ||
      null;

    const title =
      (typeof lt?.title === "string" && lt.title.trim()) ||
      (typeof me?.title === "string" && me.title.trim()) ||
      threadId ||
      (tKey.startsWith("raw:") ? tKey.slice(4) : tKey);

    const model =
      (typeof lt?.model === "string" && lt.model.trim()) ||
      (typeof me?.model === "string" && me.model.trim()) ||
      null;

    const driver = (typeof me?.driver === "string" && me.driver.trim()) || null;
    const openable = Boolean(environmentId && threadId);
    const projectKey = projectId
      ? environmentId
        ? `${environmentId}:${projectId}`
        : projectId
      : UNASSIGNED_PROJECT_KEY;

    return {
      environmentId,
      threadId,
      projectId,
      projectKey,
      projectTitle,
      title,
      model,
      driver,
      openable,
    };
  }

  /**
   * Aggregate DayBuckets + meta + live threads/projects into dashboard view models.
   */
  function aggregateBuckets(buckets, metaMap, liveThreads, liveProjects, opts) {
    const bucketMap = normalizeBucketMap(buckets);
    const lookup = buildThreadLookup(metaMap, liveThreads, liveProjects);
    const options = opts && typeof opts === "object" ? opts : {};
    const todayKey = isValidDayKey(options.todayKey) ? options.todayKey : localDayKey(Date.now());
    const projectFilter =
      typeof options.projectKey === "string" && options.projectKey.trim()
        ? options.projectKey.trim()
        : null;

    const allKnownDaysSet = new Set();
    for (const [d, b] of bucketMap.entries()) {
      if (isNonEmptyBucket(b)) {
        allKnownDaysSet.add(d);
      }
    }
    const allKnownDays = Array.from(allKnownDaysSet).sort();

    let selectedDays;
    if (Array.isArray(options.dayKeys) && options.dayKeys.length > 0) {
      selectedDays = options.dayKeys.filter(isValidDayKey).sort();
    } else if (typeof options.range === "string" && options.range) {
      selectedDays = dayRangeKeys(options.range, todayKey, allKnownDays);
    } else {
      selectedDays = Array.from(bucketMap.keys()).sort();
      if (selectedDays.length === 0) selectedDays = [todayKey];
    }

    let unfilteredTotalMs = 0;
    let totalMs = 0;
    let activeDays = 0;
    let totalCommits = 0;
    const dailySeries = [];
    const hourlySeries = new Array(24).fill(0);
    const threadAcc = new Map();
    const filteredModelAcc = new Map();
    const modelAcc = new Map();
    const resolvedCache = new Map();
    const resolveCached = (tKey) => {
      let info = resolvedCache.get(tKey);
      if (!info) {
        info = resolveThreadProject(tKey, lookup);
        resolvedCache.set(tKey, info);
      }
      return info;
    };

    for (const day of selectedDays) {
      const b = bucketMap.get(day);
      const bucketTotalMs = Number.isFinite(b?.totalMs) && b.totalMs > 0 ? Math.round(b.totalMs) : 0;
      const dayCommits = Number.isFinite(b?.commits) && b.commits > 0 ? Math.trunc(b.commits) : 0;

      unfilteredTotalMs += bucketTotalMs;
      totalCommits += dayCommits;

      let dayFilteredMs = 0;
      if (!projectFilter) {
        totalMs += bucketTotalMs;
        if (bucketTotalMs > 0) activeDays += 1;
        dailySeries.push({ day, ms: bucketTotalMs, commits: dayCommits });
        if (Array.isArray(b?.hourlyMs)) {
          for (let h = 0; h < 24; h += 1) {
            const v = b.hourlyMs[h];
            if (Number.isFinite(v) && v > 0) {
              hourlySeries[h] += Math.round(v);
            }
          }
        }
      }

      let bucketModelSum = 0;
      if (b?.models && typeof b.models === "object" && !Array.isArray(b.models)) {
        for (const [mName, mMs] of Object.entries(b.models)) {
          if (mName && Number.isFinite(mMs) && mMs > 0) {
            const rounded = Math.round(mMs);
            modelAcc.set(mName, (modelAcc.get(mName) || 0) + rounded);
            bucketModelSum += rounded;
          }
        }
      }

      if (b?.threads && typeof b.threads === "object" && !Array.isArray(b.threads)) {
        for (const [tKey, entry] of Object.entries(b.threads)) {
          if (!entry || typeof entry !== "object") continue;
          const ms = Number.isFinite(entry.ms) && entry.ms > 0 ? Math.round(entry.ms) : 0;
          const visits = Number.isFinite(entry.visits) && entry.visits > 0 ? Math.trunc(entry.visits) : 0;
          const firstAt = Number.isFinite(entry.firstAt) && entry.firstAt > 0 ? Math.round(entry.firstAt) : 0;
          const lastAt = Number.isFinite(entry.lastAt) && entry.lastAt > 0 ? Math.round(entry.lastAt) : 0;
          if (ms <= 0 && visits <= 0) continue;

          const cur = threadAcc.get(tKey);
          if (!cur) {
            threadAcc.set(tKey, { key: tKey, ms, visits, firstAt, lastAt });
          } else {
            cur.ms += ms;
            cur.visits += visits;
            if (firstAt > 0) cur.firstAt = cur.firstAt > 0 ? Math.min(cur.firstAt, firstAt) : firstAt;
            if (lastAt > 0) cur.lastAt = cur.lastAt > 0 ? Math.max(cur.lastAt, lastAt) : lastAt;
          }

          if (projectFilter) {
            const info = resolveCached(tKey);
            if (info.projectKey === projectFilter) {
              dayFilteredMs += ms;
              if (entry.hourly && typeof entry.hourly === "object" && !Array.isArray(entry.hourly)) {
                for (const [hKey, hMs] of Object.entries(entry.hourly)) {
                  const hNum = Number(hKey);
                  if (Number.isInteger(hNum) && hNum >= 0 && hNum < 24 && Number.isFinite(hMs) && hMs > 0) {
                    hourlySeries[hNum] += Math.round(hMs);
                  }
                }
              }
              let entryModelSum = 0;
              if (entry.models && typeof entry.models === "object" && !Array.isArray(entry.models)) {
                for (const [mName, mMs] of Object.entries(entry.models)) {
                  if (typeof mName === "string" && mName.trim() && Number.isFinite(mMs) && mMs > 0) {
                    const cleanM = mName.trim();
                    const roundedM = Math.round(mMs);
                    filteredModelAcc.set(cleanM, (filteredModelAcc.get(cleanM) || 0) + roundedM);
                    entryModelSum += roundedM;
                  }
                }
              }
              if (entryModelSum < ms) {
                const rem = ms - entryModelSum;
                const fallbackModel = info.model || "unknown";
                filteredModelAcc.set(fallbackModel, (filteredModelAcc.get(fallbackModel) || 0) + rem);
              }
            }
          }

          // Fallback model attribution if synthetic/repaired bucket omitted bucket-level models map
          if (bucketModelSum === 0 && ms > 0) {
            let entryModelSum = 0;
            if (entry.models && typeof entry.models === "object" && !Array.isArray(entry.models)) {
              for (const [mName, mMs] of Object.entries(entry.models)) {
                if (typeof mName === "string" && mName.trim() && Number.isFinite(mMs) && mMs > 0) {
                  const cleanM = mName.trim();
                  const roundedM = Math.round(mMs);
                  modelAcc.set(cleanM, (modelAcc.get(cleanM) || 0) + roundedM);
                  entryModelSum += roundedM;
                }
              }
            }
            if (entryModelSum === 0) {
              const info = resolveCached(tKey);
              const fallbackModel = info.model || "unknown";
              modelAcc.set(fallbackModel, (modelAcc.get(fallbackModel) || 0) + ms);
            }
          }
        }
      }

      if (projectFilter) {
        totalMs += dayFilteredMs;
        if (dayFilteredMs > 0) activeDays += 1;
        dailySeries.push({ day, ms: dayFilteredMs, commits: dayCommits });
      }
    }

    // Daily average bounded strictly from actual non-empty buckets so pre-install or dangling days never dilute average
    const firstTrackedDay = allKnownDays.length > 0 ? allKnownDays[0] : null;

    let calendarDaysInRange = 0;
    let avgDailyMs = 0;
    if (firstTrackedDay && selectedDays.length > 0) {
      const rangeStart = selectedDays[0];
      const rangeEnd = selectedDays[selectedDays.length - 1];
      const effectiveStart = firstTrackedDay > rangeStart ? firstTrackedDay : rangeStart;
      const effectiveEnd = rangeEnd > todayKey ? todayKey : rangeEnd;
      if (effectiveStart <= effectiveEnd) {
        calendarDaysInRange = calendarDayDiffInclusive(effectiveStart, effectiveEnd);
        avgDailyMs = calendarDaysInRange > 0 ? Math.floor(totalMs / calendarDaysInRange) : 0;
      }
    }

    const byThread = [];
    const projectAcc = new Map();

    for (const [tKey, rec] of threadAcc.entries()) {
      const info = resolveCached(tKey);
      const projKey = info.projectKey;

      const curProj = projectAcc.get(projKey);
      if (!curProj) {
        projectAcc.set(projKey, {
          key: projKey,
          environmentId: info.projectId ? info.environmentId : null,
          projectId: info.projectId,
          title: info.projectTitle,
          ms: rec.ms,
          visits: rec.visits,
          threadCount: rec.ms > 0 ? 1 : 0,
          lastAt: rec.lastAt,
        });
      } else {
        curProj.ms += rec.ms;
        curProj.visits += rec.visits;
        if (rec.ms > 0) curProj.threadCount += 1;
        if (rec.lastAt > curProj.lastAt) curProj.lastAt = rec.lastAt;
        if (!curProj.title && info.projectTitle) curProj.title = info.projectTitle;
      }

      if (!projectFilter || projKey === projectFilter) {
        byThread.push({
          key: tKey,
          environmentId: info.environmentId,
          threadId: info.threadId,
          projectId: info.projectId,
          projectKey: projKey,
          title: info.title,
          projectTitle: info.projectTitle,
          model: info.model,
          driver: info.driver,
          openable: info.openable,
          ms: rec.ms,
          visits: rec.visits,
          firstAt: rec.firstAt,
          lastAt: rec.lastAt,
          share: totalMs > 0 ? rec.ms / totalMs : 0,
        });
      }
    }

    byThread.sort((a, b) => b.ms - a.ms || b.lastAt - a.lastAt || a.key.localeCompare(b.key));

    const projectShareDenom = unfilteredTotalMs > 0 ? unfilteredTotalMs : totalMs;
    const byProject = Array.from(projectAcc.values())
      .map((p) => ({
        ...p,
        share: projectShareDenom > 0 ? p.ms / projectShareDenom : 0,
      }))
      .sort((a, b) => b.ms - a.ms || b.lastAt - a.lastAt || a.key.localeCompare(b.key));

    const activeModelAcc = projectFilter ? filteredModelAcc : modelAcc;
    const byModel = Array.from(activeModelAcc.entries())
      .filter(([, ms]) => ms > 0)
      .map(([model, ms]) => ({
        key: model,
        model,
        ms,
        share: totalMs > 0 ? ms / totalMs : 0,
      }))
      .sort((a, b) => b.ms - a.ms || a.model.localeCompare(b.model));

    const threadCount = byThread.filter((t) => t.ms > 0).length;

    return {
      totalMs,
      unfilteredTotalMs,
      avgDailyMs,
      activeDays,
      calendarDaysInRange,
      threadCount,
      totalCommits,
      dailySeries,
      hourlySeries,
      byThread,
      byProject,
      byModel,
    };
  }

  /**
   * Calendar period helpers (Monday-start weeks, clipped month weeks, DST-safe).
   */
  function dayOfWeekMon0(dayKey) {
    const parts = parseDayKeyParts(dayKey);
    if (!parts) return 0;
    const dt = new Date(Date.UTC(parts.y, parts.m, parts.d));
    dt.setUTCFullYear(parts.y, parts.m, parts.d);
    return (dt.getUTCDay() + 6) % 7; // Mon=0 .. Sun=6
  }

  function startOfWeekKey(dayKey) {
    if (!isValidDayKey(dayKey)) return localDayKey(Date.now());
    return shiftLocalDayKey(dayKey, -dayOfWeekMon0(dayKey));
  }

  function startOfMonthKey(dayKey) {
    const parts = parseDayKeyParts(dayKey);
    if (!parts) return localDayKey(Date.now());
    return `${parts.y}-${String(parts.m + 1).padStart(2, "0")}-01`;
  }

  function endOfMonthKey(dayKey) {
    const parts = parseDayKeyParts(dayKey);
    if (!parts) return localDayKey(Date.now());
    const dt = new Date(Date.UTC(parts.y, parts.m + 1, 0));
    dt.setUTCFullYear(parts.y, parts.m + 1, 0);
    const y = dt.getUTCFullYear();
    const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
    const d = String(dt.getUTCDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  function monthWeeks(dayKey) {
    const monthStart = startOfMonthKey(dayKey);
    const monthEnd = endOfMonthKey(dayKey);
    const weeks = [];
    let curStart = monthStart;
    let index = 1;
    while (curStart <= monthEnd && index <= 7) {
      const dow = dayOfWeekMon0(curStart);
      const daysUntilSun = 6 - dow;
      const weekEndCandidate = shiftLocalDayKey(curStart, daysUntilSun);
      const curEnd = weekEndCandidate < monthEnd ? weekEndCandidate : monthEnd;
      const days = [];
      const count = calendarDayDiffInclusive(curStart, curEnd);
      for (let i = 0; i < count; i += 1) {
        days.push(shiftLocalDayKey(curStart, i));
      }
      weeks.push({
        index,
        startDay: curStart,
        endDay: curEnd,
        days,
        dayCount: days.length,
      });
      curStart = shiftLocalDayKey(curEnd, 1);
      index += 1;
    }
    return weeks;
  }

  function periodDayKeys(granularity, anchorDay, todayKey, allKnownDays) {
    const safeToday = isValidDayKey(todayKey) ? todayKey : localDayKey(Date.now());
    const safeAnchor = isValidDayKey(anchorDay) ? anchorDay : safeToday;
    if (granularity === "day") {
      return [safeAnchor];
    }
    if (granularity === "week") {
      const mon = startOfWeekKey(safeAnchor);
      const out = [];
      for (let i = 0; i < 7; i += 1) {
        out.push(shiftLocalDayKey(mon, i));
      }
      return out;
    }
    if (granularity === "month") {
      const mStart = startOfMonthKey(safeAnchor);
      const mEnd = endOfMonthKey(safeAnchor);
      const count = calendarDayDiffInclusive(mStart, mEnd);
      const out = [];
      for (let i = 0; i < count; i += 1) {
        out.push(shiftLocalDayKey(mStart, i));
      }
      return out;
    }
    return dayRangeKeys("all", safeToday, allKnownDays);
  }

  function existsLocally(dayKey) {
    const p = parseDayKeyParts(dayKey);
    if (!p) return false;
    const dt = new Date(p.y, p.m, p.d, 12, 0, 0, 0);
    dt.setFullYear(p.y, p.m, p.d);
    return dt.getFullYear() === p.y && dt.getMonth() === p.m && dt.getDate() === p.d;
  }

  function shiftPeriod(granularity, anchorDay, delta, todayKey) {
    const safeToday = isValidDayKey(todayKey) ? todayKey : localDayKey(Date.now());
    const safeAnchor = isValidDayKey(anchorDay) ? anchorDay : safeToday;
    const step = Number.isFinite(delta) ? Math.trunc(delta) : 0;
    if (step === 0 || granularity === "all") return safeToday;

    if (granularity === "day") {
      const dir = step > 0 ? 1 : -1;
      let next = shiftLocalDayKey(safeAnchor, step);
      // Skip nonexistent local civil dates (e.g. Pacific/Apia 2011-12-30) when stepping Day by Day
      for (let guard = 0; guard < 3 && !existsLocally(next); guard += 1) {
        next = shiftLocalDayKey(next, dir);
      }
      return next > safeToday ? safeToday : next;
    }
    if (granularity === "week") {
      const nextMon = shiftLocalDayKey(startOfWeekKey(safeAnchor), step * 7);
      const curMon = startOfWeekKey(safeToday);
      if (nextMon >= curMon) return safeToday;
      return nextMon;
    }
    if (granularity === "month") {
      const parts = parseDayKeyParts(safeAnchor);
      const todayParts = parseDayKeyParts(safeToday);
      if (!parts || !todayParts) return safeToday;
      const dt = new Date(Date.UTC(parts.y, parts.m + step, 1));
      dt.setUTCFullYear(parts.y, parts.m + step, 1);
      const nextKey = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-01`;
      const curMonthStart = startOfMonthKey(safeToday);
      if (nextKey >= curMonthStart) return safeToday;
      return nextKey;
    }
    return safeToday;
  }

  function niceDurationTicks(maxMs, defaultTopMs) {
    const fallbackTop = Number.isFinite(defaultTopMs) && defaultTopMs > 0 ? defaultTopMs : 3_600_000;
    if (!Number.isFinite(maxMs) || maxMs <= 0) {
      const step = Math.round(fallbackTop / 2);
      return { yMax: step * 2, step, ticks: [0, step, step * 2] };
    }
    for (const candidate of NICE_DURATION_STEPS_MS) {
      if (candidate * 2 >= maxMs) {
        return { yMax: candidate * 2, step: candidate, ticks: [0, candidate, candidate * 2] };
      }
    }
    let step = NICE_DURATION_STEPS_MS[NICE_DURATION_STEPS_MS.length - 1];
    while (step * 2 < maxMs) {
      step *= 2;
    }
    return { yMax: step * 2, step, ticks: [0, step, step * 2] };
  }

  /**
   * Compact duration formatter for Y-axis ticks & legend chips (rounds down, prevents layout reflow).
   */
  function formatCompactDuration(ms, lang) {
    const isZh = typeof lang === "string" && lang.toLowerCase().startsWith("zh");
    const safeMs = Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0;
    const totalSec = Math.floor(safeMs / 1000);
    if (totalSec === 0) return "0";
    if (totalSec < 60) {
      return isZh ? `${totalSec}秒` : `${totalSec}s`;
    }
    const totalMin = Math.floor(totalSec / 60);
    if (totalMin < 60) {
      return isZh ? `${totalMin}分` : `${totalMin}m`;
    }
    const hours = Math.floor(totalMin / 60);
    const mins = totalMin % 60;
    if (mins === 0) {
      return isZh ? `${hours}小时` : `${hours}h`;
    }
    return isZh ? `${hours}小时${mins}分` : `${hours}h ${mins}m`;
  }

  /**
   * Assign stable color slots (1..8) by all-time project rank across all loaded buckets.
   */
  function rankProjectColors(buckets, metaMap, liveThreads, liveProjects) {
    const bucketMap = normalizeBucketMap(buckets);
    const lookup = buildThreadLookup(metaMap, liveThreads, liveProjects);
    const totals = new Map();
    const resolvedCache = new Map();

    for (const b of bucketMap.values()) {
      if (!b?.threads || typeof b.threads !== "object" || Array.isArray(b.threads)) continue;
      for (const [tKey, entry] of Object.entries(b.threads)) {
        if (!entry || typeof entry !== "object") continue;
        const ms = Number.isFinite(entry.ms) && entry.ms > 0 ? Math.round(entry.ms) : 0;
        if (ms <= 0) continue;
        let info = resolvedCache.get(tKey);
        if (!info) {
          info = resolveThreadProject(tKey, lookup);
          resolvedCache.set(tKey, info);
        }
        if (info.projectKey === UNASSIGNED_PROJECT_KEY) continue;
        const lastAt = Number.isFinite(entry.lastAt) && entry.lastAt > 0 ? Math.round(entry.lastAt) : 0;
        const cur = totals.get(info.projectKey);
        if (!cur) {
          totals.set(info.projectKey, { key: info.projectKey, ms, lastAt });
        } else {
          cur.ms += ms;
          if (lastAt > cur.lastAt) cur.lastAt = lastAt;
        }
      }
    }

    const ranked = Array.from(totals.values()).sort(
      (a, b) => b.ms - a.ms || b.lastAt - a.lastAt || a.key.localeCompare(b.key),
    );
    const slotMap = {};
    for (let i = 0; i < Math.min(PROJECT_COLOR_COUNT, ranked.length); i += 1) {
      safeSetOwn(slotMap, ranked[i].key, i + 1);
    }
    return slotMap;
  }

  const EN_MONTH_SHORT = Object.freeze([
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
  ]);
  const EN_WEEKDAY_SHORT = Object.freeze(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]);
  const ZH_WEEKDAY_SHORT = Object.freeze(["周一", "周二", "周三", "周四", "周五", "周六", "周日"]);

  function formatShortDate(dayKey, isZh) {
    const p = parseDayKeyParts(dayKey);
    if (!p) return dayKey;
    return isZh ? `${p.m + 1}月${p.d}日` : `${EN_MONTH_SHORT[p.m]} ${p.d}`;
  }

  function formatDateSpan(startKey, endKey, isZh) {
    const a = parseDayKeyParts(startKey);
    const b = parseDayKeyParts(endKey);
    if (!a || !b) return `${startKey}–${endKey}`;
    if (startKey === endKey) return formatShortDate(startKey, isZh);
    if (a.y === b.y && a.m === b.m) {
      return isZh
        ? `${a.m + 1}月${a.d}日–${b.d}日`
        : `${EN_MONTH_SHORT[a.m]} ${a.d}–${b.d}`;
    }
    return isZh
      ? `${a.m + 1}月${a.d}日–${b.m + 1}月${b.d}日`
      : `${EN_MONTH_SHORT[a.m]} ${a.d} – ${EN_MONTH_SHORT[b.m]} ${b.d}`;
  }

  /**
   * Build the complete pure view model for the unified Overview chart card.
   */
  function buildChartModel(buckets, metaMap, liveThreads, liveProjects, opts) {
    const bucketMap = normalizeBucketMap(buckets);
    const lookup = buildThreadLookup(metaMap, liveThreads, liveProjects);
    const options = opts && typeof opts === "object" ? opts : {};
    const isZh = typeof options.lang === "string" && options.lang.toLowerCase().startsWith("zh");
    const granularity =
      options.granularity === "day" ||
      options.granularity === "week" ||
      options.granularity === "month" ||
      options.granularity === "all"
        ? options.granularity
        : "week";
    const todayKey = isValidDayKey(options.todayKey) ? options.todayKey : localDayKey(Date.now());
    const anchorDay = isValidDayKey(options.anchorDay) ? options.anchorDay : todayKey;
    const currentHour =
      Number.isInteger(options.currentHour) && options.currentHour >= 0 && options.currentHour < 24
        ? options.currentHour
        : new Date().getHours();
    const soloKey =
      typeof options.soloKey === "string" && options.soloKey.trim()
        ? options.soloKey.trim()
        : null;
    const colorRanks =
      options.colorRanks && typeof options.colorRanks === "object" && !Array.isArray(options.colorRanks)
        ? options.colorRanks
        : rankProjectColors(buckets, metaMap, liveThreads, liveProjects);

    const allKnownDaysSet = new Set();
    for (const [d, b] of bucketMap.entries()) {
      if (isNonEmptyBucket(b)) allKnownDaysSet.add(d);
    }
    const allKnownDays = Array.from(allKnownDaysSet).sort();
    const firstTrackedDay = allKnownDays.length > 0 ? allKnownDays[0] : null;
    const lastTrackedDay = allKnownDays.length > 0 ? allKnownDays[allKnownDays.length - 1] : null;

    const periodDays = periodDayKeys(granularity, anchorDay, todayKey, allKnownDays);
    const periodStart = periodDays[0] || todayKey;
    const periodEnd = periodDays[periodDays.length - 1] || todayKey;

    const isCurrentPeriod =
      granularity === "all" ||
      (periodStart <= todayKey && todayKey <= periodEnd);
    const canPrev =
      granularity !== "all" && Boolean(firstTrackedDay && periodStart > firstTrackedDay);
    const canNext = granularity !== "all" && periodEnd < todayKey;

    let periodLabel = "";
    let backLabel = "";
    let prevLabel = "";
    let nextLabel = "";
    if (granularity === "day") {
      const dow = dayOfWeekMon0(anchorDay);
      const wd = isZh ? ZH_WEEKDAY_SHORT[dow] : EN_WEEKDAY_SHORT[dow];
      const dateStr = formatShortDate(anchorDay, isZh);
      periodLabel = isCurrentPeriod
        ? isZh
          ? `今天 · ${dateStr}`
          : `Today · ${dateStr}`
        : isZh
          ? `${wd} · ${dateStr}`
          : `${wd} · ${dateStr}`;
      backLabel = isZh ? "回到今天" : "Today";
      prevLabel = isZh ? "上一天" : "Previous day";
      nextLabel = isZh ? "下一天" : "Next day";
    } else if (granularity === "week") {
      const span = formatDateSpan(periodStart, periodEnd, isZh);
      periodLabel = isCurrentPeriod
        ? isZh
          ? `本周 · ${span}`
          : `This week · ${span}`
        : span;
      backLabel = isZh ? "回到本周" : "This week";
      prevLabel = isZh ? "上一周" : "Previous week";
      nextLabel = isZh ? "下一周" : "Next week";
    } else if (granularity === "month") {
      const p = parseDayKeyParts(anchorDay);
      const monthStr = p
        ? isZh
          ? `${p.y}年${p.m + 1}月`
          : `${EN_MONTH_SHORT[p.m]} ${p.y}`
        : anchorDay;
      periodLabel = isCurrentPeriod
        ? isZh
          ? `本月 · ${monthStr}`
          : `This month · ${monthStr}`
        : monthStr;
      backLabel = isZh ? "回到本月" : "This month";
      prevLabel = isZh ? "上个月" : "Previous month";
      nextLabel = isZh ? "下个月" : "Next month";
    } else {
      const firstP = firstTrackedDay ? parseDayKeyParts(firstTrackedDay) : null;
      if (firstP) {
        periodLabel = isZh
          ? `全部记录 · ${firstP.y}年${firstP.m + 1}月起`
          : `All time · Since ${EN_MONTH_SHORT[firstP.m]} ${firstP.y}`;
      } else {
        periodLabel = isZh ? "全部记录" : "All time";
      }
      backLabel = "";
      prevLabel = "";
      nextLabel = "";
    }

    const resolvedCache = new Map();
    const resolveCached = (tKey) => {
      let info = resolvedCache.get(tKey);
      if (!info) {
        info = resolveThreadProject(tKey, lookup);
        resolvedCache.set(tKey, info);
      }
      return info;
    };

    // Collect period-level project totals & titles across all days in the period
    const periodProjectAcc = new Map();
    const allKnownProjectTitle = new Map();
    const recordProjectMeta = (projKey, title, ms, lastAt) => {
      if (title && !allKnownProjectTitle.has(projKey)) {
        allKnownProjectTitle.set(projKey, title);
      }
      if (ms <= 0) return;
      const cur = periodProjectAcc.get(projKey);
      if (!cur) {
        periodProjectAcc.set(projKey, { key: projKey, title: title || null, ms, lastAt });
      } else {
        cur.ms += ms;
        if (lastAt > cur.lastAt) cur.lastAt = lastAt;
        if (!cur.title && title) cur.title = title;
      }
    };

    // Pre-scan all buckets for soloKey title fallback when soloed project has 0ms in current period
    if (soloKey && soloKey !== UNASSIGNED_PROJECT_KEY && soloKey !== OTHER_PROJECT_KEY) {
      for (const b of bucketMap.values()) {
        if (!b?.threads || typeof b.threads !== "object") continue;
        for (const tKey of Object.keys(b.threads)) {
          const info = resolveCached(tKey);
          if (info.projectKey === soloKey && info.projectTitle) {
            allKnownProjectTitle.set(soloKey, info.projectTitle);
            break;
          }
        }
        if (allKnownProjectTitle.has(soloKey)) break;
      }
    }

    for (const day of periodDays) {
      const b = bucketMap.get(day);
      if (!b?.threads || typeof b.threads !== "object" || Array.isArray(b.threads)) continue;
      for (const [tKey, entry] of Object.entries(b.threads)) {
        if (!entry || typeof entry !== "object") continue;
        const ms = Number.isFinite(entry.ms) && entry.ms > 0 ? Math.round(entry.ms) : 0;
        const lastAt = Number.isFinite(entry.lastAt) && entry.lastAt > 0 ? Math.round(entry.lastAt) : 0;
        if (ms <= 0) continue;
        const info = resolveCached(tKey);
        recordProjectMeta(info.projectKey, info.projectTitle, ms, lastAt);
      }
    }

    const periodProjectsSorted = Array.from(periodProjectAcc.values()).sort(
      (a, b) => b.ms - a.ms || b.lastAt - a.lastAt || a.key.localeCompare(b.key),
    );
    const namedProjects = periodProjectsSorted.filter((p) => p.key !== UNASSIGNED_PROJECT_KEY);
    const topNamed = namedProjects.slice(0, MAX_VISIBLE_CHART_PROJECTS);
    // Exclude soloKey from overflowNamed so a soloed overflow project is never double-counted in Other
    const overflowNamed = namedProjects
      .slice(MAX_VISIBLE_CHART_PROJECTS)
      .filter((p) => p.key !== soloKey);
    const topNamedKeys = new Set(topNamed.map((p) => p.key));
    const hasUnassigned = periodProjectAcc.has(UNASSIGNED_PROJECT_KEY);

    // Assign stable color slots to visible named projects + soloKey (if outside top 6)
    const usedSlots = new Set();
    const periodSlotMap = {};
    for (const p of topNamed) {
      const rankSlot = safeGetOwn(colorRanks, p.key);
      if (Number.isInteger(rankSlot) && rankSlot >= 1 && rankSlot <= PROJECT_COLOR_COUNT) {
        safeSetOwn(periodSlotMap, p.key, rankSlot);
        usedSlots.add(rankSlot);
      }
    }
    const assignSlotFor = (projKey) => {
      if (projKey === UNASSIGNED_PROJECT_KEY) return "unassigned";
      if (projKey === OTHER_PROJECT_KEY) return "other";
      const existing = safeGetOwn(periodSlotMap, projKey);
      if (existing) return existing;
      const rankSlot = safeGetOwn(colorRanks, projKey);
      if (Number.isInteger(rankSlot) && rankSlot >= 1 && rankSlot <= PROJECT_COLOR_COUNT) {
        safeSetOwn(periodSlotMap, projKey, rankSlot);
        usedSlots.add(rankSlot);
        return rankSlot;
      }
      for (let s = 1; s <= PROJECT_COLOR_COUNT; s += 1) {
        if (!usedSlots.has(s)) {
          usedSlots.add(s);
          safeSetOwn(periodSlotMap, projKey, s);
          return s;
        }
      }
      safeSetOwn(periodSlotMap, projKey, 1);
      return 1;
    };
    for (const p of topNamed) assignSlotFor(p.key);
    if (soloKey && soloKey !== UNASSIGNED_PROJECT_KEY && soloKey !== OTHER_PROJECT_KEY) {
      assignSlotFor(soloKey);
    }

    // Build series list for legend (ordered: topNamed -> soloKey if extra -> Other if overflow -> Unassigned if present)
    const series = [];
    for (const p of topNamed) {
      series.push({
        key: p.key,
        title: p.title || p.key,
        slot: assignSlotFor(p.key),
        ms: p.ms,
        isOther: false,
        isUnassigned: false,
      });
    }
    if (
      soloKey &&
      soloKey !== UNASSIGNED_PROJECT_KEY &&
      soloKey !== OTHER_PROJECT_KEY &&
      !topNamedKeys.has(soloKey)
    ) {
      const rec = periodProjectAcc.get(soloKey);
      series.push({
        key: soloKey,
        title: rec?.title || allKnownProjectTitle.get(soloKey) || soloKey,
        slot: assignSlotFor(soloKey),
        ms: rec ? rec.ms : 0,
        isOther: false,
        isUnassigned: false,
      });
    }
    if (overflowNamed.length > 0) {
      const otherMs = overflowNamed.reduce((acc, p) => acc + p.ms, 0);
      series.push({
        key: OTHER_PROJECT_KEY,
        title: isZh ? "其他" : "Other",
        slot: "other",
        ms: otherMs,
        isOther: true,
        isUnassigned: false,
      });
    }
    if (hasUnassigned || soloKey === UNASSIGNED_PROJECT_KEY) {
      const uRec = periodProjectAcc.get(UNASSIGNED_PROJECT_KEY);
      series.push({
        key: UNASSIGNED_PROJECT_KEY,
        title: isZh ? "未归属项目" : "No project",
        slot: "unassigned",
        ms: uRec ? uRec.ms : 0,
        isOther: false,
        isUnassigned: true,
      });
    }

    // Helper: accumulate threads across a list of dayKeys into { byProject, threadCount, totalBucketMs, legacyMs }
    const aggregateDaysForColumn = (daysList) => {
      const byProject = {};
      const activeThreads = new Set();
      let threadMsSum = 0;
      let bucketMsSum = 0;
      for (const d of daysList) {
        const b = bucketMap.get(d);
        if (!b) continue;
        const bMs = Number.isFinite(b.totalMs) && b.totalMs > 0 ? Math.round(b.totalMs) : 0;
        bucketMsSum += bMs;
        if (b.threads && typeof b.threads === "object" && !Array.isArray(b.threads)) {
          for (const [tKey, entry] of Object.entries(b.threads)) {
            if (!entry || typeof entry !== "object") continue;
            const ms = Number.isFinite(entry.ms) && entry.ms > 0 ? Math.round(entry.ms) : 0;
            if (ms <= 0) continue;
            const info = resolveCached(tKey);
            if (!soloKey || info.projectKey === soloKey) {
              activeThreads.add(tKey);
            }
            safeAddCount(byProject, info.projectKey, ms);
            threadMsSum += ms;
          }
        }
      }
      const legacyMs = Math.max(0, bucketMsSum - threadMsSum);
      return { byProject, threadCount: activeThreads.size, allTotalMs: threadMsSum + legacyMs, legacyMs };
    };

    // Build raw columns by granularity
    const rawColumns = [];
    let dayLegacyMode = "none";

    if (granularity === "day") {
      const b = bucketMap.get(anchorDay) || null;
      const hourByProj = Array.from({ length: 24 }, () => ({}));
      const hourThreads = Array.from({ length: 24 }, () => new Set());
      let hasAnyThreadHourly = false;

      if (b?.threads && typeof b.threads === "object" && !Array.isArray(b.threads)) {
        for (const [tKey, entry] of Object.entries(b.threads)) {
          if (!entry || typeof entry !== "object") continue;
          if (!entry.hourly || typeof entry.hourly !== "object" || Array.isArray(entry.hourly)) {
            continue;
          }
          const entryMs = Number.isFinite(entry.ms) && entry.ms > 0 ? Math.round(entry.ms) : 0;
          if (entryMs <= 0) continue;
          // Mirror storage.js:getDayBucket strict hourly sanitization for direct raw callers too
          const validHours = [];
          let entryHourlySum = 0;
          for (const [hKey, hMs] of Object.entries(entry.hourly)) {
            const cleanKey = typeof hKey === "string" ? hKey.trim() : "";
            const hNum = cleanKey ? Number(cleanKey) : NaN;
            if (
              Number.isInteger(hNum) &&
              hNum >= 0 &&
              hNum < 24 &&
              String(hNum) === cleanKey &&
              Number.isFinite(hMs)
            ) {
              const rounded = Math.round(hMs);
              if (rounded > 0) {
                validHours.push([hNum, rounded]);
                entryHourlySum += rounded;
              }
            }
          }
          if (validHours.length === 0 || entryHourlySum > entryMs) {
            continue;
          }
          const info = resolveCached(tKey);
          hasAnyThreadHourly = true;
          for (const [hNum, rounded] of validHours) {
            safeAddCount(hourByProj[hNum], info.projectKey, rounded);
            if (!soloKey || info.projectKey === soloKey) {
              hourThreads[hNum].add(tKey);
            }
          }
        }
      }

      let anyHourLegacy = false;
      const bucketTotalMs = Number.isFinite(b?.totalMs) && b.totalMs > 0 ? Math.round(b.totalMs) : 0;
      const hourAttrSums = new Array(24).fill(0);
      let totalAttrDayMs = 0;
      for (let h = 0; h < 24; h += 1) {
        let s = 0;
        for (const v of Object.values(hourByProj[h])) s += v;
        hourAttrSums[h] = s;
        totalAttrDayMs += s;
      }
      // Bound unattributed hourly legacy remainder by day total minus attributed time
      // so conflicting bucket.hourlyMs vs thread.hourly slots can never double-count totalMs.
      let remainingLegacyBudget = Math.max(0, bucketTotalMs - totalAttrDayMs);
      for (let h = 0; h < 24; h += 1) {
        const bp = hourByProj[h];
        const attrSum = hourAttrSums[h];
        const bHour =
          Array.isArray(b?.hourlyMs) && Number.isFinite(b.hourlyMs[h]) && b.hourlyMs[h] > 0
            ? Math.round(b.hourlyMs[h])
            : 0;
        const rawLegacy = Math.max(0, bHour - attrSum);
        const legacyMs = Math.min(rawLegacy, remainingLegacyBudget);
        remainingLegacyBudget -= legacyMs;
        if (legacyMs > 0) anyHourLegacy = true;
        const allTotalMs = attrSum + legacyMs;
        const hrPad = String(h).padStart(2, "0");
        const nextHrPad = String((h + 1) % 24).padStart(2, "0");
        const isCur = isCurrentPeriod && h === currentHour;
        const isFixedTick = h === 0 || h === 6 || h === 12 || h === 18;
        const showTick =
          isCur ||
          (isFixedTick && (!isCurrentPeriod || Math.abs(h - currentHour) > 1));
        const isFut = isCurrentPeriod && h > currentHour && allTotalMs === 0;
        rawColumns.push({
          key: `h-${h}`,
          hour: h,
          label: showTick ? hrPad : "",
          longLabel: `${hrPad}:00–${nextHrPad}:00`,
          isCurrent: isCur,
          isFuture: isFut,
          dayCount: 1,
          byProject: bp,
          threadCount: hourThreads[h].size,
          allTotalMs,
          legacyMs,
        });
      }

      if (!hasAnyThreadHourly && bucketTotalMs > 0) {
        dayLegacyMode = "full";
      } else if (anyHourLegacy) {
        dayLegacyMode = "partial";
      }
    } else if (granularity === "week") {
      for (let i = 0; i < periodDays.length; i += 1) {
        const d = periodDays[i];
        const aggCol = aggregateDaysForColumn([d]);
        const wd = isZh ? ZH_WEEKDAY_SHORT[i] : EN_WEEKDAY_SHORT[i];
        const dateStr = formatShortDate(d, isZh);
        rawColumns.push({
          key: d,
          label: wd,
          longLabel: `${wd} ${dateStr}`,
          isCurrent: d === todayKey,
          isFuture: d > todayKey && aggCol.allTotalMs === 0,
          dayCount: 1,
          byProject: aggCol.byProject,
          threadCount: aggCol.threadCount,
          allTotalMs: aggCol.allTotalMs,
          legacyMs: aggCol.legacyMs,
        });
      }
    } else if (granularity === "month") {
      const weeks = monthWeeks(anchorDay);
      for (const w of weeks) {
        const aggCol = aggregateDaysForColumn(w.days);
        const sP = parseDayKeyParts(w.startDay);
        const eP = parseDayKeyParts(w.endDay);
        const shortLabel =
          sP && eP ? (sP.d === eP.d ? String(sP.d) : `${sP.d}–${eP.d}`) : `W${w.index}`;
        const spanText = formatDateSpan(w.startDay, w.endDay, isZh);
        const weekPrefix = isZh ? `第${w.index}周` : `W${w.index}`;
        const partialSuffix =
          w.dayCount < 7 ? (isZh ? `（${w.dayCount} 天）` : ` (${w.dayCount}d)`) : "";
        rawColumns.push({
          key: `${w.startDay}_${w.endDay}`,
          label: shortLabel,
          longLabel: `${weekPrefix} · ${spanText}${partialSuffix}`,
          isCurrent: w.days.includes(todayKey),
          isFuture: w.startDay > todayKey && aggCol.allTotalMs === 0,
          dayCount: w.dayCount,
          byProject: aggCol.byProject,
          threadCount: aggCol.threadCount,
          allTotalMs: aggCol.allTotalMs,
          legacyMs: aggCol.legacyMs,
        });
      }
    } else {
      // "all": calendar months from first tracked month to current/latest month; years if > 24 months
      const startParts = parseDayKeyParts(firstTrackedDay || todayKey);
      const endKey = lastTrackedDay && lastTrackedDay > todayKey ? lastTrackedDay : todayKey;
      const endParts = parseDayKeyParts(endKey);
      const months = [];
      if (startParts && endParts) {
        let y = startParts.y;
        let m = startParts.m;
        while (y < endParts.y || (y === endParts.y && m <= endParts.m)) {
          months.push({ y, m });
          m += 1;
          if (m >= 12) {
            m = 0;
            y += 1;
          }
          if (months.length > 240) break;
        }
      }
      const todayParts = parseDayKeyParts(todayKey);

      if (months.length <= 24) {
        const spansMultipleYears = months.length > 0 && months[0].y !== months[months.length - 1].y;
        for (let idx = 0; idx < months.length; idx += 1) {
          const { y, m } = months[idx];
          const mStart = `${y}-${String(m + 1).padStart(2, "0")}-01`;
          const mEnd = endOfMonthKey(mStart);
          const cnt = calendarDayDiffInclusive(mStart, mEnd);
          const days = [];
          for (let i = 0; i < cnt; i += 1) days.push(shiftLocalDayKey(mStart, i));
          const aggCol = aggregateDaysForColumn(days);
          const showYear = idx === 0 || (spansMultipleYears && m === 0);
          const shortLbl = isZh
            ? showYear
              ? `${String(y).slice(-2)}/${m + 1}月`
              : `${m + 1}月`
            : showYear
              ? `${EN_MONTH_SHORT[m]} '${String(y).slice(-2)}`
              : EN_MONTH_SHORT[m];
          const longLbl = isZh ? `${y}年${m + 1}月` : `${EN_MONTH_SHORT[m]} ${y}`;
          const isCur = Boolean(todayParts && todayParts.y === y && todayParts.m === m);
          rawColumns.push({
            key: `${y}-${String(m + 1).padStart(2, "0")}`,
            label: shortLbl,
            longLabel: longLbl,
            isCurrent: isCur,
            isFuture: false,
            dayCount: cnt,
            byProject: aggCol.byProject,
            threadCount: aggCol.threadCount,
            allTotalMs: aggCol.allTotalMs,
            legacyMs: aggCol.legacyMs,
          });
        }
      } else {
        const years = [];
        for (let y = startParts.y; y <= endParts.y; y += 1) years.push(y);
        for (const y of years) {
          const yStart = `${y}-01-01`;
          const yEnd = `${y}-12-31`;
          const days = [];
          for (const d of allKnownDays) {
            if (d >= yStart && d <= yEnd) days.push(d);
          }
          const aggCol = aggregateDaysForColumn(days);
          rawColumns.push({
            key: String(y),
            label: String(y),
            longLabel: isZh ? `${y}年` : String(y),
            isCurrent: Boolean(todayParts && todayParts.y === y),
            isFuture: false,
            dayCount: calendarDayDiffInclusive(yStart, yEnd),
            byProject: aggCol.byProject,
            threadCount: aggCol.threadCount,
            allTotalMs: aggCol.allTotalMs,
            legacyMs: aggCol.legacyMs,
          });
        }
      }
    }

    // Build final column segments (visual + exact legend readout)
    const columns = rawColumns.map((col) => {
      // Compute exact series values for this column's legend readout
      const seriesValues = {};
      let otherExactMs = 0;
      for (const [pKey, pMs] of Object.entries(col.byProject)) {
        if (pMs <= 0) continue;
        if (pKey === UNASSIGNED_PROJECT_KEY || topNamedKeys.has(pKey) || pKey === soloKey) {
          safeAddCount(seriesValues, pKey, pMs);
        } else {
          otherExactMs += pMs;
        }
      }
      if (otherExactMs > 0) {
        safeSetOwn(seriesValues, OTHER_PROJECT_KEY, otherExactMs);
      }

      if (soloKey) {
        const soloMs = safeGetOwn(col.byProject, soloKey) || 0;
        const segments =
          soloMs > 0
            ? [{ key: soloKey, slot: assignSlotFor(soloKey), ms: soloMs }]
            : [];
        return {
          ...col,
          totalMs: soloMs,
          segments,
          seriesValues,
        };
      }

      // Mixed mode: bottom->top order = topNamed (rank order) -> Other -> Unassigned (+ legacy on top)
      const segments = [];
      let foldedTinyMs = 0;
      const denom = col.allTotalMs;
      for (const p of topNamed) {
        const pMs = safeGetOwn(col.byProject, p.key) || 0;
        if (pMs <= 0) continue;
        if (denom > 0 && pMs / denom < 0.02) {
          foldedTinyMs += pMs;
        } else {
          segments.push({ key: p.key, slot: assignSlotFor(p.key), ms: pMs });
        }
      }
      const visualOtherMs = otherExactMs + foldedTinyMs;
      if (visualOtherMs > 0) {
        segments.push({ key: OTHER_PROJECT_KEY, slot: "other", ms: visualOtherMs });
      }
      const unassignedMs = safeGetOwn(col.byProject, UNASSIGNED_PROJECT_KEY) || 0;
      if (unassignedMs > 0) {
        segments.push({ key: UNASSIGNED_PROJECT_KEY, slot: "unassigned", ms: unassignedMs });
      }
      return {
        ...col,
        totalMs: col.allTotalMs,
        segments,
        seriesValues,
      };
    });

    // Compute scale top & averages
    let maxBarMs = 0;
    let colTotalSum = 0;
    let peakHour = null;
    let peakHourMs = 0;
    const soloPeriodMs = soloKey ? periodProjectAcc.get(soloKey)?.ms || 0 : 0;
    let soloHourlySum = 0;
    let dayLegacyHourSum = 0;
    if (granularity === "day") {
      for (const col of columns) {
        if (soloKey) soloHourlySum += col.totalMs;
        dayLegacyHourSum += col.legacyMs || 0;
      }
    }
    // Detect unattributed day time independently of whether per-hour legacy remainders exist
    const soloUnattributedDayMs =
      soloKey && granularity === "day" ? Math.max(0, soloPeriodMs - soloHourlySum) : 0;
    const soloHasUnattributedDay = soloUnattributedDayMs > 0;
    const soloHasGhostBars = soloHasUnattributedDay && dayLegacyHourSum > 0;

    for (const col of columns) {
      colTotalSum += col.totalMs;
      const barTop = soloHasGhostBars ? col.totalMs + col.legacyMs : col.totalMs;
      if (barTop > maxBarMs) maxBarMs = barTop;
      if (granularity === "day" && col.totalMs > peakHourMs) {
        peakHourMs = col.totalMs;
        peakHour = col.hour;
      }
    }

    // Keep card total consistent with day-level totals even on legacy or missing-hourly buckets
    const dayBucketTotalMs =
      granularity === "day"
        ? (() => {
            const db = bucketMap.get(anchorDay);
            return Number.isFinite(db?.totalMs) && db.totalMs > 0 ? Math.round(db.totalMs) : 0;
          })()
        : 0;
    const totalDisplayMs =
      granularity === "day"
        ? soloKey
          ? Math.max(colTotalSum, soloPeriodMs)
          : Math.max(colTotalSum, dayBucketTotalMs)
        : colTotalSum;

    // Missing hourly coverage: day total that cannot even be accounted for in hourly legacy bars
    const dayMissingHourlyMs =
      granularity === "day"
        ? soloKey
          ? Math.max(0, soloUnattributedDayMs - dayLegacyHourSum)
          : Math.max(0, totalDisplayMs - colTotalSum)
        : 0;

    // Compute elapsed calendar days using the same window covered by totalDisplayMs
    // (if the system clock rolled back behind already-recorded days in this period, extend effEnd to lastActivePeriodDay).
    let lastActivePeriodDay = null;
    for (let i = periodDays.length - 1; i >= 0; i -= 1) {
      const d = periodDays[i];
      const b = bucketMap.get(d);
      if (b && isNonEmptyBucket(b)) {
        lastActivePeriodDay = d;
        break;
      }
    }
    let elapsedDays = 0;
    if (firstTrackedDay) {
      const effStart = firstTrackedDay > periodStart ? firstTrackedDay : periodStart;
      const baseEnd = periodEnd > todayKey ? todayKey : periodEnd;
      const effEnd =
        lastActivePeriodDay && lastActivePeriodDay > baseEnd ? lastActivePeriodDay : baseEnd;
      if (effStart <= effEnd) {
        elapsedDays = calendarDayDiffInclusive(effStart, effEnd);
      }
    }
    const dailyAvgMs = elapsedDays > 0 ? Math.floor(totalDisplayMs / elapsedDays) : 0;

    // Compute average reference line BEFORE niceDurationTicks so yMax always fits both bars & avg line
    let avgMs = 0;
    let avgUnit = "day";
    if (granularity === "week" && elapsedDays > 0 && totalDisplayMs > 0) {
      avgMs = dailyAvgMs;
      avgUnit = "day";
    } else if (granularity === "month" && elapsedDays >= 7 && totalDisplayMs > 0) {
      avgMs = Math.round((totalDisplayMs / elapsedDays) * 7);
      avgUnit = "week";
    } else if (granularity === "all" && columns.length >= 2 && totalDisplayMs > 0) {
      const elapsedCols = columns.filter((c) => !c.isFuture).length;
      if (elapsedCols >= 2) {
        avgMs = Math.floor(totalDisplayMs / elapsedCols);
        avgUnit = columns[0]?.key && columns[0].key.length === 4 ? "year" : "month";
      }
    }

    const defaultTopMs = granularity === "day" ? 3_600_000 : 14_400_000;
    const { yMax, step, ticks } = niceDurationTicks(Math.max(maxBarMs, avgMs), defaultTopMs);

    return {
      granularity,
      anchorDay,
      periodDays,
      periodStart,
      periodEnd,
      periodLabel,
      backLabel,
      prevLabel,
      nextLabel,
      isCurrentPeriod,
      canPrev,
      canNext,
      soloKey,
      soloSeries: soloKey ? series.find((s) => s.key === soloKey) || null : null,
      dayLegacyMode,
      soloHasUnattributedDay,
      soloHasGhostBars,
      dayMissingHourlyMs,
      columns,
      series,
      totalMs: totalDisplayMs,
      dailyAvgMs,
      elapsedDays,
      peakHour,
      ticks,
      yStep: step,
      yMax,
      avgMs,
      avgUnit,
      colorSlots: periodSlotMap,
    };
  }

  /**
   * Format milliseconds rounding DOWN:
   *   <60s -> "45s" / "45秒"
   *   <1h  -> "12m" / "12分钟"
   *   >=1h -> "1h 24m" / "1小时24分" (0m -> "2h" / "2小时")
   */
  function formatDuration(ms, lang) {
    const isZh = typeof lang === "string" && lang.toLowerCase().startsWith("zh");
    const safeMs = Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0;
    const totalSec = Math.floor(safeMs / 1000);

    if (totalSec < 60) {
      return isZh ? `${totalSec}秒` : `${totalSec}s`;
    }

    const totalMin = Math.floor(totalSec / 60);
    if (totalMin < 60) {
      return isZh ? `${totalMin}分钟` : `${totalMin}m`;
    }

    const hours = Math.floor(totalMin / 60);
    const mins = totalMin % 60;
    if (mins === 0) {
      return isZh ? `${hours}小时` : `${hours}h`;
    }
    return isZh ? `${hours}小时${mins}分` : `${hours}h ${mins}m`;
  }

  function buildJsonExport(payload) {
    if (
      payload &&
      typeof payload === "object" &&
      !Array.isArray(payload) &&
      "buckets" in payload &&
      !("schema" in payload)
    ) {
      let tz = "UTC";
      try {
        tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      } catch {
        tz = "UTC";
      }
      const normalized = {
        schema: 1,
        exportedAt: payload.exportedAt || new Date().toISOString(),
        timeZone: payload.timeZone || tz,
        prefs: payload.prefs || {},
        days: Array.isArray(payload.days)
          ? payload.days
          : Object.keys(payload.buckets || {}).sort(),
        buckets: payload.buckets || {},
        meta: payload.meta || {},
      };
      return JSON.stringify(normalized, null, 2);
    }
    return JSON.stringify(payload, null, 2);
  }

  function csvStringCell(value) {
    let s = value == null ? "" : String(value);
    if (s.length > 0 && FORMULA_PREFIX_RE.test(s)) {
      s = `'${s}`;
    }
    return `"${s.replace(/"/g, '""')}"`;
  }

  function formatIsoOrEmpty(ts) {
    if (typeof ts === "string") return ts;
    if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) {
      try {
        return new Date(ts).toISOString();
      } catch {
        return "";
      }
    }
    return "";
  }

  /**
   * Build flat export rows from buckets + meta + live threads/projects.
   */
  function buildCsvRows(buckets, metaMap, liveThreads, liveProjects) {
    const bucketMap = normalizeBucketMap(buckets);
    const meta = metaMap && typeof metaMap === "object" && !Array.isArray(metaMap) ? metaMap : {};

    const liveThreadsByKey = new Map();
    if (Array.isArray(liveThreads)) {
      for (const lt of liveThreads) {
        if (lt && lt.environmentId && lt.threadId) {
          liveThreadsByKey.set(
            `${encodeURIComponent(lt.environmentId)}/${encodeURIComponent(lt.threadId)}`,
            lt,
          );
        }
      }
    }

    const liveProjByEnvAndId = new Map();
    const liveProjById = new Map();
    if (Array.isArray(liveProjects)) {
      for (const lp of liveProjects) {
        if (lp && lp.projectId) {
          if (lp.environmentId) liveProjByEnvAndId.set(`${lp.environmentId}\0${lp.projectId}`, lp);
          if (!liveProjById.has(lp.projectId)) liveProjById.set(lp.projectId, lp);
        }
      }
    }

    const sortedDays = Array.from(bucketMap.keys()).sort();
    const rows = [];

    for (const day of sortedDays) {
      const b = bucketMap.get(day);
      if (!b?.threads || typeof b.threads !== "object") continue;
      const tEntries = Object.entries(b.threads).sort(([a], [z]) => a.localeCompare(z));
      for (const [tKey, rec] of tEntries) {
        if (!rec || typeof rec !== "object") continue;
        const ms = Number.isFinite(rec.ms) && rec.ms >= 0 ? Math.round(rec.ms) : 0;
        const visits = Number.isFinite(rec.visits) && rec.visits >= 0 ? Math.trunc(rec.visits) : 0;
        const lt = liveThreadsByKey.get(tKey) || null;
        const rawMe = safeGetOwn(meta, tKey);
        const me = rawMe && typeof rawMe === "object" ? rawMe : null;
        const decoded = decodeCanonicalKey(tKey);

        const environmentId =
          lt?.environmentId || me?.environmentId || decoded.environmentId || "";
        const threadId = lt?.threadId || me?.threadId || decoded.threadId || "";
        const projectId = lt?.projectId || me?.projectId || "";
        const lp =
          (environmentId && projectId ? liveProjByEnvAndId.get(`${environmentId}\0${projectId}`) : null) ||
          (projectId ? liveProjById.get(projectId) : null) ||
          null;
        const projectTitle = lp?.title || me?.projectTitle || "";
        const threadTitle = lt?.title || me?.title || "";
        const firstAtIso = formatIsoOrEmpty(rec.firstAt);
        const lastAtIso = formatIsoOrEmpty(rec.lastAt);

        let attributedMs = 0;
        const modelMap = new Map();
        if (rec.models && typeof rec.models === "object" && !Array.isArray(rec.models)) {
          for (const [rawName, rawMs] of Object.entries(rec.models)) {
            if (typeof rawName === "string" && rawName.trim() && Number.isFinite(rawMs)) {
              const rounded = Math.round(rawMs);
              if (rounded > 0) {
                const cleanName = rawName.trim();
                const exportModel = cleanName === "unknown" ? "" : cleanName;
                modelMap.set(exportModel, (modelMap.get(exportModel) || 0) + rounded);
                attributedMs += rounded;
              }
            }
          }
        }
        if (attributedMs > ms) {
          modelMap.clear();
          if (ms > 0) {
            modelMap.set("", ms);
          }
        } else {
          const unattributedMs = ms - attributedMs;
          if (unattributedMs > 0) {
            modelMap.set("", (modelMap.get("") || 0) + unattributedMs);
          }
        }
        const modelEntries = Array.from(modelMap.entries()).sort(([a], [z]) => a.localeCompare(z));

        if (modelEntries.length > 0) {
          let primaryIdx = 0;
          for (let i = 1; i < modelEntries.length; i += 1) {
            if (modelEntries[i][1] > modelEntries[primaryIdx][1]) {
              primaryIdx = i;
            }
          }
          for (let i = 0; i < modelEntries.length; i += 1) {
            const [mKey, mMs] = modelEntries[i];
            rows.push({
              day,
              environmentId,
              threadId,
              projectId,
              projectTitle,
              threadTitle,
              model: mKey,
              ms: mMs,
              minutes: Math.round((mMs / 60000) * 100) / 100,
              visits: i === primaryIdx ? visits : 0,
              firstAt: firstAtIso,
              lastAt: lastAtIso,
            });
          }
        } else {
          rows.push({
            day,
            environmentId,
            threadId,
            projectId,
            projectTitle,
            threadTitle,
            model: "",
            ms,
            minutes: Math.round((ms / 60000) * 100) / 100,
            visits,
            firstAt: firstAtIso,
            lastAt: lastAtIso,
          });
        }
      }
    }

    return rows;
  }

  /**
   * Build RFC 4180 CSV with UTF-8 BOM, CRLF line endings, quoted string cells,
   * and leading single-quote neutralization for cells starting with = + - @ \t \r.
   */
  function buildCsvExport(rowsOrData) {
    let rows = [];
    if (Array.isArray(rowsOrData)) {
      rows = rowsOrData;
    } else if (rowsOrData && typeof rowsOrData === "object") {
      rows = buildCsvRows(
        rowsOrData.buckets,
        rowsOrData.meta,
        rowsOrData.liveThreads,
        rowsOrData.liveProjects,
      );
    }

    const header =
      "\uFEFFday,environmentId,threadId,projectId,projectTitle,threadTitle,model,ms,minutes,visits,firstAt,lastAt";
    const lines = [header];

    for (const r of rows) {
      if (!r || typeof r !== "object") continue;
      const ms = Number.isFinite(r.ms) && r.ms >= 0 ? Math.round(r.ms) : 0;
      const minutes =
        r.minutes !== undefined && Number.isFinite(Number(r.minutes))
          ? Number(r.minutes)
          : Math.round((ms / 60000) * 100) / 100;
      const visits = Number.isFinite(r.visits) && r.visits >= 0 ? Math.trunc(r.visits) : 0;

      const cells = [
        csvStringCell(r.day),
        csvStringCell(r.environmentId),
        csvStringCell(r.threadId),
        csvStringCell(r.projectId),
        csvStringCell(r.projectTitle),
        csvStringCell(r.threadTitle ?? r.title),
        csvStringCell(r.model),
        String(ms),
        String(minutes),
        String(visits),
        csvStringCell(formatIsoOrEmpty(r.firstAt)),
        csvStringCell(formatIsoOrEmpty(r.lastAt)),
      ];
      lines.push(cells.join(","));
    }

    return lines.join("\r\n");
  }

  // ---------------------------------------------------------------------------
  // Per-Harness Prompt Cache Dwell & Freshness (Zero-JS-Timer C-Flip Schedule)
  // ---------------------------------------------------------------------------

  function sanitizeCacheTtlOverrideValue(val) {
    if (val === "off" || val === "best_effort") return val;
    if (
      typeof val === "number" &&
      Number.isFinite(val) &&
      Math.trunc(val) === val &&
      val >= 1 &&
      val <= MAX_CACHE_TTL_OVERRIDE_MINUTES
    ) {
      return val;
    }
    return null;
  }

  function sanitizeCacheTtlOverrides(raw) {
    const out = {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
    let count = 0;
    for (const [rawKey, rawVal] of Object.entries(raw)) {
      if (count >= MAX_CACHE_TTL_OVERRIDE_ENTRIES) break;
      if (typeof rawKey !== "string") continue;
      const key = rawKey.trim();
      if (!key || key.length > 128 || FORBIDDEN_OVERRIDE_KEYS.has(key)) continue;
      const cleanVal = sanitizeCacheTtlOverrideValue(rawVal);
      if (cleanVal !== null) {
        safeSetOwn(out, key, cleanVal);
        count += 1;
      }
    }
    return out;
  }

  function cacheTtlOverridesEqual(a, b) {
    const mapA = a && typeof a === "object" && !Array.isArray(a) ? a : {};
    const mapB = b && typeof b === "object" && !Array.isArray(b) ? b : {};
    const keysA = Object.keys(mapA);
    const keysB = Object.keys(mapB);
    if (keysA.length !== keysB.length) return false;
    for (const k of keysA) {
      if (!hasOwn(mapB, k) || safeGetOwn(mapA, k) !== safeGetOwn(mapB, k)) return false;
    }
    return true;
  }

  function normalizeModelKey(model) {
    if (typeof model !== "string") return "";
    return model.trim().toLowerCase();
  }

  function normalizeModelFamilySlug(model) {
    const norm = normalizeModelKey(model);
    if (!norm) return "";
    const slashIdx = norm.lastIndexOf("/");
    return slashIdx >= 0 ? norm.slice(slashIdx + 1).trim() : norm;
  }

  function classifyCacheFamily(driver, model, providerInstanceId) {
    const slug = normalizeModelFamilySlug(model);
    const drv = typeof driver === "string" ? driver.trim().toLowerCase() : "";
    const inst = typeof providerInstanceId === "string" ? providerInstanceId.trim().toLowerCase() : "";

    if (slug) {
      if (/(?:^|[-_.:/])(?:claude|opus|sonnet|haiku|fable|mythos)(?:$|[-_.:/0-9])/.test(slug)) {
        let minCacheTokens = 1024;
        if (/(?:opus[-_.]?4(?:[-_.]?[56])?|haiku[-_.]?4[-_.]?5)(?:$|[-_.:])/.test(slug)) {
          minCacheTokens = 4096;
        } else if (/(?:(?:opus|sonnet|haiku|fable|mythos)[-_.]?5|claude[-_.]?5)(?:$|[-_.:])/.test(slug)) {
          minCacheTokens = 512;
        }
        return {
          family: "anthropic",
          vendor: "anthropic",
          labelZh: "Claude",
          labelEn: "Claude",
          mode: "countdown",
          ttlMs: 5 * 60000,
          minCacheTokens,
          basis: "assumed",
          claudeHint: true,
        };
      }
      if (/(?:^|[-_.:/])gpt-(?:[6-9](?:$|[-_.0-9])|5\.(?:[6-9]|\d{2,})(?:$|[-_.:]))/.test(slug)) {
        return {
          family: "openai_recent",
          vendor: "openai",
          labelZh: "OpenAI",
          labelEn: "OpenAI",
          mode: "countdown",
          ttlMs: 30 * 60000,
          minCacheTokens: 1024,
          basis: "documented",
          claudeHint: false,
        };
      }
      if (/(?:^|[-_.:/])(?:gpt-(?:[345](?:$|[-_.0-9])|oss)|o[134](?:$|[-_.:])|codex|chatgpt)/.test(slug)) {
        return {
          family: "openai_legacy",
          vendor: "openai",
          labelZh: "OpenAI",
          labelEn: "OpenAI",
          mode: "countdown",
          ttlMs: 5 * 60000,
          minCacheTokens: 1024,
          basis: "assumed",
          claudeHint: false,
        };
      }
      if (/(?:^|[-_.:/])gemini(?:$|[-_.:/0-9])/.test(slug)) {
        return {
          family: "gemini",
          vendor: "gemini",
          labelZh: "Gemini",
          labelEn: "Gemini",
          mode: "best_effort",
          ttlMs: null,
          minCacheTokens: 1024,
          basis: "best_effort",
          claudeHint: false,
        };
      }
      if (/(?:^|[-_.:/])deepseek(?:$|[-_.:/0-9])/.test(slug)) {
        return {
          family: "deepseek",
          vendor: "deepseek",
          labelZh: "DeepSeek",
          labelEn: "DeepSeek",
          mode: "best_effort",
          ttlMs: null,
          minCacheTokens: 512,
          basis: "best_effort",
          claudeHint: false,
        };
      }
      if (/(?:^|[-_.:/])grok(?:$|[-_.:/0-9])/.test(slug)) {
        return {
          family: "grok",
          vendor: "grok",
          labelZh: "Grok",
          labelEn: "Grok",
          mode: "best_effort",
          ttlMs: null,
          minCacheTokens: 1024,
          basis: "best_effort",
          claudeHint: false,
        };
      }
    }

    // Driver fallback when model is absent, or when directly using a first-party non-gateway instance
    const isDirectInstance = !slug || !inst || inst === drv;
    if (isDirectInstance) {
      if (drv === "claudeagent") {
        return {
          family: "anthropic",
          vendor: "anthropic",
          labelZh: "Claude",
          labelEn: "Claude",
          mode: "countdown",
          ttlMs: 5 * 60000,
          minCacheTokens: 1024,
          basis: "assumed",
          claudeHint: true,
        };
      }
      if (drv === "codex") {
        return {
          family: "openai_legacy",
          vendor: "openai",
          labelZh: "OpenAI",
          labelEn: "OpenAI",
          mode: "countdown",
          ttlMs: 5 * 60000,
          minCacheTokens: 1024,
          basis: "assumed",
          claudeHint: false,
        };
      }
      if (drv === "antigravity") {
        return {
          family: "gemini",
          vendor: "gemini",
          labelZh: "Gemini",
          labelEn: "Gemini",
          mode: "best_effort",
          ttlMs: null,
          minCacheTokens: 1024,
          basis: "best_effort",
          claudeHint: false,
        };
      }
    }

    return {
      family: "unknown",
      vendor: "unknown",
      labelZh: "未知",
      labelEn: "Unknown",
      mode: "off",
      ttlMs: null,
      minCacheTokens: 1024,
      basis: "unknown",
      claudeHint: false,
    };
  }

  function resolveCachePolicy(input) {
    const opts = input && typeof input === "object" ? input : {};
    const driver = typeof opts.driver === "string" && opts.driver.trim() ? opts.driver.trim() : null;
    const providerInstanceId =
      typeof opts.providerInstanceId === "string" && opts.providerInstanceId.trim()
        ? opts.providerInstanceId.trim()
        : null;
    const model = typeof opts.model === "string" && opts.model.trim() ? opts.model.trim() : null;
    const overrides =
      opts.overrides && typeof opts.overrides === "object" && !Array.isArray(opts.overrides)
        ? opts.overrides
        : {};
    const upstreamTtlMs =
      typeof opts.upstreamTtlMs === "number" && Number.isFinite(opts.upstreamTtlMs) && opts.upstreamTtlMs > 0
        ? Math.round(opts.upstreamTtlMs)
        : null;

    const base = classifyCacheFamily(driver, model, providerInstanceId);

    let overrideKey = null;
    let overrideValue = null;
    if (providerInstanceId) {
      if (hasOwn(overrides, providerInstanceId)) {
        const v = sanitizeCacheTtlOverrideValue(safeGetOwn(overrides, providerInstanceId));
        if (v !== null) {
          overrideKey = providerInstanceId;
          overrideValue = v;
        }
      }
    } else if (driver && hasOwn(overrides, driver)) {
      const v = sanitizeCacheTtlOverrideValue(safeGetOwn(overrides, driver));
      if (v !== null) {
        overrideKey = driver;
        overrideValue = v;
      }
    }

    if (overrideValue === "off") {
      return {
        ...base,
        mode: "off",
        ttlMs: null,
        basis: "override",
        overrideKey,
        overrideValue: "off",
      };
    }

    if (upstreamTtlMs !== null) {
      return {
        ...base,
        mode: "countdown",
        ttlMs: upstreamTtlMs,
        basis: "reported",
        overrideKey,
        overrideValue,
      };
    }

    if (opts.hasUpstreamExpiresAt === true) {
      return {
        ...base,
        mode: "countdown",
        ttlMs: base.ttlMs,
        basis: "reported",
        overrideKey,
        overrideValue,
      };
    }

    if (overrideValue === "best_effort") {
      return {
        ...base,
        mode: "best_effort",
        ttlMs: null,
        basis: "override",
        overrideKey,
        overrideValue: "best_effort",
      };
    }

    if (typeof overrideValue === "number") {
      return {
        ...base,
        mode: "countdown",
        ttlMs: overrideValue * 60000,
        basis: "override",
        overrideKey,
        overrideValue,
      };
    }

    return {
      ...base,
      overrideKey: null,
      overrideValue: null,
    };
  }

  function formatTtlWindowLabel(ttlMs, lang) {
    const isEn = typeof lang === "string" && lang.toLowerCase().startsWith("en");
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      return isEn ? "best-effort" : "尽力缓存";
    }
    const mins = Math.round(ttlMs / 60000);
    if (mins >= 60 && mins % 60 === 0) {
      const hrs = mins / 60;
      return isEn ? `${hrs}h` : `${hrs} 小时`;
    }
    return isEn ? `${mins}m` : `${mins} 分钟`;
  }

  function getCacheTtlOptionsForFamily(family, lang, currentOverride) {
    const isEn = typeof lang === "string" && lang.toLowerCase().startsWith("en");
    const L = (zh, en) => (isEn ? en : zh);
    const presetsByFamily = {
      anthropic: [
        { value: "auto", label: L("默认（5 分钟）", "Default (5m)") },
        { value: "5", label: L("5 分钟（标准 / API）", "5 min (standard / API)") },
        { value: "60", label: L("1 小时（订阅常用）", "1 hour (Pro/Max)") },
        { value: "off", label: L("关闭提示", "Off") },
      ],
      openai_recent: [
        { value: "auto", label: L("默认（30 分钟）", "Default (30m)") },
        { value: "5", label: L("5 分钟", "5 min") },
        { value: "30", label: L("30 分钟（标准）", "30 min (standard)") },
        { value: "60", label: L("1 小时", "1 hour") },
        { value: "720", label: L("12 小时", "12 hours") },
        { value: "1440", label: L("24 小时（扩展缓存）", "24 hours (extended)") },
        { value: "off", label: L("关闭提示", "Off") },
      ],
      openai_legacy: [
        { value: "auto", label: L("默认（5 分钟）", "Default (5m)") },
        { value: "5", label: L("5 分钟", "5 min") },
        { value: "10", label: L("10 分钟", "10 min") },
        { value: "30", label: L("30 分钟", "30 min") },
        { value: "60", label: L("1 小时", "1 hour") },
        { value: "1440", label: L("24 小时（扩展缓存）", "24 hours (extended)") },
        { value: "off", label: L("关闭提示", "Off") },
      ],
      gemini: [
        { value: "auto", label: L("默认（尽力缓存）", "Default (best-effort)") },
        { value: "10", label: L("10 分钟（保守估算）", "10 min (conservative)") },
        { value: "60", label: L("1 小时（显式缓存）", "1 hour (explicit cache)") },
        { value: "off", label: L("关闭提示", "Off") },
      ],
      deepseek: [
        { value: "auto", label: L("默认（尽力缓存）", "Default (best-effort)") },
        { value: "60", label: L("1 小时（自定义）", "1 hour (custom)") },
        { value: "off", label: L("关闭提示", "Off") },
      ],
      grok: [
        { value: "auto", label: L("默认（尽力缓存）", "Default (best-effort)") },
        { value: "15", label: L("15 分钟（自定义）", "15 min (custom)") },
        { value: "60", label: L("1 小时（自定义）", "1 hour (custom)") },
        { value: "off", label: L("关闭提示", "Off") },
      ],
      gateway: [
        { value: "auto", label: L("默认（按模型匹配）", "Default (by model)") },
        { value: "5", label: L("5 分钟", "5 min") },
        { value: "10", label: L("10 分钟", "10 min") },
        { value: "30", label: L("30 分钟", "30 min") },
        { value: "60", label: L("1 小时", "1 hour") },
        { value: "1440", label: L("24 小时", "24 hours") },
        { value: "best_effort", label: L("尽力缓存（仅提示停留）", "Best-effort (dwell only)") },
        { value: "off", label: L("关闭提示", "Off") },
      ],
      unknown: [
        { value: "auto", label: L("默认（关闭）", "Default (off)") },
        { value: "5", label: L("5 分钟", "5 min") },
        { value: "10", label: L("10 分钟", "10 min") },
        { value: "30", label: L("30 分钟", "30 min") },
        { value: "60", label: L("1 小时", "1 hour") },
        { value: "best_effort", label: L("尽力缓存（仅提示停留）", "Best-effort (dwell only)") },
        { value: "off", label: L("关闭提示", "Off") },
      ],
    };

    const items = (presetsByFamily[family] || presetsByFamily.unknown).map((it) => ({ ...it }));
    const cleanCur = sanitizeCacheTtlOverrideValue(currentOverride);
    if (cleanCur !== null) {
      const strVal = String(cleanCur);
      if (!items.some((it) => it.value === strVal)) {
        const customLabel =
          typeof cleanCur === "number"
            ? L(`${formatTtlWindowLabel(cleanCur * 60000, lang)}（自定义）`, `${formatTtlWindowLabel(cleanCur * 60000, lang)} (custom)`)
            : cleanCur === "best_effort"
              ? L("尽力缓存（仅提示停留）", "Best-effort (dwell only)")
              : L("关闭提示", "Off");
        items.splice(Math.max(1, items.length - 1), 0, { value: strVal, label: customLabel });
      }
    }
    return items;
  }

  function parseTimestampMs(raw) {
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return Math.round(raw);
    if (typeof raw === "string" && raw.trim()) {
      const parsed = Date.parse(raw.trim());
      if (Number.isFinite(parsed) && parsed > 0) return Math.round(parsed);
    }
    return null;
  }

  /**
   * Detect T3's `mC()` post-compaction synthetic context without false-positiving on providers
   * like Cursor whose live `hC()` usage omits inputTokens/cachedInputTokens/outputTokens while
   * still setting `compactsAutomatically: true`.
   * Requires null breakdown fields PLUS positive compaction evidence:
   *   - finite `totalProcessedTokens > 0` (`mC()` sets `beforeTokenCount`; live `hC()` sets null), OR
   *   - `hasPriorRealUsage === true` (this thread previously emitted real token breakdowns).
   */
  function isPostCompactionContext(context, hasPriorRealUsage) {
    if (
      !context ||
      typeof context !== "object" ||
      !Number.isFinite(context.usedTokens) ||
      context.usedTokens <= 0 ||
      context.inputTokens !== null ||
      context.cachedInputTokens !== null ||
      context.outputTokens !== null ||
      context.compactsAutomatically !== true
    ) {
      return false;
    }
    const hasCompactionBeforeTokens =
      typeof context.totalProcessedTokens === "number" &&
      Number.isFinite(context.totalProcessedTokens) &&
      context.totalProcessedTokens > 0;
    return Boolean(hasCompactionBeforeTokens || hasPriorRealUsage);
  }

  function deriveThreadCacheObservation(prev, input, nowWall, nowMono) {
    const src = input && typeof input === "object" ? input : {};
    const working = Boolean(src.working);
    const awaiting = src.awaiting === "approval" || src.awaiting === "input" ? src.awaiting : null;
    const isAwaiting = awaiting !== null;
    const compacting = Boolean(src.compacting);
    const model = typeof src.model === "string" && src.model.trim() ? src.model.trim() : null;
    const providerInstanceId =
      typeof src.providerInstanceId === "string" && src.providerInstanceId.trim()
        ? src.providerInstanceId.trim()
        : null;
    const driver = typeof src.driver === "string" && src.driver.trim() ? src.driver.trim() : null;
    const context = src.context && typeof src.context === "object" ? src.context : null;
    const now = Number.isFinite(nowWall) ? Math.round(nowWall) : Date.now();
    const mono = typeof nowMono === "number" && Number.isFinite(nowMono) ? nowMono : null;

    const ctxUpdatedAtRaw =
      context && context.updatedAt !== undefined && context.updatedAt !== null
        ? context.updatedAt
        : null;
    const parsedCtxUpdatedAt = parseTimestampMs(ctxUpdatedAtRaw);
    const hasInputTokens = Boolean(
      context && typeof context.inputTokens === "number" && Number.isFinite(context.inputTokens),
    );
    const hasOutputTokens = Boolean(
      context && typeof context.outputTokens === "number" && Number.isFinite(context.outputTokens),
    );
    const hasCachedTokens = Boolean(
      context &&
        typeof context.cachedInputTokens === "number" &&
        Number.isFinite(context.cachedInputTokens),
    );
    const hasRealUsage = Boolean(context && (hasInputTokens || hasOutputTokens || hasCachedTokens));
    const upstreamExpiresAtRaw =
      context?.promptCacheExpiresAt ?? context?.promptCache?.expiresAt ?? null;
    const upstreamTtlMs =
      typeof context?.promptCacheTtlMs === "number" &&
      Number.isFinite(context.promptCacheTtlMs) &&
      context.promptCacheTtlMs > 0
        ? Math.round(context.promptCacheTtlMs)
        : typeof context?.promptCache?.ttlMs === "number" &&
            Number.isFinite(context.promptCache.ttlMs) &&
            context.promptCache.ttlMs > 0
          ? Math.round(context.promptCache.ttlMs)
          : null;
    const upstreamReqStartRaw =
      context?.requestedAt ??
      context?.requestStartedAt ??
      context?.promptCache?.requestedAt ??
      context?.promptCache?.requestStartedAt ??
      null;
    const parsedUpstreamReqStart = parseTimestampMs(upstreamReqStartRaw);
    const nextReqIdRaw =
      context?.requestId ?? context?.runId ?? context?.messageId ?? context?.promptCache?.requestId ?? null;
    const nextReqId =
      nextReqIdRaw !== null && nextReqIdRaw !== undefined && String(nextReqIdRaw).trim()
        ? String(nextReqIdRaw).trim()
        : null;
    const ctxRunModel =
      typeof context?.model === "string" && context.model.trim() ? context.model.trim() : null;
    const ctxRunProviderInstanceId =
      typeof context?.providerInstanceId === "string" && context.providerInstanceId.trim()
        ? context.providerInstanceId.trim()
        : null;
    const ctxRunDriver =
      typeof context?.driver === "string" && context.driver.trim() ? context.driver.trim() : null;

    const priorRealUsage = Boolean(prev && prev.hasSeenRealUsage);
    const ctxIsPostCompaction = isPostCompactionContext(context, priorRealUsage);

    const buildRequestSig = (reqStart, updatedRaw, inTok, outTok, reqId, expRaw, tEnd) => {
      if (reqId !== null) {
        const base = `id:${reqId}|${expRaw !== null ? String(expRaw) : ""}`;
        return reqStart !== null ? `${base}|${reqStart}` : base;
      }
      if (expRaw !== null) {
        return `exp:${String(expRaw)}|${reqStart !== null ? reqStart : ""}`;
      }
      if (reqStart !== null) {
        return `req:${reqStart}`;
      }
      if (updatedRaw !== null) {
        return `ctx:${String(updatedRaw)}|${inTok !== null ? inTok : ""}|${outTok !== null ? outTok : ""}`;
      }
      if (tEnd !== null) {
        return `end:${tEnd}`;
      }
      return "none";
    };

    if (!prev || typeof prev !== "object") {
      const initialRequestStartAt =
        parsedUpstreamReqStart !== null
          ? Math.min(now, parsedUpstreamReqStart)
          : working && hasInputTokens && hasOutputTokens && context.outputTokens === 0 && parsedCtxUpdatedAt !== null
            ? Math.min(now, parsedCtxUpdatedAt)
            : null;
      const initIn = hasInputTokens ? context.inputTokens : null;
      const initOut = hasOutputTokens ? context.outputTokens : null;
      const initCached = hasCachedTokens ? context.cachedInputTokens : null;
      const initSigReqStart =
        parsedUpstreamReqStart !== null ? parsedUpstreamReqStart : initialRequestStartAt;
      const initSig = buildRequestSig(
        initSigReqStart,
        ctxUpdatedAtRaw,
        initIn,
        initOut,
        nextReqId,
        upstreamExpiresAtRaw,
        null,
      );
      const initParsedExp = parseTimestampMs(upstreamExpiresAtRaw);
      const initPinnedSpan = initParsedExp !== null ? Math.max(0, initParsedExp - now) : null;
      return {
        stale: false,
        wasWorking: working,
        wasAwaiting: isAwaiting,
        wasCompacting: compacting,
        turnStartAt: null,
        turnEndAt: null,
        lastRequestStartAt: initialRequestStartAt,
        lastInputTokens: initIn,
        lastOutputTokens: initOut,
        lastCachedInputTokens: initCached,
        lastRequestId: nextReqId,
        lastUpstreamExpiresAt: upstreamExpiresAtRaw,
        lastUpstreamTtlMs: upstreamTtlMs,
        lastUpstreamReqStart: upstreamReqStartRaw,
        pinnedUpstreamSpanMs: initPinnedSpan,
        hasSeenRealUsage: hasRealUsage,
        lastRunModel: ctxRunModel || model,
        lastRunProviderInstanceId: ctxRunProviderInstanceId || providerInstanceId,
        lastRunDriver: ctxRunDriver || driver,
        attributionUncertain: false,
        lastContextUpdatedAt: ctxUpdatedAtRaw,
        clampedContextUpdatedAt: parsedCtxUpdatedAt !== null ? Math.min(now, parsedCtxUpdatedAt) : null,
        postCompaction: Boolean(compacting || ctxIsPostCompaction),
        contextSig: initSig,
        anchorObservedWall: now,
        anchorObservedMono: mono,
        highWaterNow: now,
        highWaterMono: mono,
        stalePriorTurn: null,
      };
    }

    const wasStale = prev.stale === true;
    let stalePriorTurn =
      prev.stalePriorTurn && typeof prev.stalePriorTurn === "object" ? prev.stalePriorTurn : null;
    let turnStartAt = prev.turnStartAt ?? null;
    let turnEndAt = prev.turnEndAt ?? null;
    let lastRequestStartAt = prev.lastRequestStartAt ?? null;
    let lastInputTokens = prev.lastInputTokens ?? null;
    let lastOutputTokens = prev.lastOutputTokens ?? null;
    let lastCachedInputTokens = prev.lastCachedInputTokens ?? null;
    let lastRequestId = prev.lastRequestId ?? null;
    let lastUpstreamExpiresAt = prev.lastUpstreamExpiresAt ?? null;
    let lastUpstreamTtlMs =
      typeof prev.lastUpstreamTtlMs === "number" &&
      Number.isFinite(prev.lastUpstreamTtlMs) &&
      prev.lastUpstreamTtlMs > 0
        ? Math.round(prev.lastUpstreamTtlMs)
        : null;
    let lastUpstreamReqStart = prev.lastUpstreamReqStart ?? null;
    let pinnedUpstreamSpanMs = Number.isFinite(prev.pinnedUpstreamSpanMs) ? prev.pinnedUpstreamSpanMs : null;
    let hasSeenRealUsage = Boolean(prev.hasSeenRealUsage || hasRealUsage);
    let lastRunModel = prev.lastRunModel ?? null;
    let lastRunProviderInstanceId = prev.lastRunProviderInstanceId ?? null;
    let lastRunDriver = prev.lastRunDriver ?? null;
    let attributionUncertain = Boolean(prev.attributionUncertain);
    let postCompaction = Boolean(prev.postCompaction);

    const updatedAtChanged = ctxUpdatedAtRaw !== null && ctxUpdatedAtRaw !== (prev.lastContextUpdatedAt ?? null);
    const reqIdChanged = nextReqId !== null && lastRequestId !== null && nextReqId !== lastRequestId;
    const reqIdAdded = nextReqId !== null && lastRequestId === null;
    const parsedUpstreamExp = parseTimestampMs(upstreamExpiresAtRaw);
    const prevParsedUpstreamExp = parseTimestampMs(lastUpstreamExpiresAt);
    const sameUpstreamExp = Boolean(
      upstreamExpiresAtRaw !== null &&
        lastUpstreamExpiresAt !== null &&
        (parsedUpstreamExp !== null && prevParsedUpstreamExp !== null
          ? parsedUpstreamExp === prevParsedUpstreamExp
          : upstreamExpiresAtRaw === lastUpstreamExpiresAt),
    );
    const upstreamExpChanged = Boolean(
      upstreamExpiresAtRaw !== null && lastUpstreamExpiresAt !== null && !sameUpstreamExp,
    );
    const upstreamExpAdded = Boolean(
      upstreamExpiresAtRaw !== null && lastUpstreamExpiresAt === null,
    );
    const upstreamTtlChanged = Boolean(
      upstreamTtlMs !== null && lastUpstreamTtlMs !== null && upstreamTtlMs !== lastUpstreamTtlMs,
    );
    const upstreamTtlAdded = Boolean(upstreamTtlMs !== null && lastUpstreamTtlMs === null);
    const prevParsedUpstreamReqStart = parseTimestampMs(lastUpstreamReqStart);
    const sameReqId = Boolean(
      nextReqId !== null && lastRequestId !== null && nextReqId === lastRequestId,
    );
    const hasOtherIdentityMatch = Boolean(sameReqId || sameUpstreamExp);
    const sameUpstreamReqStart = Boolean(
      parsedUpstreamReqStart !== null &&
        (prevParsedUpstreamReqStart !== null
          ? parsedUpstreamReqStart === prevParsedUpstreamReqStart
          : lastRequestStartAt !== null && parsedUpstreamReqStart === lastRequestStartAt),
    );
    const distinctUpstreamReqStart = Boolean(
      parsedUpstreamReqStart !== null &&
        (prevParsedUpstreamReqStart !== null
          ? parsedUpstreamReqStart !== prevParsedUpstreamReqStart
          : lastRequestStartAt !== null &&
            parsedUpstreamReqStart !== lastRequestStartAt &&
            !hasOtherIdentityMatch),
    );
    const hasPrevRequest = Boolean(prev.contextSig && prev.contextSig !== "none");
    const isExpiryCorrectionOnSameRequest = Boolean(
      upstreamExpChanged &&
        !distinctUpstreamReqStart &&
        !reqIdChanged &&
        (sameUpstreamReqStart || sameReqId),
    );
    const upstreamReqStartAdded = Boolean(
      parsedUpstreamReqStart !== null && prevParsedUpstreamReqStart === null,
    );
    const upstreamReqStartChanged = distinctUpstreamReqStart;
    const inputChanged = hasInputTokens && lastInputTokens !== null && context.inputTokens !== lastInputTokens;
    const outputChanged = hasOutputTokens && lastOutputTokens !== null && context.outputTokens !== lastOutputTokens;
    const outputDropped = hasOutputTokens && lastOutputTokens !== null && context.outputTokens < lastOutputTokens;
    const cachedChanged =
      hasCachedTokens && lastCachedInputTokens !== null && context.cachedInputTokens !== lastCachedInputTokens;
    const runIdentityChanged = Boolean(
      (ctxRunModel !== null && ctxRunModel !== lastRunModel) ||
        (ctxRunProviderInstanceId !== null && ctxRunProviderInstanceId !== lastRunProviderInstanceId) ||
        (ctxRunDriver !== null && ctxRunDriver !== lastRunDriver),
    );

    const usageOrTimingChanged = Boolean(
      updatedAtChanged ||
        reqIdChanged ||
        upstreamExpChanged ||
        upstreamReqStartChanged ||
        inputChanged ||
        outputChanged ||
        cachedChanged,
    );
    const ctxChanged = Boolean(
      usageOrTimingChanged ||
        runIdentityChanged ||
        reqIdAdded ||
        upstreamExpAdded ||
        upstreamTtlChanged ||
        upstreamTtlAdded ||
        upstreamReqStartAdded,
    );
    let sameRequestContinuation = false;

    const capturePriorTurnSnapshot = () => {
      if (
        prev.lastRequestId === null &&
        prev.lastUpstreamReqStart === null &&
        prev.lastUpstreamExpiresAt === null &&
        prev.lastUpstreamTtlMs === null &&
        prev.lastContextUpdatedAt === null &&
        prev.lastInputTokens === null &&
        prev.lastOutputTokens === null
      ) {
        return stalePriorTurn;
      }
      return {
        requestId: prev.lastRequestId ?? null,
        upstreamReqStart: prev.lastUpstreamReqStart ?? null,
        upstreamExpiresAt: prev.lastUpstreamExpiresAt ?? null,
        upstreamTtlMs: prev.lastUpstreamTtlMs ?? null,
        updatedAt: prev.lastContextUpdatedAt ?? null,
        inputTokens: prev.lastInputTokens ?? null,
        outputTokens: prev.lastOutputTokens ?? null,
      };
    };

    const hasRequestPayload = Boolean(
      context &&
        (hasRealUsage ||
          nextReqId !== null ||
          parsedUpstreamReqStart !== null ||
          upstreamExpiresAtRaw !== null ||
          upstreamTtlMs !== null ||
          ctxUpdatedAtRaw !== null),
    );

    const matchesStalePriorTurn = (snap) => {
      if (!snap || !working || isAwaiting || !context) return false;
      if (hasOutputTokens && context.outputTokens === 0 && snap.outputTokens !== 0) {
        return false;
      }
      const reqIdMatches = Boolean(
        nextReqId !== null && snap.requestId !== null && nextReqId === snap.requestId,
      );
      const reqIdConflicts = Boolean(
        nextReqId !== null && snap.requestId !== null && nextReqId !== snap.requestId,
      );
      const snapReqStart = parseTimestampMs(snap.upstreamReqStart);
      const reqStartMatches = Boolean(
        parsedUpstreamReqStart !== null &&
          snapReqStart !== null &&
          parsedUpstreamReqStart === snapReqStart,
      );
      const reqStartConflicts = Boolean(
        parsedUpstreamReqStart !== null &&
          snapReqStart !== null &&
          parsedUpstreamReqStart !== snapReqStart,
      );
      const snapExp = parseTimestampMs(snap.upstreamExpiresAt);
      const expMatches = Boolean(
        upstreamExpiresAtRaw !== null &&
          snap.upstreamExpiresAt !== null &&
          (parsedUpstreamExp !== null && snapExp !== null
            ? parsedUpstreamExp === snapExp
            : upstreamExpiresAtRaw === snap.upstreamExpiresAt),
      );
      const expConflicts = Boolean(
        upstreamExpiresAtRaw !== null && snap.upstreamExpiresAt !== null && !expMatches,
      );
      if (reqIdConflicts || reqStartConflicts) {
        return false;
      }
      // Positive authoritative identity match to the discarded prior turn (even if output/input
      // tokens or usedTokens receive a late correction while the new turn is starting).
      if (reqStartMatches || (reqIdMatches && !expConflicts) || (expMatches && !reqIdConflicts)) {
        return true;
      }
      // If the working snapshot introduces any new authoritative identity/cache metadata that the
      // discarded prior turn did not have, it belongs to the new turn (never discard it on equal tokens).
      if (
        (nextReqId !== null && snap.requestId === null) ||
        (parsedUpstreamReqStart !== null && snapReqStart === null) ||
        (upstreamExpiresAtRaw !== null && snap.upstreamExpiresAt === null) ||
        (upstreamTtlMs !== null && snap.upstreamTtlMs === null)
      ) {
        return false;
      }
      // Without authoritative IDs on either side, only treat the snapshot as still the prior turn
      // when its completion timestamp matches exactly and token counts have not changed.
      if (ctxUpdatedAtRaw === null || snap.updatedAt === null || ctxUpdatedAtRaw !== snap.updatedAt) {
        return false;
      }
      if (hasInputTokens && snap.inputTokens !== null && context.inputTokens !== snap.inputTokens) {
        return false;
      }
      if (hasOutputTokens && snap.outputTokens !== null && context.outputTokens !== snap.outputTokens) {
        return false;
      }
      return true;
    };

    let clampedContextUpdatedAt = prev.clampedContextUpdatedAt ?? null;
    if (updatedAtChanged) {
      clampedContextUpdatedAt = parsedCtxUpdatedAt !== null ? Math.min(now, parsedCtxUpdatedAt) : null;
    } else if (clampedContextUpdatedAt === null && parsedCtxUpdatedAt !== null) {
      clampedContextUpdatedAt = Math.min(now, parsedCtxUpdatedAt);
    }

    if (compacting) {
      postCompaction = true;
      stalePriorTurn = null;
      turnStartAt = null;
      lastRequestStartAt = null;
      lastInputTokens = null;
      lastOutputTokens = null;
      lastCachedInputTokens = null;
      lastRequestId = nextReqId;
      lastUpstreamExpiresAt = upstreamExpiresAtRaw;
      lastUpstreamTtlMs = null;
      lastUpstreamReqStart = upstreamReqStartRaw;
      pinnedUpstreamSpanMs = null;
    } else if (wasStale) {
      // Returning to an unwatched thread: working/awaiting transitions occurred off-screen,
      // so never fabricate turnStartAt or turnEndAt from `now`.
      // Across an observation gap, retain an exact anchor ONLY when usage/timing did not change
      // or positive request identity from the host proves continuity (matching requestId,
      // matching upstream requestedAt, or matching upstream promptCacheExpiresAt). Equal token
      // counts alone cannot distinguish two separate requests on hosts that omit request IDs.
      const hasPositiveRequestMatch = Boolean(
        !distinctUpstreamReqStart &&
          !reqIdChanged &&
          (!upstreamExpChanged || isExpiryCorrectionOnSameRequest) &&
          (sameReqId || sameUpstreamReqStart || sameUpstreamExp),
      );
      const sameTrackedRequest = Boolean(
        !ctxIsPostCompaction &&
          !distinctUpstreamReqStart &&
          !reqIdChanged &&
          (!upstreamExpChanged || isExpiryCorrectionOnSameRequest) &&
          (hasPositiveRequestMatch ||
            (!usageOrTimingChanged && !outputDropped && !inputChanged && !cachedChanged)) &&
          (hasPositiveRequestMatch ||
            lastRequestStartAt === null ||
            parsedCtxUpdatedAt === null ||
            parsedCtxUpdatedAt >= lastRequestStartAt),
      );
      const staleFreshTurn = Boolean(
        (!prev.wasWorking && working) || (working && !isAwaiting && prev.wasAwaiting),
      );
      sameRequestContinuation = Boolean(
        sameTrackedRequest && !staleFreshTurn,
      );
      if (staleFreshTurn) {
        stalePriorTurn = capturePriorTurnSnapshot();
        turnStartAt = null;
        turnEndAt = null;
        lastRequestStartAt = null;
        lastInputTokens = null;
        lastOutputTokens = null;
        lastCachedInputTokens = null;
        lastRequestId = null;
        lastUpstreamExpiresAt = null;
        lastUpstreamTtlMs = null;
        lastUpstreamReqStart = null;
        pinnedUpstreamSpanMs = null;
        postCompaction = false;
        attributionUncertain = false;
      } else if (prev.wasWorking !== working) {
        if (!working) {
          stalePriorTurn = null;
        }
        turnStartAt = null;
        if (prev.wasWorking && !working) {
          turnEndAt = null;
        }
        if (!sameTrackedRequest) {
          lastRequestStartAt = null;
        }
      } else if (working && turnStartAt !== null && Math.abs(now - turnStartAt) > 5000) {
        turnStartAt = null;
        if (!sameTrackedRequest) {
          lastRequestStartAt = null;
        }
      }
      // If unobserved usage/timing arrived off-screen without positive continuity (even when both
      // snapshots are idle!), never carry over an earlier turn's turnStartAt / turnEndAt.
      if (usageOrTimingChanged && !sameTrackedRequest) {
        turnStartAt = null;
        turnEndAt = null;
        lastRequestStartAt = null;
      }

      let attributionInvalidated = false;
      const hasExplicitRunIdentity = Boolean(ctxRunModel || ctxRunProviderInstanceId || ctxRunDriver);
      if (usageOrTimingChanged && hasRealUsage && !sameTrackedRequest && !ctxIsPostCompaction) {
        if (hasExplicitRunIdentity) {
          // Adopt supplied run-identity fields and clear any unsupplied fields so partial
          // off-screen metadata (e.g. model only) never mixes with an earlier request's harness.
          lastRunModel = ctxRunModel || null;
          lastRunProviderInstanceId = ctxRunProviderInstanceId || null;
          lastRunDriver = ctxRunDriver || null;
          attributionInvalidated = !lastRunModel || !lastRunProviderInstanceId || !lastRunDriver;
          attributionUncertain = attributionInvalidated;
        } else if (!prev.wasWorking) {
          // Thread was idle when we left and has fresh usage from a new run -> refresh lastRun*.
          if (model) lastRunModel = model;
          if (providerInstanceId) lastRunProviderInstanceId = providerInstanceId;
          if (driver) lastRunDriver = driver;
          attributionUncertain = false;
        } else {
          // Left while a run was active and returned after a DISTINCT request produced fresh usage
          // off-screen without authoritative run identity: invalidate old attribution so we neither
          // falsely blame the earlier harness nor emit a bogus switch warning.
          lastRunModel = null;
          lastRunProviderInstanceId = null;
          lastRunDriver = null;
          attributionInvalidated = true;
          attributionUncertain = true;
        }
      } else if (runIdentityChanged && !ctxIsPostCompaction) {
        // Late authoritative run-identity metadata for the same unchanged request.
        if (ctxRunModel) lastRunModel = ctxRunModel;
        if (ctxRunProviderInstanceId) lastRunProviderInstanceId = ctxRunProviderInstanceId;
        if (ctxRunDriver) lastRunDriver = ctxRunDriver;
        if (lastRunModel && lastRunProviderInstanceId && lastRunDriver) {
          attributionUncertain = false;
        }
      } else if (!prev.wasWorking && working) {
        if (model) lastRunModel = model;
        if (providerInstanceId) lastRunProviderInstanceId = providerInstanceId;
        if (driver) lastRunDriver = driver;
        attributionUncertain = false;
      }

      const staleStillOldTurn = matchesStalePriorTurn(stalePriorTurn);
      if (!working || isAwaiting || (!staleStillOldTurn && hasRequestPayload)) {
        stalePriorTurn = null;
      }

      if (ctxChanged && !staleStillOldTurn) {
        if (ctxIsPostCompaction) {
          postCompaction = true;
          lastRequestStartAt = null;
          lastInputTokens = null;
          lastOutputTokens = null;
          lastCachedInputTokens = null;
          lastRequestId = nextReqId;
          lastUpstreamExpiresAt = upstreamExpiresAtRaw;
          lastUpstreamTtlMs = null;
          lastUpstreamReqStart = upstreamReqStartRaw;
          pinnedUpstreamSpanMs = null;
        } else {
          postCompaction = false;
          if (hasRealUsage && !attributionInvalidated && !attributionUncertain) {
            if (!lastRunModel && model) lastRunModel = model;
            if (!lastRunProviderInstanceId && providerInstanceId) {
              lastRunProviderInstanceId = providerInstanceId;
            }
            if (!lastRunDriver && driver) lastRunDriver = driver;
          }
          if (parsedUpstreamReqStart !== null) {
            if (!sameUpstreamReqStart || lastRequestStartAt === null) {
              const clampCeiling =
                hasPrevRequest &&
                sameTrackedRequest &&
                !staleFreshTurn &&
                Number.isFinite(prev.anchorObservedWall)
                  ? Math.min(now, prev.anchorObservedWall)
                  : now;
              lastRequestStartAt = Math.min(clampCeiling, parsedUpstreamReqStart);
            }
            lastUpstreamReqStart = upstreamReqStartRaw;
          } else if (usageOrTimingChanged && !sameTrackedRequest) {
            lastRequestStartAt = null;
            lastUpstreamReqStart = null;
          }
          if (upstreamExpiresAtRaw !== null) {
            if (upstreamExpChanged || pinnedUpstreamSpanMs === null) {
              const pExp = parseTimestampMs(upstreamExpiresAtRaw);
              pinnedUpstreamSpanMs = pExp !== null ? Math.max(0, pExp - now) : null;
            }
            lastUpstreamExpiresAt = upstreamExpiresAtRaw;
          } else if (usageOrTimingChanged && !sameTrackedRequest) {
            lastUpstreamExpiresAt = null;
            pinnedUpstreamSpanMs = null;
          }
          if (upstreamTtlMs !== null) {
            lastUpstreamTtlMs = upstreamTtlMs;
          } else if (usageOrTimingChanged && !sameTrackedRequest) {
            lastUpstreamTtlMs = null;
          }
          if (hasInputTokens) lastInputTokens = context.inputTokens;
          if (hasOutputTokens) lastOutputTokens = context.outputTokens;
          if (hasCachedTokens) lastCachedInputTokens = context.cachedInputTokens;
          if (nextReqId !== null) {
            lastRequestId = nextReqId;
          } else if (usageOrTimingChanged && !sameTrackedRequest) {
            lastRequestId = null;
          }
        }
      }
      if (!attributionInvalidated && !attributionUncertain) {
        if (!lastRunModel && !working && model) lastRunModel = model;
        if (!lastRunProviderInstanceId && !working && providerInstanceId) {
          lastRunProviderInstanceId = providerInstanceId;
        }
        if (!lastRunDriver && !working && driver) lastRunDriver = driver;
      }
    } else {
      if (!prev.wasWorking && working) {
        stalePriorTurn = capturePriorTurnSnapshot();
        turnStartAt = now;
        lastRequestStartAt = null;
        lastInputTokens = null;
        lastOutputTokens = null;
        lastCachedInputTokens = null;
        lastRequestId = null;
        lastUpstreamExpiresAt = null;
        lastUpstreamTtlMs = null;
        lastUpstreamReqStart = null;
        pinnedUpstreamSpanMs = null;
        postCompaction = false;
        attributionUncertain = false;
        if (model) lastRunModel = model;
        if (providerInstanceId) lastRunProviderInstanceId = providerInstanceId;
        if (driver) lastRunDriver = driver;
      } else if (prev.wasWorking && !working) {
        stalePriorTurn = null;
        if (!prev.wasCompacting) {
          turnEndAt = now;
          if (!attributionUncertain) {
            if (!lastRunModel && model) lastRunModel = model;
            if (!lastRunProviderInstanceId && providerInstanceId) {
              lastRunProviderInstanceId = providerInstanceId;
            }
            if (!lastRunDriver && driver) lastRunDriver = driver;
          }
        }
      }

      if (working && isAwaiting && !prev.wasAwaiting) {
        stalePriorTurn = null;
        if (!prev.wasCompacting) {
          turnEndAt = now;
          if (!attributionUncertain) {
            if (!lastRunModel && model) lastRunModel = model;
            if (!lastRunProviderInstanceId && providerInstanceId) {
              lastRunProviderInstanceId = providerInstanceId;
            }
            if (!lastRunDriver && driver) lastRunDriver = driver;
          }
        }
      } else if (working && !isAwaiting && prev.wasAwaiting) {
        stalePriorTurn = capturePriorTurnSnapshot();
        turnStartAt = now;
        lastRequestStartAt = null;
        lastInputTokens = null;
        lastOutputTokens = null;
        lastCachedInputTokens = null;
        lastRequestId = null;
        lastUpstreamExpiresAt = null;
        lastUpstreamTtlMs = null;
        lastUpstreamReqStart = null;
        pinnedUpstreamSpanMs = null;
        postCompaction = false;
        // Resuming an awaiting turn continues on the turn's existing harness/model; only fill if missing.
        if (!attributionUncertain) {
          if (!lastRunModel && model) lastRunModel = model;
          if (!lastRunProviderInstanceId && providerInstanceId) {
            lastRunProviderInstanceId = providerInstanceId;
          }
          if (!lastRunDriver && driver) lastRunDriver = driver;
        }
      }

      let liveDistinctRequest = false;
      let livePositiveMatch = false;
      const startedFreshTurn = Boolean(
        (!prev.wasWorking && working) || (working && !isAwaiting && prev.wasAwaiting),
      );
      const liveStillOldTurn = matchesStalePriorTurn(stalePriorTurn);
      if (!working || isAwaiting || (!liveStillOldTurn && hasRequestPayload)) {
        stalePriorTurn = null;
      }
      if (ctxChanged && !liveStillOldTurn) {
        if (ctxIsPostCompaction) {
          postCompaction = true;
          lastRequestStartAt = null;
          lastInputTokens = null;
          lastOutputTokens = null;
          lastCachedInputTokens = null;
          lastRequestId = nextReqId;
          lastUpstreamExpiresAt = upstreamExpiresAtRaw;
          lastUpstreamTtlMs = null;
          lastUpstreamReqStart = upstreamReqStartRaw;
          pinnedUpstreamSpanMs = null;
        } else {
          postCompaction = false;
          const hasPositiveLiveMatch = Boolean(
            !distinctUpstreamReqStart &&
              !reqIdChanged &&
              (!upstreamExpChanged || isExpiryCorrectionOnSameRequest) &&
              (sameReqId || sameUpstreamReqStart || sameUpstreamExp),
          );
          livePositiveMatch = hasPositiveLiveMatch;
          // Track exact message_start request timestamp even when a second model request inside
          // the same turn has equal inputTokens (detected via outputTokens reset to 0, cached
          // token changes, or requestId changes). Never treat outputTokens > 0 completion updates
          // or unchanged-usage metadata updates as message_start.
          const freshMessageStart = Boolean(
            usageOrTimingChanged &&
              hasOutputTokens &&
              context.outputTokens === 0 &&
              parsedCtxUpdatedAt !== null &&
              !(hasPositiveLiveMatch && lastRequestStartAt !== null) &&
              (lastRequestStartAt === null ||
                lastOutputTokens === null ||
                lastOutputTokens > 0 ||
                inputChanged ||
                cachedChanged ||
                reqIdChanged ||
                (upstreamExpChanged && !isExpiryCorrectionOnSameRequest) ||
                distinctUpstreamReqStart ||
                (updatedAtChanged && parsedCtxUpdatedAt > lastRequestStartAt)),
          );
          const hadPriorUsage = Boolean(
            prev.lastContextUpdatedAt !== null ||
              prev.lastInputTokens !== null ||
              prev.lastOutputTokens !== null ||
              prev.lastRequestStartAt !== null ||
              prev.lastRequestId !== null ||
              prev.lastUpstreamExpiresAt !== null ||
              prev.lastUpstreamTtlMs !== null,
          );
          const idleUnmatchedNewMeta = Boolean(
            !prev.wasWorking &&
              !working &&
              hadPriorUsage &&
              updatedAtChanged &&
              !hasPositiveLiveMatch &&
              (reqIdAdded || upstreamExpAdded || upstreamTtlAdded),
          );
          const isDistinctRequest = Boolean(
            distinctUpstreamReqStart ||
              idleUnmatchedNewMeta ||
              (!hasPositiveLiveMatch &&
                (inputChanged ||
                  outputDropped ||
                  cachedChanged ||
                  reqIdChanged ||
                  (upstreamExpChanged && !isExpiryCorrectionOnSameRequest) ||
                  freshMessageStart)),
          );
          liveDistinctRequest = isDistinctRequest;
          if (isDistinctRequest && !prev.wasWorking && !working) {
            turnStartAt = null;
            turnEndAt = null;
          }
          if (parsedUpstreamReqStart !== null) {
            if (!sameUpstreamReqStart || lastRequestStartAt === null) {
              const clampCeiling =
                hasPrevRequest &&
                !isDistinctRequest &&
                !startedFreshTurn &&
                Number.isFinite(prev.anchorObservedWall)
                  ? Math.min(now, prev.anchorObservedWall)
                  : now;
              lastRequestStartAt = Math.min(clampCeiling, parsedUpstreamReqStart);
            }
            lastUpstreamReqStart = upstreamReqStartRaw;
          } else if (freshMessageStart) {
            lastRequestStartAt = Math.min(now, parsedCtxUpdatedAt);
            lastUpstreamReqStart = null;
          } else if (isDistinctRequest) {
            lastRequestStartAt = null;
            lastUpstreamReqStart = null;
          }
          if (upstreamExpiresAtRaw !== null) {
            if (upstreamExpChanged || pinnedUpstreamSpanMs === null) {
              const pExp = parseTimestampMs(upstreamExpiresAtRaw);
              pinnedUpstreamSpanMs = pExp !== null ? Math.max(0, pExp - now) : null;
            }
            lastUpstreamExpiresAt = upstreamExpiresAtRaw;
          } else if (isDistinctRequest) {
            lastUpstreamExpiresAt = null;
            pinnedUpstreamSpanMs = null;
          }
          if (upstreamTtlMs !== null) {
            lastUpstreamTtlMs = upstreamTtlMs;
          } else if (isDistinctRequest) {
            lastUpstreamTtlMs = null;
          }
          if (hasInputTokens) lastInputTokens = context.inputTokens;
          if (hasOutputTokens) lastOutputTokens = context.outputTokens;
          if (hasCachedTokens) lastCachedInputTokens = context.cachedInputTokens;
          if (nextReqId !== null) {
            lastRequestId = nextReqId;
          } else if (isDistinctRequest) {
            lastRequestId = null;
          }

          if (ctxRunModel || ctxRunProviderInstanceId || ctxRunDriver) {
            if (isDistinctRequest) {
              lastRunModel = ctxRunModel || null;
              lastRunProviderInstanceId = ctxRunProviderInstanceId || null;
              lastRunDriver = ctxRunDriver || null;
              attributionUncertain = !lastRunModel || !lastRunProviderInstanceId || !lastRunDriver;
            } else {
              if (ctxRunModel) lastRunModel = ctxRunModel;
              if (ctxRunProviderInstanceId) lastRunProviderInstanceId = ctxRunProviderInstanceId;
              if (ctxRunDriver) lastRunDriver = ctxRunDriver;
              if (lastRunModel && lastRunProviderInstanceId && lastRunDriver) {
                attributionUncertain = false;
              }
            }
          } else if (hasRealUsage && !attributionUncertain) {
            // Never overwrite existing lastRun* on mid-run usage updates, because the user can
            // change the composer picker mid-stream while the previous harness is still running.
            if (!lastRunModel && model) lastRunModel = model;
            if (!lastRunProviderInstanceId && providerInstanceId) {
              lastRunProviderInstanceId = providerInstanceId;
            }
            if (!lastRunDriver && driver) lastRunDriver = driver;
          }
        }
      }
      sameRequestContinuation = Boolean(
        !ctxIsPostCompaction &&
          !startedFreshTurn &&
          !liveDistinctRequest &&
          (!updatedAtChanged || livePositiveMatch || lastRequestStartAt !== null),
      );

      if (!attributionUncertain) {
        if (!lastRunModel && !working && model) lastRunModel = model;
        if (!lastRunProviderInstanceId && !working && providerInstanceId) {
          lastRunProviderInstanceId = providerInstanceId;
        }
        if (!lastRunDriver && !working && driver) lastRunDriver = driver;
      }
    }

    const nextParsedUpstreamReqStart = parseTimestampMs(lastUpstreamReqStart);
    const nextSigReqStart =
      nextParsedUpstreamReqStart !== null ? nextParsedUpstreamReqStart : lastRequestStartAt;
    const nextSig =
      sameRequestContinuation && prev.contextSig && prev.contextSig !== "none"
        ? prev.contextSig
        : buildRequestSig(
            nextSigReqStart,
            ctxUpdatedAtRaw,
            lastInputTokens,
            lastOutputTokens,
            lastRequestId,
            lastUpstreamExpiresAt,
            turnEndAt,
          );
    const sameSig = prev.contextSig === nextSig && nextSig !== "none";
    const anchorObservedWall =
      sameSig && Number.isFinite(prev.anchorObservedWall) ? prev.anchorObservedWall : now;
    const anchorObservedMono =
      sameSig && prev.anchorObservedMono !== null && Number.isFinite(prev.anchorObservedMono)
        ? prev.anchorObservedMono
        : mono;
    const monoFloorNow =
      sameSig && mono !== null && anchorObservedMono !== null
        ? anchorObservedWall + Math.max(0, Math.round(mono - anchorObservedMono))
        : now;
    const prevHwWall = sameSig && Number.isFinite(prev.highWaterNow) ? prev.highWaterNow : now;
    const prevHwMono =
      sameSig && prev.highWaterMono !== null && Number.isFinite(prev.highWaterMono)
        ? prev.highWaterMono
        : anchorObservedMono;
    const projectedPrevHw =
      sameSig && mono !== null && prevHwMono !== null
        ? prevHwWall + Math.max(0, Math.round(mono - prevHwMono))
        : prevHwWall;
    const highWaterNow = sameSig ? Math.max(projectedPrevHw, now, monoFloorNow) : now;
    const highWaterMono = sameSig ? (mono !== null ? mono : prevHwMono) : mono;

    return {
      stale: false,
      wasWorking: working,
      wasAwaiting: isAwaiting,
      wasCompacting: compacting,
      turnStartAt,
      turnEndAt,
      lastRequestStartAt,
      lastInputTokens,
      lastOutputTokens,
      lastCachedInputTokens,
      lastRequestId,
      lastUpstreamExpiresAt,
      lastUpstreamTtlMs,
      lastUpstreamReqStart,
      pinnedUpstreamSpanMs,
      hasSeenRealUsage,
      lastRunModel,
      lastRunProviderInstanceId,
      lastRunDriver,
      attributionUncertain,
      lastContextUpdatedAt: ctxUpdatedAtRaw !== null ? ctxUpdatedAtRaw : (prev.lastContextUpdatedAt ?? null),
      clampedContextUpdatedAt,
      postCompaction,
      contextSig: nextSig,
      anchorObservedWall,
      anchorObservedMono,
      highWaterNow,
      highWaterMono,
      stalePriorTurn,
    };
  }

  function formatClockTime(wallMs, includeSeconds) {
    const d = new Date(wallMs);
    if (!Number.isFinite(d.getTime())) return "";
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    if (!includeSeconds) return `${hh}:${mm}`;
    const ss = String(d.getSeconds()).padStart(2, "0");
    return `${hh}:${mm}:${ss}`;
  }

  function formatTokenCount(tokens) {
    if (!Number.isFinite(tokens) || tokens <= 0) return "";
    if (tokens >= 1000000) {
      const m = tokens / 1000000;
      return m >= 10 ? `${Math.round(m)}M` : `${(Math.round(m * 10) / 10).toFixed(1).replace(/\.0$/, "")}M`;
    }
    if (tokens >= 1000) {
      const k = tokens / 1000;
      return k >= 10 ? `${Math.round(k)}k` : `${(Math.round(k * 10) / 10).toFixed(1).replace(/\.0$/, "")}k`;
    }
    return String(Math.round(tokens));
  }

  function formatExactDwell(ms, lang) {
    const isEn = typeof lang === "string" && lang.toLowerCase().startsWith("en");
    const safeSec = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
    const h = Math.floor(safeSec / 3600);
    const m = Math.floor((safeSec % 3600) / 60);
    const s = safeSec % 60;
    if (h > 0) {
      return isEn ? `${h}h ${m}m` : `${h}小时${m}分`;
    }
    if (m > 0) {
      if (s === 0) return isEn ? `${m}m 0s` : `${m}分0秒`;
      return isEn ? `${m}m ${s}s` : `${m}分${s}秒`;
    }
    return isEn ? `${s}s` : `${s}秒`;
  }

  function formatAwaitingPrefix(awaiting, lang) {
    const isEn = typeof lang === "string" && lang.toLowerCase().startsWith("en");
    if (awaiting === "approval") return isEn ? "Approval" : "待批准";
    if (awaiting === "input") return isEn ? "Input" : "待回复";
    return "";
  }

  function formatCountdownSlotLabel(bucketMin, awaiting, lang, floorMin, uncertain) {
    const isEn = typeof lang === "string" && lang.toLowerCase().startsWith("en");
    const prefix = formatAwaitingPrefix(awaiting, lang);
    if (bucketMin <= 0) {
      if (prefix) return isEn ? `${prefix} · expired` : `${prefix} · 缓存已过期`;
      return isEn ? "cache expired" : "缓存已过期";
    }
    if (uncertain) {
      if (prefix) return isEn ? `${prefix} · ≤${bucketMin}m?` : `${prefix} · ≤${bucketMin} 分?`;
      return isEn ? `cache ≤${bucketMin}m?` : `缓存 ≤${bucketMin} 分?`;
    }
    if (bucketMin === 1) {
      if (prefix) return isEn ? `${prefix} · <1m left` : `${prefix} · 剩 <1 分`;
      return isEn ? "cache <1m left" : "缓存剩 <1 分";
    }
    // Coarse buckets wider than 1 minute use conservative floor+ wording so we never overstate time left.
    if (Number.isFinite(floorMin) && floorMin > 0 && bucketMin - floorMin > 1) {
      if (prefix) return isEn ? `${prefix} · ${floorMin}m+ left` : `${prefix} · 剩 ${floorMin}+ 分`;
      return isEn ? `cache ${floorMin}m+ left` : `缓存剩 ${floorMin}+ 分`;
    }
    if (prefix) return isEn ? `${prefix} · ${bucketMin}m left` : `${prefix} · 剩 ${bucketMin} 分`;
    return isEn ? `cache ${bucketMin}m left` : `缓存剩 ${bucketMin} 分`;
  }

  function formatUntilSlotLabel(expiresAt, awaiting, lang, uncertain) {
    const isEn = typeof lang === "string" && lang.toLowerCase().startsWith("en");
    const hhmm = formatClockTime(expiresAt, false);
    const prefix = formatAwaitingPrefix(awaiting, lang);
    if (uncertain) {
      if (prefix) return isEn ? `${prefix} · ≤${hhmm}?` : `${prefix} · ≤${hhmm}?`;
      return isEn ? `cache ≤${hhmm}?` : `缓存 ≤${hhmm}?`;
    }
    if (prefix) return isEn ? `${prefix} · until ${hhmm}` : `${prefix} · 至 ${hhmm}`;
    return isEn ? `cache until ${hhmm}` : `缓存至 ${hhmm}`;
  }

  function formatBestEffortSlotLabel(elapsedMin, awaiting, lang) {
    const isEn = typeof lang === "string" && lang.toLowerCase().startsWith("en");
    const prefix = formatAwaitingPrefix(awaiting, lang);
    if (elapsedMin <= 0) {
      if (prefix) return isEn ? `${prefix} · best-effort` : `${prefix} · 尽力缓存`;
      return isEn ? "just now · best-effort" : "刚刚 · 尽力缓存";
    }
    if (elapsedMin >= 480) {
      if (prefix) return isEn ? `${prefix} 8h+ · best-effort` : `${prefix} 8+ 小时 · 尽力缓存`;
      return isEn ? "idle 8h+ · best-effort" : "已停 8+ 小时 · 尽力缓存";
    }
    if (elapsedMin >= 60) {
      const hrs = Math.floor(elapsedMin / 60);
      if (prefix) return isEn ? `${prefix} ${hrs}h · best-effort` : `${prefix} ${hrs} 小时 · 尽力缓存`;
      return isEn ? `idle ${hrs}h · best-effort` : `已停 ${hrs} 小时 · 尽力缓存`;
    }
    if (prefix) return isEn ? `${prefix} ${elapsedMin}m · best-effort` : `${prefix} ${elapsedMin} 分 · 尽力缓存`;
    return isEn ? `idle ${elapsedMin}m · best-effort` : `已停 ${elapsedMin} 分 · 尽力缓存`;
  }

  function buildCountdownMinuteSteps(ttlMin, soonMin) {
    const maxMin = Math.max(1, Math.ceil(ttlMin));
    const stepSet = new Set([0, 1]);
    if (soonMin >= 1 && soonMin <= maxMin) stepSet.add(soonMin);
    if (maxMin <= 10) {
      for (let m = 1; m <= maxMin; m += 1) stepSet.add(m);
    } else {
      // Strictly <= 16 total slots for any 10m < ttl <= 60m:
      // 1-min resolution in the final 5m, 2-min steps up to 10m, 5-min steps up to 30m, 10-min steps up to 60m.
      const grid = [1, 2, 3, 4, 5, 6, 8, 10, 15, 20, 25, 30, 40, 50, 60];
      for (const g of grid) {
        if (g <= maxMin) stepSet.add(g);
      }
      stepSet.add(maxMin);
    }
    const sorted = Array.from(stepSet).sort((a, b) => b - a);
    // Safety cap: keep <= MAX_CACHE_SCHEDULE_SLOTS (16) by dropping coarsest middle points if ever exceeded
    while (sorted.length > MAX_CACHE_SCHEDULE_SLOTS) {
      sorted.splice(1, 1);
    }
    return sorted;
  }

  /**
   * Pure C-flip schedule builder.
   * Produces at most 16 discrete visibility slots so Chromium does zero work between transitions.
   */
  function buildCacheSchedule(input) {
    const opts = input && typeof input === "object" ? input : {};
    const now = Number.isFinite(opts.now) ? Math.round(opts.now) : Date.now();
    const lang = opts.lang || "zh";
    const awaiting = opts.awaiting === "approval" || opts.awaiting === "input" ? opts.awaiting : null;
    const mode = opts.mode || "countdown";

    if (opts.kind === "model_switched") {
      const isEn = typeof lang === "string" && lang.toLowerCase().startsWith("en");
      const isHarnessOnly = opts.switchType === "harness";
      return {
        slots: [
          {
            index: 0,
            at: now,
            endAt: null,
            delayOnMs: 0,
            delayOffMs: null,
            active: true,
            tone: "expired",
            dot: "hollow",
            label: isHarnessOnly
              ? isEn
                ? "Harness switched · re-read"
                : "换工具 · 将全量重读"
              : isEn
                ? "Model switched · re-read"
                : "换模型 · 将全量重读",
          },
        ],
        activeIndex: 0,
        pendingFlips: 0,
        expiresAt: null,
        soonAt: null,
      };
    }

    if (mode === "best_effort") {
      const baseAnchor = Number.isFinite(opts.displayAnchorAt)
        ? Math.min(now, Math.round(opts.displayAnchorAt))
        : Number.isFinite(opts.anchorAt)
          ? Math.min(now, Math.round(opts.anchorAt))
          : now;
      const milestonesMin = [0, 1, 2, 3, 5, 10, 15, 30, 60, 120, 240, 480];
      const elapsedMs = Math.max(0, now - baseAnchor);
      let activeMilestoneIdx = 0;
      for (let i = 0; i < milestonesMin.length; i += 1) {
        if (elapsedMs >= milestonesMin[i] * 60000) {
          activeMilestoneIdx = i;
        }
      }
      const rawSlots = [];
      for (let i = activeMilestoneIdx; i < milestonesMin.length; i += 1) {
        const m = milestonesMin[i];
        const at = i === activeMilestoneIdx ? now : baseAnchor + m * 60000;
        rawSlots.push({
          at,
          tone: "best_effort",
          dot: "dashed",
          label: formatBestEffortSlotLabel(m, awaiting, lang),
        });
      }
      const slots = finalizeScheduleSlots(rawSlots, now);
      return {
        slots,
        activeIndex: 0,
        pendingFlips: Math.max(0, slots.length - 1),
        expiresAt: null,
        soonAt: null,
      };
    }

    // Countdown mode (exact/observed OR uncertain completion-only upper-bound)
    const isUncertain = opts.kind === "uncertain_countdown";
    const rawTtlMs = Number.isFinite(opts.ttlMs) && opts.ttlMs > 0 ? Math.round(opts.ttlMs) : 300000;
    const anchorAt = Number.isFinite(opts.anchorAt) ? Math.round(opts.anchorAt) : now;
    const expiresAt = Number.isFinite(opts.expiresAt) ? Math.round(opts.expiresAt) : anchorAt + rawTtlMs;
    const remainingMs = Math.max(0, expiresAt - now);
    const ttlMs = Number.isFinite(opts.expiresAt) ? Math.max(rawTtlMs, remainingMs) : rawTtlMs;
    const soonWindowMs = Math.min(600000, Math.max(60000, Math.round(ttlMs * 0.2)));
    const soonAt = expiresAt - soonWindowMs;

    if (opts.latchedExpired === true || now >= expiresAt) {
      return {
        slots: [
          {
            index: 0,
            at: now,
            endAt: null,
            delayOnMs: 0,
            delayOffMs: null,
            active: true,
            tone: "expired",
            dot: "hollow",
            label: formatCountdownSlotLabel(0, awaiting, lang, 0, false),
          },
        ],
        activeIndex: 0,
        pendingFlips: 0,
        expiresAt,
        soonAt,
      };
    }

    const rawSlots = [];

    if (ttlMs > 3600000) {
      // TTL > 1h: show absolute clock time until soon window (10m), then exact 1-minute steps (12 slots total <= 16)
      const tailSteps = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0];
      if (now < soonAt) {
        rawSlots.push({
          at: now,
          tone: isUncertain ? "uncertain" : "warm",
          dot: isUncertain ? "dashed" : "solid",
          label: formatUntilSlotLabel(expiresAt, awaiting, lang, isUncertain),
        });
        for (const m of tailSteps) {
          const at = m === 0 ? expiresAt : expiresAt - m * 60000;
          if (at >= soonAt && at > now) {
            rawSlots.push({
              at,
              tone: m === 0 ? "expired" : isUncertain ? "uncertain" : "soon",
              dot: m === 0 ? "hollow" : isUncertain ? "dashed" : "solid",
              label: formatCountdownSlotLabel(m, awaiting, lang, 0, isUncertain),
            });
          }
        }
      } else {
        // Already inside the final 10 minutes
        let activeIdx = 0;
        for (let i = 0; i < tailSteps.length - 1; i += 1) {
          const upper = tailSteps[i] * 60000;
          const lower = tailSteps[i + 1] * 60000;
          if (remainingMs <= upper && remainingMs > lower) {
            activeIdx = i;
            break;
          }
        }
        for (let i = activeIdx; i < tailSteps.length; i += 1) {
          const m = tailSteps[i];
          const at = i === activeIdx ? now : m === 0 ? expiresAt : expiresAt - m * 60000;
          rawSlots.push({
            at,
            tone: m === 0 ? "expired" : isUncertain ? "uncertain" : "soon",
            dot: m === 0 ? "hollow" : isUncertain ? "dashed" : "solid",
            label: formatCountdownSlotLabel(m, awaiting, lang, 0, isUncertain),
          });
        }
      }
    } else {
      // TTL <= 60 min: discrete descending step buckets ending at 0 (expired)
      const soonMin = Math.max(1, Math.round(soonWindowMs / 60000));
      const steps = buildCountdownMinuteSteps(ttlMs / 60000, soonMin);
      // steps is descending, e.g. [5, 4, 3, 2, 1, 0] or [30, 25, 20, 15, 10, 8, 6, 5, 4, 3, 2, 1, 0].
      // Bucket steps[i] (for i < steps.length - 1) covers remaining in (steps[i+1]*60s, steps[i]*60s].
      let activeIdx = 0;
      for (let i = 0; i < steps.length - 1; i += 1) {
        const lowerMs = steps[i + 1] * 60000;
        if (remainingMs > lowerMs) {
          activeIdx = i;
          break;
        }
      }
      for (let i = activeIdx; i < steps.length; i += 1) {
        const m = steps[i];
        const lowerMin = i + 1 < steps.length ? steps[i + 1] : 0;
        const at =
          i === activeIdx
            ? now
            : m === 0
              ? expiresAt
              : expiresAt - m * 60000;
        const remAtSlot = Math.max(0, expiresAt - at);
        const tone =
          m === 0
            ? "expired"
            : isUncertain
              ? "uncertain"
              : remAtSlot <= soonWindowMs + 500
                ? "soon"
                : "warm";
        rawSlots.push({
          at,
          tone,
          dot: m === 0 ? "hollow" : isUncertain ? "dashed" : "solid",
          label: formatCountdownSlotLabel(m, awaiting, lang, lowerMin, isUncertain),
        });
      }
    }

    const slots = finalizeScheduleSlots(rawSlots, now);
    return {
      slots,
      activeIndex: 0,
      pendingFlips: Math.max(0, slots.length - 1),
      expiresAt,
      soonAt,
    };
  }

  function finalizeScheduleSlots(rawSlots, now) {
    const limited = rawSlots.slice(0, MAX_CACHE_SCHEDULE_SLOTS);
    const deduped = [];
    for (let i = 0; i < limited.length; i += 1) {
      const item = limited[i];
      const delayOnMs = i === 0 ? 0 : Math.max(1, Math.round(item.at - now));
      if (deduped.length > 0 && delayOnMs <= deduped[deduped.length - 1].delayOnMs) {
        // Collapse instantaneous/duplicate transition timestamps onto the later state
        if (deduped.length === 1) {
          deduped[0] = { ...item, delayOnMs: 0 };
        } else {
          deduped[deduped.length - 1] = { ...item, delayOnMs: deduped[deduped.length - 1].delayOnMs };
        }
      } else {
        deduped.push({ ...item, delayOnMs });
      }
    }
    return deduped.map((item, idx) => {
      const next = idx + 1 < deduped.length ? deduped[idx + 1] : null;
      return {
        index: idx,
        at: item.at,
        endAt: next ? next.at : null,
        delayOnMs: item.delayOnMs,
        delayOffMs: next ? next.delayOnMs : null,
        active: idx === 0,
        tone: item.tone,
        dot: item.dot,
        label: item.label,
      };
    });
  }

  /**
   * Evaluate complete cache timer state for the active chat thread (pure, zero timers, zero writes).
   */
  function evaluateCacheState(input) {
    const opts = input && typeof input === "object" ? input : {};
    const now = Number.isFinite(opts.now) ? Math.round(opts.now) : Date.now();
    const lang = opts.lang || "zh";
    const marginMs =
      typeof opts.marginMs === "number" && Number.isFinite(opts.marginMs) && opts.marginMs >= 0
        ? Math.round(opts.marginMs)
        : DEFAULT_CACHE_ANCHOR_MARGIN_MS;

    if (!opts.enabled || opts.embedded) {
      return { visible: false, reason: "disabled" };
    }

    const driver = typeof opts.driver === "string" && opts.driver.trim() ? opts.driver.trim() : null;
    const providerInstanceId =
      typeof opts.providerInstanceId === "string" && opts.providerInstanceId.trim()
        ? opts.providerInstanceId.trim()
        : null;
    const model = typeof opts.model === "string" && opts.model.trim() ? opts.model.trim() : null;
    const lastRunModel =
      typeof opts.lastRunModel === "string" && opts.lastRunModel.trim() ? opts.lastRunModel.trim() : null;
    const lastRunProviderInstanceId =
      typeof opts.lastRunProviderInstanceId === "string" && opts.lastRunProviderInstanceId.trim()
        ? opts.lastRunProviderInstanceId.trim()
        : null;
    const lastRunDriver =
      typeof opts.lastRunDriver === "string" && opts.lastRunDriver.trim()
        ? opts.lastRunDriver.trim()
        : null;
    const awaiting = opts.awaiting === "approval" || opts.awaiting === "input" ? opts.awaiting : null;
    const working = Boolean(opts.working);
    const compacting = Boolean(opts.compacting);
    const context = opts.context && typeof opts.context === "object" ? opts.context : null;
    const hasPriorRealUsage = Boolean(opts.hasPriorRealUsage);
    const justCompacted = Boolean(
      opts.justCompacted || isPostCompactionContext(context, hasPriorRealUsage),
    );

    // Feature-detect upstream exact cache fields if T3 adds them in a future version
    const upstreamTtlMs =
      typeof context?.promptCacheTtlMs === "number" && Number.isFinite(context.promptCacheTtlMs) && context.promptCacheTtlMs > 0
        ? Math.round(context.promptCacheTtlMs)
        : typeof context?.promptCache?.ttlMs === "number" &&
            Number.isFinite(context.promptCache.ttlMs) &&
            context.promptCache.ttlMs > 0
          ? Math.round(context.promptCache.ttlMs)
          : null;
    const observedUpstreamTtlMs =
      typeof opts.observedUpstreamTtlMs === "number" &&
      Number.isFinite(opts.observedUpstreamTtlMs) &&
      opts.observedUpstreamTtlMs > 0
        ? Math.round(opts.observedUpstreamTtlMs)
        : null;
    const effectiveUpstreamTtlMs = upstreamTtlMs !== null ? upstreamTtlMs : observedUpstreamTtlMs;
    const upstreamExpiresAt = parseTimestampMs(
      context?.promptCacheExpiresAt ?? context?.promptCache?.expiresAt,
    );
    const upstreamRequestStartAt = parseTimestampMs(
      context?.requestedAt ??
        context?.requestStartedAt ??
        context?.promptCache?.requestedAt ??
        context?.promptCache?.requestStartedAt,
    );
    const upstreamDurationMs =
      typeof context?.durationMs === "number" && Number.isFinite(context.durationMs) && context.durationMs > 0
        ? Math.round(context.durationMs)
        : null;

    // Bound evaluation clock against wall-clock rollbacks using monotonic elapsed time
    // and the activation's high-water mark for the same request.
    let effectiveNow = now;
    if (
      typeof opts.nowMono === "number" &&
      Number.isFinite(opts.nowMono) &&
      typeof opts.observedAnchorMono === "number" &&
      Number.isFinite(opts.observedAnchorMono) &&
      typeof opts.observedAnchorWall === "number" &&
      Number.isFinite(opts.observedAnchorWall)
    ) {
      const monoElapsed = Math.max(0, Math.round(opts.nowMono - opts.observedAnchorMono));
      effectiveNow = Math.max(effectiveNow, Math.round(opts.observedAnchorWall) + monoElapsed);
    }
    if (typeof opts.highWaterNow === "number" && Number.isFinite(opts.highWaterNow)) {
      let hwFloor = Math.round(opts.highWaterNow);
      if (
        typeof opts.nowMono === "number" &&
        Number.isFinite(opts.nowMono) &&
        typeof opts.highWaterMono === "number" &&
        Number.isFinite(opts.highWaterMono)
      ) {
        hwFloor += Math.max(0, Math.round(opts.nowMono - opts.highWaterMono));
      }
      effectiveNow = Math.max(effectiveNow, hwFloor);
    }
    const latchedExpiredAt =
      typeof opts.latchedExpiredAt === "number" && Number.isFinite(opts.latchedExpiredAt)
        ? Math.round(opts.latchedExpiredAt)
        : null;
    const effectiveUpstreamExpiresAt =
      upstreamExpiresAt !== null ? upstreamExpiresAt : parseTimestampMs(opts.observedUpstreamExpiresAt);

    // Resolve policy strictly against the LAST-RUN harness & model so switching composer picker
    // to another harness while idle never applies the new harness's override to the existing cache.
    const effectiveDriver = lastRunDriver || driver;
    const effectiveProviderInstanceId = lastRunProviderInstanceId || providerInstanceId;
    const effectiveModel = lastRunModel || model;

    const policy = resolveCachePolicy({
      driver: effectiveDriver,
      providerInstanceId: effectiveProviderInstanceId,
      model: effectiveModel,
      overrides: opts.overrides,
      upstreamTtlMs: effectiveUpstreamTtlMs,
      hasUpstreamExpiresAt: effectiveUpstreamExpiresAt !== null,
    });

    if (policy.mode === "off") {
      return { visible: false, reason: "policy_off", policy };
    }

    if (compacting || justCompacted) {
      return { visible: false, reason: "compacting", policy };
    }

    // awaiting takes strict priority over working (user approval / input pauses API traffic so cache ticks)
    if (!awaiting && working) {
      return { visible: false, reason: "working", policy };
    }

    const usedTokens =
      context && typeof context.usedTokens === "number" && Number.isFinite(context.usedTokens) && context.usedTokens >= 0
        ? Math.round(context.usedTokens)
        : null;
    const outputTokens =
      context && typeof context.outputTokens === "number" && Number.isFinite(context.outputTokens) && context.outputTokens >= 0
        ? Math.round(context.outputTokens)
        : null;
    const reportedInputTokens =
      context && typeof context.lastInputTokens === "number" && Number.isFinite(context.lastInputTokens) && context.lastInputTokens >= 0
        ? Math.round(context.lastInputTokens)
        : context && typeof context.inputTokens === "number" && Number.isFinite(context.inputTokens) && context.inputTokens >= 0
          ? Math.round(context.inputTokens)
          : usedTokens !== null && outputTokens !== null
            ? Math.max(0, usedTokens - outputTokens)
            : null;
    const promptInputTokens = reportedInputTokens;
    const inputTokensUncertain = Boolean(
      policy.minCacheTokens > 0 && promptInputTokens === null && usedTokens !== null,
    );

    if (promptInputTokens !== null && promptInputTokens < policy.minCacheTokens) {
      return { visible: false, reason: "below_min_tokens", policy };
    }
    if (usedTokens !== null && usedTokens < policy.minCacheTokens) {
      return { visible: false, reason: "below_min_tokens", policy };
    }

    const observedTurnStartAt =
      typeof opts.observedTurnStartAt === "number" && Number.isFinite(opts.observedTurnStartAt)
        ? Math.min(effectiveNow, Math.round(opts.observedTurnStartAt))
        : null;
    const observedTurnEndAt =
      typeof opts.observedTurnEndAt === "number" && Number.isFinite(opts.observedTurnEndAt)
        ? Math.min(effectiveNow, Math.round(opts.observedTurnEndAt))
        : null;
    const observedRequestStartAt =
      typeof opts.observedRequestStartAt === "number" && Number.isFinite(opts.observedRequestStartAt)
        ? Math.min(effectiveNow, Math.round(opts.observedRequestStartAt))
        : null;

    let anchorAt = null;
    let displayAnchorAt = null;
    let expiresAt = null;
    let effectiveTtlMs = policy.ttlMs;
    let anchorSource = null;
    let anchorConfidence = null;
    let appliedMarginMs = 0;

    // Earliest local wall time at which this request was observed; pins clock-skewed future
    // `requestedAt` values and upstream TTL tier sizing so rerenders never drift forward.
    const obsWallRef =
      typeof opts.observedAnchorWall === "number" && Number.isFinite(opts.observedAnchorWall)
        ? Math.min(effectiveNow, Math.round(opts.observedAnchorWall))
        : effectiveNow;

    const effectiveUpstreamRequestStartAt =
      upstreamRequestStartAt !== null
        ? upstreamRequestStartAt
        : parseTimestampMs(opts.observedUpstreamReqStart);

    if (effectiveUpstreamExpiresAt !== null) {
      expiresAt = effectiveUpstreamExpiresAt;
      const effectiveRequestStartAt =
        effectiveUpstreamRequestStartAt !== null &&
        effectiveUpstreamRequestStartAt <= effectiveUpstreamExpiresAt
          ? effectiveUpstreamRequestStartAt
          : effectiveUpstreamRequestStartAt === null &&
              observedRequestStartAt !== null &&
              observedRequestStartAt <= effectiveUpstreamExpiresAt
            ? observedRequestStartAt
            : null;
      const pinnedSpan =
        typeof opts.observedPinnedUpstreamSpanMs === "number" &&
        Number.isFinite(opts.observedPinnedUpstreamSpanMs) &&
        opts.observedPinnedUpstreamSpanMs > 0
          ? Math.round(opts.observedPinnedUpstreamSpanMs)
          : 0;
      const spanForTier = Math.max(pinnedSpan, Math.max(0, effectiveUpstreamExpiresAt - obsWallRef));
      if (effectiveUpstreamTtlMs !== null) {
        effectiveTtlMs = effectiveUpstreamTtlMs;
      } else if (effectiveRequestStartAt !== null && effectiveUpstreamExpiresAt > effectiveRequestStartAt) {
        effectiveTtlMs = effectiveUpstreamExpiresAt - effectiveRequestStartAt;
      } else if (spanForTier > (effectiveTtlMs || 0)) {
        if (spanForTier <= 5 * 60000) {
          effectiveTtlMs = 5 * 60000;
        } else if (spanForTier <= 30 * 60000) {
          effectiveTtlMs = 30 * 60000;
        } else if (spanForTier <= 60 * 60000) {
          effectiveTtlMs = 60 * 60000;
        } else {
          effectiveTtlMs = Math.ceil(spanForTier / 3600000) * 3600000;
        }
      }
      anchorAt =
        effectiveRequestStartAt !== null
          ? observedRequestStartAt !== null && effectiveRequestStartAt > obsWallRef
            ? Math.min(obsWallRef, observedRequestStartAt)
            : Math.min(obsWallRef, effectiveRequestStartAt)
          : effectiveTtlMs
            ? effectiveUpstreamExpiresAt - effectiveTtlMs
            : effectiveUpstreamExpiresAt;
      displayAnchorAt = Math.min(effectiveNow, anchorAt);
      anchorSource = "upstream";
      anchorConfidence = "exact";
      appliedMarginMs = 0;
    } else if (effectiveUpstreamRequestStartAt !== null) {
      const clampedStart =
        observedRequestStartAt !== null && effectiveUpstreamRequestStartAt > obsWallRef
          ? Math.min(obsWallRef, observedRequestStartAt)
          : Math.min(obsWallRef, effectiveUpstreamRequestStartAt);
      anchorAt = clampedStart;
      displayAnchorAt = clampedStart;
      anchorSource = "upstream";
      anchorConfidence = "exact";
      appliedMarginMs = 0;
    } else {
      const ctxUpdatedAt =
        typeof opts.clampedContextUpdatedAt === "number" && Number.isFinite(opts.clampedContextUpdatedAt)
          ? Math.min(effectiveNow, Math.round(opts.clampedContextUpdatedAt))
          : parseTimestampMs(context?.updatedAt);
      if (ctxUpdatedAt !== null) {
        const clampedUpdated = Math.min(effectiveNow, ctxUpdatedAt);
        displayAnchorAt = clampedUpdated;
        if (upstreamDurationMs !== null) {
          anchorAt = clampedUpdated - upstreamDurationMs;
          appliedMarginMs = upstreamDurationMs;
          anchorSource = "context_duration";
          anchorConfidence = "exact";
        } else if (observedRequestStartAt !== null && observedRequestStartAt <= clampedUpdated) {
          // Live-observed message_start timestamp for this exact request.
          anchorAt = observedRequestStartAt;
          appliedMarginMs = clampedUpdated - observedRequestStartAt;
          anchorSource = "request_start";
          anchorConfidence = "exact";
        } else if (
          observedTurnStartAt !== null &&
          observedTurnStartAt <= clampedUpdated &&
          clampedUpdated - observedTurnStartAt <= marginMs
        ) {
          // Short live-observed turn: turn start is a tight conservative lower bound.
          anchorAt = observedTurnStartAt;
          appliedMarginMs = clampedUpdated - observedTurnStartAt;
          anchorSource = "observed_turn";
          anchorConfidence = "observed_turn";
        } else {
          // Request start is unknown (only completion timestamp `updatedAt` available, or a long
          // turn without an observed message_start): never fabricate updatedAt - 60s as a warm
          // countdown; expose completion time as an upper-bound uncertain window.
          anchorAt = clampedUpdated;
          appliedMarginMs = 0;
          anchorSource = "completion_only";
          anchorConfidence = "unknown_start";
        }
      } else if (observedRequestStartAt !== null) {
        const clampedObservedStart = Math.min(obsWallRef, observedRequestStartAt);
        anchorAt = clampedObservedStart;
        displayAnchorAt = clampedObservedStart;
        anchorSource = "request_start";
        anchorConfidence = "exact";
        appliedMarginMs = 0;
      } else if (observedTurnEndAt !== null) {
        displayAnchorAt = observedTurnEndAt;
        if (
          observedTurnStartAt !== null &&
          observedTurnStartAt <= observedTurnEndAt &&
          observedTurnEndAt - observedTurnStartAt <= marginMs
        ) {
          anchorAt = observedTurnStartAt;
          appliedMarginMs = observedTurnEndAt - observedTurnStartAt;
          anchorSource = "observed_turn";
          anchorConfidence = "observed_turn";
        } else {
          anchorAt = observedTurnEndAt;
          appliedMarginMs = 0;
          anchorSource = "completion_only";
          anchorConfidence = "unknown_start";
        }
      }
    }

    if (anchorAt === null) {
      return { visible: false, reason: "no_anchor", policy };
    }

    const instanceSwitched = Boolean(
      lastRunProviderInstanceId &&
        providerInstanceId &&
        lastRunProviderInstanceId !== providerInstanceId,
    );
    const modelSwitched = Boolean(
      lastRunModel && model && normalizeModelKey(lastRunModel) !== normalizeModelKey(model),
    );
    const switched = instanceSwitched || modelSwitched;
    const switchType = instanceSwitched && !modelSwitched ? "harness" : modelSwitched ? "model" : null;
    const rawExpiresAt =
      policy.mode === "countdown"
        ? expiresAt !== null
          ? expiresAt
          : anchorAt + (effectiveTtlMs || 300000)
        : null;
    const latchedExpired = Boolean(
      opts.latchedExpired === true ||
        (latchedExpiredAt !== null && rawExpiresAt !== null && rawExpiresAt <= latchedExpiredAt),
    );
    const isDefinitelyExpired = Boolean(
      policy.mode === "countdown" && (latchedExpired || (rawExpiresAt !== null && effectiveNow >= rawExpiresAt)),
    );
    const kind = switched
      ? "model_switched"
      : policy.mode === "best_effort"
        ? "best_effort"
        : anchorConfidence === "unknown_start" && !isDefinitelyExpired
          ? "uncertain_countdown"
          : "countdown";

    const schedule = buildCacheSchedule({
      kind,
      switchType,
      mode: policy.mode,
      anchorAt,
      displayAnchorAt,
      expiresAt,
      ttlMs: effectiveTtlMs,
      awaiting,
      latchedExpired,
      now: effectiveNow,
      lang,
    });

    const activeSlot = schedule.slots[schedule.activeIndex] || schedule.slots[0];
    return {
      visible: true,
      kind,
      switchType,
      mode: policy.mode,
      policy,
      driver: effectiveDriver,
      providerInstanceId: effectiveProviderInstanceId,
      currentProviderInstanceId: providerInstanceId,
      providerDisplayName:
        typeof opts.providerDisplayName === "string" && opts.providerDisplayName.trim()
          ? opts.providerDisplayName.trim()
          : null,
      model,
      lastRunModel,
      lastRunProviderInstanceId,
      awaiting,
      usedTokens,
      promptInputTokens,
      inputTokensUncertain,
      attributionUncertain: Boolean(opts.attributionUncertain),
      anchorAt,
      displayAnchorAt,
      expiresAt: schedule.expiresAt,
      soonAt: schedule.soonAt,
      ttlMs: effectiveTtlMs,
      anchorSource,
      anchorConfidence,
      appliedMarginMs,
      effectiveNow,
      latchedExpired,
      tone: activeSlot ? activeSlot.tone : "expired",
      dot: activeSlot ? activeSlot.dot : "hollow",
      label: activeSlot ? activeSlot.label : "",
      schedule,
    };
  }

  function formatCacheBasisLabel(basis, lang) {
    const isEn = typeof lang === "string" && lang.toLowerCase().startsWith("en");
    switch (basis) {
      case "reported":
        return isEn ? "reported by T3" : "T3 实报";
      case "documented":
        return isEn ? "documented" : "官方文档";
      case "override":
        return isEn ? "custom" : "自定义";
      case "best_effort":
        return isEn ? "best-effort" : "尽力缓存";
      case "assumed":
        return isEn ? "assumed default" : "默认假定";
      default:
        return isEn ? "unknown" : "未知";
    }
  }

  function formatCacheTooltip(cacheState, nowWall, lang, extraLine) {
    if (!cacheState || !cacheState.visible) return extraLine || "";
    const isEn = typeof lang === "string" && lang.toLowerCase().startsWith("en");
    const now = Number.isFinite(nowWall) ? Math.round(nowWall) : Date.now();
    const asOf = formatClockTime(now, true);
    const familyName = isEn ? cacheState.policy.labelEn : cacheState.policy.labelZh;
    const basisText = formatCacheBasisLabel(cacheState.policy.basis, lang);
    const tokCount = cacheState.promptInputTokens ?? cacheState.usedTokens;
    const tokStr = formatTokenCount(tokCount);
    const tokNote = cacheState.inputTokensUncertain
      ? isEn
        ? " (total context; prompt input count unreported)"
        : "（含输出总量，宿主未单独上报输入 token）"
      : "";
    const dwellStart =
      cacheState.mode === "best_effort" || cacheState.anchorConfidence === "unknown_start"
        ? (cacheState.displayAnchorAt ?? cacheState.anchorAt ?? now)
        : (cacheState.anchorAt ?? now);
    const dwellMs = Math.max(0, now - dwellStart);
    const dwellStr = formatExactDwell(dwellMs, lang);
    const startClock = formatClockTime(dwellStart, true);

    const lines = [];
    if (cacheState.kind === "model_switched") {
      if (cacheState.switchType === "harness") {
        if (isEn) {
          lines.push(
            `Harness switched from ${cacheState.lastRunProviderInstanceId} to ${cacheState.currentProviderInstanceId} — caches are not shared across harnesses, so the next turn will re-read full context${tokStr ? ` (~${tokStr} tokens${tokNote})` : ""}.`,
          );
          lines.push(`Dwell ${dwellStr} (since ${startClock}) · as of ${asOf}`);
        } else {
          lines.push(
            `工具已从 ${cacheState.lastRunProviderInstanceId} 切换为 ${cacheState.currentProviderInstanceId}（不同 Harness 不共享缓存，下次发送将全量重读${tokStr ? ` ≈${tokStr} tokens${tokNote}` : ""}）`,
          );
          lines.push(`已停留 ${dwellStr}（上次请求 ${startClock} 起）· 截至 ${asOf}`);
        }
      } else if (isEn) {
        lines.push(
          `Model switched from ${cacheState.lastRunModel} to ${cacheState.model} — caches are per-model, so the next turn will re-read full context${tokStr ? ` (~${tokStr} tokens${tokNote})` : ""}.`,
        );
        lines.push(`Dwell ${dwellStr} (since ${startClock}) · as of ${asOf}`);
      } else {
        lines.push(
          `模型已从 ${cacheState.lastRunModel} 切换为 ${cacheState.model}（不同模型不共享缓存，下次发送将全量重读${tokStr ? ` ≈${tokStr} tokens${tokNote}` : ""}）`,
        );
        lines.push(`已停留 ${dwellStr}（上次请求 ${startClock} 起）· 截至 ${asOf}`);
      }
    } else if (cacheState.mode === "best_effort") {
      if (isEn) {
        lines.push(`Dwell ${dwellStr} (since ${startClock}) · ${familyName} (best-effort, no fixed TTL)`);
        lines.push(
          tokStr
            ? `Current context ~${tokStr} tokens${tokNote} · as of ${asOf}`
            : `As of ${asOf}`,
        );
        lines.push(
          "Implicit cache may be evicted anytime; switching model or editing history also invalidates cache.",
        );
      } else {
        lines.push(`已停留 ${dwellStr}（上次完成 ${startClock} 起）· ${familyName}（尽力缓存，无固定清空时限）`);
        lines.push(
          tokStr ? `当前上下文 ≈${tokStr} tokens${tokNote} · 截至 ${asOf}` : `截至 ${asOf}`,
        );
        lines.push("隐式缓存随时可能被服务端回收；换模型 / 改 effort / 编辑历史也会失效");
      }
    } else {
      const hasTtlWindow = Number.isFinite(cacheState.ttlMs) && cacheState.ttlMs > 0;
      const ttlLabel = hasTtlWindow ? formatTtlWindowLabel(cacheState.ttlMs, lang) : "";
      const expClock = cacheState.expiresAt ? formatClockTime(cacheState.expiresAt, true) : "";
      const isExpiredNow =
        cacheState.latchedExpired === true ||
        (cacheState.expiresAt !== null && now >= cacheState.expiresAt);
      const hasUnknownStart = cacheState.anchorConfidence === "unknown_start";
      if (isEn) {
        const windowPart = hasTtlWindow ? `${ttlLabel} window` : "reported expiry";
        if (hasUnknownStart) {
          lines.push(
            `Since completion ${dwellStr} (completed ${startClock}; request start unknown) · ${windowPart} (${familyName} · ${basisText})`,
          );
        } else {
          lines.push(
            `Dwell ${dwellStr} (request start ${startClock}) · ${windowPart} (${familyName} · ${basisText})`,
          );
        }
        if (isExpiredNow) {
          lines.push(
            tokStr
              ? `Cache window likely expired (~${tokStr} tokens${tokNote} will re-read) · as of ${asOf}`
              : `Cache window likely expired · as of ${asOf}`,
          );
        } else if (hasUnknownStart) {
          lines.push(
            tokStr
              ? `Cache may already be expired if generation ran long; latest possible expiry ≤${expClock} (~${tokStr} tokens${tokNote}) · as of ${asOf}`
              : `Cache may already be expired if generation ran long; latest possible expiry ≤${expClock} · as of ${asOf}`,
          );
        } else {
          lines.push(
            tokStr
              ? `Send by ~${expClock} to reuse ~${tokStr} tokens${tokNote} · as of ${asOf}`
              : `Send by ~${expClock} to keep cache warm · as of ${asOf}`,
          );
        }
        if (cacheState.attributionUncertain) {
          lines.push("Last run completed off-screen without reported harness identity.");
        }
        lines.push(
          "Time-based estimate only; switching model/effort/fast mode or editing history also invalidates cache.",
        );
      } else {
        const windowPartZh = hasTtlWindow ? `窗口 ${ttlLabel}` : "实报过期时间";
        if (hasUnknownStart) {
          lines.push(
            `距上次完成已停留 ${dwellStr}（完成于 ${startClock}，未观测到请求开始时间）· ${windowPartZh}（${familyName} · ${basisText}）`,
          );
        } else {
          lines.push(
            `已停留 ${dwellStr}（上次请求 ${startClock} 起）· ${windowPartZh}（${familyName} · ${basisText}）`,
          );
        }
        if (isExpiredNow) {
          lines.push(
            tokStr
              ? `缓存窗口预计已过（下次发送将重读 ≈${tokStr} tokens${tokNote}）· 截至 ${asOf}`
              : `缓存窗口预计已过 · 截至 ${asOf}`,
          );
        } else if (hasUnknownStart) {
          lines.push(
            tokStr
              ? `若该轮生成耗时较长，缓存可能已失效；最晚过期时间 ≤${expClock}（≈${tokStr} tokens${tokNote}）· 截至 ${asOf}`
              : `若该轮生成耗时较长，缓存可能已失效；最晚过期时间 ≤${expClock} · 截至 ${asOf}`,
          );
        } else {
          lines.push(
            tokStr
              ? `约 ${expClock} 前发送可复用 ≈${tokStr} tokens${tokNote} · 截至 ${asOf}`
              : `约 ${expClock} 前发送预计仍可命中缓存 · 截至 ${asOf}`,
          );
        }
        if (cacheState.attributionUncertain) {
          lines.push("上一轮在后台完成且宿主未上报执行工具，下次发送后恢复精确跟踪");
        }
        lines.push("仅按时间估算；换模型 / 改 effort / 切 fast / 编辑历史也会失效");
      }
    }

    if (extraLine) {
      lines.push(extraLine);
    }
    return lines.join("\n");
  }

  function formatCacheAriaLabel(cacheState, lang, screenTimeAria) {
    if (!cacheState || !cacheState.visible) return screenTimeAria || "";
    const isEn = typeof lang === "string" && lang.toLowerCase().startsWith("en");
    const familyName = isEn ? cacheState.policy.labelEn : cacheState.policy.labelZh;
    let cachePart;
    if (cacheState.kind === "model_switched") {
      if (cacheState.switchType === "harness") {
        cachePart = isEn
          ? `Harness switched from ${cacheState.lastRunProviderInstanceId} to ${cacheState.currentProviderInstanceId}, next turn will re-read context`
          : `工具已从 ${cacheState.lastRunProviderInstanceId} 切换为 ${cacheState.currentProviderInstanceId}，下次发送将全量重读上下文`;
      } else {
        cachePart = isEn
          ? `Model switched from ${cacheState.lastRunModel} to ${cacheState.model}, next turn will re-read context`
          : `模型已从 ${cacheState.lastRunModel} 切换为 ${cacheState.model}，下次发送将全量重读上下文`;
      }
    } else if (cacheState.mode === "best_effort") {
      const since = formatClockTime(cacheState.displayAnchorAt ?? cacheState.anchorAt, false);
      cachePart = isEn
        ? `${familyName} best-effort cache, last completed at ${since}`
        : `${familyName} 尽力缓存，上次完成于 ${since}`;
    } else if (cacheState.kind === "uncertain_countdown") {
      const exp = cacheState.expiresAt ? formatClockTime(cacheState.expiresAt, false) : "";
      cachePart = isEn
        ? `${familyName} prompt cache start unknown, latest possible expiry ${exp}`
        : `${familyName} 缓存请求开始时间未知，最晚过期约 ${exp}`;
    } else {
      const exp = cacheState.expiresAt ? formatClockTime(cacheState.expiresAt, false) : "";
      cachePart = isEn
        ? `${familyName} prompt cache window estimated until ${exp}`
        : `${familyName} 缓存窗口预计至 ${exp}`;
    }
    if (screenTimeAria) {
      return isEn ? `${cachePart}; ${screenTimeAria}` : `${cachePart}；${screenTimeAria}`;
    }
    return isEn
      ? `${cachePart} (click to open Screen Time settings)`
      : `${cachePart}（点击打开屏幕时间设置）`;
  }

  /**
   * Pure C-flip schedule builder for the Screen Time corner pill.
   * Zero JS timers, zero continuous animations: emits discrete 1ms visibility slots
   * at exact 1-second boundaries under 1 minute, exact 1-minute boundaries at >= 1 minute,
   * and an optional terminal paused-dot slot at `remainingIdleMs`.
   */
  function buildScreenTimeSchedule(input) {
    const opts = input && typeof input === "object" ? input : {};
    const baseMs = Number.isFinite(opts.baseMs) && opts.baseMs > 0 ? Math.floor(opts.baseMs) : 0;
    const running = Boolean(opts.running);
    const lang = opts.lang || "zh";
    const rawRem = opts.remainingIdleMs;
    const hasFinitePause = typeof rawRem === "number" && Number.isFinite(rawRem);

    if (!running || (hasFinitePause && rawRem <= 0)) {
      return {
        slots: [
          {
            index: 0,
            delayOnMs: 0,
            delayOffMs: null,
            active: true,
            paused: true,
            label: formatDuration(baseMs, lang),
          },
        ],
        activeIndex: 0,
        pendingFlips: 0,
        horizonMs: 0,
        pausedAtMs: 0,
      };
    }

    const pauseDelay = hasFinitePause ? Math.max(1, Math.round(rawRem)) : Infinity;
    const rawSlots = [
      {
        delayOnMs: 0,
        paused: false,
        label: formatDuration(baseMs, lang),
      },
    ];

    let curMs = baseMs;
    const maxActiveSlots = MAX_SCREEN_TIME_SLOTS - (hasFinitePause ? 1 : 0);

    // Sub-minute phase: exact 1-second transitions until 60s (1m) or pauseDelay
    while (curMs < 60000 && rawSlots.length < maxActiveSlots) {
      const nextMs = (Math.floor(curMs / 1000) + 1) * 1000;
      const delay = nextMs - baseMs;
      if (delay >= pauseDelay) break;
      rawSlots.push({
        delayOnMs: delay,
        paused: false,
        label: formatDuration(nextMs, lang),
      });
      curMs = nextMs;
    }

    // Minute-and-above phase: exact 1-minute transitions when within slot budget,
    // or uniform adaptive minute stride across long idle caps (e.g. 60m/120m with auto-pause off)
    // so the pill never freezes in a dead zone before reaching `pauseDelay`.
    if (curMs >= 60000 && rawSlots.length < maxActiveSlots) {
      const remainingSlots = maxActiveSlots - rawSlots.length;
      if (hasFinitePause) {
        const endMs = baseMs + pauseDelay;
        const firstNextMin = (Math.floor(curMs / 60000) + 1) * 60000;
        if (firstNextMin < endMs) {
          const totalMinSteps = Math.floor((endMs - 1 - firstNextMin) / 60000) + 1;
          const strideMin = Math.max(1, Math.ceil(totalMinSteps / remainingSlots));
          for (
            let nextMs = firstNextMin;
            nextMs < endMs && rawSlots.length < maxActiveSlots;
            nextMs += strideMin * 60000
          ) {
            const delay = nextMs - baseMs;
            if (delay >= pauseDelay) break;
            rawSlots.push({
              delayOnMs: delay,
              paused: false,
              label: formatDuration(nextMs, lang),
            });
            curMs = nextMs;
          }
        }
      } else {
        const cap = Math.min(maxActiveSlots, rawSlots.length + 30);
        while (rawSlots.length < cap) {
          const nextMs = (Math.floor(curMs / 60000) + 1) * 60000;
          rawSlots.push({
            delayOnMs: nextMs - baseMs,
            paused: false,
            label: formatDuration(nextMs, lang),
          });
          curMs = nextMs;
        }
      }
    }

    // Terminal paused-dot slot when the active idle limit expires
    if (hasFinitePause) {
      rawSlots.push({
        delayOnMs: pauseDelay,
        paused: true,
        label: formatDuration(baseMs + pauseDelay, lang),
      });
    }

    // Deduplicate any coincident transition delays onto the later state (strictly monotonic delays)
    const deduped = [];
    for (let i = 0; i < rawSlots.length; i += 1) {
      const item = rawSlots[i];
      const delayOnMs = i === 0 ? 0 : Math.max(1, Math.round(item.delayOnMs));
      if (deduped.length > 0 && delayOnMs <= deduped[deduped.length - 1].delayOnMs) {
        deduped[deduped.length - 1] = {
          ...item,
          delayOnMs: deduped[deduped.length - 1].delayOnMs,
        };
      } else {
        deduped.push({ ...item, delayOnMs });
      }
    }

    const slots = deduped.map((item, idx) => {
      const next = idx + 1 < deduped.length ? deduped[idx + 1] : null;
      return {
        index: idx,
        delayOnMs: item.delayOnMs,
        delayOffMs: next ? next.delayOnMs : null,
        active: idx === 0,
        paused: Boolean(item.paused),
        label: item.label,
      };
    });

    const lastDelay = slots.length > 0 ? slots[slots.length - 1].delayOnMs : 0;
    return {
      slots,
      activeIndex: 0,
      pendingFlips: Math.max(0, slots.length - 1),
      horizonMs: lastDelay,
      pausedAtMs: hasFinitePause ? pauseDelay : null,
    };
  }

  return {
    DEFAULT_MIN_SPAN_MS,
    DEFAULT_SLEEP_DRIFT_MS,
    DEFAULT_ACTIVITY_THROTTLE_MS,
    DEFAULT_CHECKPOINT_MS,
    DEFAULT_INACTIVITY_PAUSE_MS,
    DEFAULT_INACTIVITY_PAUSE_ENABLED,
    DEFAULT_SHOW_CACHE_TIMER,
    DEFAULT_CACHE_ANCHOR_MARGIN_MS,
    MAX_CACHE_SCHEDULE_SLOTS,
    MAX_SCREEN_TIME_SLOTS,
    MAX_CACHE_TTL_OVERRIDE_MINUTES,
    VALID_IDLE_CAP_MINUTES,
    DEFAULT_IDLE_CAP_MINUTES,
    VALID_RETENTION_DAYS,
    DEFAULT_RETENTION_DAYS,
    hasOwn,
    safeGetOwn,
    safeSetOwn,
    safeAddCount,
    isValidDayKey,
    parseDayKeyParts,
    parseRoute,
    parseThreadRouteHash,
    parseThreadIdentity,
    localDayKey,
    shiftLocalDayKey,
    splitSpanByLocalDay,
    applySliceToDayBucket,
    createTrackerEngine,
    dayRangeKeys,
    PROJECT_COLOR_COUNT,
    MAX_VISIBLE_CHART_PROJECTS,
    UNASSIGNED_PROJECT_KEY,
    OTHER_PROJECT_KEY,
    LEGACY_SERIES_KEY,
    dayOfWeekMon0,
    startOfWeekKey,
    startOfMonthKey,
    endOfMonthKey,
    monthWeeks,
    periodDayKeys,
    shiftPeriod,
    niceDurationTicks,
    formatCompactDuration,
    rankProjectColors,
    buildChartModel,
    resolveThreadProject,
    aggregateBuckets,
    formatDuration,
    buildJsonExport,
    buildCsvRows,
    buildCsvExport,
    sanitizeCacheTtlOverrideValue,
    sanitizeCacheTtlOverrides,
    cacheTtlOverridesEqual,
    normalizeModelFamilySlug,
    classifyCacheFamily,
    resolveCachePolicy,
    formatTtlWindowLabel,
    formatCacheBasisLabel,
    getCacheTtlOptionsForFamily,
    isPostCompactionContext,
    deriveThreadCacheObservation,
    formatClockTime,
    formatTokenCount,
    formatExactDwell,
    buildScreenTimeSchedule,
    buildCacheSchedule,
    evaluateCacheState,
    formatCacheTooltip,
    formatCacheAriaLabel,
  };
})();

if (typeof module === "object" && module.exports) module.exports = ScreenTimeLogic;
