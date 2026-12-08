// Extension entry point wired into T3 Code Extensions: function (host) { "use strict"; ... }.
// Pure event-driven lifecycle wiring with zero background timers and strict disposal cleanup.

const { React, h } = host;
const ST_Logic = ScreenTimeLogic;
const ST_Storage = ScreenTimeStorage;
const ST_UI = ScreenTimeUI;

function stNowWall() {
  return Date.now();
}

function stNowMono() {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function stReadFocused() {
  try {
    return typeof document !== "undefined" && typeof document.hasFocus === "function"
      ? Boolean(document.hasFocus())
      : false;
  } catch {
    return false;
  }
}

function stReadVisible() {
  try {
    return typeof document !== "undefined" && typeof document.visibilityState === "string"
      ? document.visibilityState === "visible"
      : false;
  } catch {
    return false;
  }
}

function stReadLocationHash() {
  try {
    return typeof window !== "undefined" &&
      window.location &&
      typeof window.location.hash === "string"
      ? window.location.hash
      : "";
  } catch {
    return "";
  }
}

function stReadLocationPathname() {
  try {
    return typeof window !== "undefined" &&
      window.location &&
      typeof window.location.pathname === "string"
      ? window.location.pathname
      : "";
  } catch {
    return "";
  }
}

let disposed = false;
let hasNavigated = false;
let settingsMountCount = 0;
const initialLocationHash = stReadLocationHash();
let hasSeenExplicitHash = initialLocationHash.trim().length > 0;

function stReadLocationKey() {
  return `${stReadLocationHash()}\0${stReadLocationPathname()}`;
}

let routeEpoch = 0;
let lastLocationKey = stReadLocationKey();

function stTouchRouteEpoch() {
  const key = stReadLocationKey();
  if (key !== lastLocationKey) {
    lastLocationKey = key;
    routeEpoch += 1;
  }
  return routeEpoch;
}

function stResolveCurrentRoute() {
  if (settingsMountCount > 0) {
    return { kind: "non_thread" };
  }
  const hash = stReadLocationHash();
  if (hash.trim().length > 0) {
    hasSeenExplicitHash = true;
  }
  const pathname = stReadLocationPathname();
  return ST_Logic.parseRoute(hash, pathname, {
    afterNavigation: hasNavigated || hasSeenExplicitHash,
  });
}

const MAX_CLAIMED_DRAFTS = 200;
const MAX_BOUND_SAVED_COMPOSITES = 500;
const MAX_CACHE_TRACKER_ENTRIES = 200;
const listeners = new Set();
const overlayRegistry = new Map();
const claimedDraftToComposite = new Map();
const compositeToClaimedDraft = new Map();
// propComposite -> the exact saved thread key it was bound to (insertion-order LRU).
const boundSavedCompositeToKey = new Map();
// canonical thread key -> in-memory cache observation (insertion-order LRU; zero IndexedDB writes).
const threadCacheTracker = new Map();
// canonical thread key -> active mounted overlay refcount (prevents overlapping unmount from marking live key stale).
const activeCacheKeyCounts = new Map();
// canonical thread key -> latched expired request signature (prevents wall-clock rollback from reviving expired cache).
const expiredCacheSigs = new Map();
// canonical thread key -> { sig, highWaterNow } persisted across render & hover samples.
const cacheHighWaterByKey = new Map();
let knownProviders = [];
let cacheReanchorEpoch = 0;
let stAnchorEpoch = 0;
let lastStAnchoredActivityMono = -Infinity;
let lastNotifiedSpanSig = "";

function stLatchCacheExpired(key, sig, expiresAt) {
  if (typeof key !== "string" || !key || typeof sig !== "string" || !sig || sig === "none") return;
  const nextExp = Number.isFinite(expiresAt) ? Math.round(expiresAt) : null;
  const prev = expiredCacheSigs.get(key);
  let mergedExp = nextExp;
  if (prev && prev.sig === sig) {
    if (prev.expiresAt !== null && nextExp !== null) {
      mergedExp = Math.max(prev.expiresAt, nextExp);
    } else {
      mergedExp = nextExp !== null ? nextExp : prev.expiresAt;
    }
  }
  if (expiredCacheSigs.has(key)) {
    expiredCacheSigs.delete(key);
  }
  expiredCacheSigs.set(key, { sig, expiresAt: mergedExp });
  while (expiredCacheSigs.size > MAX_CACHE_TRACKER_ENTRIES) {
    const oldest = expiredCacheSigs.keys().next().value;
    if (oldest === undefined) break;
    expiredCacheSigs.delete(oldest);
  }
}

function stIsCacheExpiredLatched(key, sig, fallbackKey) {
  if (typeof sig !== "string" || !sig || sig === "none") {
    return false;
  }
  const own = typeof key === "string" && key ? expiredCacheSigs.get(key) : null;
  if (own && own.sig === sig) {
    return true;
  }
  const fb = typeof fallbackKey === "string" && fallbackKey ? expiredCacheSigs.get(fallbackKey) : null;
  if (fb && fb.sig === sig) {
    return true;
  }
  return false;
}

function stGetCacheExpiredDeadline(key, sig, fallbackKey) {
  if (typeof sig !== "string" || !sig || sig === "none") {
    return null;
  }
  let best = null;
  for (const k of [key, fallbackKey]) {
    if (typeof k !== "string" || !k) continue;
    const entry = expiredCacheSigs.get(k);
    if (entry && entry.sig === sig && Number.isFinite(entry.expiresAt)) {
      best = best === null ? entry.expiresAt : Math.max(best, entry.expiresAt);
    }
  }
  return best;
}

function stRecordCacheClockSample(key, sig, seenWall, isExpired, expiredDeadline, seenMono) {
  if (typeof key !== "string" || !key || typeof sig !== "string" || !sig || sig === "none") return;
  if (Number.isFinite(seenWall)) {
    const rounded = Math.round(seenWall);
    const hasMono = typeof seenMono === "number" && Number.isFinite(seenMono);
    const prev = cacheHighWaterByKey.get(key);
    let nextHigh = rounded;
    let nextMono = hasMono ? seenMono : null;
    if (prev && prev.sig === sig) {
      const prevProjected =
        hasMono && prev.highWaterMono !== null && Number.isFinite(prev.highWaterMono)
          ? prev.highWaterNow + Math.max(0, Math.round(seenMono - prev.highWaterMono))
          : prev.highWaterNow;
      if (prevProjected > rounded) {
        nextHigh = prevProjected;
        nextMono = hasMono ? seenMono : prev.highWaterMono;
      }
    }
    if (cacheHighWaterByKey.has(key)) {
      cacheHighWaterByKey.delete(key);
    }
    cacheHighWaterByKey.set(key, { sig, highWaterNow: nextHigh, highWaterMono: nextMono });
    while (cacheHighWaterByKey.size > MAX_CACHE_TRACKER_ENTRIES) {
      const oldest = cacheHighWaterByKey.keys().next().value;
      if (oldest === undefined) break;
      cacheHighWaterByKey.delete(oldest);
    }
  }
  if (isExpired === true) {
    stLatchCacheExpired(key, sig, expiredDeadline);
  }
}

function stGetCacheHighWaterNow(key, sig, fallbackKey, evalMono) {
  if (typeof sig !== "string" || !sig || sig === "none") {
    return null;
  }
  const hasMono = typeof evalMono === "number" && Number.isFinite(evalMono);
  let best = null;
  for (const k of [key, fallbackKey]) {
    if (typeof k !== "string" || !k) continue;
    const entry = cacheHighWaterByKey.get(k);
    if (entry && entry.sig === sig && Number.isFinite(entry.highWaterNow)) {
      const projected =
        hasMono && entry.highWaterMono !== null && Number.isFinite(entry.highWaterMono)
          ? entry.highWaterNow + Math.max(0, Math.round(evalMono - entry.highWaterMono))
          : entry.highWaterNow;
      best = best === null ? projected : Math.max(best, projected);
    }
  }
  return best;
}

function stSetThreadCacheObservation(key, obs) {
  if (typeof key !== "string" || !key || !obs || typeof obs !== "object") return;
  if (threadCacheTracker.has(key)) {
    threadCacheTracker.delete(key);
  }
  threadCacheTracker.set(key, obs);
  while (threadCacheTracker.size > MAX_CACHE_TRACKER_ENTRIES) {
    const oldest = threadCacheTracker.keys().next().value;
    if (oldest === undefined) break;
    threadCacheTracker.delete(oldest);
  }
}

function stMarkThreadCacheObservationStale(key) {
  if (typeof key !== "string" || !key) return;
  const existing = threadCacheTracker.get(key);
  if (existing && !existing.stale) {
    threadCacheTracker.set(key, { ...existing, stale: true });
  }
}

function stAcquireCacheKey(key) {
  if (typeof key !== "string" || !key) return;
  activeCacheKeyCounts.set(key, (activeCacheKeyCounts.get(key) || 0) + 1);
}

function stReleaseCacheKey(key) {
  if (typeof key !== "string" || !key) return;
  const next = (activeCacheKeyCounts.get(key) || 0) - 1;
  if (next > 0) {
    activeCacheKeyCounts.set(key, next);
  } else {
    activeCacheKeyCounts.delete(key);
    stMarkThreadCacheObservationStale(key);
  }
}

function stRememberProviders(providers) {
  if (!Array.isArray(providers) || providers.length === 0) return;
  const normalized = [];
  for (const p of providers) {
    if (!p || typeof p !== "object" || typeof p.instanceId !== "string" || !p.instanceId.trim()) {
      continue;
    }
    normalized.push({
      instanceId: p.instanceId.trim(),
      driver: typeof p.driver === "string" && p.driver.trim() ? p.driver.trim() : null,
      name:
        typeof p.displayName === "string" && p.displayName.trim()
          ? p.displayName.trim()
          : typeof p.name === "string" && p.name.trim()
            ? p.name.trim()
            : p.instanceId.trim(),
      enabled: p.enabled !== false,
      status: typeof p.status === "string" ? p.status : null,
      models: Array.isArray(p.models)
        ? p.models
            .map((m) => (typeof m === "string" ? m : typeof m?.id === "string" ? m.id : typeof m?.slug === "string" ? m.slug : null))
            .filter(Boolean)
        : [],
    });
  }
  if (normalized.length > 0) {
    knownProviders = normalized;
  }
}

// Whether `identity` names a draft that a different composite has already claimed.
function stIsContendedDraft(identity, composite) {
  if (!identity || !identity.draftId) return false;
  const owner = claimedDraftToComposite.get(identity.draftId);
  return Boolean(owner && owner !== composite);
}

function claimDraftComposite(draftId, composite) {
  if (!draftId || !composite) return;
  if (claimedDraftToComposite.has(draftId)) {
    const prevComposite = claimedDraftToComposite.get(draftId);
    if (
      prevComposite &&
      prevComposite !== composite &&
      compositeToClaimedDraft.get(prevComposite) === draftId
    ) {
      compositeToClaimedDraft.delete(prevComposite);
    }
    claimedDraftToComposite.delete(draftId);
  }
  if (compositeToClaimedDraft.has(composite)) {
    const prevDraftId = compositeToClaimedDraft.get(composite);
    if (
      prevDraftId &&
      prevDraftId !== draftId &&
      claimedDraftToComposite.get(prevDraftId) === composite
    ) {
      claimedDraftToComposite.delete(prevDraftId);
    }
    compositeToClaimedDraft.delete(composite);
  }
  claimedDraftToComposite.set(draftId, composite);
  compositeToClaimedDraft.set(composite, draftId);
  while (claimedDraftToComposite.size > MAX_CLAIMED_DRAFTS) {
    const oldestKey = claimedDraftToComposite.keys().next().value;
    if (oldestKey === undefined) break;
    const evictedComposite = claimedDraftToComposite.get(oldestKey);
    claimedDraftToComposite.delete(oldestKey);
    if (evictedComposite && compositeToClaimedDraft.get(evictedComposite) === oldestKey) {
      compositeToClaimedDraft.delete(evictedComposite);
    }
  }
}

function stMigrateCacheEntries(fromKey, toKey) {
  if (typeof fromKey !== "string" || !fromKey || typeof toKey !== "string" || !toKey || fromKey === toKey) {
    return;
  }
  if (!threadCacheTracker.has(toKey)) {
    const draftObs = threadCacheTracker.get(fromKey);
    if (draftObs) {
      stSetThreadCacheObservation(toKey, { ...draftObs });
    }
  }
  if (!expiredCacheSigs.has(toKey) && expiredCacheSigs.has(fromKey)) {
    const draftExp = expiredCacheSigs.get(fromKey);
    if (draftExp) stLatchCacheExpired(toKey, draftExp.sig, draftExp.expiresAt);
  }
  if (!cacheHighWaterByKey.has(toKey) && cacheHighWaterByKey.has(fromKey)) {
    const hw = cacheHighWaterByKey.get(fromKey);
    if (hw) {
      stRecordCacheClockSample(toKey, hw.sig, hw.highWaterNow, false, null, hw.highWaterMono);
    }
  }
}

function addBoundSavedComposite(composite, savedKey) {
  if (!composite || typeof savedKey !== "string" || !savedKey) return null;
  let promotedDraftId = null;
  if (compositeToClaimedDraft.has(composite)) {
    const prevDraftId = compositeToClaimedDraft.get(composite);
    if (prevDraftId) {
      promotedDraftId = prevDraftId;
      stMigrateCacheEntries(`raw:draft:${prevDraftId}`, savedKey);
    }
    compositeToClaimedDraft.delete(composite);
  }
  if (boundSavedCompositeToKey.has(composite)) {
    boundSavedCompositeToKey.delete(composite);
  }
  boundSavedCompositeToKey.set(composite, savedKey);
  while (boundSavedCompositeToKey.size > MAX_BOUND_SAVED_COMPOSITES) {
    const oldest = boundSavedCompositeToKey.keys().next().value;
    if (oldest === undefined) break;
    boundSavedCompositeToKey.delete(oldest);
  }
  return promotedDraftId;
}

// A saved thread key is already "<encoded env>/<encoded threadId>", i.e. its own route path.
function stKeyToThreadHash(savedKey) {
  return `#/${savedKey}`;
}

function stDoesRouteMatchIdentity(route, targetIdentity) {
  if (!route || !targetIdentity) return false;
  if (route.kind === "thread") {
    return targetIdentity.key === route.key;
  }
  if (route.kind === "draft") {
    return Boolean(route.draftId) && targetIdentity.key === `raw:draft:${route.draftId}`;
  }
  return false;
}

function stThreadRouteHash(route) {
  return `#/${encodeURIComponent(route.environmentId)}/${encodeURIComponent(route.threadId)}`;
}

// Saved-thread matching is a pure function of (overlay props, thread route); it never depends on
// pending flags or on when the overlay rendered. parseThreadIdentity takes a threadId from the
// route only when the props name that thread themselves (`threadKey === "<env>:<threadId>"`, or
// the bare `threadKey === "<threadId>"` with the environmentId prop absent or equal to the
// route's), so an unrelated key never borrows the route.
function stResolveSavedThreadIdentity(route, overlayProps) {
  if (!route || route.kind !== "thread" || !route.environmentId || !route.threadId) return null;
  if (!overlayProps) return null;
  const candidate = ST_Logic.parseThreadIdentity({
    threadKey: overlayProps.threadKey,
    environmentId: overlayProps.environmentId,
    projectId: overlayProps.projectId,
    routeHash: stThreadRouteHash(route),
  });
  return candidate && candidate.key === route.key ? candidate : null;
}

// A composite already bound to a saved key never takes a different saved thread's route.
function stMayBindSavedKey(composite, savedKey) {
  return (
    !boundSavedCompositeToKey.has(composite) ||
    boundSavedCompositeToKey.get(composite) === savedKey
  );
}

function stBuildOverlayMetaPatch(targetIdentity, modelMeta, fallbackModel) {
  if (!targetIdentity || !targetIdentity.key) return null;
  const patch = {
    environmentId: targetIdentity.environmentId,
    threadId: targetIdentity.threadId,
  };
  if (modelMeta ? modelMeta.hasProjectProp : targetIdentity.projectId !== null) {
    patch.projectId = targetIdentity.projectId;
  }
  if (modelMeta ? modelMeta.hasModelProp : fallbackModel !== null && fallbackModel !== undefined) {
    patch.model = modelMeta ? modelMeta.model : fallbackModel;
  }
  if (modelMeta && modelMeta.hasDriverProp) {
    patch.driver = modelMeta.driver;
  }
  return patch;
}

function stUpsertOverlayMeta(targetIdentity, modelMeta, fallbackModel) {
  const patch = stBuildOverlayMetaPatch(targetIdentity, modelMeta, fallbackModel);
  if (!patch) return;
  ST_Storage.upsertThreadMeta(host.storage, targetIdentity.key, patch);
}

function stMigrateDraftKeysToSaved(draftKeys, savedIdentity, modelMeta, fallbackModel) {
  if (!savedIdentity || !savedIdentity.key) return;
  const metaPatch = stBuildOverlayMetaPatch(savedIdentity, modelMeta, fallbackModel);
  const validDraftKeys = Array.isArray(draftKeys)
    ? Array.from(
        new Set(
          draftKeys.filter(
            (k) => typeof k === "string" && k.startsWith("raw:") && k !== savedIdentity.key,
          ),
        ),
      )
    : [];
  for (const dk of validDraftKeys) {
    stMigrateCacheEntries(dk, savedIdentity.key);
  }
  if (validDraftKeys.length === 0 || typeof ST_Storage.migrateThreadKey !== "function") {
    if (metaPatch) {
      ST_Storage.upsertThreadMeta(host.storage, savedIdentity.key, metaPatch);
    }
    return;
  }
  let anyMigrated = false;
  for (let i = 0; i < validDraftKeys.length; i += 1) {
    const res = ST_Storage.migrateThreadKey(host.storage, validDraftKeys[i], savedIdentity.key, {
      metaPatch: i === validDraftKeys.length - 1 ? metaPatch : null,
    });
    if (res && (res.migratedDays.length > 0 || res.metaMigrated)) {
      anyMigrated = true;
    }
  }
  if (anyMigrated) {
    controller.notify();
  }
}
let version = 0;
let storageVersion = 0;
let activeExportUrl = null;
let cachedPrefs = ST_Storage.getPrefs(host.storage);

// Startup reconciliation & retention self-heal
ST_Storage.reconcileOnStartup(
  host.storage,
  ST_Logic.localDayKey(stNowWall()),
  cachedPrefs.retentionDays,
);

let engine = null;

function stGetSpanSignature() {
  if (!engine) return "";
  const st = engine.getState();
  return `${st.openSpan ? `${st.openSpan.id}:${st.openSpan.key}` : ""}|${st.awaitingHumanResume ? 1 : 0}`;
}

function stReadOpenSpanActivityMono() {
  if (!engine) return -Infinity;
  const span = engine.getState().openSpan;
  return span && Number.isFinite(span.lastActivityMono) ? span.lastActivityMono : -Infinity;
}

function stBumpScreenTimeAnchor() {
  stAnchorEpoch += 1;
  lastStAnchoredActivityMono = stReadOpenSpanActivityMono();
}

function stEmitSubscribers() {
  lastNotifiedSpanSig = stGetSpanSignature();
  lastStAnchoredActivityMono = stReadOpenSpanActivityMono();
  version += 1;
  for (const fn of Array.from(listeners)) {
    try {
      fn();
    } catch {
      // Isolate subscriber errors
    }
  }
}

const controller = {
  getVersion: () => version,
  getStorageVersion: () => storageVersion,
  subscribe: (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  // Notifies subscribers AND marks storage-backed caches (e.g. CornerPill priorDaysMs) dirty.
  notify: () => {
    storageVersion += 1;
    stEmitSubscribers();
  },
  // Pure UI notification (e.g. C-flip re-anchor, focus/visibility, span open) that leaves storageVersion intact.
  notifyUi: () => {
    stEmitSubscribers();
  },
  getPrefs: () => cachedPrefs,
  getState: () => engine.getState(),
  isIdlePaused: (nowMono) => engine.isIdlePaused(nowMono),
  getLiveElapsedMs: (nowMono, keyFilter) => engine.getLiveElapsedMs(nowMono, keyFilter),
  getLiveTodayElapsedMs: (nowWall, nowMono, keyFilter) =>
    engine.getLiveTodayElapsedMs(nowWall, nowMono, keyFilter),
  getCacheReanchorEpoch: () => cacheReanchorEpoch,
  getScreenTimeAnchorEpoch: () => stAnchorEpoch,
  getKnownProviders: () => knownProviders.map((p) => ({ ...p, models: [...p.models] })),
  getThreadCacheObservation: (key) =>
    typeof key === "string" && key ? threadCacheTracker.get(key) || null : null,
  setThreadCacheObservation: stSetThreadCacheObservation,
  latchCacheExpired: stLatchCacheExpired,
  isCacheExpiredLatched: stIsCacheExpiredLatched,
  getCacheExpiredDeadline: stGetCacheExpiredDeadline,
  recordCacheClockSample: stRecordCacheClockSample,
  getCacheHighWaterNow: stGetCacheHighWaterNow,
  syncRoute: () => {
    stSyncRoute(stNowWall(), stNowMono(), false);
  },
  setSettingsMounted: (mounted) => {
    if (mounted) {
      settingsMountCount += 1;
    } else {
      settingsMountCount = Math.max(0, settingsMountCount - 1);
    }
    stSyncRoute(stNowWall(), stNowMono(), false);
  },
  trackExportUrl: (url) => {
    if (activeExportUrl && activeExportUrl !== url) {
      try {
        if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
          URL.revokeObjectURL(activeExportUrl);
        }
      } catch {
        // Ignore URL revocation errors
      }
    }
    activeExportUrl = typeof url === "string" && url ? url : null;
  },
  revokeExportUrl: () => {
    if (activeExportUrl) {
      try {
        if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
          URL.revokeObjectURL(activeExportUrl);
        }
      } catch {
        // Ignore URL revocation errors
      }
      activeExportUrl = null;
    }
  },
};

