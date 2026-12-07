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

  /**
   * Optional silent corner pill rendered inside chat.overlay when showCornerPill === true.
   * Purely render-computed: sums saved today ms + current open span elapsed at render time.
   */
  function createCornerPill(host, controller) {
    const { React, h } = host;
    const useLangAndTranslator = createUseLangAndTranslator(host);

    return function CornerPill({ identity }) {
      React.useSyncExternalStore(controller.subscribe, controller.getVersion);
      const { lang, t } = useLangAndTranslator();
      const prefs = controller.getPrefs();

      if (!prefs.showCornerPill || !identity || !identity.key) {
        return null;
      }

      const nowWall = Date.now();
      const todayKey = Logic.localDayKey(nowWall);
      const todayBucket = Storage.getDayBucket(host.storage, todayKey);
      const savedEntry = todayBucket?.threads ? Logic.safeGetOwn(todayBucket.threads, identity.key) : null;
      const savedMs = savedEntry?.ms || 0;
      const liveMs =
        typeof controller.getLiveTodayElapsedMs === "function"
          ? controller.getLiveTodayElapsedMs(nowWall, undefined, identity.key)
          : controller.getLiveElapsedMs(undefined, identity.key);
      const totalTodayMs = savedMs + liveMs;

      const label = Logic.formatDuration(totalTodayMs, lang);
      const tooltip = t(
        `当前对话今日前台停留：${label}（点击打开屏幕时间设置）`,
        `Today in this thread: ${label} (click to open Screen Time settings)`,
      );

      return h(
        "button",
        {
          type: "button",
          className: `t3x-st-pill${prefs.trackingEnabled ? " is-active" : " is-paused"}`,
          title: tooltip,
          "aria-label": tooltip,
          onClick: () => {
            try {
              if (typeof host.openSettings === "function") {
                host.openSettings();
              }
            } catch {
              // Ignore navigation errors
            }
          },
        },
        h("span", { className: "t3x-st-pill-dot", "aria-hidden": "true" }),
        h("span", { className: "t3x-st-pill-text" }, label),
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

    return function ScreenTimeSettings({ ui }) {
      const { lang, t } = useLangAndTranslator();
      const storeVersion = React.useSyncExternalStore(controller.subscribe, controller.getVersion);

      const liveThreads = useThreadsHook({ allEnvironments: true });
      const liveProjects = useProjectsHook({ allEnvironments: true });

      const [range, setRange] = React.useState("7d");
      const [groupBy, setGroupBy] = React.useState("threads");
      const [fallbackExport, setFallbackExport] = React.useState(null);
      const [localRev, setLocalRev] = React.useState(0);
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
        const todayKey = Logic.localDayKey(Date.now());
        const agg = Logic.aggregateBuckets(
          allData.buckets,
          allData.meta,
          liveThreads,
          liveProjects,
          {
            range,
            todayKey,
            indexedDays: allData.index.days,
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
          todayKey,
          agg,
          trackedDaysCount: allData.index.days.length,
          allTimeCommits,
        };
      }, [storeVersion, localRev, range, liveThreads, liveProjects]);

      const { prefs, allData, todayKey, agg, trackedDaysCount, allTimeCommits } = snapshot;

      const Section = ui?.Section || (({ title, children }) =>
        h("section", { className: "t3x-st-fallback-section" }, h("h3", null, title), children));
      const Row = ui?.Row || (({ title, description, control }) =>
        h(
          "div",
          { className: "t3x-st-fallback-row" },
          h("div", null, h("div", null, title), description ? h("small", null, description) : null),
          control,
        ));
      const Badge = ui?.Badge || (({ children }) => h("span", { className: "t3x-st-badge" }, children));
      const Button = ui?.Button || (({ onClick, disabled, children }) =>
        h("button", { type: "button", onClick, disabled }, children));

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
            try {
              confirmed = await host.confirm(
                t(
                  `确认缩短数据保留期？\n将立即永久删除超出 ${nextRetention} 天保留窗口的 ${expiredCount} 天历史记录。`,
                  `Shorten retention and delete older history?\nThis will permanently delete ${expiredCount} tracked day(s) outside the ${nextRetention}-day window.`,
                ),
                { variant: "destructive" },
              );
            } finally {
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
          const ok = await host.confirm(
            t(
              "确认清空全部屏幕时间记录？\n所有按天统计数据与会话元数据将被永久删除，当前偏好设置会保留。",
              "Clear all screen time history?\nAll daily statistics and thread metadata will be permanently deleted. Your preferences will be preserved.",
            ),
            { variant: "destructive" },
          );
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

      function renderChart() {
        if (range === "today") {
          const maxMs = Math.max(1, ...agg.hourlySeries);
          return h(
            "div",
            { className: "t3x-st-chart-wrap" },
            h(
              "div",
              {
                className: "t3x-st-bars",
                role: "img",
                "aria-label": t("今日 24 小时前台时长分布", "Today 24-hour distribution"),
              },
              agg.hourlySeries.map((ms, hour) => {
                const pct = ms > 0 ? Math.max(6, Math.round((ms / maxMs) * 100)) : 0;
                const hrLabel = `${String(hour).padStart(2, "0")}:00`;
                const showTick = hour === 0 || hour === 6 || hour === 12 || hour === 18 || hour === 23;
                return h(
                  "div",
                  {
                    key: `h-${hour}`,
                    className: "t3x-st-bar-col",
                    title: `${hrLabel} — ${Logic.formatDuration(ms, lang)}`,
                  },
                  h(
                    "div",
                    { className: "t3x-st-bar-track" },
                    h("div", {
                      className: `t3x-st-bar-fill${ms > 0 ? " has-value" : ""}`,
                      style: { height: `${pct}%` },
                    }),
                  ),
                  h("span", { className: "t3x-st-bar-tick" }, showTick ? String(hour).padStart(2, "0") : ""),
                );
              }),
            ),
          );
        }

        const fullSeries = agg.dailySeries;
        const visibleSeries = fullSeries.length > 60 ? fullSeries.slice(-60) : fullSeries;
        const maxMs = Math.max(1, ...visibleSeries.map((d) => d.ms));
        const tickStep = Math.max(1, Math.ceil(visibleSeries.length / 6));

        return h(
          "div",
          { className: "t3x-st-chart-wrap" },
          h(
            "div",
            {
              className: "t3x-st-bars",
              role: "img",
              "aria-label": t("按天前台时长分布", "Daily screen time distribution"),
            },
            visibleSeries.map((item, idx) => {
              const pct = item.ms > 0 ? Math.max(6, Math.round((item.ms / maxMs) * 100)) : 0;
              const showTick = idx === 0 || idx === visibleSeries.length - 1 || idx % tickStep === 0;
              return h(
                "div",
                {
                  key: item.day,
                  className: "t3x-st-bar-col",
                  title: `${item.day} — ${Logic.formatDuration(item.ms, lang)}`,
                },
                h(
                  "div",
                  { className: "t3x-st-bar-track" },
                  h("div", {
                    className: `t3x-st-bar-fill${item.ms > 0 ? " has-value" : ""}`,
                    style: { height: `${pct}%` },
                  }),
                ),
                h(
                  "span",
                  { className: "t3x-st-bar-tick" },
                  showTick ? shortDayLabel(item.day) : "",
                ),
              );
            }),
          ),
        );
      }

      function renderBreakdownList() {
        if (agg.totalMs <= 0) {
          return h(
            "div",
            { className: "t3x-st-empty" },
            t(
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
          return h(
            "div",
            { className: "t3x-st-list" },
            agg.byProject.map((item) => {
              const barPct = Math.max(3, Math.round((item.ms / maxProjMs) * 100));
              const projName = item.title || t("未归属项目", "Unassigned project");
              const subMeta = t(
                `${item.threadCount} 个对话 · ${item.visits} 次访问`,
                `${item.threadCount} thread${item.threadCount === 1 ? "" : "s"} · ${item.visits} visit${item.visits === 1 ? "" : "s"}`,
              );

              return h(
                "div",
                { key: item.key, className: "t3x-st-item" },
                h(
                  "div",
                  { className: "t3x-st-item-head" },
                  h(
                    "div",
                    { className: "t3x-st-item-main" },
                    h("span", { className: "t3x-st-item-title" }, projName),
                    h(
                      "div",
                      { className: "t3x-st-item-badges" },
                      item.environmentId
                        ? h(Badge, { variant: "outline" }, item.environmentId)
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
                    className: "t3x-st-progress-fill",
                    style: { width: `${barPct}%` },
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

      const rangeTabs = [
        { id: "today", label: t("今天", "Today") },
        { id: "7d", label: t("7天", "7d") },
        { id: "30d", label: t("30天", "30d") },
        { id: "all", label: t("全部", "All") },
      ];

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
        { className: "t3x-st-root" },

        // Section 1: Overview, Range Switcher, KPIs, Bar Chart
        h(
          Section,
          { title: t("屏幕时间概览", "Screen Time Overview") },
          h(
            "div",
            { className: "t3x-st-toolbar" },
            h(
              "div",
              {
                className: "t3x-st-segmented",
                role: "tablist",
                "aria-label": t("时间范围", "Time range"),
              },
              rangeTabs.map((tab) =>
                h(
                  "button",
                  {
                    key: tab.id,
                    type: "button",
                    role: "tab",
                    "aria-selected": range === tab.id,
                    className: `t3x-st-seg-btn${range === tab.id ? " is-active" : ""}`,
                    onClick: () => setRange(tab.id),
                  },
                  tab.label,
                ),
              ),
            ),
            !prefs.trackingEnabled
              ? h(
                  Badge,
                  { variant: "outline" },
                  t("统计已暂停", "Tracking paused"),
                )
              : null,
          ),

          h(
            "div",
            { className: "t3x-st-kpis" },
            h(
              "div",
              { className: "t3x-st-kpi-card" },
              h("span", { className: "t3x-st-kpi-label" }, t("前台总时长", "Total Time")),
              h(
                "span",
                { className: "t3x-st-kpi-value" },
                Logic.formatDuration(agg.totalMs, lang),
              ),
              h(
                "span",
                { className: "t3x-st-kpi-sub" },
                t(`${agg.activeDays} 个活跃日`, `${agg.activeDays} active day${agg.activeDays === 1 ? "" : "s"}`),
              ),
            ),
            h(
              "div",
              { className: "t3x-st-kpi-card" },
              h("span", { className: "t3x-st-kpi-label" }, t("活跃对话", "Active Threads")),
              h("span", { className: "t3x-st-kpi-value" }, String(agg.threadCount)),
              h(
                "span",
                { className: "t3x-st-kpi-sub" },
                t(`${agg.byProject.length} 个项目`, `${agg.byProject.length} project${agg.byProject.length === 1 ? "" : "s"}`),
              ),
            ),
            h(
              "div",
              { className: "t3x-st-kpi-card" },
              h("span", { className: "t3x-st-kpi-label" }, t("日均时长", "Daily Average")),
              h(
                "span",
                { className: "t3x-st-kpi-value" },
                Logic.formatDuration(agg.avgDailyMs, lang),
              ),
              h(
                "span",
                { className: "t3x-st-kpi-sub" },
                agg.calendarDaysInRange > 0
                  ? t(`按 ${agg.calendarDaysInRange} 天计`, `Across ${agg.calendarDaysInRange}d`)
                  : "—",
              ),
            ),
          ),

          renderChart(),
        ),

        // Section 2: Ranked Breakdown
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
              "默认关闭（完全无感）；开启后在对话右下角静态显示今日累计时长。",
              "Off by default for zero visual clutter; displays static today elapsed time when enabled.",
            ),
            control: renderSwitch(
              prefs.showCornerPill,
              t("显示聊天角落胶囊", "Show corner pill in chat"),
              (checked) => handlePrefsPatch({ showCornerPill: checked }),
            ),
          }),
          h(Row, {
            title: t("无操作静置上限", "Max idle cap"),
            description: t(
              "长时间未产生键盘、点击或滚动操作时自动截断单次停留区间，防止未锁屏虚增。",
              "Caps unattended open sessions without input events to prevent unlocked-screen inflation.",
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
              h("span", { className: "t3x-st-diag-label" }, t("活动定时器", "Active timers")),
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
