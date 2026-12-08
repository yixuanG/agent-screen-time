// Settings dashboard and optional event-driven corner pill UI for Agent Screen Time.

const ScreenTimeUI = ((Logic, Storage) => {
  const EMPTY_LIST = Object.freeze([]);
  function useDefaultLang() {
    return "zh";
  }
  function useEmptyList() {
    return EMPTY_LIST;
  }

  function createUseLangAndTranslator(host) {
    const useLangHook =
      host && typeof host.useLang === "function" ? host.useLang.bind(host) : useDefaultLang;
    const hostT = host && typeof host.t === "function" ? host.t.bind(host) : null;

    return function useLangAndTranslator() {
      const lang = useLangHook();
      const isEn = typeof lang === "string" && lang.toLowerCase().startsWith("en");
      const t = hostT || ((zh, en) => (isEn ? en : zh));
      return { lang: isEn ? "en" : "zh", t };
    };
  }

  function formatPercent(share) {
    if (!Number.isFinite(share) || share <= 0) return "0%";
    const pct = Math.round(share * 100);
    if (pct === 0 && share > 0) return "<1%";
    return `${Math.min(100, pct)}%`;
  }

  function shortDayLabel(dayKey) {
    if (typeof dayKey !== "string" || dayKey.length < 10) return dayKey || "";
    return dayKey.slice(5); // MM-DD
  }

  function buildFlipSlotStyle(slot) {
    if (!slot) return { visibility: "hidden" };
    if (slot.active) {
      if (slot.delayOffMs === null || slot.delayOffMs === undefined) {
        return { visibility: "visible" };
      }
      return {
        visibility: "visible",
        animationName: "t3x-st-flip-off",
        animationDuration: "1ms",
        animationTimingFunction: "step-start",
        animationDelay: `${slot.delayOffMs}ms`,
        animationFillMode: "forwards",
      };
    }
    if (slot.delayOffMs === null || slot.delayOffMs === undefined) {
      return {
        visibility: "hidden",
        animationName: "t3x-st-flip-on",
        animationDuration: "1ms",
        animationTimingFunction: "step-start",
        animationDelay: `${slot.delayOnMs}ms`,
        animationFillMode: "forwards",
      };
    }
    return {
      visibility: "hidden",
      animationName: "t3x-st-flip-on, t3x-st-flip-off",
      animationDuration: "1ms, 1ms",
      animationTimingFunction: "step-start, step-start",
      animationDelay: `${slot.delayOnMs}ms, ${slot.delayOffMs}ms`,
      animationFillMode: "forwards, forwards",
    };
  }

  /**
   * Optional silent corner pill rendered inside chat.overlay when showCornerPill or showCacheTimer is true.
   * Purely render-computed with zero JS timers and zero continuous animations (C-flip discrete 1ms swaps only).
   */
  function createCornerPill(host, controller) {
    const { React, h } = host;
    const useLangAndTranslator = createUseLangAndTranslator(host);

    return function CornerPill({ identity, cacheContext }) {
      const storeVersion = React.useSyncExternalStore(controller.subscribe, controller.getVersion);
      const storageVersion =
        typeof controller.getStorageVersion === "function"
          ? controller.getStorageVersion()
          : storeVersion;
      const { lang, t } = useLangAndTranslator();
      const prefs = controller.getPrefs();
      const reanchorEpoch =
        typeof controller.getCacheReanchorEpoch === "function"
          ? controller.getCacheReanchorEpoch()
          : 0;
      const stAnchorEpoch =
        typeof controller.getScreenTimeAnchorEpoch === "function"
          ? controller.getScreenTimeAnchorEpoch()
          : 0;

      const hasIdentity = Boolean(identity && identity.key);
      const showScreenTime = Boolean(prefs.showCornerPill && hasIdentity);
      const wantCache = Boolean(prefs.showCacheTimer && hasIdentity && cacheContext);

      const nowWall = showScreenTime || wantCache ? Date.now() : 0;
      const nowMono =
        (showScreenTime || wantCache) &&
        typeof performance !== "undefined" &&
        typeof performance.now === "function"
          ? performance.now()
          : nowWall;
      const todayKey = showScreenTime ? Logic.localDayKey(nowWall) : "";

      // Memoize sum of historical days (!== todayKey) strictly on storageVersion so streaming,
      // focus/blur, span opens, and activity re-anchors perform zero historical bucket reads.
      const priorDaysMs = React.useMemo(() => {
        if (!showScreenTime || !identity?.key) return 0;
        void storageVersion;
        return typeof Storage.getThreadSavedMs === "function"
          ? Storage.getThreadSavedMs(host.storage, identity.key, todayKey)
          : 0;
      }, [showScreenTime, identity?.key, todayKey, storageVersion]);

      const cacheObs = cacheContext?.observation || null;
      const cacheContextSig = cacheObs?.contextSig ?? null;
      const cacheFallbackKey = cacheContext?.fallbackKey ?? null;

      const evaluateLiveCache = (evalWall, evalMono) => {
        if (!wantCache) return null;
        const storedHighWater =
          cacheContextSig && typeof controller.getCacheHighWaterNow === "function"
            ? controller.getCacheHighWaterNow(identity.key, cacheContextSig, cacheFallbackKey, evalMono)
            : null;
        const obsHighWater =
          cacheObs && Number.isFinite(cacheObs.highWaterNow)
            ? cacheObs.highWaterMono !== null &&
              Number.isFinite(cacheObs.highWaterMono) &&
              Number.isFinite(evalMono)
              ? cacheObs.highWaterNow + Math.max(0, Math.round(evalMono - cacheObs.highWaterMono))
              : cacheObs.highWaterNow
            : null;
        const mergedHighWater =
          storedHighWater !== null && obsHighWater !== null
            ? Math.max(storedHighWater, obsHighWater)
            : storedHighWater !== null
              ? storedHighWater
              : obsHighWater;
        const latchedExpiredAt =
          cacheContextSig && typeof controller.getCacheExpiredDeadline === "function"
            ? controller.getCacheExpiredDeadline(identity.key, cacheContextSig, cacheFallbackKey)
            : null;
        const latched =
          latchedExpiredAt === null &&
          Boolean(
            cacheContextSig &&
              typeof controller.isCacheExpiredLatched === "function" &&
              controller.isCacheExpiredLatched(identity.key, cacheContextSig, cacheFallbackKey),
          );
        return Logic.evaluateCacheState({
          enabled: true,
          embedded: false,
          driver: cacheContext.driver,
          providerInstanceId: cacheContext.providerInstanceId,
          providerDisplayName: cacheContext.providerDisplayName,
          model: cacheContext.model,
          lastRunModel: cacheObs?.lastRunModel ?? null,
          lastRunProviderInstanceId: cacheObs?.lastRunProviderInstanceId ?? null,
          lastRunDriver: cacheObs?.lastRunDriver ?? null,
          attributionUncertain: Boolean(cacheObs?.attributionUncertain),
          hasPriorRealUsage: Boolean(cacheObs?.hasSeenRealUsage),
          working: cacheContext.working,
          awaiting: cacheContext.awaiting,
          compacting: cacheContext.compacting,
          justCompacted: Boolean(cacheObs?.postCompaction),
          context: cacheContext.context,
          clampedContextUpdatedAt: cacheObs?.clampedContextUpdatedAt ?? null,
          observedTurnStartAt: cacheObs?.turnStartAt ?? null,
          observedTurnEndAt: cacheObs?.turnEndAt ?? null,
          observedRequestStartAt: cacheObs?.lastRequestStartAt ?? null,
          observedUpstreamReqStart: cacheObs?.lastUpstreamReqStart ?? null,
          observedUpstreamExpiresAt: cacheObs?.lastUpstreamExpiresAt ?? null,
          observedUpstreamTtlMs: cacheObs?.lastUpstreamTtlMs ?? null,
          observedPinnedUpstreamSpanMs: cacheObs?.pinnedUpstreamSpanMs ?? null,
          observedAnchorWall: cacheObs?.anchorObservedWall ?? null,
          observedAnchorMono: cacheObs?.anchorObservedMono ?? null,
          highWaterNow: mergedHighWater,
          latchedExpiredAt,
          latchedExpired: latched,
          overrides: prefs.cacheTtlOverrides,
          now: evalWall,
          nowMono: evalMono,
          lang,
        });
      };

      const cacheState = evaluateLiveCache(nowWall, nowMono);

      const isCountdownExpired = Boolean(
        cacheState &&
          cacheState.visible &&
          cacheState.tone === "expired" &&
          (cacheState.kind === "countdown" || cacheState.kind === "uncertain_countdown"),
      );
      const cacheEvalNow =
        cacheState && cacheState.visible && Number.isFinite(cacheState.effectiveNow)
          ? cacheState.effectiveNow
          : nowWall;
      const cacheExpiresAt =
        cacheState && cacheState.visible && Number.isFinite(cacheState.expiresAt)
          ? cacheState.expiresAt
          : null;
      React.useEffect(() => {
        if (cacheState && cacheState.visible && cacheContextSig && hasIdentity) {
          if (typeof controller.recordCacheClockSample === "function") {
            controller.recordCacheClockSample(
              identity.key,
              cacheContextSig,
              cacheEvalNow,
              isCountdownExpired,
              cacheExpiresAt,
              nowMono,
            );
          } else if (isCountdownExpired && typeof controller.latchCacheExpired === "function") {
            controller.latchCacheExpired(identity.key, cacheContextSig, cacheExpiresAt);
          }
        }
      }, [
        isCountdownExpired,
        cacheEvalNow,
        cacheExpiresAt,
        identity?.key,
        cacheContextSig,
        Boolean(cacheState && cacheState.visible),
      ]);

      const cacheVisible = Boolean(cacheState && cacheState.visible);
      const baseScheduleKey = cacheVisible
        ? `${cacheState.kind}:${cacheState.switchType || ""}:${cacheState.mode}:${cacheState.anchorAt ?? 0}:${cacheState.displayAnchorAt ?? 0}:${cacheState.expiresAt ?? 0}:${cacheState.ttlMs ?? 0}:${cacheState.awaiting || ""}:${isCountdownExpired || cacheState.latchedExpired ? 1 : 0}:${lang}:${reanchorEpoch}`
        : "hidden";

      // Ref-cached strictly by scheduleKey (stronger semantic guarantee than useMemo) so
      // unrelated re-renders can never recompute delays and mutate animation-delay in place.
      // Also detects wall-vs-monotonic clock jumps (>5s drift) on re-render so the CSS C-flip
      // timeline stays synced with the tooltip after a forward wall-clock jump.
      const scheduleCacheRef = React.useRef({
        baseKey: null,
        key: null,
        schedule: null,
        builtWall: null,
        builtMono: null,
        driftEpoch: 0,
      });
      if (
        cacheVisible &&
        scheduleCacheRef.current.baseKey === baseScheduleKey &&
        scheduleCacheRef.current.schedule &&
        Number.isFinite(scheduleCacheRef.current.builtWall) &&
        Number.isFinite(scheduleCacheRef.current.builtMono)
      ) {
        const wallDelta = cacheEvalNow - scheduleCacheRef.current.builtWall;
        const monoDelta = nowMono - scheduleCacheRef.current.builtMono;
        if (Math.abs(wallDelta - monoDelta) > 5000) {
          scheduleCacheRef.current.driftEpoch += 1;
        }
      }
      const scheduleKey = cacheVisible
        ? `${baseScheduleKey}:${scheduleCacheRef.current.driftEpoch}`
        : "hidden";
      if (scheduleCacheRef.current.key !== scheduleKey) {
        scheduleCacheRef.current = {
          baseKey: baseScheduleKey,
          key: scheduleKey,
          builtWall: cacheVisible ? cacheEvalNow : null,
          builtMono: cacheVisible ? nowMono : null,
          driftEpoch: scheduleCacheRef.current.driftEpoch,
          schedule: cacheVisible
            ? Logic.buildCacheSchedule({
                kind: cacheState.kind,
                switchType: cacheState.switchType,
                mode: cacheState.mode,
                anchorAt: cacheState.anchorAt,
                displayAnchorAt: cacheState.displayAnchorAt,
                expiresAt: cacheState.expiresAt,
                ttlMs: cacheState.ttlMs,
                awaiting: cacheState.awaiting,
                latchedExpired: cacheState.latchedExpired,
                now: cacheEvalNow,
                lang,
              })
            : null,
        };
      }
      const cacheSchedule = scheduleCacheRef.current.schedule;

      let totalThreadMs = 0;
      let isActive = false;
      let isRunning = false;
      let stScheduleKey = "hidden";
      let remainingIdleMs = Infinity;

      if (showScreenTime) {
        const todayBucket = Storage.getDayBucket(host.storage, todayKey);
        const savedEntry = todayBucket?.threads
          ? Logic.safeGetOwn(todayBucket.threads, identity.key)
          : null;
        const todaySavedMs = savedEntry?.ms || 0;
        const savedTotalMs = priorDaysMs + todaySavedMs;
        const liveTotalMs =
          typeof controller.getLiveElapsedMs === "function"
            ? controller.getLiveElapsedMs(nowMono, identity.key)
            : 0;
        totalThreadMs = savedTotalMs + liveTotalMs;

        const idlePaused =
          typeof controller.isIdlePaused === "function"
            ? Boolean(controller.isIdlePaused(nowMono))
            : false;
        const engineState = typeof controller.getState === "function" ? controller.getState() : null;
        const openSpan = engineState?.openSpan || null;
        const isSpanForThread = engineState
          ? Boolean(openSpan && openSpan.key === identity.key)
          : true;
        isRunning = Boolean(prefs.trackingEnabled && !idlePaused && isSpanForThread);
        isActive = isRunning;

        const openSpanId =
          isSpanForThread && openSpan ? (openSpan.id ?? Math.round(openSpan.startMono)) : 0;
        const effectiveIdleMs = engineState ? engineState.effectiveIdleMs || 0 : 0;
        remainingIdleMs =
          isRunning && effectiveIdleMs > 0 && openSpan
            ? Math.max(0, openSpan.lastActivityMono + effectiveIdleMs - nowMono)
            : Infinity;
        stScheduleKey = `${identity.key}:${savedTotalMs}:${openSpanId}:${isRunning ? 1 : 0}:${effectiveIdleMs}:${lang}:${stAnchorEpoch}`;
      }

      // Ref-cached strictly by stScheduleKey so streaming re-renders never mutate animation-delay in place.
      const stScheduleCacheRef = React.useRef({ key: null, schedule: null });
      if (stScheduleCacheRef.current.key !== stScheduleKey) {
        stScheduleCacheRef.current = {
          key: stScheduleKey,
          schedule: showScreenTime
            ? Logic.buildScreenTimeSchedule({
                baseMs: totalThreadMs,
                running: isRunning,
                remainingIdleMs,
                lang,
              })
            : null,
        };
      }
      const stSchedule = stScheduleCacheRef.current.schedule;

      if (!showScreenTime && !cacheVisible) {
        return null;
      }

      const buildScreenTimeLabels = (evalWall, evalMono) => {
        if (!showScreenTime) return { tooltipText: "", ariaText: "" };
        const evalTodayKey = Logic.localDayKey(evalWall);
        const evalTodayBucket = Storage.getDayBucket(host.storage, evalTodayKey);
        const evalTodaySavedMs = evalTodayBucket?.threads
          ? Logic.safeGetOwn(evalTodayBucket.threads, identity.key)?.ms || 0
          : 0;
        const evalPriorMs =
          evalTodayKey === todayKey
            ? priorDaysMs
            : typeof Storage.getThreadSavedMs === "function"
              ? Storage.getThreadSavedMs(host.storage, identity.key, evalTodayKey)
              : 0;
        const evalLiveTotalMs =
          typeof controller.getLiveElapsedMs === "function"
            ? controller.getLiveElapsedMs(evalMono, identity.key)
            : 0;
        const evalLiveTodayMs =
          typeof controller.getLiveTodayElapsedMs === "function"
            ? controller.getLiveTodayElapsedMs(evalWall, evalMono, identity.key)
            : evalLiveTotalMs;
        const evalTotalMs = evalPriorMs + evalTodaySavedMs + evalLiveTotalMs;
        const evalTodayMs = evalTodaySavedMs + evalLiveTodayMs;
        const evalIdlePaused =
          typeof controller.isIdlePaused === "function"
            ? Boolean(controller.isIdlePaused(evalMono))
            : false;
        const exactTotal = Logic.formatExactDwell(evalTotalMs, lang);
        const shortTotal = Logic.formatDuration(evalTotalMs, lang);
        const exactToday = Logic.formatExactDwell(evalTodayMs, lang);
        const hasPrior = evalPriorMs > 0 || evalTotalMs > evalTodayMs;

        const tooltipText = evalIdlePaused
          ? hasPrior
            ? t(
                `当前对话累计停留：${exactTotal}（今日 ${exactToday}，无操作已暂停，点击打开屏幕时间设置）`,
                `This thread total: ${exactTotal} (today: ${exactToday}; paused due to inactivity; click to open Screen Time settings)`,
              )
            : t(
                `当前对话累计停留：${exactTotal}（无操作已暂停，点击打开屏幕时间设置）`,
                `This thread total: ${exactTotal} (paused due to inactivity; click to open Screen Time settings)`,
              )
          : hasPrior
            ? t(
                `当前对话累计停留：${exactTotal}（今日 ${exactToday}，点击打开屏幕时间设置）`,
                `This thread total: ${exactTotal} (today: ${exactToday}; click to open Screen Time settings)`,
              )
            : t(
                `当前对话累计停留：${exactTotal}（点击打开屏幕时间设置）`,
                `This thread total: ${exactTotal} (click to open Screen Time settings)`,
              );

        const ariaText = evalIdlePaused
          ? t(
              `当前对话累计停留 ${shortTotal}（无操作已暂停，点击打开屏幕时间设置）`,
              `This thread total ${shortTotal} (paused due to inactivity; click to open Screen Time settings)`,
            )
          : t(
              `当前对话累计停留 ${shortTotal}（点击打开屏幕时间设置）`,
              `This thread total ${shortTotal} (click to open Screen Time settings)`,
            );

        return { tooltipText, ariaText };
      };

      const { tooltipText: stTooltip, ariaText: stAriaLabel } = buildScreenTimeLabels(
        nowWall,
        nowMono,
      );

      const openSettings = () => {
        try {
          if (typeof host.openSettings === "function") {
            host.openSettings();
          }
        } catch {
          // Ignore navigation errors
        }
      };

      const screenTimeSegment = showScreenTime
        ? h(
            "span",
            {
              key: `st:${stScheduleKey}`,
              className: "t3x-st-time-stack",
              "aria-hidden": "true",
              "data-st-pending-flips": String(stSchedule.pendingFlips),
            },
            stSchedule.slots.map((slot) =>
              h(
                "span",
                {
                  key: `t-${slot.index}`,
                  className: `t3x-st-time-slot${slot.paused ? " is-paused" : " is-active"}`,
                  style: buildFlipSlotStyle(slot),
                },
                h("span", { className: "t3x-st-pill-dot", "aria-hidden": "true" }),
                h("span", { className: "t3x-st-pill-text" }, slot.label),
              ),
            ),
          )
        : null;

      const cacheSegment = cacheVisible
        ? h(
            "span",
            {
              key: `cache:${scheduleKey}`,
              className: "t3x-st-cache-stack",
              "aria-hidden": "true",
              "data-cache-pending-flips": String(cacheSchedule.pendingFlips),
            },
            cacheSchedule.slots.map((slot) => {
              const toneClass =
                slot.tone === "best_effort" ? "is-best-effort" : `is-${slot.tone}`;
              return h(
                "span",
                {
                  key: `s-${slot.index}`,
                  className: `t3x-st-cache-slot ${toneClass}`,
                  style: buildFlipSlotStyle(slot),
                },
                h("span", { className: "t3x-st-cache-dot", "aria-hidden": "true" }),
                h("span", { className: "t3x-st-cache-label" }, slot.label),
              );
            }),
          )
        : null;

      const refreshTooltip = (ev) => {
        try {
          if (!ev || !ev.currentTarget) return;
          const liveWall = Date.now();
          const liveMono =
            typeof performance !== "undefined" && typeof performance.now === "function"
              ? performance.now()
              : liveWall;
          const liveStTooltip = showScreenTime
            ? buildScreenTimeLabels(liveWall, liveMono).tooltipText
            : null;
          if (!cacheVisible) {
            ev.currentTarget.title = liveStTooltip || "";
            return;
          }
          const liveCacheState = evaluateLiveCache(liveWall, liveMono) || cacheState;
          const liveCacheNow = Number.isFinite(liveCacheState.effectiveNow)
            ? liveCacheState.effectiveNow
            : liveWall;
          const liveExpired = Boolean(
            liveCacheState.visible &&
              liveCacheState.tone === "expired" &&
              (liveCacheState.kind === "countdown" || liveCacheState.kind === "uncertain_countdown"),
          );
          if (
            cacheContextSig &&
            hasIdentity &&
            typeof controller.recordCacheClockSample === "function"
          ) {
            controller.recordCacheClockSample(
              identity.key,
              cacheContextSig,
              liveCacheNow,
              liveExpired,
              liveCacheState.expiresAt,
              liveMono,
            );
          }
          ev.currentTarget.title = Logic.formatCacheTooltip(
            liveCacheState,
            liveCacheNow,
            lang,
            liveStTooltip,
          );
        } catch {
          // Ignore DOM errors
        }
      };

      const tooltip = cacheVisible
        ? Logic.formatCacheTooltip(cacheState, cacheEvalNow, lang, showScreenTime ? stTooltip : null)
        : stTooltip;
      const ariaLabel = cacheVisible
        ? Logic.formatCacheAriaLabel(cacheState, lang, showScreenTime ? stAriaLabel : null)
        : stAriaLabel;
      const pillClass = cacheVisible
        ? showScreenTime
          ? `t3x-st-pill t3x-st-pill-combined${isActive ? " is-active" : " is-paused"}`
          : "t3x-st-pill t3x-st-pill-cache-only"
        : `t3x-st-pill${isActive ? " is-active" : " is-paused"}`;

      // Stable 3-child layout under <button> with distinct keyed segments so toggling cacheVisible
      // (e.g. turn start/end, compaction) NEVER changes screenTimeSegment's parent or remounts its
      // live C-flip CSS animations, and toggling showScreenTime never remounts cacheSegment.
      return h(
        "button",
        {
          type: "button",
          className: pillClass,
          title: tooltip,
          "aria-label": ariaLabel,
          "aria-live": "off",
          onMouseEnter: refreshTooltip,
          onFocus: refreshTooltip,
          onClick: openSettings,
        },
        cacheSegment,
        cacheVisible && showScreenTime
          ? h("span", { key: "st-sep", className: "t3x-st-pill-sep", "aria-hidden": "true" })
          : null,
        screenTimeSegment,
      );
    };
  }

  /**
   * Full Settings & Screen Time Analytics panel registered via host.settings(...).
   */
  function createSettingsComponent(host, controller) {
    const { React, h } = host;
    const useLangAndTranslator = createUseLangAndTranslator(host);
    const useThreadsHook =
      host?.agent && typeof host.agent.useThreads === "function"
        ? host.agent.useThreads.bind(host.agent)
        : useEmptyList;
    const useProjectsHook =
      host?.agent && typeof host.agent.useProjects === "function"
        ? host.agent.useProjects.bind(host.agent)
        : useEmptyList;

    // Monotonic retention-selection sequence, shared by every mount of this activation's panel:
    // a selection still waiting on its confirm dialog is abandoned once a newer one is made.
    let retentionReqSeq = 0;

    // Stable fallback components hoisted outside render so fallback mounts never remount children or drop focus
    const FallbackSection = ({ title, children }) =>
      h("section", { className: "t3x-st-fallback-section" }, h("h3", null, title), children);
    const FallbackRow = ({ title, description, control }) =>
      h(
        "div",
        { className: "t3x-st-fallback-row" },
        h("div", null, h("div", null, title), description ? h("small", null, description) : null),
        control,
      );
    const FallbackBadge = ({ children }) => h("span", { className: "t3x-st-badge" }, children);
    const FallbackButton = ({ onClick, disabled, children }) =>
      h("button", { type: "button", onClick, disabled }, children);

    return function ScreenTimeSettings({ ui }) {
      const { lang, t } = useLangAndTranslator();
      const storeVersion = React.useSyncExternalStore(controller.subscribe, controller.getVersion);

      const liveThreads = useThreadsHook({ allEnvironments: true });
      const liveProjects = useProjectsHook({ allEnvironments: true });

      const [granularity, setGranularity] = React.useState("week");
      const [anchorDay, setAnchorDay] = React.useState(null);
      const [soloKey, setSoloKey] = React.useState(null);
      const [hoveredColIdx, setHoveredColIdx] = React.useState(null);
      const [hoveredSeriesKey, setHoveredSeriesKey] = React.useState(null);
      const [focusedColIdx, setFocusedColIdx] = React.useState(-1);
      const [groupBy, setGroupBy] = React.useState("threads");
      const [fallbackExport, setFallbackExport] = React.useState(null);
      const [localRev, setLocalRev] = React.useState(0);
      const colBtnRefs = React.useRef([]);
      const granBtnRefs = React.useRef([]);
      const rootElRef = React.useRef(null);
      const overviewCardRef = React.useRef(null);
      const breakdownSectionRef = React.useRef(null);
      const confirmOpenCountRef = React.useRef(0);

      // Sample wall clock OUTSIDE useMemo so midnight / hour boundaries refresh cleanly on every render
      const nowWall = Date.now();
      const todayKey = Logic.localDayKey(nowWall);
      const currentHour = new Date(nowWall).getHours();
      const clockRef = React.useRef({ todayKey, currentHour });
      clockRef.current = { todayKey, currentHour };

      // Zero-timer clock refresh on window focus / tab visibility return (handles overnight Settings)
      React.useEffect(() => {
        if (typeof window === "undefined" || typeof document === "undefined") return undefined;
        const syncClock = () => {
          const nw = Date.now();
          const nextDay = Logic.localDayKey(nw);
          const nextHour = new Date(nw).getHours();
          if (nextDay !== clockRef.current.todayKey || nextHour !== clockRef.current.currentHour) {
            setLocalRev((r) => r + 1);
          }
        };
        const onVis = () => {
          if (document.visibilityState === "visible") syncClock();
        };
        window.addEventListener("focus", syncClock);
        document.addEventListener("visibilitychange", onVis);
        return () => {
          window.removeEventListener("focus", syncClock);
          document.removeEventListener("visibilitychange", onVis);
        };
      }, []);

      const isPopupVisible = (el) => {
        if (!el) return false;
        if (el.hidden === true) return false;
        if (typeof el.getAttribute === "function") {
          if (el.getAttribute("aria-hidden") === "true") return false;
          if (el.getAttribute("data-state") === "closed") return false;
        }
        if (typeof el.hasAttribute === "function") {
          if (el.hasAttribute("hidden") || el.hasAttribute("data-closed") || el.hasAttribute("inert")) {
            return false;
          }
        }
        if (
          typeof window !== "undefined" &&
          typeof window.getComputedStyle === "function" &&
          typeof Element !== "undefined" &&
          el instanceof Element
        ) {
          const cs = window.getComputedStyle(el);
          if (cs && (cs.display === "none" || cs.visibility === "hidden")) return false;
        }
        if (typeof el.getBoundingClientRect === "function") {
          const r = el.getBoundingClientRect();
          if (r && r.width === 0 && r.height === 0) return false;
        }
        return true;
      };

      const shouldYieldEscape = (target) => {
        if (confirmOpenCountRef.current > 0) return true;
        if (
          target &&
          typeof target.closest === "function" &&
          target.closest('select, [aria-expanded="true"], [role="listbox"], [role="menu"]')
        ) {
          return true;
        }
        if (typeof document !== "undefined") {
          const sel = '[role="listbox"], [role="alertdialog"], [role="menu"]';
          if (typeof document.querySelectorAll === "function") {
            const popups = document.querySelectorAll(sel);
            for (let i = 0; i < popups.length; i += 1) {
              if (isPopupVisible(popups[i])) return true;
            }
          } else if (typeof document.querySelector === "function") {
            if (isPopupVisible(document.querySelector(sel))) return true;
          }
        }
        return false;
      };

      // Escape clears solo ONLY when focus is inside Overview or Breakdown controls (never while a
      // Select popup / menu / confirmation dialog is open, and never when focus has left the panel).
      React.useEffect(() => {
        if (!soloKey || typeof document === "undefined") return undefined;
        const onKeyDown = (e) => {
          if (e.key !== "Escape") return;
          const target = e.target;
          if (!target) return;
          const inOverview = Boolean(overviewCardRef.current && overviewCardRef.current.contains(target));
          const inBreakdown = Boolean(
            breakdownSectionRef.current && breakdownSectionRef.current.contains(target),
          );
          if (!inOverview && !inBreakdown) return;
          if (shouldYieldEscape(target)) return;
          e.preventDefault();
          e.stopPropagation();
          if (typeof e.stopImmediatePropagation === "function") {
            e.stopImmediatePropagation();
          }
          setSoloKey(null);
          setHoveredSeriesKey(null);
        };
        document.addEventListener("keydown", onKeyDown, true);
        return () => document.removeEventListener("keydown", onKeyDown, true);
      }, [soloKey]);
      // Derived on every render (re-rendered via storeVersion / localRev); never cached per mount.
      const clearRetryNeeded = Storage.hasPendingClearRetry(host.storage);

      // Belt-and-suspenders: while Settings panel is mounted, force non-thread route state
      React.useEffect(() => {
        if (typeof controller.setSettingsMounted === "function") {
          controller.setSettingsMounted(true);
        } else if (typeof controller.syncRoute === "function") {
          controller.syncRoute();
        }
        return () => {
          if (typeof controller.setSettingsMounted === "function") {
            controller.setSettingsMounted(false);
          } else if (typeof controller.syncRoute === "function") {
            controller.syncRoute();
          }
        };
      }, []);

      // Batch-sync live thread and project titles into meta at most once when changed
      React.useEffect(() => {
        const changed = Storage.batchSyncMetaTitles(host.storage, liveThreads, liveProjects);
        if (changed) {
          controller.notify();
        }
      }, [liveThreads, liveProjects]);

      const snapshot = React.useMemo(() => {
        void storeVersion;
        void localRev;
        const prefs = Storage.getPrefs(host.storage);
        const allData = Storage.loadAllData(host.storage);
        const colorRanks = Logic.rankProjectColors(
          allData.buckets,
          allData.meta,
          liveThreads,
          liveProjects,
        );
        const chart = Logic.buildChartModel(
          allData.buckets,
          allData.meta,
          liveThreads,
          liveProjects,
          {
            granularity,
            anchorDay: anchorDay || todayKey,
            todayKey,
            currentHour,
            soloKey,
            colorRanks,
            lang,
          },
        );
        const agg = Logic.aggregateBuckets(
          allData.buckets,
          allData.meta,
          liveThreads,
          liveProjects,
          {
            dayKeys: chart.periodDays,
            todayKey,
            indexedDays: allData.index.days,
            projectKey: soloKey,
          },
        );

        let allTimeCommits = 0;
        for (const b of Object.values(allData.buckets)) {
          if (b && Number.isFinite(b.commits) && b.commits > 0) {
            allTimeCommits += b.commits;
          }
        }

        return {
          prefs,
          allData,
          colorRanks,
          chart,
          agg,
          trackedDaysCount: allData.index.days.length,
          allTimeCommits,
        };
      }, [
        storeVersion,
        localRev,
        todayKey,
        currentHour,
        granularity,
        anchorDay,
        soloKey,
        lang,
        liveThreads,
        liveProjects,
      ]);

      const { prefs, allData, colorRanks, chart, agg, trackedDaysCount, allTimeCommits } =
        snapshot;

      const Section = ui?.Section || FallbackSection;
      const Row = ui?.Row || FallbackRow;
      const Badge = ui?.Badge || FallbackBadge;
      const Button = ui?.Button || FallbackButton;

      function notifyToast(type, title) {
        try {
          if (ui?.toast && typeof ui.toast.add === "function") {
            ui.toast.add({ type, title });
          }
        } catch {
          // Ignore toast errors
        }
      }

      async function handlePrefsPatch(patch) {
        const res =
          typeof Storage.setPrefsWithStatus === "function"
            ? await Storage.setPrefsWithStatus(host.storage, patch)
            : { prefs: await Storage.setPrefs(host.storage, patch), ok: true };
        if (!res.ok) {
          notifyToast("error", t("无法保存偏好设置", "Failed to save preference."));
        }
        setLocalRev((r) => r + 1);
        controller.notify();
      }

      async function handleRetentionChange(rawValue) {
        const nextRetention = Number(rawValue);
        if (!Logic.VALID_RETENTION_DAYS.includes(nextRetention)) return;
        const failedPrefs =
          typeof Storage.hasFailedPrefsWrite === "function" &&
          Storage.hasFailedPrefsWrite(host.storage);
        if (!failedPrefs && nextRetention === Storage.getPrefs(host.storage).retentionDays) return;
        retentionReqSeq += 1;
        const reqSeq = retentionReqSeq;

        const nowToday = Logic.localDayKey(Date.now());
        if (nextRetention > 0) {
          const expiredCount = Storage.countExpiredDays(host.storage, nowToday, nextRetention);
          if (expiredCount > 0 && typeof host.confirm === "function") {
            const endConfirm =
              typeof Storage.beginRetentionConfirm === "function"
                ? Storage.beginRetentionConfirm(host.storage, nextRetention)
                : () => {};
            let confirmed = false;
            confirmOpenCountRef.current += 1;
            try {
              confirmed = await host.confirm(
                t(
                  `确认缩短数据保留期？\n将立即永久删除超出 ${nextRetention} 天保留窗口的 ${expiredCount} 天历史记录。`,
                  `Shorten retention and delete older history?\nThis will permanently delete ${expiredCount} tracked day(s) outside the ${nextRetention}-day window.`,
                ),
                { variant: "destructive" },
              );
            } finally {
              confirmOpenCountRef.current = Math.max(0, confirmOpenCountRef.current - 1);
              endConfirm();
            }
            if (!confirmed || reqSeq !== retentionReqSeq) return;
          }
        }

        const saveResult =
          typeof Storage.setPrefsWithStatus === "function"
            ? await Storage.setPrefsWithStatus(host.storage, { retentionDays: nextRetention })
            : { prefs: await Storage.setPrefs(host.storage, { retentionDays: nextRetention }), ok: true };
        if (!saveResult.ok) {
          setLocalRev((r) => r + 1);
          controller.notify();
          notifyToast(
            "error",
            t(
              "无法保存保留策略，未删除历史数据",
              "Failed to save retention policy; history was not deleted.",
            ),
          );
          return;
        }
        // The prefs write is asynchronous: prune only if no newer selection superseded this one
        // (including one still waiting on its confirm dialog) and the live retention still matches.
        if (reqSeq !== retentionReqSeq) return;
        const liveRetention = Storage.getPrefs(host.storage).retentionDays;
        if (liveRetention !== nextRetention) return;
        if (liveRetention > 0) {
          Storage.pruneRetention(host.storage, Logic.localDayKey(Date.now()), liveRetention);
        }
        setLocalRev((r) => r + 1);
        controller.notify();
        notifyToast("success", t("保留策略已更新", "Retention policy updated"));
      }

      async function deliverExportFile(filename, mimeType, content) {
        if (typeof controller.revokeExportUrl === "function") {
          controller.revokeExportUrl();
        }

        // Tier 1: Blob + <a download>, revoking previous URL synchronously via controller
        try {
          if (
            typeof Blob === "function" &&
            typeof URL !== "undefined" &&
            typeof URL.createObjectURL === "function" &&
            typeof document !== "undefined" &&
            typeof document.createElement === "function"
          ) {
            const blob = new Blob([content], { type: mimeType });
            const url = URL.createObjectURL(blob);
            controller.trackExportUrl(url);
            const anchor = document.createElement("a");
            try {
              anchor.href = url;
              anchor.download = filename;
              anchor.rel = "noopener";
              anchor.style.display = "none";
              if (document.body && typeof document.body.appendChild === "function") {
                document.body.appendChild(anchor);
              }
              if (typeof anchor.click === "function") {
                anchor.click();
              }
            } finally {
              if (
                anchor &&
                anchor.parentNode &&
                typeof anchor.parentNode.removeChild === "function"
              ) {
                anchor.parentNode.removeChild(anchor);
              }
            }
            setFallbackExport(null);
            notifyToast("success", t(`已导出 ${filename}`, `Exported ${filename}`));
            return;
          }
        } catch {
          if (typeof controller.revokeExportUrl === "function") {
            controller.revokeExportUrl();
          }
          // Fall through to clipboard fallback
        }

        // Tier 2: navigator.clipboard.writeText
        try {
          if (
            typeof navigator !== "undefined" &&
            navigator.clipboard &&
            typeof navigator.clipboard.writeText === "function"
          ) {
            await navigator.clipboard.writeText(content);
            setFallbackExport(null);
            notifyToast(
              "info",
              t("已将导出内容复制到剪贴板", "Copied export content to clipboard"),
            );
            return;
          }
        } catch {
          // Fall through to read-only textarea
        }

        // Tier 3: Read-only textarea
        setFallbackExport({ filename, content });
        notifyToast(
          "info",
          t("请在下方文本框复制导出数据", "Copy export data from the text box below"),
        );
      }

      async function handleExportJson() {
        let tz = "UTC";
        try {
          tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
        } catch {
          tz = "UTC";
        }
        const json = Logic.buildJsonExport({
          schema: 1,
          exportedAt: new Date().toISOString(),
          timeZone: tz,
          prefs,
          days: allData.index.days,
          buckets: allData.buckets,
          meta: allData.meta,
        });
        await deliverExportFile(
          `agent-screen-time-${todayKey}.json`,
          "application/json;charset=utf-8",
          json,
        );
      }

      async function handleExportCsv() {
        const rows = Logic.buildCsvRows(
          allData.buckets,
          allData.meta,
          liveThreads,
          liveProjects,
        );
        const csv = Logic.buildCsvExport(rows);
        await deliverExportFile(
          `agent-screen-time-${todayKey}.csv`,
          "text/csv;charset=utf-8",
          csv,
        );
      }

      async function handleClearHistory() {
        if (typeof host.confirm === "function") {
          let ok = false;
          confirmOpenCountRef.current += 1;
          try {
            ok = await host.confirm(
              t(
                "确认清空全部屏幕时间记录？\n所有按天统计数据与会话元数据将被永久删除，当前偏好设置会保留。",
                "Clear all screen time history?\nAll daily statistics and thread metadata will be permanently deleted. Your preferences will be preserved.",
              ),
              { variant: "destructive" },
            );
          } finally {
            confirmOpenCountRef.current = Math.max(0, confirmOpenCountRef.current - 1);
          }
          if (!ok) return;
        }
        const result = await Storage.clearAllData(host.storage);
        const failed = !result?.ok;
        setFallbackExport(null);
        setLocalRev((r) => r + 1);
        controller.notify();
        if (!failed) {
          notifyToast("success", t("历史记录已清空", "Screen time history cleared"));
        } else {
          notifyToast(
            "error",
            t(
              "部分历史记录清理失败，请重试",
              "Some history records failed to clear. Please retry.",
            ),
          );
        }
      }

      function renderSelect(currentValue, items, ariaLabel, onChange) {
        const strValue = String(currentValue);
        const activeItem = items.find((it) => String(it.value) === strValue);
        const activeLabel = activeItem ? activeItem.label : strValue;

        if (ui?.Select && ui?.SelectTrigger && ui?.SelectValue && ui?.SelectPopup && ui?.SelectItem) {
          return h(
            ui.Select,
            {
              value: strValue,
              onValueChange: (val) => {
                if (val !== null && val !== undefined) return onChange(val);
                return undefined;
              },
            },
            h(
              ui.SelectTrigger,
              {
                size: "sm",
                className: "t3x-st-select-trigger",
                "aria-label": ariaLabel,
              },
              h(ui.SelectValue, null, activeLabel),
            ),
            h(
              ui.SelectPopup,
              { align: "end", alignItemWithTrigger: false },
              items.map((it) =>
                h(
                  ui.SelectItem,
                  { key: String(it.value), value: String(it.value) },
                  it.label,
                ),
              ),
            ),
          );
        }

        return h(
          "select",
          {
            className: "t3x-st-native-select",
            value: strValue,
            "aria-label": ariaLabel,
            onChange: (e) => onChange(e.target.value),
          },
          items.map((it) =>
            h("option", { key: String(it.value), value: String(it.value) }, it.label),
          ),
        );
      }

      function renderSwitch(checked, ariaLabel, onCheckedChange) {
        if (ui?.Switch) {
          return h(ui.Switch, {
            checked: Boolean(checked),
            onCheckedChange: (val) => onCheckedChange(Boolean(val)),
            "aria-label": ariaLabel,
          });
        }
        return h("input", {
          type: "checkbox",
          checked: Boolean(checked),
          "aria-label": ariaLabel,
          onChange: (e) => onCheckedChange(Boolean(e.target.checked)),
        });
      }

      function slotColorVar(slot) {
        if (slot === "other") return "var(--t3x-st-c-other)";
        if (slot === "unassigned") return "var(--t3x-st-c-unassigned)";
        if (Number.isInteger(slot) && slot >= 1 && slot <= Logic.PROJECT_COLOR_COUNT) {
          return `var(--t3x-st-c${slot})`;
        }
        return "var(--t3x-st-c-other)";
      }

      function resolveProjectColor(projKey) {
        if (projKey === Logic.UNASSIGNED_PROJECT_KEY) return "var(--t3x-st-c-unassigned)";
        if (projKey === Logic.OTHER_PROJECT_KEY) return "var(--t3x-st-c-other)";
        const periodSlot = Logic.safeGetOwn(chart.colorSlots, projKey);
        if (periodSlot) return slotColorVar(periodSlot);
        const rankSlot = Logic.safeGetOwn(colorRanks, projKey);
        if (rankSlot) return slotColorVar(rankSlot);
        return "var(--t3x-st-c-other)";
      }

      function handleGranularityChange(nextGran) {
        if (nextGran === granularity) return;
        setGranularity(nextGran);
        setHoveredColIdx(null);
        setHoveredSeriesKey(null);
        setFocusedColIdx(-1);
      }

      function handleStepPeriod(delta) {
        const liveToday = Logic.localDayKey(Date.now());
        setAnchorDay((prev) => {
          const nextAnchor = Logic.shiftPeriod(granularity, prev || liveToday, delta, liveToday);
          return nextAnchor === liveToday ? null : nextAnchor;
        });
        if (liveToday !== clockRef.current.todayKey) {
          setLocalRev((r) => r + 1);
        }
        setHoveredColIdx(null);
        setFocusedColIdx(-1);
      }

      function handleBackToCurrent() {
        setAnchorDay(null);
        setHoveredColIdx(null);
        setFocusedColIdx(-1);
      }

      function handleToggleSolo(projectKey) {
        if (!projectKey || projectKey === Logic.OTHER_PROJECT_KEY) return;
        setSoloKey((prev) => (prev === projectKey ? null : projectKey));
        setHoveredSeriesKey(null);
      }

      function buildColumnAriaLabel(col) {
        const totalTxt = Logic.formatDuration(col.totalMs, lang);
        if (col.isFuture) {
          return t(`${col.longLabel}，尚未到达`, `${col.longLabel}, upcoming`);
        }
        if (col.totalMs <= 0) {
          return t(`${col.longLabel}，无记录`, `${col.longLabel}, no activity`);
        }
        const parts = [`${col.longLabel}`, totalTxt];
        if (!soloKey && !(granularity === "day" && chart.dayLegacyMode === "full")) {
          for (const s of chart.series) {
            const v = Logic.safeGetOwn(col.seriesValues, s.key) || 0;
            if (v > 0) {
              parts.push(`${s.title} ${Logic.formatCompactDuration(v, lang)}`);
            }
          }
          if (col.legacyMs > 0) {
            parts.push(
              `${t("未细分", "Not itemized")} ${Logic.formatCompactDuration(col.legacyMs, lang)}`,
            );
          }
        }
        return parts.join(lang === "zh" ? "，" : ", ");
      }

      function renderOverviewCard() {
        const granularityTabs = [
          { id: "day", label: t("日", "Day") },
          { id: "week", label: t("周", "Week") },
          { id: "month", label: t("月", "Month") },
          { id: "all", label: t("全部", "All") },
        ];
        const colCount = chart.columns.length;
        colBtnRefs.current.length = colCount;
        const activeCol =
          hoveredColIdx !== null && hoveredColIdx >= 0 && hoveredColIdx < colCount
            ? chart.columns[hoveredColIdx]
            : null;
        const currentIdx = chart.columns.findIndex((c) => c.isCurrent);
        const safeFocusIdx =
          focusedColIdx >= 0 && focusedColIdx < colCount
            ? focusedColIdx
            : currentIdx >= 0
              ? currentIdx
              : Math.max(0, colCount - 1);

        const handleColKeyDown = (e, idx) => {
          if (colCount <= 0) return;
          let nextIdx = null;
          if (e.key === "ArrowLeft") nextIdx = Math.max(0, idx - 1);
          else if (e.key === "ArrowRight") nextIdx = Math.min(colCount - 1, idx + 1);
          else if (e.key === "Home") nextIdx = 0;
          else if (e.key === "End") nextIdx = colCount - 1;
          else return;
          e.preventDefault();
          setFocusedColIdx(nextIdx);
          setHoveredColIdx(nextIdx);
          const btn = colBtnRefs.current[nextIdx];
          if (btn && typeof btn.focus === "function") btn.focus();
        };

        const handleCardKeyDown = (e) => {
          if (e.key === "Escape" && soloKey) {
            if (shouldYieldEscape(e.target)) return;
            e.preventDefault();
            e.stopPropagation();
            setSoloKey(null);
            setHoveredSeriesKey(null);
          }
        };

        const handleGranKeyDown = (e, idx) => {
          const len = granularityTabs.length;
          let nextIdx = null;
          if (e.key === "ArrowLeft") nextIdx = (idx - 1 + len) % len;
          else if (e.key === "ArrowRight") nextIdx = (idx + 1) % len;
          else if (e.key === "Home") nextIdx = 0;
          else if (e.key === "End") nextIdx = len - 1;
          else return;
          e.preventDefault();
          handleGranularityChange(granularityTabs[nextIdx].id);
          const btn = granBtnRefs.current[nextIdx];
          if (btn && typeof btn.focus === "function") btn.focus();
        };

        const readoutDotSolo = chart.soloSeries
          ? h(
              "span",
              { className: "t3x-st-readout-solo-wrap" },
              h("span", {
                className: "t3x-st-dot t3x-st-dot-lg",
                style: { background: slotColorVar(chart.soloSeries.slot) },
                "aria-hidden": "true",
              }),
              h("span", { className: "t3x-st-readout-solo" }, chart.soloSeries.title),
            )
          : null;

        // Row B: Readout (period summary OR hovered/focused bar)
        let readoutLeft;
        let readoutRight;
        if (activeCol) {
          let deltaNode = null;
          if (
            granularity !== "day" &&
            !activeCol.isFuture &&
            chart.avgMs > 0 &&
            activeCol.totalMs > 0
          ) {
            const expectedAvg =
              granularity === "month" && activeCol.dayCount > 0 && activeCol.dayCount < 7
                ? chart.avgMs * (activeCol.dayCount / 7)
                : chart.avgMs;
            if (expectedAvg > 0) {
              const pctDelta = Math.round(((activeCol.totalMs - expectedAvg) / expectedAvg) * 100);
              const deltaText =
                pctDelta >= 0 ? `+${pctDelta}%` : `\u2212${Math.abs(pctDelta)}%`;
              deltaNode = h(
                "span",
                { className: `t3x-st-readout-delta${pctDelta >= 0 ? " is-up" : " is-down"}` },
                deltaText,
              );
            }
          }
          const isDashTotal =
            activeCol.isFuture ||
            (chart.soloHasGhostBars && activeCol.totalMs === 0 && activeCol.legacyMs > 0);
          const colTotalText = isDashTotal
            ? "\u2014"
            : activeCol.totalMs === 0
              ? t("0分", "0m")
              : Logic.formatDuration(activeCol.totalMs, lang);
          readoutLeft = h(
            "div",
            { className: "t3x-st-readout-left" },
            h("span", { className: "t3x-st-readout-bucket" }, activeCol.longLabel),
            readoutDotSolo,
            h(
              "span",
              { className: `t3x-st-readout-total${isDashTotal || activeCol.totalMs === 0 ? " is-muted" : ""}` },
              colTotalText,
            ),
            deltaNode,
          );
          const rightText = activeCol.isFuture
            ? t("尚未到达", "Upcoming")
            : activeCol.threadCount > 0
              ? t(
                  `${activeCol.threadCount} 个对话`,
                  `${activeCol.threadCount} thread${activeCol.threadCount === 1 ? "" : "s"}`,
                )
              : activeCol.legacyMs > 0 && granularity === "day"
                ? chart.soloHasGhostBars
                  ? t(
                      `升级前未细分 · 该时段共 ${Logic.formatCompactDuration(activeCol.legacyMs, lang)}`,
                      `Pre-upgrade · ${Logic.formatCompactDuration(activeCol.legacyMs, lang)} total`,
                    )
                  : t("升级前记录", "Pre-upgrade")
                : t("无记录", "No activity");
          readoutRight = h("span", { className: "t3x-st-readout-meta" }, rightText);
        } else {
          readoutLeft = h(
            "div",
            { className: "t3x-st-readout-left" },
            readoutDotSolo,
            h(
              "span",
              { className: `t3x-st-readout-total${chart.totalMs === 0 ? " is-muted" : ""}` },
              chart.totalMs === 0 ? "\u2014" : Logic.formatDuration(chart.totalMs, lang),
            ),
          );
          const threadPart = t(
            `${agg.threadCount} 个对话`,
            `${agg.threadCount} thread${agg.threadCount === 1 ? "" : "s"}`,
          );
          let secondaryPart = "";
          if (granularity === "day") {
            if (chart.peakHour !== null) {
              const hr = `${String(chart.peakHour).padStart(2, "0")}:00`;
              secondaryPart = t(`峰值 ${hr}`, `Peak ${hr}`);
            }
          } else if (chart.avgMs > 0) {
            const avgTxt = Logic.formatCompactDuration(chart.avgMs, lang);
            if (chart.avgUnit === "week") {
              secondaryPart = t(`周均 ${avgTxt}`, `${avgTxt}/wk avg`);
            } else if (chart.avgUnit === "month") {
              secondaryPart = t(`月均 ${avgTxt}`, `${avgTxt}/mo avg`);
            } else if (chart.avgUnit === "year") {
              secondaryPart = t(`年均 ${avgTxt}`, `${avgTxt}/yr avg`);
            } else {
              secondaryPart = t(`日均 ${avgTxt}`, `${avgTxt}/day avg`);
            }
          } else if (chart.dailyAvgMs > 0) {
            const dAvgTxt = Logic.formatCompactDuration(chart.dailyAvgMs, lang);
            secondaryPart = t(`日均 ${dAvgTxt}`, `${dAvgTxt}/day avg`);
          }
          readoutRight = h(
            "span",
            { className: "t3x-st-readout-meta" },
            secondaryPart ? `${threadPart} · ${secondaryPart}` : threadPart,
          );
        }

        // Y-axis ticks & dashed average line positioning
        const hasAvgLine = chart.avgMs > 0 && chart.yMax > 0 && chart.avgMs <= chart.yMax;
        const avgPct = hasAvgLine ? (chart.avgMs / chart.yMax) * 100 : -100;
        const isEmptyPeriod =
          chart.totalMs <= 0 &&
          !(granularity === "day" && chart.dayLegacyMode === "full" && !soloKey);
        const emptyMsg = soloKey
          ? t("此项目在本期无记录", "No activity for this project in this period")
          : granularity === "day"
            ? t("这一天还没有记录", "No screen time this day")
            : granularity === "week"
              ? t("这一周还没有记录", "No screen time this week")
              : granularity === "month"
                ? t("这个月还没有记录", "No screen time this month")
                : t("暂无前台停留记录", "No screen time recorded yet");

        // Legend visibility & interaction mode (stable chip count on hover -> zero layout jump)
        const showLegend = chart.series.length > 0 || Boolean(soloKey);
        const isSingleNonFilterable = !soloKey && chart.series.length === 1;
        const isFullLegacyDay = granularity === "day" && chart.dayLegacyMode === "full";
        const periodLegacyTotal = chart.columns.reduce((acc, c) => acc + (c.legacyMs || 0), 0);
        const showLegacyLegendChip =
          periodLegacyTotal > 0 &&
          ((granularity === "day" &&
            ((!soloKey && chart.dayLegacyMode === "partial") ||
              Boolean(chart.soloHasGhostBars))) ||
            (granularity !== "day" && !soloKey));
        const legendUseBucket = Boolean(activeCol) && !isFullLegacyDay;
        const legacyChipMs = legendUseBucket ? activeCol.legacyMs : periodLegacyTotal;
        const activeGranTabId = `t3x-st-gran-tab-${granularity}`;
        const chartPanelId = "t3x-st-chart-tabpanel";

        return h(
          "div",
          {
            ref: overviewCardRef,
            className: `t3x-st-chart-card is-gran-${granularity}${soloKey ? " is-solo" : ""}`,
            onKeyDown: handleCardKeyDown,
          },
          // Row A: Period stepper + Granularity tabs
          h(
            "div",
            { className: "t3x-st-chart-head" },
            h(
              "div",
              { className: "t3x-st-period-nav" },
              granularity !== "all"
                ? h(
                    "button",
                    {
                      type: "button",
                      className: "t3x-st-step-btn",
                      disabled: !chart.canPrev,
                      "aria-label": chart.prevLabel,
                      onClick: () => handleStepPeriod(-1),
                    },
                    "\u2039",
                  )
                : null,
              h("span", { className: "t3x-st-period-label" }, chart.periodLabel),
              granularity !== "all"
                ? h(
                    "button",
                    {
                      type: "button",
                      className: "t3x-st-step-btn",
                      disabled: !chart.canNext,
                      "aria-label": chart.nextLabel,
                      onClick: () => handleStepPeriod(1),
                    },
                    "\u203A",
                  )
                : null,
              granularity !== "all" && !chart.isCurrentPeriod
                ? h(
                    "button",
                    {
                      type: "button",
                      className: "t3x-st-back-btn",
                      onClick: handleBackToCurrent,
                    },
                    chart.backLabel,
                  )
                : null,
            ),
            h(
              "div",
              { className: "t3x-st-chart-head-right" },
              !prefs.trackingEnabled
                ? h(Badge, { variant: "outline" }, t("统计已暂停", "Tracking paused"))
                : null,
              h(
                "div",
                {
                  className: "t3x-st-segmented",
                  role: "tablist",
                  "aria-label": t("时间粒度", "Time granularity"),
                },
                granularityTabs.map((tab, idx) =>
                  h(
                    "button",
                    {
                      key: tab.id,
                      id: `t3x-st-gran-tab-${tab.id}`,
                      ref: (el) => {
                        granBtnRefs.current[idx] = el;
                      },
                      type: "button",
                      role: "tab",
                      tabIndex: granularity === tab.id ? 0 : -1,
                      "aria-selected": granularity === tab.id,
                      "aria-controls": chartPanelId,
                      className: `t3x-st-seg-btn${granularity === tab.id ? " is-active" : ""}`,
                      onClick: () => handleGranularityChange(tab.id),
                      onKeyDown: (e) => handleGranKeyDown(e, idx),
                    },
                    tab.label,
                  ),
                ),
              ),
            ),
          ),

          // Tabpanel body (Row B readout + Plot + Legend)
          h(
            "div",
            {
              id: chartPanelId,
              role: "tabpanel",
              "aria-labelledby": activeGranTabId,
              className: "t3x-st-chart-body",
            },
            // Row B: Dynamic inline readout
            h("div", { className: "t3x-st-chart-readout" }, readoutLeft, readoutRight),

            // Plot + right Y-axis gutter + bottom X-axis labels
            h(
            "div",
            {
              className: "t3x-st-plot-grid",
              onMouseLeave: () => setHoveredColIdx(null),
            },
            h(
              "div",
              { className: "t3x-st-plot" },
              // Horizontal gridlines (0 / step / 2*step)
              h(
                "div",
                { className: "t3x-st-grid", "aria-hidden": "true" },
                chart.ticks.map((tickMs, idx) => {
                  const pct = chart.yMax > 0 ? (tickMs / chart.yMax) * 100 : idx * 50;
                  return h("div", {
                    key: `g-${idx}`,
                    className: `t3x-st-grid-line${idx === 0 ? " is-baseline" : ""}`,
                    style: { bottom: `${pct}%` },
                  });
                }),
              ),
              // Subtle dashed average reference line
              hasAvgLine
                ? h("div", {
                    className: "t3x-st-avg-line",
                    style: { bottom: `${avgPct}%` },
                    "aria-hidden": "true",
                  })
                : null,
              // Interactive bar columns
              h(
                "div",
                {
                  className: "t3x-st-cols",
                  role: "group",
                  "aria-label": chart.periodLabel,
                },
                chart.columns.map((col, idx) => {
                  const isHovered = hoveredColIdx === idx;
                  const isFullLegacyBar =
                    granularity === "day" && chart.dayLegacyMode === "full" && !soloKey;
                  const showSoloGhost = Boolean(chart.soloHasGhostBars) && col.legacyMs > 0;
                  const visualTotalMs = showSoloGhost ? col.totalMs + col.legacyMs : col.totalMs;
                  const heightPct =
                    chart.yMax > 0 && visualTotalMs > 0
                      ? Math.min(100, (visualTotalMs / chart.yMax) * 100)
                      : 0;

                  let barNode = null;
                  if (col.isFuture) {
                    barNode = null;
                  } else if (visualTotalMs <= 0) {
                    barNode = h("span", { className: "t3x-st-empty-cap", "aria-hidden": "true" });
                  } else if (isFullLegacyBar) {
                    barNode = h("span", {
                      className: "t3x-st-stack is-legacy-full",
                      style: { height: `${heightPct}%` },
                      "aria-hidden": "true",
                    });
                  } else {
                    barNode = h(
                      "span",
                      {
                        className: "t3x-st-stack",
                        style: { height: `${heightPct}%` },
                        "aria-hidden": "true",
                      },
                      col.segments.map((seg) => {
                        const dimmed =
                          !soloKey &&
                          hoveredSeriesKey !== null &&
                          hoveredSeriesKey !== seg.key;
                        return h("span", {
                          key: seg.key,
                          className: `t3x-st-seg${dimmed ? " is-dimmed" : ""}`,
                          style: {
                            flexGrow: seg.ms,
                            background: slotColorVar(seg.slot),
                          },
                        });
                      }),
                      col.legacyMs > 0 && (!soloKey || showSoloGhost)
                        ? h("span", {
                            key: Logic.LEGACY_SERIES_KEY,
                            className: `t3x-st-seg t3x-st-hatch${showSoloGhost ? " is-solo-ghost" : ""}${
                              !soloKey && hoveredSeriesKey !== null ? " is-dimmed" : ""
                            }`,
                            style: { flexGrow: col.legacyMs },
                          })
                        : null,
                    );
                  }

                  return h(
                    "button",
                    {
                      key: col.key,
                      ref: (el) => {
                        colBtnRefs.current[idx] = el;
                      },
                      type: "button",
                      tabIndex: idx === safeFocusIdx ? 0 : -1,
                      className: `t3x-st-col${isHovered ? " is-hovered" : ""}${col.isFuture ? " is-future" : ""}${col.isCurrent ? " is-current" : ""}`,
                      "aria-label": buildColumnAriaLabel(col),
                      onMouseEnter: () => setHoveredColIdx(idx),
                      onFocus: () => {
                        setFocusedColIdx(idx);
                        setHoveredColIdx(idx);
                      },
                      onBlur: () => {
                        setHoveredColIdx((cur) => (cur === idx ? null : cur));
                      },
                      onKeyDown: (e) => handleColKeyDown(e, idx),
                    },
                    barNode,
                  );
                }),
              ),
              isEmptyPeriod
                ? h(
                    "div",
                    { className: "t3x-st-plot-empty" },
                    h("span", { className: "t3x-st-plot-empty-pill" }, emptyMsg),
                  )
                : null,
            ),
            // Right Y-axis gutter
            h(
              "div",
              { className: "t3x-st-yaxis", "aria-hidden": "true" },
              chart.ticks.map((tickMs, idx) => {
                const pct = chart.yMax > 0 ? (tickMs / chart.yMax) * 100 : idx * 50;
                const collidesWithAvg = hasAvgLine && Math.abs(pct - avgPct) < 7;
                if (collidesWithAvg) return null;
                const label =
                  tickMs === 0 ? "0" : Logic.formatCompactDuration(tickMs, lang);
                return h(
                  "span",
                  {
                    key: `y-${idx}`,
                    className: `t3x-st-ytick${idx === 0 ? " is-zero" : idx === 2 ? " is-top" : ""}`,
                    style: { bottom: `${pct}%` },
                  },
                  label,
                );
              }),
              hasAvgLine
                ? h(
                    "span",
                    {
                      className: "t3x-st-avg-label",
                      style: { bottom: `${avgPct}%` },
                    },
                    t("均", "avg"),
                  )
                : null,
            ),
            // Bottom X-axis labels aligned 1:1 with columns
            h(
              "div",
              { className: "t3x-st-xlabels", "aria-hidden": "true" },
              chart.columns.map((col) =>
                h(
                  "span",
                  {
                    key: `x-${col.key}`,
                    className: `t3x-st-xlabel${col.isCurrent ? " is-current" : ""}${col.isFuture ? " is-future" : ""}`,
                  },
                  col.label ? h("span", { className: "t3x-st-xlabel-text" }, col.label) : null,
                  col.isCurrent
                    ? h("span", {
                        className: `t3x-st-now-dot${col.label ? "" : " is-solo-dot"}`,
                      })
                    : null,
                ),
              ),
            ),
          ),

          // Interactive Project Legend
          showLegend
            ? h(
                "div",
                { className: "t3x-st-legend" },
                !isSingleNonFilterable
                  ? h(
                      "button",
                      {
                        type: "button",
                        className: `t3x-st-chip t3x-st-chip-all${!soloKey ? " is-pressed" : ""}`,
                        "aria-pressed": !soloKey,
                        onClick: () => {
                          setSoloKey(null);
                          setHoveredSeriesKey(null);
                        },
                      },
                      t("全部项目", "All projects"),
                    )
                  : null,
                chart.series.map((s) => {
                  const valMs = legendUseBucket
                    ? Logic.safeGetOwn(activeCol.seriesValues, s.key) || 0
                    : s.ms;
                  const valText =
                    legendUseBucket && valMs === 0
                      ? "0"
                      : Logic.formatCompactDuration(valMs, lang);
                  // Let CSS Grid size intrinsically across ALL unique candidate labels in the real rendered font
                  // so chip width NEVER changes on hover regardless of font metrics (e.g. "12h" vs "59m").
                  const candidateSet = new Set([Logic.formatCompactDuration(s.ms, lang)]);
                  if (!isFullLegacyDay) {
                    for (const col of chart.columns) {
                      const cv = Logic.safeGetOwn(col.seriesValues, s.key) || 0;
                      candidateSet.add(cv === 0 ? "0" : Logic.formatCompactDuration(cv, lang));
                    }
                  }
                  const candidateLabels = Array.from(candidateSet);
                  const isZero = Boolean(legendUseBucket && valMs === 0);
                  const isPressed = soloKey === s.key;
                  const isDimmed = Boolean(soloKey && soloKey !== s.key);
                  const isInteractive = !isSingleNonFilterable && !s.isOther;

                  const content = [
                    h("span", {
                      key: "dot",
                      className: "t3x-st-dot",
                      style: { background: slotColorVar(s.slot) },
                      "aria-hidden": "true",
                    }),
                    h("span", { key: "name", className: "t3x-st-chip-name" }, s.title),
                    h(
                      "span",
                      { key: "val", className: "t3x-st-chip-val" },
                      candidateLabels.map((lbl, cIdx) =>
                        h(
                          "span",
                          {
                            key: `sz-${cIdx}`,
                            className: "t3x-st-chip-val-sizer",
                            "aria-hidden": "true",
                          },
                          lbl,
                        ),
                      ),
                      h("span", { className: "t3x-st-chip-val-live" }, valText),
                    ),
                  ];

                  if (!isInteractive) {
                    return h(
                      "span",
                      {
                        key: s.key,
                        className: `t3x-st-chip is-static${isZero ? " is-zero" : ""}${isDimmed ? " is-dimmed" : ""}`,
                        onMouseEnter:
                          !soloKey && s.isOther
                            ? () => setHoveredSeriesKey(s.key)
                            : undefined,
                        onMouseLeave:
                          !soloKey && s.isOther
                            ? () => setHoveredSeriesKey(null)
                            : undefined,
                      },
                      content,
                    );
                  }

                  return h(
                    "button",
                    {
                      key: s.key,
                      type: "button",
                      className: `t3x-st-chip${isPressed ? " is-pressed" : ""}${isZero ? " is-zero" : ""}${isDimmed ? " is-dimmed" : ""}`,
                      "aria-pressed": isPressed,
                      onClick: () => handleToggleSolo(s.key),
                      onMouseEnter: !soloKey ? () => setHoveredSeriesKey(s.key) : undefined,
                      onMouseLeave: !soloKey ? () => setHoveredSeriesKey(null) : undefined,
                    },
                    content,
                  );
                }),
                showLegacyLegendChip
                  ? (() => {
                      const legSet = new Set([Logic.formatCompactDuration(periodLegacyTotal, lang)]);
                      for (const col of chart.columns) {
                        legSet.add(
                          col.legacyMs === 0 ? "0" : Logic.formatCompactDuration(col.legacyMs, lang),
                        );
                      }
                      const legCandidates = Array.from(legSet);
                      const legLive =
                        legendUseBucket && legacyChipMs === 0
                          ? "0"
                          : Logic.formatCompactDuration(legacyChipMs, lang);
                      return h(
                        "span",
                        {
                          key: Logic.LEGACY_SERIES_KEY,
                          className: `t3x-st-chip is-static${legendUseBucket && legacyChipMs === 0 ? " is-zero" : ""}`,
                        },
                        h("span", {
                          className: "t3x-st-dot t3x-st-hatch",
                          "aria-hidden": "true",
                        }),
                        h("span", { className: "t3x-st-chip-name" }, t("未细分", "Not itemized")),
                        h(
                          "span",
                          { className: "t3x-st-chip-val" },
                          legCandidates.map((lbl, cIdx) =>
                            h(
                              "span",
                              {
                                key: `lsz-${cIdx}`,
                                className: "t3x-st-chip-val-sizer",
                                "aria-hidden": "true",
                              },
                              lbl,
                            ),
                          ),
                          h("span", { className: "t3x-st-chip-val-live" }, legLive),
                        ),
                      );
                    })()
                  : null,
              )
            : null,

          granularity === "day" && chart.dayLegacyMode === "full" && periodLegacyTotal > 0
            ? h(
                "p",
                { className: "t3x-st-legacy-note" },
                t(
                  "此日为升级前数据，小时分布未按项目细分",
                  "Hourly split by project isn't available for days before this update.",
                ),
              )
            : null,
          granularity === "day" && chart.dayMissingHourlyMs > 0
            ? h(
                "p",
                { className: "t3x-st-legacy-note" },
                t(
                  `有 ${Logic.formatCompactDuration(chart.dayMissingHourlyMs, lang)} 缺少小时分布记录，未在小时图中展示`,
                  `${Logic.formatCompactDuration(chart.dayMissingHourlyMs, lang)} has no stored hour breakdown and isn't plotted above.`,
                ),
              )
            : null,
          ),
        );
      }

      function renderBreakdownList() {
        const isProjectsTab = groupBy === "projects";
        const hasContent = isProjectsTab ? agg.byProject.length > 0 : agg.totalMs > 0;
        if (!hasContent) {
          return h(
            "div",
            { className: "t3x-st-empty" },
            soloKey
              ? t(
                  "所选项目在当前时间范围内暂无记录。",
                  "No screen time recorded for this project in this period.",
                )
              : t(
                  "所选时间范围内暂无前台停留记录。",
                  "No foreground screen time recorded in this time range.",
                ),
          );
        }

        if (groupBy === "threads") {
          const maxThreadMs = Math.max(1, agg.byThread[0]?.ms || 1);
          return h(
            "div",
            { className: "t3x-st-list" },
            agg.byThread.map((item) => {
              const barPct = Math.max(3, Math.round((item.ms / maxThreadMs) * 100));
              const visitsText = t(
                `${item.visits} 次访问`,
                `${item.visits} visit${item.visits === 1 ? "" : "s"}`,
              );

              const handleOpen = item.openable
                ? () => {
                    try {
                      if (host.agent && typeof host.agent.open === "function") {
                        host.agent.open({
                          environmentId: item.environmentId,
                          threadId: item.threadId,
                        });
                      }
                    } catch {
                      notifyToast(
                        "error",
                        t("无法打开该对话", "Unable to open conversation"),
                      );
                    }
                  }
                : undefined;

              return h(
                "div",
                {
                  key: item.key,
                  role: item.openable ? "button" : undefined,
                  tabIndex: item.openable ? 0 : undefined,
                  className: `t3x-st-item${item.openable ? " is-clickable" : " is-disabled"}`,
                  onClick: handleOpen,
                  onKeyDown: item.openable
                    ? (e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          handleOpen();
                        }
                      }
                    : undefined,
                },
                h(
                  "div",
                  { className: "t3x-st-item-head" },
                  h(
                    "div",
                    { className: "t3x-st-item-main" },
                    h("span", { className: "t3x-st-item-title" }, item.title),
                    h(
                      "div",
                      { className: "t3x-st-item-badges" },
                      item.projectTitle
                        ? h(Badge, { variant: "outline" }, item.projectTitle)
                        : null,
                      item.model ? h(Badge, { variant: "outline" }, item.model) : null,
                      !item.openable
                        ? h(
                            Badge,
                            { variant: "outline" },
                            t("草稿 / 不可打开", "Draft / unavailable"),
                          )
                        : null,
                      h("span", { className: "t3x-st-item-meta" }, visitsText),
                    ),
                  ),
                  h(
                    "div",
                    { className: "t3x-st-item-stats" },
                    h(
                      "span",
                      { className: "t3x-st-item-duration" },
                      Logic.formatDuration(item.ms, lang),
                    ),
                    h("span", { className: "t3x-st-item-share" }, formatPercent(item.share)),
                  ),
                ),
                h(
                  "div",
                  { className: "t3x-st-progress-track" },
                  h("div", {
                    className: "t3x-st-progress-fill",
                    style: { width: `${barPct}%` },
                  }),
                ),
              );
            }),
          );
        }

        if (groupBy === "projects") {
          const maxProjMs = Math.max(1, agg.byProject[0]?.ms || 1);
          const distinctEnvs = new Set(
            agg.byProject.map((p) => p.environmentId).filter(Boolean),
          );
          const showEnvBadge = distinctEnvs.size >= 2;
          const canToggleSolo = agg.byProject.length > 1 || Boolean(soloKey);

          return h(
            "div",
            { className: "t3x-st-list" },
            agg.byProject.map((item) => {
              const barPct = Math.max(3, Math.round((item.ms / maxProjMs) * 100));
              const projName = item.title || t("未归属项目", "No project");
              const projColor = resolveProjectColor(item.key);
              const isSelected = soloKey === item.key;
              const subMeta = t(
                `${item.threadCount} 个对话 · ${item.visits} 次访问`,
                `${item.threadCount} thread${item.threadCount === 1 ? "" : "s"} · ${item.visits} visit${item.visits === 1 ? "" : "s"}`,
              );

              return h(
                "div",
                {
                  key: item.key,
                  role: canToggleSolo ? "button" : undefined,
                  tabIndex: canToggleSolo ? 0 : undefined,
                  "aria-pressed": canToggleSolo ? isSelected : undefined,
                  className: `t3x-st-item${canToggleSolo ? " is-clickable" : ""}${isSelected ? " is-selected" : ""}`,
                  onClick: canToggleSolo ? () => handleToggleSolo(item.key) : undefined,
                  onKeyDown: canToggleSolo
                    ? (e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          handleToggleSolo(item.key);
                        }
                      }
                    : undefined,
                },
                h(
                  "div",
                  { className: "t3x-st-item-head" },
                  h(
                    "div",
                    { className: "t3x-st-item-main" },
                    h(
                      "span",
                      { className: "t3x-st-item-title t3x-st-item-title-proj" },
                      h("span", {
                        className: "t3x-st-dot",
                        style: { background: projColor },
                        "aria-hidden": "true",
                      }),
                      h("span", { className: "t3x-st-item-title-text" }, projName),
                    ),
                    h(
                      "div",
                      { className: "t3x-st-item-badges" },
                      showEnvBadge && item.environmentId
                        ? h(
                            "span",
                            { title: item.environmentId, className: "t3x-st-env-wrap" },
                            h(Badge, { variant: "outline" }, item.environmentId.slice(0, 8)),
                          )
                        : null,
                      h("span", { className: "t3x-st-item-meta" }, subMeta),
                    ),
                  ),
                  h(
                    "div",
                    { className: "t3x-st-item-stats" },
                    h(
                      "span",
                      { className: "t3x-st-item-duration" },
                      Logic.formatDuration(item.ms, lang),
                    ),
                    h("span", { className: "t3x-st-item-share" }, formatPercent(item.share)),
                  ),
                ),
                h(
                  "div",
                  { className: "t3x-st-progress-track" },
                  h("div", {
                    className: "t3x-st-progress-fill is-proj",
                    style: { width: `${barPct}%`, background: projColor },
                  }),
                ),
              );
            }),
          );
        }

        // Models breakdown
        const maxModelMs = Math.max(1, agg.byModel[0]?.ms || 1);
        return h(
          "div",
          { className: "t3x-st-list" },
          agg.byModel.map((item) => {
            const barPct = Math.max(3, Math.round((item.ms / maxModelMs) * 100));
            const modelLabel =
              item.model === "unknown" ? t("未知模型", "Unknown model") : item.model;

            return h(
              "div",
              { key: item.key, className: "t3x-st-item" },
              h(
                "div",
                { className: "t3x-st-item-head" },
                h(
                  "div",
                  { className: "t3x-st-item-main" },
                  h("span", { className: "t3x-st-item-title" }, modelLabel),
                ),
                h(
                  "div",
                  { className: "t3x-st-item-stats" },
                  h(
                    "span",
                    { className: "t3x-st-item-duration" },
                    Logic.formatDuration(item.ms, lang),
                  ),
                  h("span", { className: "t3x-st-item-share" }, formatPercent(item.share)),
                ),
              ),
              h(
                "div",
                { className: "t3x-st-progress-track" },
                h("div", {
                  className: "t3x-st-progress-fill",
                  style: { width: `${barPct}%` },
                }),
              ),
            );
          }),
        );
      }

      async function handleCacheOverrideChange(harnessKey, rawValue) {
        const nextOverrides = Logic.sanitizeCacheTtlOverrides(prefs.cacheTtlOverrides);
        if (rawValue === "auto") {
          delete nextOverrides[harnessKey];
        } else if (rawValue === "off" || rawValue === "best_effort") {
          Logic.safeSetOwn(nextOverrides, harnessKey, rawValue);
        } else {
          const n = Number(rawValue);
          if (
            Number.isFinite(n) &&
            Math.trunc(n) === n &&
            n >= 1 &&
            n <= Logic.MAX_CACHE_TTL_OVERRIDE_MINUTES
          ) {
            Logic.safeSetOwn(nextOverrides, harnessKey, n);
          } else {
            return;
          }
        }
        await handlePrefsPatch({ cacheTtlOverrides: nextOverrides });
      }

      const configuredHarnesses = React.useMemo(() => {
        const byKey = new Map();
        const addEntry = (entry) => {
          if (!entry || !entry.key) return;
          if (!byKey.has(entry.key)) {
            byKey.set(entry.key, entry);
          } else {
            const cur = byKey.get(entry.key);
            if (!cur.driver && entry.driver) cur.driver = entry.driver;
            if ((!cur.name || cur.name === cur.key) && entry.name) cur.name = entry.name;
            if (!cur.model && entry.model) cur.model = entry.model;
            if (Array.isArray(entry.models) && entry.models.length > 0 && cur.models.length === 0) {
              cur.models = entry.models;
            }
          }
        };

        // 1. Live providers from host.agent.providers() and overlay cache
        let hostProviders = [];
        try {
          if (host?.agent && typeof host.agent.providers === "function") {
            const list = host.agent.providers();
            if (Array.isArray(list)) hostProviders = list;
          }
        } catch {
          hostProviders = [];
        }
        const cachedProviders =
          typeof controller.getKnownProviders === "function" ? controller.getKnownProviders() : [];
        const providerSources = hostProviders.length > 0 ? hostProviders : cachedProviders;

        // Pick most recently active model per providerInstanceId from liveThreads
        const recentModelByInstance = new Map();
        if (Array.isArray(liveThreads)) {
          for (const th of liveThreads) {
            const instId =
              typeof th?.instanceId === "string" && th.instanceId.trim()
                ? th.instanceId.trim()
                : typeof th?.providerInstanceId === "string" && th.providerInstanceId.trim()
                  ? th.providerInstanceId.trim()
                  : null;
            const m = typeof th?.model === "string" && th.model.trim() ? th.model.trim() : null;
            if (instId && m && !recentModelByInstance.has(instId)) {
              recentModelByInstance.set(instId, m);
            }
          }
        }

        for (const p of providerSources) {
          if (!p || typeof p.instanceId !== "string" || !p.instanceId.trim()) continue;
          const key = p.instanceId.trim();
          const hasSavedOverride = Logic.hasOwn(prefs.cacheTtlOverrides, key);
          if (p.enabled === false && !hasSavedOverride) continue;
          const models = Array.isArray(p.models)
            ? p.models
                .map((m) =>
                  typeof m === "string"
                    ? m
                    : typeof m?.id === "string"
                      ? m.id
                      : typeof m?.slug === "string"
                        ? m.slug
                        : null,
                )
                .filter(Boolean)
            : [];
          const repModel = recentModelByInstance.get(key) || models[0] || null;
          addEntry({
            key,
            driver: typeof p.driver === "string" && p.driver.trim() ? p.driver.trim() : null,
            name:
              typeof p.name === "string" && p.name.trim()
                ? p.name.trim()
                : typeof p.displayName === "string" && p.displayName.trim()
                  ? p.displayName.trim()
                  : key,
            model: repModel,
            models,
          });
        }

        // 2. Any already-saved override keys so users can always inspect or reset them
        for (const key of Object.keys(prefs.cacheTtlOverrides || {})) {
          addEntry({
            key,
            driver: key,
            name: key,
            model: recentModelByInstance.get(key) || null,
            models: [],
          });
        }

        // 3. Fallback from liveThreads / recorded meta / built-in defaults if no provider list yet
        if (byKey.size === 0) {
          for (const [instId, m] of recentModelByInstance.entries()) {
            addEntry({ key: instId, driver: instId, name: instId, model: m, models: [m] });
          }
          for (const rec of Object.values(allData.meta || {})) {
            if (rec && typeof rec.driver === "string" && rec.driver.trim()) {
              const drv = rec.driver.trim();
              addEntry({
                key: drv,
                driver: drv,
                name: drv,
                model: typeof rec.model === "string" ? rec.model : null,
                models: [],
              });
            }
          }
        }
        if (byKey.size === 0) {
          addEntry({ key: "claudeAgent", driver: "claudeAgent", name: "Claude Code", model: "claude-sonnet-4-6", models: [] });
          addEntry({ key: "codex", driver: "codex", name: "Codex", model: "gpt-5.6", models: [] });
          addEntry({ key: "antigravity", driver: "antigravity", name: "Antigravity", model: "gemini-3-pro", models: [] });
        }

        return Array.from(byKey.values());
      }, [liveThreads, allData.meta, prefs.cacheTtlOverrides, storeVersion, localRev]);

      function renderCacheHarnessesPanel() {
        if (!prefs.showCacheTimer) return null;
        return h(
          "div",
          { className: "t3x-st-cache-harnesses" },
          h(
            "div",
            { className: "t3x-st-cache-harnesses-head" },
            h(
              "span",
              { className: "t3x-st-cache-harnesses-title" },
              t("各 Harness 缓存窗口配置", "Per-Harness Cache Windows"),
            ),
            h(
              "span",
              { className: "t3x-st-cache-harnesses-sub" },
              t(
                "默认采用保守时限，可按订阅/网关按需调整",
                "Conservative defaults; customize per subscription or gateway",
              ),
            ),
          ),
          configuredHarnesses.map((item) => {
            const policy = Logic.resolveCachePolicy({
              driver: item.driver,
              providerInstanceId: item.key,
              model: item.model,
              overrides: prefs.cacheTtlOverrides,
            });
            const hasOverride = Logic.hasOwn(prefs.cacheTtlOverrides, item.key);
            const curOverride = hasOverride ? Logic.safeGetOwn(prefs.cacheTtlOverrides, item.key) : null;
            const selectVal = curOverride !== null ? String(curOverride) : "auto";

            // Detect multi-vendor gateway providers (e.g. claudeAgent_magpie, Cursor, OpenCode),
            // counting distinct vendors so OpenAI sub-families (gpt-5.6 + gpt-5.4) stay OpenAI.
            const distinctVendors = new Set();
            for (const m of item.models || []) {
              const v = Logic.classifyCacheFamily(item.driver, m, item.key).vendor;
              if (v && v !== "unknown") distinctVendors.add(v);
            }
            const isGateway = distinctVendors.size > 1;
            const options = Logic.getCacheTtlOptionsForFamily(
              isGateway ? "gateway" : policy.family,
              lang,
              curOverride,
            );
            const familyBadgeText = isGateway
              ? t("多模型网关（按模型匹配）", "Multi-model gateway")
              : lang === "en"
                ? policy.labelEn
                : policy.labelZh;
            const basisBadgeText =
              policy.mode === "off"
                ? t("已关闭", "Off")
                : Logic.formatCacheBasisLabel(policy.basis, lang);

            let hintText = null;
            if (policy.claudeHint && !isGateway) {
              hintText = t(
                "Claude 订阅用户主对话限额内通常为 1 小时（默认保守按 5 分钟估算）",
                "Claude Pro/Max main threads typically get 1h within limits (5m conservative default)",
              );
            } else if (isGateway) {
              hintText = t(
                "「默认」时自动按当前对话所选模型匹配厂商窗口；指定具体时长将覆盖该网关全部模型",
                "Default matches the active thread's model family; setting a fixed window overrides all models on this gateway",
              );
            } else if (policy.family === "gemini" || policy.family === "deepseek" || policy.family === "grok") {
              hintText = t(
                "该厂商隐式缓存无固定清空时限，默认仅显示已停留时间（尽力缓存）",
                "No guaranteed fixed TTL for implicit caching; defaults to dwell-time best-effort display",
              );
            }

            return h(
              "div",
              { key: item.key, className: "t3x-st-cache-harness-row" },
              h(
                "div",
                { className: "t3x-st-cache-harness-info" },
                h(
                  "div",
                  { className: "t3x-st-cache-harness-title-line" },
                  h("span", { className: "t3x-st-cache-harness-name" }, item.name),
                  h(Badge, { variant: "outline" }, familyBadgeText),
                  h(Badge, { variant: "outline" }, basisBadgeText),
                ),
                hintText ? h("span", { className: "t3x-st-cache-harness-hint" }, hintText) : null,
              ),
              renderSelect(
                selectVal,
                options,
                t(`${item.name} 缓存窗口`, `${item.name} cache window`),
                (val) => handleCacheOverrideChange(item.key, val),
              ),
            );
          }),
        );
      }

      const groupTabs = [
        { id: "threads", label: t("对话", "Threads") },
        { id: "projects", label: t("项目", "Projects") },
        { id: "models", label: t("模型", "Models") },
      ];

      const idleCapItems = [
        { value: "15", label: t("15 分钟", "15 min") },
        { value: "30", label: t("30 分钟", "30 min") },
        { value: "60", label: t("60 分钟", "60 min") },
        { value: "120", label: t("120 分钟", "120 min") },
      ];

      const retentionItems = [
        { value: "30", label: t("30 天", "30 days") },
        { value: "90", label: t("90 天", "90 days") },
        { value: "365", label: t("365 天", "365 days") },
        { value: "0", label: t("永久保留", "Forever") },
      ];

      return h(
        "div",
        { ref: rootElRef, className: "t3x-st-root" },

        // Section 1: Unified Overview Card (period stepper, granularity, inline readout, stacked/solo chart & legend)
        h(
          Section,
          { title: t("屏幕时间概览", "Screen Time Overview") },
          renderOverviewCard(),
        ),

        // Section 2: Ranked Breakdown
        h(
          "div",
          { ref: breakdownSectionRef },
          h(
            Section,
            { title: t("时长明细", "Usage Breakdown") },
            h(
              "div",
              { className: "t3x-st-toolbar" },
              h(
                "div",
                {
                  className: "t3x-st-segmented",
                  role: "tablist",
                  "aria-label": t("分组维度", "Group by"),
                },
                groupTabs.map((tab) =>
                  h(
                    "button",
                    {
                      key: tab.id,
                      type: "button",
                      role: "tab",
                      "aria-selected": groupBy === tab.id,
                      className: `t3x-st-seg-btn${groupBy === tab.id ? " is-active" : ""}`,
                      onClick: () => setGroupBy(tab.id),
                    },
                    tab.label,
                  ),
                ),
              ),
            ),
            renderBreakdownList(),
          ),
        ),

        // Section 3: Preferences
        h(
          Section,
          { title: t("偏好设置", "Preferences") },
          h(Row, {
            title: t("记录前台停留时间", "Track foreground screen time"),
            description: t(
              "仅在窗口获得焦点且页面可见时计时，后台运行与休眠不计入。",
              "Counts only when T3 Code is focused and visible; excludes sleep and background runs.",
            ),
            control: renderSwitch(
              prefs.trackingEnabled,
              t("记录前台停留时间", "Track foreground screen time"),
              (checked) => handlePrefsPatch({ trackingEnabled: checked }),
            ),
          }),
          h(Row, {
            title: t("显示聊天角落胶囊", "Show corner pill in chat"),
            description: t(
              "默认关闭（完全无感）；开启后在对话右下角平滑显示当前对话累计停留时长（零 JS 定时器，跨天或切换对话不重置）。",
              "Off by default for zero visual clutter; smoothly shows cumulative foreground time for the current thread (zero JS timers, persists across switches and midnight).",
            ),
            control: renderSwitch(
              prefs.showCornerPill,
              t("显示聊天角落胶囊", "Show corner pill in chat"),
              (checked) => handlePrefsPatch({ showCornerPill: checked }),
            ),
          }),
          h(Row, {
            title: t("按 Harness 显示缓存停留提示", "Show per-harness cache timer"),
            description: t(
              "默认关闭；开启后在对话空闲或等待批准时提示当前工具/模型的缓存窗口与停留时间（零 JS 定时器，仅用延迟 CSS 切换，避免缓存过期后全量重读上下文）。",
              "Off by default; shows per-harness prompt cache freshness and dwell time when idle or awaiting input/approval (zero JS timers, delayed CSS flips only).",
            ),
            control: renderSwitch(
              prefs.showCacheTimer,
              t("按 Harness 显示缓存停留提示", "Show per-harness cache timer"),
              (checked) => handlePrefsPatch({ showCacheTimer: checked }),
            ),
          }),
          renderCacheHarnessesPanel(),
          h(Row, {
            title: t("无操作 1 分钟自动暂停", "Auto-pause after 1 min idle"),
            description: t(
              "连续 1 分钟没有鼠标移动、点击、手动滚动或对话框输入时暂停计时，直到下次用户动作恢复；大模型生成文本触发的自动滚动不算用户动作。",
              "Pauses after 1 minute without mouse movement, clicks, manual scrolling, or composer input, resuming on the next user action. Auto-scrolling from LLM generation does not count.",
            ),
            control: renderSwitch(
              prefs.inactivityPauseEnabled,
              t("无操作 1 分钟自动暂停", "Auto-pause after 1 min idle"),
              (checked) => handlePrefsPatch({ inactivityPauseEnabled: checked }),
            ),
          }),
          h(Row, {
            title: t("无操作静置上限", "Max idle cap"),
            description: t(
              "关闭「无操作 1 分钟自动暂停」时的单次静置上限，防止未锁屏长时间虚增。",
              "Fallback cap for unattended sessions when 1-minute auto-pause is off.",
            ),
            control: renderSelect(
              prefs.maxIdleCapMinutes,
              idleCapItems,
              t("无操作静置上限", "Max idle cap"),
              (val) => {
                const n = Number(val);
                if (Logic.VALID_IDLE_CAP_MINUTES.includes(n)) {
                  handlePrefsPatch({ maxIdleCapMinutes: n });
                }
              },
            ),
          }),
          h(Row, {
            title: t("历史数据保留期", "Data retention"),
            description: t(
              "仅在启动或跨天提交时自动清理过期按天分片。",
              "Automatically prunes expired daily buckets on startup or new-day rollover.",
            ),
            control: renderSelect(
              prefs.retentionDays,
              retentionItems,
              t("历史数据保留期", "Data retention"),
              handleRetentionChange,
            ),
          }),
        ),

        // Section 4: Export, Clear & Low-Power Diagnostics
        h(
          Section,
          { title: t("数据管理与低功耗诊断", "Data & Low-Power Diagnostics") },
          h(Row, {
            title: t("导出统计数据", "Export screen time data"),
            description: t(
              "支持完整 JSON 备份或带公式注入防护的 UTF-8 CSV 表格。",
              "Download full JSON backup or spreadsheet-safe UTF-8 CSV.",
            ),
            control: h(
              "div",
              { className: "t3x-st-btn-group" },
              h(
                Button,
                { size: "sm", variant: "outline", onClick: handleExportJson },
                t("导出 JSON", "Export JSON"),
              ),
              h(
                Button,
                { size: "sm", variant: "outline", onClick: handleExportCsv },
                t("导出 CSV", "Export CSV"),
              ),
            ),
          }),
          fallbackExport
            ? h(
                "div",
                { className: "t3x-st-fallback-export" },
                h(
                  "div",
                  { className: "t3x-st-fallback-export-head" },
                  h("span", null, fallbackExport.filename),
                  h(
                    Button,
                    {
                      size: "xs",
                      variant: "ghost",
                      onClick: () => setFallbackExport(null),
                    },
                    t("关闭", "Close"),
                  ),
                ),
                h("textarea", {
                  className: "t3x-st-export-textarea",
                  readOnly: true,
                  rows: 6,
                  value: fallbackExport.content,
                  "aria-label": fallbackExport.filename,
                }),
              )
            : null,
          h(Row, {
            title: t("清空历史数据", "Clear history"),
            description: t(
              "删除所有已记录的按天分片与会话标题缓存（保留偏好设置）。",
              "Permanently delete all recorded daily buckets and metadata (keeps preferences).",
            ),
            control: h(
              Button,
              {
                size: "sm",
                variant: "destructive",
                disabled:
                  !clearRetryNeeded &&
                  trackedDaysCount === 0 &&
                  Object.keys(allData.meta).length === 0 &&
                  !Storage.hasPendingDeletes(host.storage),
                onClick: handleClearHistory,
              },
              clearRetryNeeded ? t("重试清空", "Retry Clear") : t("清空记录", "Clear History"),
            ),
          }),
          h(
            "div",
            { className: "t3x-st-diagnostics" },
            h(
              "div",
              { className: "t3x-st-diag-item" },
              h("span", { className: "t3x-st-diag-label" }, t("JS 定时器", "JS timers")),
              h("span", { className: "t3x-st-diag-val" }, "0"),
            ),
            h(
              "div",
              { className: "t3x-st-diag-item" },
              h("span", { className: "t3x-st-diag-label" }, t("连续动画", "Continuous anims")),
              h("span", { className: "t3x-st-diag-val" }, "0"),
            ),
            h(
              "div",
              { className: "t3x-st-diag-item" },
              h("span", { className: "t3x-st-diag-label" }, t("累计写入提交", "Total commits")),
              h("span", { className: "t3x-st-diag-val" }, String(allTimeCommits)),
            ),
            h(
              "div",
              { className: "t3x-st-diag-item" },
              h("span", { className: "t3x-st-diag-label" }, t("已记录天数", "Tracked days")),
              h("span", { className: "t3x-st-diag-val" }, String(trackedDaysCount)),
            ),
          ),
        ),
      );
    };
  }

  return {
    createCornerPill,
    createSettingsComponent,
  };
})(
  typeof ScreenTimeLogic !== "undefined" ? ScreenTimeLogic : require("./logic.js"),
  typeof ScreenTimeStorage !== "undefined" ? ScreenTimeStorage : require("./storage.js"),
);

if (typeof module === "object" && module.exports) module.exports = ScreenTimeUI;