function stResolveInactivityPauseMs(prefs) {
  return prefs && prefs.inactivityPauseEnabled ? ST_Logic.DEFAULT_INACTIVITY_PAUSE_MS : 0;
}

engine = ST_Logic.createTrackerEngine({
  initialFocused: stReadFocused(),
  initialVisible: stReadVisible(),
  initialEnabled: cachedPrefs.trackingEnabled,
  initialRoute: stResolveCurrentRoute(),
  maxIdleCapMinutes: cachedPrefs.maxIdleCapMinutes,
  inactivityPauseMs: stResolveInactivityPauseMs(cachedPrefs),
  onCommit: (span) => {
    ST_Storage.commitSpan(host.storage, span, cachedPrefs);
    controller.notify();
  },
});
lastNotifiedSpanSig = stGetSpanSignature();

function stNotifyIfSpanChanged() {
  if (disposed || !cachedPrefs.showCornerPill) return;
  const sig = stGetSpanSignature();
  if (sig !== lastNotifiedSpanSig) {
    controller.notifyUi();
  }
}

function stSyncRoute(nowWall, nowMono, markNavigated) {
  if (disposed) return;
  if (markNavigated) {
    hasNavigated = true;
  }
  const currentEpoch = stTouchRouteEpoch();
  const w = nowWall !== undefined ? nowWall : stNowWall();
  const m = nowMono !== undefined ? nowMono : stNowMono();
  const nextRoute = stResolveCurrentRoute();
  const prevState = engine.getState();
  const prevTarget = prevState.target;
  const prevOwnerId = prevState.ownerId;

  const isInPlaceDraftPromotion = Boolean(
    nextRoute &&
      nextRoute.kind === "thread" &&
      nextRoute.environmentId &&
      nextRoute.threadId &&
      prevOwnerId &&
      prevTarget &&
      !prevTarget.openable &&
      (!prevTarget.environmentId || prevTarget.environmentId === nextRoute.environmentId) &&
      (prevTarget.threadKey === `${nextRoute.environmentId}:${nextRoute.threadId}` ||
        prevTarget.threadKey === nextRoute.threadId),
  );

  if (isInPlaceDraftPromotion) {
    const prevDraftKey = prevTarget.key;
    const promotedIdentity = {
      key: nextRoute.key,
      threadKey: prevTarget.threadKey,
      environmentId: nextRoute.environmentId,
      threadId: nextRoute.threadId,
      projectId: prevTarget.projectId ?? null,
      openable: true,
    };
    const reg = overlayRegistry.get(prevOwnerId);
    const modelMeta = reg ? reg.getLatestModelMeta() : null;
    const effectiveModel = modelMeta ? modelMeta.model : prevState.model;

    // Atomically promote target + route + openSpan in-place before route leave can split it.
    engine.promoteDraftTarget(prevOwnerId, promotedIdentity, effectiveModel, w, m, nextRoute);

    const origin = reg && typeof reg.getOriginState === "function" ? reg.getOriginState() : null;
    const promotedComposite =
      (origin && origin.composite) ||
      `${promotedIdentity.environmentId || ""}\0${promotedIdentity.threadKey}`;
    const claimedDraftId = addBoundSavedComposite(promotedComposite, promotedIdentity.key);

    if (reg && typeof reg.onPromote === "function") {
      reg.onPromote(promotedIdentity);
    }

    const draftKeysToMigrate = [prevDraftKey];
    if (claimedDraftId) draftKeysToMigrate.push(`raw:draft:${claimedDraftId}`);
    stMigrateDraftKeysToSaved(draftKeysToMigrate, promotedIdentity, modelMeta, effectiveModel);
  } else {
    engine.setRoute(nextRoute, w, m);
  }

  const afterState = engine.getState();
  if (!stDoesRouteMatchIdentity(nextRoute, afterState.target)) {
    if (nextRoute && nextRoute.kind === "draft" && nextRoute.draftId) {
      const expectedDraftKey = `raw:draft:${nextRoute.draftId}`;
      const entriesNewestFirst = Array.from(overlayRegistry.entries()).reverse();
      let activated = false;
      const draftOwner = claimedDraftToComposite.get(nextRoute.draftId);

      for (const [ovOwnerId, reg] of entriesNewestFirst) {
        const ovId = reg.getLatestIdentity();
        if (ovId && ovId.key === expectedDraftKey) {
          // A claimed draft belongs to its claiming composite only: an overlay that merely
          // rendered under the same draft hash never takes the target or the meta entry.
          if (draftOwner) {
            const ovOrigin = reg.getOriginState();
            if (!ovOrigin || ovOrigin.composite !== draftOwner) continue;
          }
          const modelMeta = reg.getLatestModelMeta();
          engine.setTarget(ovOwnerId, ovId, modelMeta ? modelMeta.model : null, w, m);
          stUpsertOverlayMeta(ovId, modelMeta, null);
          activated = true;
          break;
        }
      }

      if (!activated) {
        const claimedOwner = claimedDraftToComposite.get(nextRoute.draftId);
        for (const [ovOwnerId, reg] of entriesNewestFirst) {
          const origin = reg.getOriginState();
          if (!origin) continue;
          // Structural eligibility only (zero time windows): a composite that is not a known
          // saved thread, is not another draft's composite, has never matched any route yet,
          // and belongs to the immediately preceding route epoch (not abandoned across earlier navs).
          if (boundSavedCompositeToKey.has(origin.composite)) continue;
          const priorDraftId = compositeToClaimedDraft.get(origin.composite);
          if (priorDraftId && priorDraftId !== nextRoute.draftId) continue;
          if (origin.pendingDraftBind !== true && origin.pendingRouteBind !== true) continue;
          if (currentEpoch > (origin.capturedEpoch ?? 0) + 1) continue;
          if (claimedOwner && claimedOwner !== origin.composite) continue;

          const latestProps = reg.getLatestProps();
          const boundHash = `#/draft/${encodeURIComponent(nextRoute.draftId)}`;
          const boundIdentity = ST_Logic.parseThreadIdentity({
            threadKey: latestProps.threadKey,
            environmentId: latestProps.environmentId,
            projectId: latestProps.projectId,
            routeHash: boundHash,
          });
          if (!boundIdentity) continue;

          claimDraftComposite(nextRoute.draftId, origin.composite);
          const modelMeta = reg.getLatestModelMeta();
          reg.onBindIdentity(boundIdentity, boundHash);
          engine.setTarget(ovOwnerId, boundIdentity, modelMeta ? modelMeta.model : null, w, m);
          stUpsertOverlayMeta(boundIdentity, modelMeta, null);
          break;
        }
      }
    } else if (
      nextRoute &&
      nextRoute.kind === "thread" &&
      nextRoute.environmentId &&
      nextRoute.threadId
    ) {
      const entriesNewestFirst = Array.from(overlayRegistry.entries()).reverse();
      const threadHash = stThreadRouteHash(nextRoute);
      let matched = null;
      // The newest overlay that already holds this route's identity, or whose props name the
      // route's thread and whose composite is not bound to another saved key, takes the route.
      for (const [ovOwnerId, reg] of entriesNewestFirst) {
        const latestId = reg.getLatestIdentity();
        const origin = reg.getOriginState();
        const candidate =
          latestId && latestId.key === nextRoute.key
            ? latestId
            : origin && stMayBindSavedKey(origin.composite, nextRoute.key)
              ? stResolveSavedThreadIdentity(nextRoute, reg.getLatestProps())
              : null;
        if (candidate) {
          matched = { ovOwnerId, reg, candidate };
          break;
        }
      }
      if (matched) {
        const { ovOwnerId, reg, candidate } = matched;
        const prevLatestId = reg.getLatestIdentity();
        const origin = reg.getOriginState();
        const claimedDraftId =
          origin && origin.composite
            ? addBoundSavedComposite(origin.composite, candidate.key)
            : null;
        const modelMeta = reg.getLatestModelMeta();
        engine.setTarget(ovOwnerId, candidate, modelMeta ? modelMeta.model : null, w, m);
        reg.onBindIdentity(candidate, threadHash);
        const draftKeysToMigrate = [];
        if (prevLatestId && !prevLatestId.openable && prevLatestId.key) {
          draftKeysToMigrate.push(prevLatestId.key);
        }
        if (claimedDraftId) {
          draftKeysToMigrate.push(`raw:draft:${claimedDraftId}`);
        }
        if (draftKeysToMigrate.length > 0) {
          stMigrateDraftKeysToSaved(draftKeysToMigrate, candidate, modelMeta, null);
        } else {
          stUpsertOverlayMeta(candidate, modelMeta, null);
        }
      }
    }
  }
  stNotifyIfSpanChanged();
}

