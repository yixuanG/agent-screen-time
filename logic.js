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

  const DAY_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
  const FORMULA_PREFIX_RE = /^(?:\s*[=+\-@]|[\t\r])/;
  const MAX_SPLIT_STEPS = 100000;
  const MAX_ALL_RANGE_DAYS = 3660;
  const RESERVED_NON_THREAD_ROUTES = new Set(["settings", "draft", "usage"]);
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
    const dt = new Date(y, mo - 1, d, 12, 0, 0, 0);
    dt.setFullYear(y, mo - 1, d);
    if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) {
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
   * Shift a YYYY-MM-DD key by deltaDays using local calendar arithmetic (never +-86400000).
   */
  function shiftLocalDayKey(dayKey, deltaDays) {
    const parts = parseDayKeyParts(dayKey);
    if (!parts || !Number.isFinite(deltaDays)) return dayKey;
    const dt = new Date(parts.y, parts.m, parts.d + Math.trunc(deltaDays), 12, 0, 0, 0);
    dt.setFullYear(parts.y, parts.m, parts.d + Math.trunc(deltaDays));
    return localDayKey(dt.getTime());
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

    if (Array.isArray(slice?.hourlyDeltas)) {
      for (const pair of slice.hourlyDeltas) {
        if (Array.isArray(pair)) {
          const h = pair[0];
          const ms = pair[1];
          if (Number.isInteger(h) && h >= 0 && h < 24 && Number.isFinite(ms) && ms > 0) {
            hourlyMs[h] += Math.round(ms);
          }
        }
      }
    } else if (Array.isArray(slice?.hourlyMs)) {
      for (let h = 0; h < 24; h += 1) {
        const ms = slice.hourlyMs[h];
        if (Number.isFinite(ms) && ms > 0) {
          hourlyMs[h] += Math.round(ms);
        }
      }
    }

    const modelKey =
      typeof opts?.model === "string" && opts.model.trim() ? opts.model.trim() : "unknown";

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
          safeSetOwn(nextThreads, k, {
            ms: Number.isFinite(entry.ms) && entry.ms >= 0 ? Math.round(entry.ms) : 0,
            visits: Number.isFinite(entry.visits) && entry.visits >= 0 ? Math.trunc(entry.visits) : 0,
            firstAt: Number.isFinite(entry.firstAt) && entry.firstAt > 0 ? Math.round(entry.firstAt) : 0,
            lastAt: Number.isFinite(entry.lastAt) && entry.lastAt > 0 ? Math.round(entry.lastAt) : 0,
            models: entryModels,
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
      safeSetOwn(nextThreads, key, {
        ms: (prev ? prev.ms : 0) + dur,
        visits: (prev ? prev.visits : 0) + visitInc,
        firstAt: prev && prev.firstAt > 0 ? Math.min(prev.firstAt, sliceFirst) : sliceFirst,
        lastAt: prev && prev.lastAt > 0 ? Math.max(prev.lastAt, sliceLast) : sliceLast,
        models: prevModels,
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
    let lastHumanMono = null;
    let lastTargetKey = null;
    // Identity of the newest valid target. Like lastTargetKey it survives clearTarget, so a
    // remount can be recognised as the same conversation even when its key changed.
    let lastTargetIdentity = null;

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

      if (capMs > 0 && rawEndMono - span.lastActivityMono >= capMs) {
        state.awaitingHumanResume = true;
      }

      let endMono = Math.max(span.startMono, rawEndMono);
      let finalReason = reason;

      if (capMs > 0 && rawEndMono - span.lastActivityMono > capMs) {
        endMono = Math.max(span.startMono, Math.min(endMono, span.lastActivityMono + capMs));
        if (!preserveReasonOnCap) {
          finalReason = "idle_capped";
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
     * Unified discontinuity + 5-min timer-free checkpoint observer.
     * Runs at the beginning of every public state mutation / activity call (except dispose).
     */
    function observe(wall, mono) {
      if (state.disposed || !state.openSpan) return;
      const span = state.openSpan;

      const currentOffset = wall - mono;
      const isMonoBackward = mono < span.lastSeenMono;
      const isClockDrift = Math.abs(currentOffset - span.offsetMs) > sleepDriftMs;

      if (isMonoBackward || isClockDrift) {
        const prevActivityMono = span.lastActivityMono;
        const wasContinuation = span.continuation;
        if (!isMonoBackward) {
          const currentIdleAge = Math.max(0, mono - prevActivityMono);
          const closeEnd =
            capMs > 0 ? Math.min(span.lastSeenMono, prevActivityMono + capMs) : span.lastSeenMono;
          const committed = closeOpenSpan(closeEnd, "clock_jump", true);
          if (capMs > 0 && currentIdleAge >= capMs) {
            state.awaitingHumanResume = true;
            return;
          }
          if (isEligible()) {
            openNewSpan(wall, mono, wasContinuation || committed, prevActivityMono);
          }
          return;
        }

        const ageBeforeJump = Math.max(0, span.lastSeenMono - prevActivityMono);
        const closeEnd =
          capMs > 0 ? Math.min(span.lastSeenMono, prevActivityMono + capMs) : span.lastSeenMono;
        const committed = closeOpenSpan(closeEnd, "clock_jump", true);
        lastHumanMono = mono - ageBeforeJump;
        if (capMs > 0 && ageBeforeJump >= capMs) {
          state.awaitingHumanResume = true;
          return;
        }
        if (isEligible()) {
          openNewSpan(wall, mono, wasContinuation || committed, mono - ageBeforeJump);
        }
        return;
      }

      span.lastSeenMono = mono;

      if (mono - span.startMono >= checkpointMs) {
        const preservedActivityMono = span.lastActivityMono;
        const wasContinuation = span.continuation;
        const exceededCap = capMs > 0 && mono - preservedActivityMono >= capMs;
        const closeEnd = exceededCap ? Math.min(mono, preservedActivityMono + capMs) : mono;
        const closeReason =
          capMs > 0 && mono - preservedActivityMono > capMs ? "idle_capped" : "checkpoint";
        const committed = closeOpenSpan(closeEnd, closeReason, true);
        if (exceededCap) {
          state.awaitingHumanResume = true;
          return;
        }
        // Preserve lastActivityMono so non-human events never grant fresh human time;
        // human noteActivity immediately splits into a fresh visit with lastActivityMono = mono.
        if (isEligible()) {
          openNewSpan(wall, mono, wasContinuation || committed, preservedActivityMono);
        }
      }
    }

    function syncEligibilityOnEnable(wall, mono) {
      if (isEligible() && !state.openSpan) {
        lastHumanMono = mono;
        openNewSpan(wall, mono, false, mono);
      }
    }

    function syncEligibilityPreservingIdle(wall, mono) {
      if (!isEligible() || state.openSpan) return;
      if (lastHumanMono !== null && mono >= lastHumanMono) {
        if (capMs > 0 && mono - lastHumanMono >= capMs) {
          state.awaitingHumanResume = true;
          return;
        }
        openNewSpan(wall, mono, false, lastHumanMono);
        return;
      }
      lastHumanMono = mono;
      openNewSpan(wall, mono, false, mono);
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
        if (state.openSpan) {
          closeOpenSpan(ts.mono, "target_clear", false);
        }
        state.ownerId = null;
        state.target = null;
        state.model = null;
        return;
      }

      const ts = resolveTimestamps(nowWall, nowMono);
      if (!ts) return;
      observe(ts.wall, ts.mono);

      const nextModel = typeof model === "string" && model.trim() ? model.trim() : null;
      const prevKey = state.target ? state.target.key : null;
      const sameKey = prevKey === identity.key;
      // A draft overlay that unmounted before its promotion was flushed remounts under the saved
      // key of the same conversation: same threadKey, draft -> openable, compatible environment.
      const isDraftPromotionRemount = Boolean(
        !sameKey &&
          prevKey === null &&
          lastTargetIdentity &&
          !lastTargetIdentity.openable &&
          identity.openable &&
          typeof lastTargetIdentity.threadKey === "string" &&
          lastTargetIdentity.threadKey.length > 0 &&
          identity.threadKey === lastTargetIdentity.threadKey &&
          (!lastTargetIdentity.environmentId ||
            !identity.environmentId ||
            lastTargetIdentity.environmentId === identity.environmentId),
      );
      const isSameThreadRemount =
        (!sameKey && prevKey === null && lastTargetKey === identity.key) ||
        isDraftPromotionRemount;
      const sameModel = state.model === nextModel;

      rememberLastTarget(identity);
      state.ownerId = ownerId;
      state.target = { ...identity };

      if (!sameKey) {
        if (state.openSpan) {
          closeOpenSpan(ts.mono, "target_change", false);
        }
        state.model = nextModel;
        if (isSameThreadRemount) {
          syncEligibilityPreservingIdle(ts.wall, ts.mono);
          return;
        }
        state.awaitingHumanResume = false;
        lastHumanMono = ts.mono;
        if (isEligible()) {
          openNewSpan(ts.wall, ts.mono, false, ts.mono);
        }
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
          const committed = closeOpenSpan(ts.mono, "model_change", false);
          if (isEligible()) {
            openNewSpan(ts.wall, ts.mono, wasContinuation || committed, prevActivity);
          }
        }
      } else if (isEligible() && !state.openSpan) {
        syncEligibilityPreservingIdle(ts.wall, ts.mono);
      }
    }

    function promoteDraftTarget(ownerId, identity, model, nowWall, nowMono) {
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

      if (state.openSpan) {
        closeOpenSpan(ts.mono, "target_change", false);
      }
      const nextModel = typeof model === "string" && model.trim() ? model.trim() : null;
      rememberLastTarget(identity);
      state.target = { ...identity };
      state.model = nextModel;
      syncEligibilityPreservingIdle(ts.wall, ts.mono);
      return true;
    }

    function clearTarget(ownerId, nowWall, nowMono) {
      if (state.disposed) return;
      if (state.ownerId !== ownerId) return;
      const ts = resolveTimestamps(nowWall, nowMono);
      if (!ts) return;
      observe(ts.wall, ts.mono);
      if (state.openSpan) {
        closeOpenSpan(ts.mono, "target_clear", false);
      }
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
        const committed = closeOpenSpan(ts.mono, "model_change", false);
        if (isEligible()) {
          openNewSpan(ts.wall, ts.mono, wasContinuation || committed, prevActivity);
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

      state.suspended = Boolean(suspended);
      if (!isEligible()) {
        if (state.openSpan) closeOpenSpan(ts.mono, "suspended", false);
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
        !isEligible() ||
        (state.openSpan && !isRouteCompatibleWithTarget(state.route, state.openSpan.identity))
      ) {
        if (state.openSpan) closeOpenSpan(ts.mono, "route_leave", false);
      }
      if (isEligible()) {
        syncEligibilityPreservingIdle(ts.wall, ts.mono);
      }
    }

    function setRouteActive(routeActive, nowWall, nowMono) {
      setRoute(routeActive ? null : { kind: "non_thread" }, nowWall, nowMono);
    }

    function setIdleCapMinutes(minutes, nowWall, nowMono) {
      if (state.disposed) return;
      const ts = resolveTimestamps(nowWall, nowMono);
      if (ts) observe(ts.wall, ts.mono);
      capMs = resolveCapMs(minutes, undefined);
    }

    function noteActivity(nowWall, nowMono) {
      if (state.disposed) return;
      const ts = resolveTimestamps(nowWall, nowMono);
      if (!ts) return;
      observe(ts.wall, ts.mono);

      const wasSuspended = state.suspended;
      const wasAwaiting = state.awaitingHumanResume;
      lastHumanMono = ts.mono;
      if (wasSuspended) state.suspended = false;
      if (wasAwaiting) state.awaitingHumanResume = false;
      if ((wasSuspended || wasAwaiting) && isEligible() && !state.openSpan) {
        openNewSpan(ts.wall, ts.mono, false, ts.mono);
        return;
      }

      if (!state.openSpan) return;

      // Split idle gap BEFORE updating lastActivityMono so returning after long idle never wipes out the idle cap
      if (capMs > 0 && ts.mono - state.openSpan.lastActivityMono > capMs) {
        const cappedEnd = state.openSpan.lastActivityMono + capMs;
        closeOpenSpan(cappedEnd, "idle_capped", true);
        state.awaitingHumanResume = false;
        if (isEligible()) {
          openNewSpan(ts.wall, ts.mono, false, ts.mono);
        }
        return;
      }

      if (ts.mono - state.openSpan.lastActivityMono >= activityThrottleMs) {
        state.openSpan.lastActivityMono = ts.mono;
      }
    }

    function flush(reason, nowWall, nowMono) {
      if (state.disposed) return;
      const ts = resolveTimestamps(nowWall, nowMono);
      if (!ts) return;
      observe(ts.wall, ts.mono);
      if (!state.openSpan) return;

      const prevActivity = state.openSpan.lastActivityMono;
      const wasContinuation = state.openSpan.continuation;
      const flushReason = typeof reason === "string" && reason ? reason : "flush";
      const committed = closeOpenSpan(ts.mono, flushReason, false);
      if (isEligible()) {
        openNewSpan(ts.wall, ts.mono, wasContinuation || committed, prevActivity);
      }
    }

    function dispose() {
      state.disposed = true;
      state.openSpan = null;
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
      const effectiveEnd =
        capMs > 0 ? Math.min(mono, state.openSpan.lastActivityMono + capMs) : mono;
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
      const effectiveEndMono =
        capMs > 0 ? Math.min(mono, span.lastActivityMono + capMs) : mono;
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
      noteActivity,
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

  /**
   * Aggregate DayBuckets + meta + live threads/projects into dashboard view models.
   */
  function aggregateBuckets(buckets, metaMap, liveThreads, liveProjects, opts) {
    const bucketMap = normalizeBucketMap(buckets);
    const meta = metaMap && typeof metaMap === "object" && !Array.isArray(metaMap) ? metaMap : {};
    const options = opts && typeof opts === "object" ? opts : {};
    const todayKey = isValidDayKey(options.todayKey) ? options.todayKey : localDayKey(Date.now());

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

    const liveThreadsByKey = new Map();
    if (Array.isArray(liveThreads)) {
      for (const lt of liveThreads) {
        if (lt && typeof lt.environmentId === "string" && lt.environmentId && typeof lt.threadId === "string" && lt.threadId) {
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

    let totalMs = 0;
    let activeDays = 0;
    let totalCommits = 0;
    const dailySeries = [];
    const hourlySeries = new Array(24).fill(0);
    const threadAcc = new Map();
    const modelAcc = new Map();

    for (const day of selectedDays) {
      const b = bucketMap.get(day);
      const dayMs = Number.isFinite(b?.totalMs) && b.totalMs > 0 ? Math.round(b.totalMs) : 0;
      const dayCommits = Number.isFinite(b?.commits) && b.commits > 0 ? Math.trunc(b.commits) : 0;

      totalMs += dayMs;
      if (dayMs > 0) activeDays += 1;
      totalCommits += dayCommits;
      dailySeries.push({ day, ms: dayMs, commits: dayCommits });

      if (Array.isArray(b?.hourlyMs)) {
        for (let h = 0; h < 24; h += 1) {
          const v = b.hourlyMs[h];
          if (Number.isFinite(v) && v > 0) {
            hourlySeries[h] += Math.round(v);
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
              const lt = liveThreadsByKey.get(tKey);
              const me = safeGetOwn(meta, tKey);
              const fallbackModel =
                (typeof lt?.model === "string" && lt.model.trim()) ||
                (typeof me?.model === "string" && me.model.trim()) ||
                "unknown";
              modelAcc.set(fallbackModel, (modelAcc.get(fallbackModel) || 0) + ms);
            }
          }
        }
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
      if (effectiveStart <= rangeEnd) {
        calendarDaysInRange = calendarDayDiffInclusive(effectiveStart, rangeEnd);
        avgDailyMs = calendarDaysInRange > 0 ? Math.floor(totalMs / calendarDaysInRange) : 0;
      }
    }

    const byThread = [];
    const projectAcc = new Map();

    for (const [tKey, rec] of threadAcc.entries()) {
      const lt = liveThreadsByKey.get(tKey) || null;
      const rawMe = safeGetOwn(meta, tKey);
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
        (environmentId && projectId ? liveProjByEnvAndId.get(`${environmentId}\0${projectId}`) : null) ||
        (projectId ? liveProjById.get(projectId) : null) ||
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
      const share = totalMs > 0 ? rec.ms / totalMs : 0;

      byThread.push({
        key: tKey,
        environmentId,
        threadId,
        projectId,
        title,
        projectTitle,
        model,
        driver,
        openable,
        ms: rec.ms,
        visits: rec.visits,
        firstAt: rec.firstAt,
        lastAt: rec.lastAt,
        share,
      });

      const projKey = projectId
        ? environmentId
          ? `${environmentId}:${projectId}`
          : projectId
        : "__unassigned__";
      const curProj = projectAcc.get(projKey);
      if (!curProj) {
        projectAcc.set(projKey, {
          key: projKey,
          environmentId: projectId ? environmentId : null,
          projectId,
          title: projectTitle,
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
        if (!curProj.title && projectTitle) curProj.title = projectTitle;
      }
    }

    byThread.sort((a, b) => b.ms - a.ms || b.lastAt - a.lastAt || a.key.localeCompare(b.key));

    const byProject = Array.from(projectAcc.values())
      .map((p) => ({
        ...p,
        share: totalMs > 0 ? p.ms / totalMs : 0,
      }))
      .sort((a, b) => b.ms - a.ms || b.lastAt - a.lastAt || a.key.localeCompare(b.key));

    const byModel = Array.from(modelAcc.entries())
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

  return {
    DEFAULT_MIN_SPAN_MS,
    DEFAULT_SLEEP_DRIFT_MS,
    DEFAULT_ACTIVITY_THROTTLE_MS,
    DEFAULT_CHECKPOINT_MS,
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
    aggregateBuckets,
    formatDuration,
    buildJsonExport,
    buildCsvRows,
    buildCsvExport,
  };
})();

if (typeof module === "object" && module.exports) module.exports = ScreenTimeLogic;
