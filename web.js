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
const listeners = new Set();
const overlayRegistry = new Map();
const claimedDraftToComposite = new Map();
const compositeToClaimedDraft = new Map();
// propComposite -> the exact saved thread key it was bound to (insertion-order LRU).
const boundSavedCompositeToKey = new Map();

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

function addBoundSavedComposite(composite, savedKey) {
  if (!composite || typeof savedKey !== "string" || !savedKey) return;
  if (compositeToClaimedDraft.has(composite)) {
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

function stUpsertOverlayMeta(targetIdentity, modelMeta, fallbackModel) {
  if (!targetIdentity || !targetIdentity.key) return;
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
  ST_Storage.upsertThreadMeta(host.storage, targetIdentity.key, patch);
}
let version = 0;
let activeExportUrl = null;
let cachedPrefs = ST_Storage.getPrefs(host.storage);

// Startup reconciliation & retention self-heal
ST_Storage.reconcileOnStartup(
  host.storage,
  ST_Logic.localDayKey(stNowWall()),
  cachedPrefs.retentionDays,
);

const controller = {
  getVersion: () => version,
  subscribe: (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  notify: () => {
    version += 1;
    for (const fn of Array.from(listeners)) {
      try {
        fn();
      } catch {
        // Isolate subscriber errors
      }
    }
  },
  getPrefs: () => cachedPrefs,
  getState: () => engine.getState(),
  getLiveElapsedMs: (nowMono, keyFilter) => engine.getLiveElapsedMs(nowMono, keyFilter),
  getLiveTodayElapsedMs: (nowWall, nowMono, keyFilter) =>
    engine.getLiveTodayElapsedMs(nowWall, nowMono, keyFilter),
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

const engine = ST_Logic.createTrackerEngine({
  initialFocused: stReadFocused(),
  initialVisible: stReadVisible(),
  initialEnabled: cachedPrefs.trackingEnabled,
  initialRoute: stResolveCurrentRoute(),
  maxIdleCapMinutes: cachedPrefs.maxIdleCapMinutes,
  onCommit: (span) => {
    ST_Storage.commitSpan(host.storage, span, cachedPrefs);
    controller.notify();
  },
});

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

  engine.setRoute(nextRoute, w, m);

  if (
    nextRoute &&
    nextRoute.kind === "thread" &&
    nextRoute.environmentId &&
    nextRoute.threadId &&
    prevOwnerId &&
    prevTarget &&
    !prevTarget.openable &&
    (!prevTarget.environmentId || prevTarget.environmentId === nextRoute.environmentId) &&
    prevTarget.threadKey === `${nextRoute.environmentId}:${nextRoute.threadId}`
  ) {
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

    engine.promoteDraftTarget(prevOwnerId, promotedIdentity, effectiveModel, w, m);

    const origin = reg && typeof reg.getOriginState === "function" ? reg.getOriginState() : null;
    const promotedComposite =
      (origin && origin.composite) ||
      `${promotedIdentity.environmentId || ""}\0${promotedIdentity.threadKey}`;
    addBoundSavedComposite(promotedComposite, promotedIdentity.key);

    stUpsertOverlayMeta(promotedIdentity, modelMeta, effectiveModel);

    if (reg && typeof reg.onPromote === "function") {
      reg.onPromote(promotedIdentity);
    }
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
        const origin = reg.getOriginState();
        if (origin && origin.composite) {
          addBoundSavedComposite(origin.composite, candidate.key);
        }
        const modelMeta = reg.getLatestModelMeta();
        reg.onBindIdentity(candidate, threadHash);
        engine.setTarget(ovOwnerId, candidate, modelMeta ? modelMeta.model : null, w, m);
        stUpsertOverlayMeta(candidate, modelMeta, null);
      }
    }
  }
}

// Zero-timer storage change callback: asynchronous startup-gate / prune-confirmation settlements
// change what the index and pending-delete state report, so mounted views must re-read.
const unsubStorageChange =
  typeof ST_Storage.setChangeListener === "function"
    ? ST_Storage.setChangeListener(host.storage, () => {
        if (disposed) return;
        const nextPrefs = ST_Storage.getPrefs(host.storage);
        if (
          nextPrefs.trackingEnabled !== cachedPrefs.trackingEnabled ||
          nextPrefs.showCornerPill !== cachedPrefs.showCornerPill ||
          nextPrefs.retentionDays !== cachedPrefs.retentionDays ||
          nextPrefs.maxIdleCapMinutes !== cachedPrefs.maxIdleCapMinutes
        ) {
          cachedPrefs = nextPrefs;
          const w = stNowWall();
          const m = stNowMono();
          engine.setIdleCapMinutes(cachedPrefs.maxIdleCapMinutes, w, m);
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
        engine.setEnabled(cachedPrefs.trackingEnabled, w, m);
        controller.notify();
      })
    : null;

// Window & Document event listeners (strictly NO pointermove / mousemove)
const onWindowFocus = () => {
  engine.setFocused(true, stNowWall(), stNowMono());
};
const onWindowBlur = () => {
  engine.setFocused(false, stNowWall(), stNowMono());
};
const onWindowPageHide = () => {
  engine.setSuspended(true, stNowWall(), stNowMono());
};
const onWindowPageShow = () => {
  const w = stNowWall();
  const m = stNowMono();
  engine.setSuspended(false, w, m);
  engine.setFocused(stReadFocused(), w, m);
  engine.setVisible(stReadVisible(), w, m);
};
const onWindowBeforeUnload = () => {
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
      const result = Reflect.apply(origPushState, this, args);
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
      const result = Reflect.apply(origReplaceState, this, args);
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

const onVisibilityChange = () => {
  engine.setVisible(stReadVisible(), stNowWall(), stNowMono());
};

const onUserActivity = () => {
  engine.noteActivity(stNowWall(), stNowMono());
};

const PASSIVE_ACTIVITY_EVENTS = ["pointerdown", "keydown", "wheel", "touchstart"];
const PASSIVE_CAPTURE_OPTS = { capture: true, passive: true };

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  for (const [evt, handler] of WINDOW_LISTENERS) {
    window.addEventListener(evt, handler);
  }
}

if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("visibilitychange", onVisibilityChange);
  for (const evt of PASSIVE_ACTIVITY_EVENTS) {
    document.addEventListener(evt, onUserActivity, PASSIVE_CAPTURE_OPTS);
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

  const [promotedOverride, setPromotedOverride] = React.useState(null);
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
  const currentOriginHash = originHashRef.current.hash;
  const isPendingDraftBind = originHashRef.current.pendingDraftBind;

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

  const identity = hasMatchingOverride
    ? {
        ...promotedOverride.identity,
        projectId: projectId && projectId.trim() ? projectId.trim() : null,
      }
    : baseIdentity;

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
      originHashRef.current = {
        ...originHashRef.current,
        hash: "",
        pendingDraftBind: true,
        pendingRouteBind: false,
      };
      latestIdentityRef.current = null;
      engine.clearTarget(ownerId, w, m);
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
      if (effectiveIdentity.openable) {
        addBoundSavedComposite(propComposite, effectiveIdentity.key);
      }
      originHashRef.current.pendingDraftBind = false;
      originHashRef.current.pendingRouteBind = false;
      stUpsertOverlayMeta(effectiveIdentity, latestModelRef.current, null);
    }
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
  }, [model, driver, hasModelProp, hasDriverProp]);

  return h(CornerPill, { identity });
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
    for (const evt of PASSIVE_ACTIVITY_EVENTS) {
      document.removeEventListener(evt, onUserActivity, PASSIVE_CAPTURE_OPTS);
    }
  }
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
  listeners.clear();
  engine.dispose();
};