// Zero-timer storage change callback: asynchronous startup-gate / prune-confirmation settlements
// change what the index and pending-delete state report, so mounted views must re-read.
const unsubStorageChange =
  typeof ST_Storage.setChangeListener === "function"
    ? ST_Storage.setChangeListener(host.storage, () => {
        if (disposed) return;
        const nextPrefs = ST_Storage.getPrefs(host.storage);
        if (!ST_Storage.prefsEqual(nextPrefs, cachedPrefs)) {
          cachedPrefs = nextPrefs;
          const w = stNowWall();
          const m = stNowMono();
          engine.setIdleCapMinutes(cachedPrefs.maxIdleCapMinutes, w, m);
          engine.setInactivityPauseMs(stResolveInactivityPauseMs(cachedPrefs), w, m);
          engine.setEnabled(cachedPrefs.trackingEnabled, w, m);
        }
        controller.notify();
      })
    : null;

const unsubPrefs =
  host.storage && typeof host.storage.subscribe === "function"
    ? host.storage.subscribe(ST_Storage.KEY_PREFS, () => {
        cachedPrefs = ST_Storage.getPrefs(host.storage);
        const w = stNowWall();
        const m = stNowMono();
        engine.setIdleCapMinutes(cachedPrefs.maxIdleCapMinutes, w, m);
        engine.setInactivityPauseMs(stResolveInactivityPauseMs(cachedPrefs), w, m);
        engine.setEnabled(cachedPrefs.trackingEnabled, w, m);
        controller.notify();
      })
    : null;

const POINTER_MOVE_MIN_DIST_SQ = 4; // >= 2px viewport movement rejects stationary hover-recalc & 1px jitter
const POINTER_MOVE_THROTTLE_MS = 250; // bypassed immediately while idle-paused for instant resume
const TOUCH_MOVE_THROTTLE_MS = 250;
const WHEEL_THROTTLE_MS = 250;
const COMPOSER_INPUT_GESTURE_WINDOW_MS = 500;

let hasAnchorPointer = false;
let anchorPointerX = 0;
let anchorPointerY = 0;
let lastMoveNoteMono = -Infinity;
let lastTouchMoveNoteMono = -Infinity;
let lastWheelNoteMono = -Infinity;
let lastDirectHumanGestureMono = -Infinity;
let lastDirectHumanGestureWall = -Infinity;

function stResetAnchorPointer() {
  hasAnchorPointer = false;
}

function stIsMousePointerEvent(ev) {
  if (!ev || typeof ev !== "object") return false;
  if (typeof ev.pointerType === "string" && ev.pointerType !== "mouse") {
    return false;
  }
  if (ev.pointerId === -1) {
    return false;
  }
  return true;
}

function stSetAnchorFromEvent(ev) {
  if (!stIsMousePointerEvent(ev)) return;
  // Keyboard-activated <button>/<a>/<input> clicks and <label> secondary activation clicks
  // fire trusted clicks with detail === 0 at (0, 0) while the real mouse cursor has not moved.
  if (ev.detail === 0 && ev.clientX === 0 && ev.clientY === 0) {
    return;
  }
  if (Number.isFinite(ev.clientX) && Number.isFinite(ev.clientY)) {
    anchorPointerX = ev.clientX;
    anchorPointerY = ev.clientY;
    hasAnchorPointer = true;
  } else if (Number.isFinite(ev.screenX) && Number.isFinite(ev.screenY)) {
    anchorPointerX = ev.screenX;
    anchorPointerY = ev.screenY;
    hasAnchorPointer = true;
  }
}

function stIsTrustedEvent(ev) {
  if (ev && typeof ev === "object" && "isTrusted" in ev) {
    return ev.isTrusted === true;
  }
  return true;
}

function stHasTrustedProperty(ev) {
  return Boolean(ev && typeof ev === "object" && "isTrusted" in ev);
}

function stHasHumanInputEvidence(nowMono) {
  return Boolean(
    Number.isFinite(nowMono) &&
      nowMono >= lastDirectHumanGestureMono &&
      nowMono - lastDirectHumanGestureMono <= COMPOSER_INPUT_GESTURE_WINDOW_MS,
  );
}

function stReadMoveDeltaSq(ev) {
  if (!ev || typeof ev !== "object") return null;
  const hasX = Number.isFinite(ev.movementX);
  const hasY = Number.isFinite(ev.movementY);
  if (!hasX && !hasY) return null;
  const mx = hasX ? ev.movementX : 0;
  const my = hasY ? ev.movementY : 0;
  return mx * mx + my * my;
}

function stNoteUserActivity(nowWall, nowMono) {
  const wasPaused = engine.isIdlePaused(nowMono);
  const prevSig = stGetSpanSignature();
  engine.noteActivity(nowWall, nowMono);
  const nowPaused = engine.isIdlePaused(nowMono);
  const afterSig = stGetSpanSignature();
  if ((wasPaused && !nowPaused) || (cachedPrefs.showCornerPill && (afterSig !== prevSig || afterSig !== lastNotifiedSpanSig))) {
    stBumpScreenTimeAnchor();
    controller.notifyUi();
    return;
  }
  if (cachedPrefs.showCornerPill && !nowPaused) {
    const afterState = engine.getState();
    const actMono = afterState.openSpan ? afterState.openSpan.lastActivityMono : NaN;
    if (
      Number.isFinite(actMono) &&
      (lastStAnchoredActivityMono === -Infinity ||
        Math.round(actMono) !== Math.round(lastStAnchoredActivityMono))
    ) {
      // Keep the terminal C-flip pause dot synchronized to the exact millisecond of accepted
      // human activity (high-frequency pointermove/touchmove/wheel are already 250ms-throttled).
      stBumpScreenTimeAnchor();
      controller.notifyUi();
    }
  }
}

function stNotifyIfPauseStateChanged(run, reanchor) {
  const wasAwaiting = engine.isAwaitingHumanResume();
  const wasPaused = engine.isIdlePaused(stNowMono());
  run();
  const mAfter = stNowMono();
  let shouldNotify =
    wasAwaiting !== engine.isAwaitingHumanResume() ||
    wasPaused !== engine.isIdlePaused(mAfter) ||
    (cachedPrefs.showCornerPill && stGetSpanSignature() !== lastNotifiedSpanSig);
  if (reanchor && cachedPrefs.showCacheTimer) {
    cacheReanchorEpoch += 1;
    shouldNotify = true;
  }
  if (reanchor && cachedPrefs.showCornerPill) {
    stBumpScreenTimeAnchor();
    shouldNotify = true;
  }
  if (shouldNotify) {
    controller.notifyUi();
  }
}

// Window & Document lifecycle listeners
const onWindowFocus = (ev) => {
  if (disposed || !stIsTrustedEvent(ev)) return;
  if (stHasTrustedProperty(ev) && !stReadFocused()) return;
  stResetAnchorPointer();
  stNotifyIfPauseStateChanged(() => {
    engine.setFocused(true, stNowWall(), stNowMono());
  }, true);
};
const onWindowBlur = (ev) => {
  if (disposed || !stIsTrustedEvent(ev)) return;
  if (stHasTrustedProperty(ev) && stReadFocused()) return;
  stResetAnchorPointer();
  lastDirectHumanGestureMono = -Infinity;
  lastDirectHumanGestureWall = -Infinity;
  stNotifyIfPauseStateChanged(() => {
    engine.setFocused(false, stNowWall(), stNowMono());
  }, false);
};
const onWindowPageHide = (ev) => {
  if (disposed || !stIsTrustedEvent(ev)) return;
  stResetAnchorPointer();
  lastDirectHumanGestureMono = -Infinity;
  lastDirectHumanGestureWall = -Infinity;
  stNotifyIfPauseStateChanged(() => {
    engine.setSuspended(true, stNowWall(), stNowMono());
  }, false);
};
const onWindowPageShow = (ev) => {
  if (disposed || !stIsTrustedEvent(ev)) return;
  stNotifyIfPauseStateChanged(() => {
    const w = stNowWall();
    const m = stNowMono();
    engine.setSuspended(false, w, m);
    engine.setFocused(stReadFocused(), w, m);
    engine.setVisible(stReadVisible(), w, m);
  }, true);
};
const onWindowBeforeUnload = (ev) => {
  if (disposed || !stIsTrustedEvent(ev)) return;
  stResetAnchorPointer();
  lastDirectHumanGestureMono = -Infinity;
  lastDirectHumanGestureWall = -Infinity;
  engine.setSuspended(true, stNowWall(), stNowMono());
};
const onWindowRouteChange = () => {
  stSyncRoute(stNowWall(), stNowMono(), true);
};

const WINDOW_LISTENERS = [
  ["focus", onWindowFocus],
  ["blur", onWindowBlur],
  ["pagehide", onWindowPageHide],
  ["pageshow", onWindowPageShow],
  ["beforeunload", onWindowBeforeUnload],
  ["hashchange", onWindowRouteChange],
  ["popstate", onWindowRouteChange],
];

let origPushState = null;
let origReplaceState = null;
let wrappedPushState = null;
let wrappedReplaceState = null;

if (typeof window !== "undefined" && window.history && typeof window.history === "object") {
  if (typeof window.history.pushState === "function") {
    origPushState = window.history.pushState;
    wrappedPushState = function pushStateWrapper(...args) {
      const result = Reflect.apply(origPushState, this == null ? window.history : this, args);
      if (!disposed) {
        stSyncRoute(stNowWall(), stNowMono(), true);
      }
      return result;
    };
    try {
      window.history.pushState = wrappedPushState;
    } catch {
      wrappedPushState = null;
    }
  }
  if (typeof window.history.replaceState === "function") {
    origReplaceState = window.history.replaceState;
    wrappedReplaceState = function replaceStateWrapper(...args) {
      const result = Reflect.apply(origReplaceState, this == null ? window.history : this, args);
      if (!disposed) {
        stSyncRoute(stNowWall(), stNowMono(), true);
      }
      return result;
    };
    try {
      window.history.replaceState = wrappedReplaceState;
    } catch {
      wrappedReplaceState = null;
    }
  }
}

const onVisibilityChange = (ev) => {
  if (disposed || !stIsTrustedEvent(ev)) return;
  const visible = stReadVisible();
  if (!visible) {
    stResetAnchorPointer();
    lastDirectHumanGestureMono = -Infinity;
    lastDirectHumanGestureWall = -Infinity;
  }
  stNotifyIfPauseStateChanged(() => {
    engine.setVisible(visible, stNowWall(), stNowMono());
  }, visible);
};

const onDiscreteUserActivity = (ev) => {
  if (disposed || !stIsTrustedEvent(ev) || !engine.isWindowActive()) return;
  const nowWall = stNowWall();
  const nowMono = stNowMono();
  lastDirectHumanGestureWall = nowWall;
  lastDirectHumanGestureMono = nowMono;
  stSetAnchorFromEvent(ev);
  stNoteUserActivity(nowWall, nowMono);
};

// Ambiguous composer events (`beforeinput` / `input`) can be emitted as `isTrusted: true`
// by programmatic `document.execCommand("insertText")` or script-driven editor mutations.
// Require a corroborating direct human gesture within 500ms, and credit ONLY that gesture's
// timestamp so scripted input shortly after a real key can never extend the idle deadline.
const onComposerInputActivity = (ev) => {
  if (disposed || !stIsTrustedEvent(ev) || !engine.isWindowActive()) return;
  const nowMono = stNowMono();
  if (!stHasHumanInputEvidence(nowMono)) return;
  const curActMono = stReadOpenSpanActivityMono();
  if (Number.isFinite(curActMono) && lastDirectHumanGestureMono <= curActMono) {
    return;
  }
  stNoteUserActivity(
    Number.isFinite(lastDirectHumanGestureWall) ? lastDirectHumanGestureWall : stNowWall(),
    lastDirectHumanGestureMono,
  );
};

const onWheelActivity = (ev) => {
  if (disposed || !stIsTrustedEvent(ev) || !engine.isWindowActive()) return;
  if (ev && typeof ev === "object") {
    const hasDelta =
      Number.isFinite(ev.deltaX) || Number.isFinite(ev.deltaY) || Number.isFinite(ev.deltaZ);
    if (hasDelta) {
      const dx = Number.isFinite(ev.deltaX) ? ev.deltaX : 0;
      const dy = Number.isFinite(ev.deltaY) ? ev.deltaY : 0;
      const dz = Number.isFinite(ev.deltaZ) ? ev.deltaZ : 0;
      if (dx === 0 && dy === 0 && dz === 0) return;
    }
  }
  const nowMono = stNowMono();
  if (
    !engine.isIdlePaused(nowMono) &&
    Number.isFinite(nowMono) &&
    nowMono >= lastWheelNoteMono &&
    nowMono - lastWheelNoteMono < WHEEL_THROTTLE_MS
  ) {
    return;
  }
  const nowWall = stNowWall();
  lastWheelNoteMono = nowMono;
  lastDirectHumanGestureWall = nowWall;
  lastDirectHumanGestureMono = nowMono;
  stSetAnchorFromEvent(ev);
  stNoteUserActivity(nowWall, nowMono);
};

const onPointerMove = (ev) => {
  if (disposed || !stIsTrustedEvent(ev) || !engine.isWindowActive()) return;
  const isMouse = !ev || typeof ev !== "object" || stIsMousePointerEvent(ev);
  let hasPt = false;
  let px = 0;
  let py = 0;
  if (isMouse && ev && typeof ev === "object") {
    if (Number.isFinite(ev.clientX) && Number.isFinite(ev.clientY)) {
      hasPt = true;
      px = ev.clientX;
      py = ev.clientY;
    } else if (Number.isFinite(ev.screenX) && Number.isFinite(ev.screenY)) {
      hasPt = true;
      px = ev.screenX;
      py = ev.screenY;
    }
  }
  const deltaSq = stReadMoveDeltaSq(ev);
  // Explicit zero movement (e.g. Chromium hover-recalc during LLM auto-scroll or zoom/layout shift)
  // never counts as user movement; smoothly re-anchor mouse coords and ignore.
  if (deltaSq === 0) {
    if (isMouse && hasPt) {
      anchorPointerX = px;
      anchorPointerY = py;
      hasAnchorPointer = true;
    }
    return;
  }
  if (isMouse && hasPt) {
    if (!hasAnchorPointer) {
      anchorPointerX = px;
      anchorPointerY = py;
      hasAnchorPointer = true;
      if (deltaSq !== null && deltaSq < POINTER_MOVE_MIN_DIST_SQ) {
        return;
      }
    } else {
      const dx = px - anchorPointerX;
      const dy = py - anchorPointerY;
      if (dx * dx + dy * dy < POINTER_MOVE_MIN_DIST_SQ) {
        return;
      }
      anchorPointerX = px;
      anchorPointerY = py;
    }
  } else if (deltaSq !== null && deltaSq < POINTER_MOVE_MIN_DIST_SQ) {
    return;
  }
  const nowMono = stNowMono();
  if (
    !engine.isIdlePaused(nowMono) &&
    Number.isFinite(nowMono) &&
    nowMono >= lastMoveNoteMono &&
    nowMono - lastMoveNoteMono < POINTER_MOVE_THROTTLE_MS
  ) {
    return;
  }
  const nowWall = stNowWall();
  lastMoveNoteMono = nowMono;
  lastDirectHumanGestureWall = nowWall;
  lastDirectHumanGestureMono = nowMono;
  stNoteUserActivity(nowWall, nowMono);
};

const onTouchMove = (ev) => {
  if (disposed || !stIsTrustedEvent(ev) || !engine.isWindowActive()) return;
  const nowMono = stNowMono();
  if (
    !engine.isIdlePaused(nowMono) &&
    Number.isFinite(nowMono) &&
    nowMono >= lastTouchMoveNoteMono &&
    nowMono - lastTouchMoveNoteMono < TOUCH_MOVE_THROTTLE_MS
  ) {
    return;
  }
  const nowWall = stNowWall();
  lastTouchMoveNoteMono = nowMono;
  lastDirectHumanGestureWall = nowWall;
  lastDirectHumanGestureMono = nowMono;
  stNoteUserActivity(nowWall, nowMono);
};

// Human-only interaction events (strictly NO raw `scroll` / `scrollend`, which fire on LLM auto-scroll).
const DOCUMENT_ACTIVITY_LISTENERS = [
  ["pointermove", onPointerMove],
  ["pointerdown", onDiscreteUserActivity],
  ["pointerup", onDiscreteUserActivity],
  ["click", onDiscreteUserActivity],
  ["wheel", onWheelActivity],
  ["touchstart", onDiscreteUserActivity],
  ["touchmove", onTouchMove],
  ["keydown", onDiscreteUserActivity],
  ["beforeinput", onComposerInputActivity],
  ["input", onComposerInputActivity],
  ["compositionstart", onDiscreteUserActivity],
  ["compositionupdate", onDiscreteUserActivity],
  ["compositionend", onDiscreteUserActivity],
  ["paste", onDiscreteUserActivity],
  ["drop", onDiscreteUserActivity],
];
const PASSIVE_CAPTURE_OPTS = { capture: true, passive: true };

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  for (const [evt, handler] of WINDOW_LISTENERS) {
    window.addEventListener(evt, handler);
  }
}

if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("visibilitychange", onVisibilityChange);
  for (const [evt, handler] of DOCUMENT_ACTIVITY_LISTENERS) {
    document.addEventListener(evt, handler, PASSIVE_CAPTURE_OPTS);
  }
}

const CornerPill = ST_UI.createCornerPill(host, controller);
const SettingsView = ST_UI.createSettingsComponent(host, controller);

function ActiveScreenTimeOverlay(props) {
  const [ownerId] = React.useState(() => Symbol("t3x-st-overlay"));
  const threadKey = typeof props?.threadKey === "string" ? props.threadKey : "";
  const environmentId = typeof props?.environmentId === "string" ? props.environmentId : null;
  const projectId = typeof props?.projectId === "string" ? props.projectId : null;
  const hasProjectProp = props != null && props.projectId !== undefined;
  const hasModelProp = props != null && props.model !== undefined;
  const hasDriverProp = props != null && props.driver !== undefined;
  const model =
    typeof props?.model === "string" && props.model.trim() ? props.model.trim() : null;
  const driver =
    typeof props?.driver === "string" && props.driver.trim() ? props.driver.trim() : null;
  const providerInstanceId =
    typeof props?.providerInstanceId === "string" && props.providerInstanceId.trim()
      ? props.providerInstanceId.trim()
      : null;
  const providers = Array.isArray(props?.providers) ? props.providers : null;
  const working = Boolean(props?.working);
  const awaiting =
    props?.awaiting === "approval" || props?.awaiting === "input" ? props.awaiting : null;
  const compacting = Boolean(props?.compacting);
  const context = props?.context && typeof props.context === "object" ? props.context : null;
  const providerDisplayName = React.useMemo(() => {
    if (!providers || !providerInstanceId) return null;
    const match = providers.find((p) => p && p.instanceId === providerInstanceId);
    if (!match) return null;
    if (typeof match.displayName === "string" && match.displayName.trim()) {
      return match.displayName.trim();
    }
    if (typeof match.name === "string" && match.name.trim()) {
      return match.name.trim();
    }
    return null;
  }, [providers, providerInstanceId]);

  const [promotedOverride, setPromotedOverride] = React.useState(null);
  const [yieldedDraft, setYieldedDraft] = React.useState(null);
  const originHashRef = React.useRef({
    composite: null,
    hash: "",
    pendingDraftBind: false,
    pendingRouteBind: false,
    capturedEpoch: 0,
    gen: 0,
  });
  const propComposite = `${environmentId || ""}\0${threadKey}`;
  if (originHashRef.current.composite !== propComposite) {
    const nextGen = (originHashRef.current.gen || 0) + 1;
    const capturedEpoch = stTouchRouteEpoch();
    const hash = stReadLocationHash();
    const parsedHashRoute = ST_Logic.parseRoute(hash);
    const knownDraftId = compositeToClaimedDraft.get(propComposite);

    if (boundSavedCompositeToKey.has(propComposite)) {
      // A known saved composite keeps its own saved key: it takes the live hash only when that
      // hash is its thread, and otherwise rebuilds its own thread hash from the bound key.
      const knownSavedKey = boundSavedCompositeToKey.get(propComposite);
      const effectiveHash =
        parsedHashRoute &&
        parsedHashRoute.kind === "thread" &&
        parsedHashRoute.key === knownSavedKey
          ? hash
          : stKeyToThreadHash(knownSavedKey);
      originHashRef.current = {
        composite: propComposite,
        hash: effectiveHash,
        pendingDraftBind: false,
        pendingRouteBind: false,
        capturedEpoch,
        gen: nextGen,
      };
    } else if (knownDraftId) {
      const isMatchingPromotedThread = Boolean(
        parsedHashRoute &&
          parsedHashRoute.kind === "thread" &&
          parsedHashRoute.environmentId &&
          parsedHashRoute.threadId &&
          (!environmentId || environmentId === parsedHashRoute.environmentId) &&
          threadKey === `${parsedHashRoute.environmentId}:${parsedHashRoute.threadId}`,
      );
      const effectiveHash = isMatchingPromotedThread
        ? hash
        : `#/draft/${encodeURIComponent(knownDraftId)}`;
      originHashRef.current = {
        composite: propComposite,
        hash: effectiveHash,
        pendingDraftBind: false,
        pendingRouteBind: false,
        capturedEpoch,
        gen: nextGen,
      };
    } else if (
      parsedHashRoute &&
      parsedHashRoute.kind === "draft" &&
      parsedHashRoute.draftId &&
      claimedDraftToComposite.has(parsedHashRoute.draftId) &&
      claimedDraftToComposite.get(parsedHashRoute.draftId) !== propComposite
    ) {
      originHashRef.current = {
        composite: propComposite,
        hash: "",
        pendingDraftBind: true,
        pendingRouteBind: false,
        capturedEpoch,
        gen: nextGen,
      };
    } else {
      const tentativeId = ST_Logic.parseThreadIdentity({
        threadKey,
        environmentId,
        projectId,
        routeHash: hash,
      });
      const matches = stDoesRouteMatchIdentity(parsedHashRoute, tentativeId);
      originHashRef.current = {
        composite: propComposite,
        hash,
        pendingDraftBind: false,
        pendingRouteBind: Boolean(parsedHashRoute && !matches),
        capturedEpoch,
        gen: nextGen,
      };
    }
  }

  const latestPropsRef = React.useRef({
    threadKey,
    environmentId,
    projectId,
    propComposite,
  });
  latestPropsRef.current = {
    threadKey,
    environmentId,
    projectId,
    propComposite,
  };

  const latestModelRef = React.useRef({
    model,
    driver,
    hasProjectProp,
    hasModelProp,
    hasDriverProp,
  });
  latestModelRef.current = {
    model,
    driver,
    hasProjectProp,
    hasModelProp,
    hasDriverProp,
  };

  const hasMatchingOverride = Boolean(
    promotedOverride &&
      promotedOverride.composite === propComposite &&
      promotedOverride.gen === originHashRef.current.gen,
  );
  const isYieldedDraft = Boolean(
    !hasMatchingOverride &&
      yieldedDraft &&
      yieldedDraft.composite === propComposite &&
      yieldedDraft.gen === originHashRef.current.gen,
  );
  const currentOriginHash = originHashRef.current.hash;
  const isPendingDraftBind = originHashRef.current.pendingDraftBind || isYieldedDraft;

  const baseIdentity = React.useMemo(() => {
    if (isPendingDraftBind && !hasMatchingOverride) {
      return null;
    }
    return ST_Logic.parseThreadIdentity({
      threadKey,
      environmentId,
      projectId,
      routeHash: currentOriginHash,
    });
  }, [
    threadKey,
    environmentId,
    projectId,
    currentOriginHash,
    isPendingDraftBind,
    hasMatchingOverride,
  ]);

  const rawIdentity = hasMatchingOverride
    ? {
        ...promotedOverride.identity,
        projectId: projectId && projectId.trim() ? projectId.trim() : null,
      }
    : baseIdentity;
  const identity =
    rawIdentity && stIsContendedDraft(rawIdentity, propComposite) ? null : rawIdentity;

  const latestIdentityRef = React.useRef(identity);
  latestIdentityRef.current = identity;

  // Pin this overlay to a route-resolved identity (in-place promotion or route binding).
  const bindIdentity = (boundIdentity, boundHash) => {
    const comp = originHashRef.current.composite;
    const gen = originHashRef.current.gen;
    originHashRef.current = {
      composite: comp,
      hash: boundHash,
      pendingDraftBind: false,
      pendingRouteBind: false,
      capturedEpoch: stTouchRouteEpoch(),
      gen,
    };
    latestIdentityRef.current = boundIdentity;
    setYieldedDraft(null);
    setPromotedOverride({ composite: comp, gen, identity: boundIdentity });
  };

  // Register overlay instance for clean in-place draft -> saved-thread promotion and pre-flush route binding
  React.useEffect(() => {
    overlayRegistry.set(ownerId, {
      getLatestModelMeta: () => latestModelRef.current,
      getLatestProps: () => latestPropsRef.current,
      getLatestIdentity: () => latestIdentityRef.current,
      getOriginState: () => originHashRef.current,
      onPromote: (promotedIdentity) => {
        bindIdentity(promotedIdentity, stThreadRouteHash(promotedIdentity));
      },
      onBindIdentity: bindIdentity,
    });
    return () => {
      overlayRegistry.delete(ownerId);
      engine.clearTarget(ownerId, stNowWall(), stNowMono());
    };
  }, [ownerId]);

  // Effect 1: track target thread identity lifecycle strictly from overlay props
  React.useEffect(() => {
    const w = stNowWall();
    const m = stNowMono();
    // Step back into pending-draft state without touching the target, claim, or meta entry of
    // the draft's claimed owner; a later distinct draft route can still bind this overlay.
    const stYieldContendedDraft = () => {
      const comp = originHashRef.current.composite;
      const gen = originHashRef.current.gen;
      originHashRef.current = {
        ...originHashRef.current,
        hash: "",
        pendingDraftBind: true,
        pendingRouteBind: false,
      };
      latestIdentityRef.current = null;
      engine.clearTarget(ownerId, w, m);
      setYieldedDraft({ composite: comp, gen });
    };

    // The URL may have flushed to this overlay's own saved thread after it rendered (e.g. a draft
    // remounting during promotion). Its props name that route, so rebind before anything else.
    const flushedRoute = stResolveCurrentRoute();
    const flushedSavedIdentity =
      flushedRoute && stMayBindSavedKey(propComposite, flushedRoute.key)
        ? stResolveSavedThreadIdentity(flushedRoute, latestPropsRef.current)
        : null;
    if (flushedSavedIdentity) {
      const flushedHash = stThreadRouteHash(flushedRoute);
      const origin = originHashRef.current;
      if (origin.hash !== flushedHash || origin.pendingDraftBind || origin.pendingRouteBind) {
        bindIdentity(flushedSavedIdentity, flushedHash);
      }
    }

    // Symmetric draft case: the URL flushed to a draft after this overlay rendered against the
    // previous route. An overlay that was never bound (no saved key, no claimed draft), rendered
    // no earlier than the immediately preceding route epoch, and is not contending with the
    // draft's claimed owner belongs to the flushed draft.
    if (flushedRoute && flushedRoute.kind === "draft" && flushedRoute.draftId) {
      const origin = originHashRef.current;
      const claimedOwner = claimedDraftToComposite.get(flushedRoute.draftId);
      if (
        !boundSavedCompositeToKey.has(propComposite) &&
        !compositeToClaimedDraft.has(propComposite) &&
        stTouchRouteEpoch() <= (origin.capturedEpoch ?? 0) + 1 &&
        (!claimedOwner || claimedOwner === propComposite)
      ) {
        const flushedDraftHash = `#/draft/${encodeURIComponent(flushedRoute.draftId)}`;
        if (origin.hash !== flushedDraftHash) {
          const flushedDraftIdentity = ST_Logic.parseThreadIdentity({
            threadKey: latestPropsRef.current.threadKey,
            environmentId: latestPropsRef.current.environmentId,
            projectId: latestPropsRef.current.projectId,
            routeHash: flushedDraftHash,
          });
          if (flushedDraftIdentity) {
            bindIdentity(flushedDraftIdentity, flushedDraftHash);
          }
        }
      }
    }

    if (originHashRef.current.pendingDraftBind) {
      latestIdentityRef.current = null;
      engine.clearTarget(ownerId, w, m);
      stSyncRoute(w, m, false);
      return undefined;
    }

    const currentIdentity = ST_Logic.parseThreadIdentity({
      threadKey,
      environmentId,
      projectId,
      routeHash: originHashRef.current.hash,
    });
    latestIdentityRef.current = currentIdentity;

    if (!currentIdentity) {
      engine.clearTarget(ownerId, w, m);
      return undefined;
    }

    // Draft-claim ownership is settled before any route sync: once another composite has claimed
    // this draft (even if that owner has since unmounted), this overlay must not publish the draft
    // identity to the registry, where stSyncRoute could activate it and overwrite the meta entry.
    if (stIsContendedDraft(currentIdentity, propComposite)) {
      stYieldContendedDraft();
      return undefined;
    }

    const preSyncRoute = stResolveCurrentRoute();
    if (
      originHashRef.current.pendingRouteBind &&
      preSyncRoute &&
      !stDoesRouteMatchIdentity(preSyncRoute, currentIdentity)
    ) {
      latestIdentityRef.current = null;
      engine.clearTarget(ownerId, w, m);
      stSyncRoute(w, m, false);
      return undefined;
    }

    stSyncRoute(w, m, false);

    // If stSyncRoute just promoted or bound this exact overlay target in-place, preserve the bound identity
    const postSyncState = engine.getState();
    const effectiveIdentity =
      latestIdentityRef.current !== currentIdentity && latestIdentityRef.current
        ? latestIdentityRef.current
        : postSyncState.ownerId === ownerId &&
            postSyncState.target &&
            postSyncState.target.openable &&
            !currentIdentity.openable &&
            postSyncState.target.threadKey === currentIdentity.threadKey
          ? postSyncState.target
          : currentIdentity;
    // Several overlays can render under the same unclaimed draft hash before any effect runs.
    // Whichever effect runs first claims the draft; a later one must not take the target, the
    // claim, or the meta entry away from that owner, so it steps back into pending-draft state.
    if (stIsContendedDraft(effectiveIdentity, propComposite)) {
      stYieldContendedDraft();
      return undefined;
    }
    latestIdentityRef.current = effectiveIdentity;

    const activeRoute = stResolveCurrentRoute();
    const routeMatchesIdentity =
      !activeRoute || stDoesRouteMatchIdentity(activeRoute, effectiveIdentity);

    if (!postSyncState.ownerId || postSyncState.ownerId === ownerId || routeMatchesIdentity) {
      engine.setTarget(ownerId, effectiveIdentity, latestModelRef.current.model, w, m);
    }

    if (routeMatchesIdentity) {
      if (effectiveIdentity.draftId) {
        claimDraftComposite(effectiveIdentity.draftId, propComposite);
      }
      let claimedDraftId = null;
      if (effectiveIdentity.openable) {
        claimedDraftId = addBoundSavedComposite(propComposite, effectiveIdentity.key);
      }
      originHashRef.current.pendingDraftBind = false;
      originHashRef.current.pendingRouteBind = false;
      if (claimedDraftId) {
        stMigrateDraftKeysToSaved(
          [`raw:draft:${claimedDraftId}`],
          effectiveIdentity,
          latestModelRef.current,
          null,
        );
      } else {
        stUpsertOverlayMeta(effectiveIdentity, latestModelRef.current, null);
      }
    }
    stNotifyIfSpanChanged();
    return undefined;
  }, [threadKey, environmentId, projectId]);

  // Effect 2: track mid-session model / driver changes independently
  React.useEffect(() => {
    const curIdentity = latestIdentityRef.current;
    if (
      !curIdentity ||
      originHashRef.current.pendingDraftBind ||
      originHashRef.current.pendingRouteBind
    ) {
      return;
    }
    engine.setModel(ownerId, model, stNowWall(), stNowMono());
    stUpsertOverlayMeta(curIdentity, latestModelRef.current, null);
    stNotifyIfSpanChanged();
  }, [model, driver, hasModelProp, hasDriverProp]);

  // Remember configured provider instances for Settings (in-memory only, zero storage writes)
  React.useEffect(() => {
    if (providers && providers.length > 0) {
      stRememberProviders(providers);
    }
  }, [providers]);

  // Pure in-memory per-thread cache observation (turn start/end, last run model, compaction, clock skew)
  const prevCacheOriginRef = React.useRef({ key: null, composite: null });
  const cacheObsKey =
    identity && identity.key && !originHashRef.current.pendingDraftBind ? identity.key : null;
  let prevCacheObs = cacheObsKey ? controller.getThreadCacheObservation(cacheObsKey) : null;
  let cacheFallbackKey = null;
  if (!prevCacheObs && cacheObsKey && identity?.openable) {
    // Handle both remount-during-promotion (where the draft overlay unmounted before Effect 1
    // migrated the draft entry in addBoundSavedComposite) and same-mount in-place promotion.
    const claimedDraftId = compositeToClaimedDraft.get(propComposite);
    if (claimedDraftId) {
      cacheFallbackKey = `raw:draft:${claimedDraftId}`;
      prevCacheObs = controller.getThreadCacheObservation(cacheFallbackKey);
    }
    if (
      !prevCacheObs &&
      prevCacheOriginRef.current.key &&
      prevCacheOriginRef.current.key !== cacheObsKey &&
      prevCacheOriginRef.current.key.startsWith("raw:draft:") &&
      prevCacheOriginRef.current.composite === propComposite
    ) {
      cacheFallbackKey = prevCacheOriginRef.current.key;
      prevCacheObs = controller.getThreadCacheObservation(cacheFallbackKey);
    }
  }
  const derivedCacheObs = cacheObsKey
    ? ST_Logic.deriveThreadCacheObservation(
        prevCacheObs,
        { working, awaiting, compacting, model, providerInstanceId, driver, context },
        stNowWall(),
        stNowMono(),
      )
    : null;

  const canOwnCacheKey = () => {
    if (!cacheObsKey || originHashRef.current.pendingDraftBind) return false;
    const resolvedId = latestIdentityRef.current;
    if (identity?.draftId || cacheObsKey.startsWith("raw:draft:")) {
      if (!resolvedId || resolvedId.key !== cacheObsKey) return false;
      if (stIsContendedDraft(resolvedId, propComposite)) return false;
      if (resolvedId.draftId && claimedDraftToComposite.get(resolvedId.draftId) !== propComposite) {
        return false;
      }
    }
    return true;
  };

  const ctxUpdatedAtSig = context?.updatedAt ?? null;
  const ctxUsedTokensSig = context?.usedTokens ?? null;
  const ctxInputTokensSig = context?.inputTokens ?? null;
  const ctxOutputTokensSig = context?.outputTokens ?? null;
  const ctxCachedTokensSig = context?.cachedInputTokens ?? null;
  const ctxTotalProcessedSig = context?.totalProcessedTokens ?? null;
  const ctxPromptCacheExpiresAtSig =
    context?.promptCacheExpiresAt ?? context?.promptCache?.expiresAt ?? null;
  const ctxPromptCacheTtlMsSig = context?.promptCacheTtlMs ?? context?.promptCache?.ttlMs ?? null;
  const ctxRequestedAtSig =
    context?.requestedAt ??
    context?.requestStartedAt ??
    context?.promptCache?.requestedAt ??
    context?.promptCache?.requestStartedAt ??
    null;
  const ctxRequestIdSig =
    context?.requestId ?? context?.runId ?? context?.messageId ?? context?.promptCache?.requestId ?? null;
  const ctxDurationMsSig = context?.durationMs ?? null;
  const ctxRunModelSig = context?.model ?? null;
  const ctxRunProviderSig = context?.providerInstanceId ?? null;
  const ctxRunDriverSig = context?.driver ?? null;
  React.useEffect(() => {
    if (derivedCacheObs && canOwnCacheKey()) {
      stSetThreadCacheObservation(cacheObsKey, derivedCacheObs);
      prevCacheOriginRef.current = { key: cacheObsKey, composite: propComposite };
    }
  }, [
    cacheObsKey,
    propComposite,
    working,
    awaiting,
    compacting,
    model,
    providerInstanceId,
    driver,
    ctxUpdatedAtSig,
    ctxUsedTokensSig,
    ctxInputTokensSig,
    ctxOutputTokensSig,
    ctxCachedTokensSig,
    ctxTotalProcessedSig,
    ctxPromptCacheExpiresAtSig,
    ctxPromptCacheTtlMsSig,
    ctxRequestedAtSig,
    ctxRequestIdSig,
    ctxDurationMsSig,
    ctxRunModelSig,
    ctxRunProviderSig,
    ctxRunDriverSig,
  ]);

  // Refcount mounted overlays per cacheObsKey; mark stale only when the last watcher leaves.
  React.useEffect(() => {
    if (!canOwnCacheKey()) return undefined;
    stAcquireCacheKey(cacheObsKey);
    return () => {
      stReleaseCacheKey(cacheObsKey);
    };
  }, [cacheObsKey, propComposite]);

  const cacheContext = {
    driver,
    providerInstanceId,
    providerDisplayName,
    model,
    working,
    awaiting,
    compacting,
    context,
    observation: derivedCacheObs,
    fallbackKey: cacheFallbackKey,
  };

  return h(CornerPill, { identity, cacheContext });
}

function ScreenTimeOverlay(props) {
  if (props?.embedded) return null;
  return h(ActiveScreenTimeOverlay, props);
}

const unregOverlay = host.register("chat.overlay", ScreenTimeOverlay);
const unregSettings = host.settings(SettingsView);

return () => {
  disposed = true;
  if (typeof unsubStorageChange === "function") {
    unsubStorageChange();
  }
  if (typeof ST_Storage.markDisposed === "function") {
    ST_Storage.markDisposed(host.storage);
  }
  if (typeof window !== "undefined" && window.history && typeof window.history === "object") {
    if (wrappedPushState && window.history.pushState === wrappedPushState) {
      try {
        window.history.pushState = origPushState;
      } catch {
        // Ignore read-only history restore errors
      }
    }
    if (wrappedReplaceState && window.history.replaceState === wrappedReplaceState) {
      try {
        window.history.replaceState = origReplaceState;
      } catch {
        // Ignore read-only history restore errors
      }
    }
  }
  if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
    for (const [evt, handler] of WINDOW_LISTENERS) {
      window.removeEventListener(evt, handler);
    }
  }
  if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
    document.removeEventListener("visibilitychange", onVisibilityChange);
    for (const [evt, handler] of DOCUMENT_ACTIVITY_LISTENERS) {
      document.removeEventListener(evt, handler, PASSIVE_CAPTURE_OPTS);
    }
  }
  stResetAnchorPointer();
  lastMoveNoteMono = -Infinity;
  lastTouchMoveNoteMono = -Infinity;
  lastWheelNoteMono = -Infinity;
  lastDirectHumanGestureMono = -Infinity;
  lastDirectHumanGestureWall = -Infinity;
  if (typeof unsubPrefs === "function") {
    try {
      unsubPrefs();
    } catch {
      // Ignore unsubscribe errors
    }
  }
  if (typeof unregOverlay === "function") {
    try {
      unregOverlay();
    } catch {
      // Ignore unregister errors
    }
  }
  if (typeof unregSettings === "function") {
    try {
      unregSettings();
    } catch {
      // Ignore unregister errors
    }
  }
  controller.revokeExportUrl();
  overlayRegistry.clear();
  claimedDraftToComposite.clear();
  compositeToClaimedDraft.clear();
  boundSavedCompositeToKey.clear();
  threadCacheTracker.clear();
  activeCacheKeyCounts.clear();
  expiredCacheSigs.clear();
  cacheHighWaterByKey.clear();
  knownProviders = [];
  cacheReanchorEpoch = 0;
  stAnchorEpoch = 0;
  lastStAnchoredActivityMono = -Infinity;
  lastNotifiedSpanSig = "";
  storageVersion = 0;
  listeners.clear();
  engine.dispose();
};
