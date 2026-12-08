// Partitioned storage adapter over host.storage (IndexedDB) for Agent Screen Time.
// Guarantees <= 1 write per normal commit, immutable reads, shape repair, and zero-throw safety.

const ScreenTimeStorage = ((Logic) => {
  const KEY_PREFS = "prefs";
  const KEY_INDEX = "index";
  const KEY_META = "meta";
  const KEY_PENDING_DELETES = "pendingDeletes";
  const DAY_PREFIX = "day:";
  const MAX_META_ENTRIES = 500;
  const MIN_SCAN_DAYS = 400;

  const DEFAULT_PREFS = Object.freeze({
    trackingEnabled: true,
    showCornerPill: false,
    inactivityPauseEnabled: Logic.DEFAULT_INACTIVITY_PAUSE_ENABLED,
    showCacheTimer: Logic.DEFAULT_SHOW_CACHE_TIMER,
    cacheTtlOverrides: Object.freeze({}),
    retentionDays: Logic.DEFAULT_RETENTION_DAYS,
    maxIdleCapMinutes: Logic.DEFAULT_IDLE_CAP_MINUTES,
  });

  const activeClearTrackers = new Set();
  const clearRetryState = new WeakMap();
  const disposedStorages = new WeakSet();
  // Per-storage key journal: the only record of write/delete ordering for `day:*`, `meta`, `index`,
  // and `pendingDeletes`.
  const storageJournals = new WeakMap();
  // Shared host-cache hint: tracks `day:*`, `meta`, `index`, and `pendingDeletes` keys whose
  // delete is still in flight or rejected on this renderer's cache, so a re-enabled activation
  // never mistakes an optimistic cache miss for a dangling index entry or hides Clear History
  // while durable data remains on disk. A companion non-enumerable renderer-scoped state map
  // (`RENDERER_DELETE_STATE_SYM`) tracks monotonic write/durable-delete sequences and in-flight
  // deletes across bundle re-executions so superseded duplicate deletes settle cleanly across
  // disable -> re-enable cycles. In headless Node tests (no `window`), both fall back to WeakMaps
  // keyed by `storage.get` to isolate independent test stores.
  const RENDERER_DELETE_HINTS_SYM = Symbol.for("t3x.agent-screen-time.cacheDeleteHints.v1");
  const RENDERER_DELETE_STATE_SYM = Symbol.for("t3x.agent-screen-time.cacheDeleteState.v1");
  const getterDeleteHints = new WeakMap();
  const getterDeleteStates = new WeakMap();

  // One zero-timer change callback per storage: invoked whenever an asynchronous settlement
  // (startup locator gate, prune confirmation, pending-delete retry) changes what `getIndex` /
  // `hasPendingDeletes` report, so a mounted Settings panel re-reads instead of going stale.
  const changeListeners = new WeakMap();

  function getSharedChangeListeners(storage, create) {
    const state = getSharedDeleteState(storage, create);
    if (!state) return null;
    let map = state.changeListeners;
    if (
      !map ||
      typeof map.get !== "function" ||
      typeof map.set !== "function" ||
      typeof map.delete !== "function" ||
      typeof map.entries !== "function"
    ) {
      if (!create) return null;
      map = new Map();
      state.changeListeners = map;
    }
    return map;
  }

  function getSharedPendingRetentionConfirms(storage, create) {
    const state = getSharedDeleteState(storage, create);
    if (!state) return null;
    let map = state.pendingRetentionConfirms;
    if (
      !map ||
      typeof map.get !== "function" ||
      typeof map.set !== "function" ||
      typeof map.delete !== "function" ||
      typeof map.values !== "function"
    ) {
      if (!create) return null;
      map = new Map();
      state.pendingRetentionConfirms = map;
    }
    return map;
  }

  function beginRetentionConfirm(storage, retentionDays) {
    if (
      !storage ||
      (typeof storage !== "object" && typeof storage !== "function") ||
      !Number.isFinite(retentionDays) ||
      retentionDays < 0
    ) {
      return () => {};
    }
    const map = getSharedPendingRetentionConfirms(storage, true);
    if (!map) return () => {};
    const token = Symbol("retentionConfirm");
    map.set(token, { storage, retentionDays: Math.trunc(retentionDays) });
    return () => {
      map.delete(token);
    };
  }

  function widerRetention(a, b) {
    if (a === 0 || b === 0) return 0;
    return Math.max(a, b);
  }

  // Safe retention window for destructive pruning: never prune more aggressively than the last
  // durably confirmed retention while a `prefs` write is in flight or rejected, nor more
  // aggressively than any currently open retention confirmation dialog. Widening (e.g. 30 ->
  // Forever) still takes effect immediately so user-retained data is never deleted prematurely.
  function effectivePruneRetentionDays(storage, fallbackRetention) {
    const current = getPrefs(storage).retentionDays;
    const hasStoredPrefs = safeStorageGet(storage, KEY_PREFS, null) !== null;
    let eff =
      typeof fallbackRetention === "number" &&
      Number.isFinite(fallbackRetention) &&
      fallbackRetention >= 0
        ? Math.trunc(fallbackRetention)
        : current;
    const state = getSharedDeleteState(storage, false);
    if (
      state &&
      state.lastConfirmedPrefs &&
      (state.prefsPendingCount > 0 || state.prefsWriteFailed)
    ) {
      eff = widerRetention(
        hasStoredPrefs ? current : eff,
        state.lastConfirmedPrefs.retentionDays,
      );
    }
    const confirms = getSharedPendingRetentionConfirms(storage, false);
    if (confirms) {
      for (const entry of confirms.values()) {
        if (entry && !disposedStorages.has(entry.storage)) {
          eff = widerRetention(eff, entry.retentionDays);
        }
      }
    }
    return eff;
  }

  function markDisposed(storage) {
    if (storage && (typeof storage === "object" || typeof storage === "function")) {
      disposedStorages.add(storage);
      changeListeners.delete(storage);
      const shared = getSharedChangeListeners(storage, false);
      if (shared) shared.delete(storage);
      const confirms = getSharedPendingRetentionConfirms(storage, false);
      if (confirms) {
        for (const [token, entry] of Array.from(confirms.entries())) {
          if (entry && entry.storage === storage) confirms.delete(token);
        }
      }
    }
  }

  function setChangeListener(storage, listener) {
    if (
      !storage ||
      (typeof storage !== "object" && typeof storage !== "function") ||
      typeof listener !== "function" ||
      disposedStorages.has(storage)
    ) {
      return () => {};
    }
    changeListeners.set(storage, listener);
    const shared = getSharedChangeListeners(storage, true);
    if (shared) shared.set(storage, listener);
    return () => {
      if (changeListeners.get(storage) === listener) changeListeners.delete(storage);
      const curShared = getSharedChangeListeners(storage, false);
      if (curShared && curShared.get(storage) === listener) curShared.delete(storage);
    };
  }

  function emitChange(storage) {
    if (!storage || (typeof storage !== "object" && typeof storage !== "function")) return;
    const toNotify = new Set();
    if (!disposedStorages.has(storage)) {
      const own = changeListeners.get(storage);
      if (typeof own === "function") toNotify.add(own);
    }
    const shared = getSharedChangeListeners(storage, false);
    if (shared) {
      for (const [targetStorage, listener] of shared.entries()) {
        if (!disposedStorages.has(targetStorage) && typeof listener === "function") {
          toNotify.add(listener);
        }
      }
    }
    for (const listener of toNotify) {
      try {
        listener();
      } catch {
        // Isolate listener errors
      }
    }
  }

  function createSharedDeleteState() {
    return { opSeq: 0, keys: new Map() };
  }

  function isSharedDeleteState(obj) {
    return Boolean(
      obj &&
        typeof obj === "object" &&
        typeof obj.opSeq === "number" &&
        obj.keys &&
        typeof obj.keys.get === "function" &&
        typeof obj.keys.set === "function",
    );
  }

  function getSharedDeleteState(storage, create) {
    if (typeof window === "object" && window !== null) {
      try {
        let winState = window[RENDERER_DELETE_STATE_SYM];
        if (!isSharedDeleteState(winState) && create) {
          winState = createSharedDeleteState();
          Object.defineProperty(window, RENDERER_DELETE_STATE_SYM, {
            value: winState,
            configurable: true,
            enumerable: false,
            writable: true,
          });
        }
        if (isSharedDeleteState(winState)) return winState;
      } catch {
        // Fall back to getter-scoped state if window is read-only or non-extensible
      }
    }
    if (storage && typeof storage.get === "function") {
      let getState = getterDeleteStates.get(storage.get);
      if (!getState && create) {
        getState = createSharedDeleteState();
        getterDeleteStates.set(storage.get, getState);
      }
      if (getState) return getState;
    }
    return null;
  }

  function getSharedDeleteEntry(storage, hintKey, create) {
    if (!hintKey) return null;
    const state = getSharedDeleteState(storage, create);
    if (!state) return null;
    let entry = state.keys.get(hintKey);
    if (!entry && create) {
      entry = {
        state,
        lastWriteSeq: 0,
        lastDurableDeleteSeq: 0,
        pendingDeletes: new Set(),
      };
      state.keys.set(hintKey, entry);
    }
    return entry || null;
  }

  // Renderer-scoped record of days whose locator (`index` / `pendingDeletes` entry) was put into
  // the optimistic cache but has not been confirmed durable. A day is listed from the moment a
  // locator put for it is issued (a commitSpan / startup `index` put adding it, or the gate's
  // write-ahead puts) until any put listing it fulfils (or its bucket is durably deleted); `puts`
  // holds the put promises still unsettled, in this or an earlier activation, and `gated` marks a
  // day the locator gate listed. While a day is listed, its optimistic `index` / `pendingDeletes`
  // entries are NOT durable references, in this or any later activation.
  function isLocatorEntry(entry) {
    return Boolean(
      entry &&
        typeof entry === "object" &&
        entry.puts &&
        typeof entry.puts.add === "function" &&
        typeof entry.puts.delete === "function",
    );
  }

  function getSharedLocatorMap(storage, create) {
    const state = getSharedDeleteState(storage, create);
    if (!state) return null;
    let map = state.unconfirmedLocators;
    if (
      !map ||
      typeof map.get !== "function" ||
      typeof map.set !== "function" ||
      typeof map.delete !== "function"
    ) {
      if (!create) return null;
      map = new Map();
      state.unconfirmedLocators = map;
    }
    return map;
  }

  function getLocatorEntry(storage, dayKey) {
    const map = getSharedLocatorMap(storage, false);
    const entry = map ? map.get(dayKey) : null;
    return isLocatorEntry(entry) ? entry : null;
  }

  function trackLocatorPut(storage, days, putPromise, gated) {
    if (days.length === 0) return;
    const map = getSharedLocatorMap(storage, true);
    if (!map) return;
    const put = Promise.resolve(putPromise);
    const entries = days.map((d) => {
      let entry = map.get(d);
      if (!isLocatorEntry(entry)) {
        entry = { puts: new Set(), gated: false };
        map.set(d, entry);
      }
      entry.puts.add(put);
      if (gated) entry.gated = true;
      return entry;
    });
    put.then(
      () => {
        days.forEach((d, i) => {
          entries[i].puts.delete(put);
          if (map.get(d) === entries[i]) map.delete(d);
        });
      },
      () => {
        for (const entry of entries) entry.puts.delete(put);
      },
    );
  }

  // Any fulfilled `index` put that lists an unconfirmed day confirms it, whoever issued the put.
  function trackIndexPut(storage, listedDays, indexPut) {
    const map = getSharedLocatorMap(storage, false);
    if (!map || map.size === 0) return;
    trackLocatorPut(
      storage,
      listedDays.filter((d) => isLocatorEntry(map.get(d))),
      indexPut,
      false,
    );
  }

  // Wait until no locator put for `days` is in flight any more (in this or an earlier activation).
  // Never rejects.
  function settleLocatorPuts(storage, days) {
    const waits = [];
    for (const d of days) {
      const entry = getLocatorEntry(storage, d);
      if (entry) {
        for (const put of entry.puts) waits.push(put);
      }
    }
    if (waits.length === 0) return Promise.resolve();
    return Promise.allSettled(waits).then(() => settleLocatorPuts(storage, days));
  }

  function hasUnconfirmedLocator(storage, dayKey) {
    return getLocatorEntry(storage, dayKey) !== null;
  }

  // Whether the day's cached locator must be treated as missing within this activation: it is
  // unconfirmed and either no plain `index` put listing it is still in flight (every one aborted)
  // or the locator gate listed it. A plain `index` put merely in flight is not a failure, so a
  // commitSpan writing the day issues no second put and a retention prune of it is not gated; if
  // that put then aborts, the day stays unconfirmed and the next commit or prune repairs it.
  function hasFailedOrGatedLocator(storage, dayKey) {
    const entry = getLocatorEntry(storage, dayKey);
    return Boolean(entry && (entry.gated || entry.puts.size === 0));
  }

  function forgetUnconfirmedLocator(storage, dayKey) {
    const map = getSharedLocatorMap(storage, false);
    if (map) map.delete(dayKey);
  }

  function sharedHintKey(storageKey) {
    if (typeof storageKey !== "string" || !storageKey) return null;
    if (storageKey.startsWith(DAY_PREFIX)) {
      const dayKey = storageKey.slice(DAY_PREFIX.length);
      return Logic.isValidDayKey(dayKey) ? dayKey : null;
    }
    if (
      storageKey === KEY_META ||
      storageKey === KEY_INDEX ||
      storageKey === KEY_PENDING_DELETES
    ) {
      return storageKey;
    }
    return null;
  }

  function hasActiveClearForStorage(storage) {
    for (const tracker of activeClearTrackers) {
      if (tracker.storage === storage) return true;
    }
    return false;
  }

  function getSharedHintMaps(storage, create) {
    const maps = [];
    if (typeof window === "object" && window !== null) {
      try {
        let winMap = window[RENDERER_DELETE_HINTS_SYM];
        if (!winMap && create) {
          winMap = new Map();
          Object.defineProperty(window, RENDERER_DELETE_HINTS_SYM, {
            value: winMap,
            configurable: true,
            enumerable: false,
            writable: true,
          });
        }
        if (
          winMap &&
          typeof winMap.get === "function" &&
          typeof winMap.set === "function" &&
          typeof winMap.delete === "function" &&
          typeof winMap.entries === "function" &&
          typeof winMap.values === "function"
        ) {
          maps.push(winMap);
        }
      } catch {
        // Ignore read-only or non-extensible window globals
      }
    }
    if (storage && typeof storage.get === "function") {
      let getMap = getterDeleteHints.get(storage.get);
      if (!getMap && create) {
        getMap = new Map();
        getterDeleteHints.set(storage.get, getMap);
      }
      if (getMap) maps.push(getMap);
    }
    return maps;
  }

  function noteSharedDeleteStart(storage, hintKey) {
    for (const map of getSharedHintMaps(storage, true)) {
      const prev = map.get(hintKey) || { pendingCount: 0, hadFailure: false };
      prev.pendingCount += 1;
      map.set(hintKey, prev);
    }
  }

  function noteSharedDeleteEnd(storage, hintKey, succeeded) {
    for (const map of getSharedHintMaps(storage, false)) {
      const prev = map.get(hintKey);
      if (!prev) continue;
      prev.pendingCount = Math.max(0, prev.pendingCount - 1);
      if (succeeded) {
        prev.hadFailure = false;
        if (prev.pendingCount === 0) map.delete(hintKey);
      } else {
        prev.hadFailure = true;
      }
    }
  }

  function noteSharedKeyWritten(storage, hintKey) {
    for (const map of getSharedHintMaps(storage, false)) {
      const prev = map.get(hintKey);
      if (!prev) continue;
      prev.hadFailure = false;
      if (prev.pendingCount === 0) map.delete(hintKey);
    }
  }

  function hasSharedCacheDeleteHint(storage, hintKey) {
    for (const map of getSharedHintMaps(storage, false)) {
      const hint = map.get(hintKey);
      if (hint && (hint.pendingCount > 0 || hint.hadFailure)) return true;
    }
    return false;
  }

  function hasAnySharedCacheDeleteHint(storage) {
    for (const map of getSharedHintMaps(storage, false)) {
      for (const hint of map.values()) {
        if (hint && (hint.pendingCount > 0 || hint.hadFailure)) return true;
      }
    }
    return false;
  }

  function getClearRetryRecord(storage) {
    if (!storage || typeof storage !== "object") return null;
    let rec = clearRetryState.get(storage);
    if (!rec) {
      rec = { nextSeq: 0, retryRequiredSinceSeq: 0 };
      clearRetryState.set(storage, rec);
    }
    return rec;
  }

  function updateClearRetryState(retryRec, clearSeq, ok) {
    if (!retryRec) return;
    if (!ok) {
      retryRec.retryRequiredSinceSeq = Math.max(retryRec.retryRequiredSinceSeq, clearSeq);
    } else if (
      clearSeq >= retryRec.retryRequiredSinceSeq &&
      clearSeq === retryRec.nextSeq
    ) {
      retryRec.retryRequiredSinceSeq = 0;
    }
  }

  function hasPendingClearRetry(storage) {
    if (!storage || typeof storage !== "object") return false;
    const rec = clearRetryState.get(storage);
    return Boolean(rec && rec.retryRequiredSinceSeq > 0);
  }

  function getJournal(storage) {
    if (!storage || (typeof storage !== "object" && typeof storage !== "function")) return null;
    let journal = storageJournals.get(storage);
    if (!journal) {
      // `inFlightPruneDays` maps a day to the journal record of its unsettled retention delete.
      journal = { opSeq: 0, clearIndexSeq: 0, keys: new Map(), inFlightPruneDays: new Map() };
      storageJournals.set(storage, journal);
    }
    return journal;
  }

  function getJournalEntry(storage, storageKey) {
    const journal = getJournal(storage);
    if (!journal) return null;
    let entry = journal.keys.get(storageKey);
    if (!entry) {
      entry = {
        journal,
        lastWriteSeq: 0,
        lastDurableDeleteSeq: 0,
        // Highest `writeSeqBeforeDelete` among this key's rejected deletes (-1: none rejected).
        maxFailedWriteSeq: -1,
        maxFailedSharedWriteSeq: -1,
        pendingDeletes: new Set(),
      };
      journal.keys.set(storageKey, entry);
    }
    return entry;
  }

  // Journal a non-undefined write that was just issued to `storageKey`.
  function journalWrite(storage, storageKey) {
    const entry = getJournalEntry(storage, storageKey);
    if (entry) {
      entry.lastWriteSeq = ++entry.journal.opSeq;
    }
    const hintKey = sharedHintKey(storageKey);
    if (hintKey) {
      const sharedEntry = getSharedDeleteEntry(storage, hintKey, true);
      if (sharedEntry) {
        sharedEntry.lastWriteSeq = ++sharedEntry.state.opSeq;
      }
      noteSharedKeyWritten(storage, hintKey);
    }
  }

  // Every delete empties the optimistic cache the moment it is issued, so a non-null cached value
  // while some delete (durable, or still in flight) is newer than the key's last journaled write
  // proves an external caller wrote directly to `storage` (bypassing `journalWrite`) after that
  // delete. Record that write before snapshotting `writeSeqBeforeDelete`, so a failed delete of
  // the new value is never falsely superseded by the older delete (settled or not).
  function syncUnjournaledCacheWrite(storage, storageKey) {
    if (safeStorageGet(storage, storageKey, null) === null) return;
    const entry = getJournalEntry(storage, storageKey);
    if (entry) {
      let newestDeleteSeq = entry.lastDurableDeleteSeq;
      for (const record of entry.pendingDeletes) {
        if (record.seq > newestDeleteSeq) newestDeleteSeq = record.seq;
      }
      if (newestDeleteSeq > entry.lastWriteSeq) {
        entry.lastWriteSeq = ++entry.journal.opSeq;
      }
    }
    const hintKey = sharedHintKey(storageKey);
    const sharedEntry = hintKey ? getSharedDeleteEntry(storage, hintKey, false) : null;
    if (sharedEntry) {
      let newestSharedDeleteSeq = sharedEntry.lastDurableDeleteSeq;
      for (const record of sharedEntry.pendingDeletes) {
        if (record.sharedSeq > newestSharedDeleteSeq) newestSharedDeleteSeq = record.sharedSeq;
      }
      if (newestSharedDeleteSeq > sharedEntry.lastWriteSeq) {
        sharedEntry.lastWriteSeq = ++sharedEntry.state.opSeq;
      }
    }
  }

  function issueJournaledDelete(storage, storageKey, isClear, rawMode) {
    syncUnjournaledCacheWrite(storage, storageKey);
    const deletePromise = rawMode
      ? rawStorageSetPromise(storage, storageKey, undefined)
      : safeStorageSet(storage, storageKey, undefined);
    return journalDelete(storage, storageKey, deletePromise, isClear);
  }

  // Journal a delete that was just issued to `storageKey`. The returned record's `settled` promise
  // waits only on the underlying storage operation (never on a clear), resolves to whether the
  // delete became durable, and never rejects. `isClear` marks a Clear History delete; retention
  // and startup deletes pass false. The record snapshots `writeSeqBeforeDelete` (and the shared
  // renderer `sharedWriteSeqBeforeDelete`), the key's newest write at the moment the delete was
  // issued, i.e. the data this delete was meant to remove; an unsuperseded rejection raises the
  // key's `maxFailedWriteSeq` / `maxFailedSharedWriteSeq` to those snapshots.
  function journalDelete(storage, storageKey, deletePromise, isClear) {
    const entry = getJournalEntry(storage, storageKey);
    const hintKey = sharedHintKey(storageKey);
    const sharedEntry = hintKey ? getSharedDeleteEntry(storage, hintKey, true) : null;
    if (hintKey) {
      noteSharedDeleteStart(storage, hintKey);
    }
    const record = {
      seq: entry ? ++entry.journal.opSeq : 0,
      writeSeqBeforeDelete: entry ? entry.lastWriteSeq : 0,
      sharedSeq: sharedEntry ? ++sharedEntry.state.opSeq : 0,
      sharedWriteSeqBeforeDelete: sharedEntry ? sharedEntry.lastWriteSeq : 0,
      isClear: Boolean(isClear),
      settled: null,
    };
    if (entry) {
      entry.pendingDeletes.add(record);
    }
    if (sharedEntry) {
      sharedEntry.pendingDeletes.add(record);
    }
    record.settled = Promise.resolve(deletePromise).then(
      () => {
        if (entry) {
          if (record.seq > entry.lastDurableDeleteSeq) {
            entry.lastDurableDeleteSeq = record.seq;
          }
          entry.pendingDeletes.delete(record);
        }
        if (sharedEntry) {
          if (record.sharedSeq > sharedEntry.lastDurableDeleteSeq) {
            sharedEntry.lastDurableDeleteSeq = record.sharedSeq;
          }
          sharedEntry.pendingDeletes.delete(record);
        }
        // The delete emptied the optimistic cache when issued: a value cached now was written
        // (unjournaled) afterwards and is not covered by this delete.
        syncUnjournaledCacheWrite(storage, storageKey);
        if (hintKey) {
          noteSharedDeleteEnd(storage, hintKey, true);
          // Nothing is left to locate once the bucket is durably gone (and not re-created).
          if (hintKey !== storageKey && isDurablyAbsent(storage, storageKey)) {
            forgetUnconfirmedLocator(storage, hintKey);
          }
        }
        emitChange(storage);
        return true;
      },
      () => {
        // Check for an unjournaled replacement write BEFORE removing `record` from
        // `pendingDeletes`, so `syncUnjournaledCacheWrite` still sees `record.seq` as the newest
        // delete and bumps `lastWriteSeq > record.seq` if the optimistic cache was repopulated.
        syncUnjournaledCacheWrite(storage, storageKey);
        const superseded = isDeleteSuperseded(
          storage,
          storageKey,
          record.writeSeqBeforeDelete,
          record.sharedWriteSeqBeforeDelete,
        );
        if (entry) {
          if (!superseded) {
            if (record.writeSeqBeforeDelete > entry.maxFailedWriteSeq) {
              entry.maxFailedWriteSeq = record.writeSeqBeforeDelete;
            }
            if (record.sharedWriteSeqBeforeDelete > entry.maxFailedSharedWriteSeq) {
              entry.maxFailedSharedWriteSeq = record.sharedWriteSeqBeforeDelete;
            }
          }
          entry.pendingDeletes.delete(record);
        }
        if (sharedEntry) {
          sharedEntry.pendingDeletes.delete(record);
        }
        if (hintKey) {
          noteSharedDeleteEnd(storage, hintKey, superseded);
        }
        emitChange(storage);
        return false;
      },
    );
    return record;
  }

  function hasInFlightDelete(storage, storageKey) {
    const entry = getJournalEntry(storage, storageKey);
    return Boolean(entry && entry.pendingDeletes.size > 0);
  }

  // The single durability predicate: a key is durably absent iff its newest durable delete was
  // issued after its newest write (in both this storage's journal and the shared renderer state).
  // Keys the journal has never seen deleted are never absent.
  function isDurablyAbsent(storage, storageKey) {
    const entry = getJournalEntry(storage, storageKey);
    if (!entry || entry.lastDurableDeleteSeq <= entry.lastWriteSeq) return false;
    const hintKey = sharedHintKey(storageKey);
    const sharedEntry = hintKey ? getSharedDeleteEntry(storage, hintKey, false) : null;
    if (sharedEntry && sharedEntry.lastWriteSeq > sharedEntry.lastDurableDeleteSeq) {
      return false;
    }
    return true;
  }

  // A rejected delete issued when the key's newest write was `writeSeqBeforeDelete` (and
  // `sharedWriteSeqBeforeDelete` on the shared renderer cache) is superseded iff some durable
  // delete (issued earlier or later, in this or a prior activation) is newer than that write:
  // everything the rejected delete was meant to remove is already gone, whatever was written
  // afterwards.
  function isDeleteSuperseded(
    storage,
    storageKey,
    writeSeqBeforeDelete,
    sharedWriteSeqBeforeDelete,
  ) {
    const entry = getJournalEntry(storage, storageKey);
    if (entry && entry.lastDurableDeleteSeq > writeSeqBeforeDelete) return true;
    const hintKey = sharedHintKey(storageKey);
    const sharedEntry = hintKey ? getSharedDeleteEntry(storage, hintKey, false) : null;
    if (
      sharedEntry &&
      typeof sharedWriteSeqBeforeDelete === "number" &&
      sharedEntry.lastDurableDeleteSeq > sharedWriteSeqBeforeDelete
    ) {
      return true;
    }
    return false;
  }

  // Whether the key was written again (journaled, in this or a newer activation) after the delete
  // `record` was issued, i.e. the delete says nothing about the data now stored under the key.
  function wasWrittenAfterDelete(storage, storageKey, record) {
    if (!record) return false;
    const entry = getJournalEntry(storage, storageKey);
    if (entry && entry.lastWriteSeq > record.seq) return true;
    const hintKey = sharedHintKey(storageKey);
    const sharedEntry = hintKey ? getSharedDeleteEntry(storage, hintKey, false) : null;
    return Boolean(sharedEntry && sharedEntry.lastWriteSeq > record.sharedSeq);
  }

  // Whether any rejected delete on the key has not been superseded by a durable delete yet.
  function hasUnresolvedDeleteFailure(storage, storageKey) {
    const entry = getJournalEntry(storage, storageKey);
    if (!entry || entry.maxFailedWriteSeq < 0) return false;
    if (entry.lastDurableDeleteSeq > entry.maxFailedWriteSeq) return false;
    const hintKey = sharedHintKey(storageKey);
    const sharedEntry = hintKey ? getSharedDeleteEntry(storage, hintKey, false) : null;
    if (
      sharedEntry &&
      entry.maxFailedSharedWriteSeq >= 0 &&
      sharedEntry.lastDurableDeleteSeq > entry.maxFailedSharedWriteSeq
    ) {
      return false;
    }
    return true;
  }

  // Wait for every delete currently in flight on the given keys (each at most once), repeating
  // while `listStorageKeys()` or the local/shared journals surface further ones.
  async function awaitPendingDeletes(storage, listStorageKeys) {
    const waited = new Set();
    while (true) {
      const batch = [];
      for (const storageKey of listStorageKeys()) {
        const entry = getJournalEntry(storage, storageKey);
        if (entry) {
          for (const record of entry.pendingDeletes) {
            if (!waited.has(record)) {
              waited.add(record);
              batch.push(record.settled);
            }
          }
        }
        const hintKey = sharedHintKey(storageKey);
        const sharedEntry = hintKey ? getSharedDeleteEntry(storage, hintKey, false) : null;
        if (sharedEntry) {
          for (const record of sharedEntry.pendingDeletes) {
            if (!waited.has(record)) {
              waited.add(record);
              batch.push(record.settled);
            }
          }
        }
      }
      if (batch.length === 0) return;
      await Promise.all(batch);
    }
  }

  function noteDayWritten(storage, dayKey) {
    journalWrite(storage, dayStorageKey(dayKey));
    // A re-created day is live again, so it is no longer hidden from index reads.
    const journal = getJournal(storage);
    if (journal) journal.inFlightPruneDays.delete(dayKey);
    for (const tracker of activeClearTrackers) {
      if (tracker.storage === storage) {
        tracker.newlyWrittenDays.add(dayKey);
      }
    }
  }

  function dayStorageKey(dayKey) {
    return `${DAY_PREFIX}${dayKey}`;
  }

  function safeStorageGet(storage, key, fallback) {
    if (!storage || typeof storage.get !== "function") return fallback;
    try {
      const val = storage.get(key, fallback);
      return val === undefined ? fallback : val;
    } catch {
      return fallback;
    }
  }

  function safeStorageSet(storage, key, value) {
    if (!storage || typeof storage.set !== "function") {
      return Promise.resolve();
    }
    try {
      const res = storage.set(key, value);
      if (res && typeof res.catch === "function") {
        res.catch(() => {});
        return res;
      }
      return Promise.resolve();
    } catch (err) {
      const rejected = Promise.reject(err);
      rejected.catch(() => {});
      return rejected;
    }
  }

  function deleteDayBucket(storage, dayKey) {
    if (!storage || typeof storage.set !== "function") {
      return Promise.resolve();
    }
    const storageKey = dayStorageKey(dayKey);
    const record = issueJournaledDelete(storage, storageKey, false, false);
    // Used for days the persisted index no longer references (startup retry of the pending-delete
    // list). Only drop the ledger entry when the day is still durably absent (no newer `commitSpan`
    // re-created it while the delete was in flight, whose replacement `index` write might abort).
    return record.settled.then((deleted) => {
      syncUnjournaledCacheWrite(storage, storageKey);
      if (deleted) {
        if (
          isDurablyAbsent(storage, storageKey) &&
          getPendingDeletes(storage).includes(dayKey)
        ) {
          removePendingDeleteDay(storage, dayKey);
        }
      } else if (
        !isDeleteSuperseded(
          storage,
          storageKey,
          record.writeSeqBeforeDelete,
          record.sharedWriteSeqBeforeDelete,
        )
      ) {
        addPendingDeleteDay(storage, dayKey);
      }
      emitChange(storage);
      return deleted;
    });
  }

  // Durable list of day keys whose retention/startup delete rejected (sorted, deduplicated).
  function getPendingDeletes(storage) {
    const raw = safeStorageGet(storage, KEY_PENDING_DELETES, null);
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    for (const d of raw) {
      if (Logic.isValidDayKey(d)) seen.add(d);
    }
    return Array.from(seen).sort();
  }

  function addPendingDeleteDay(storage, dayKey) {
    if (!Logic.isValidDayKey(dayKey)) return;
    const days = getPendingDeletes(storage);
    if (days.includes(dayKey)) return;
    days.push(dayKey);
    safeStorageSet(storage, KEY_PENDING_DELETES, days.sort());
    journalWrite(storage, KEY_PENDING_DELETES);
  }

  function removePendingDeleteDay(storage, dayKey) {
    removePendingDeleteDays(storage, [dayKey]);
  }

  function removePendingDeleteDays(storage, dayKeys) {
    const days = getPendingDeletes(storage);
    const drop = new Set(dayKeys);
    const next = days.filter((d) => !drop.has(d));
    if (next.length === days.length) return;
    if (next.length > 0) {
      safeStorageSet(storage, KEY_PENDING_DELETES, next);
      journalWrite(storage, KEY_PENDING_DELETES);
    } else {
      issueJournaledDelete(storage, KEY_PENDING_DELETES, false, false);
    }
  }

  // Whether a delete of history data (`day:*`, `meta`, `index`, or `pendingDeletes`) is still
  // owed: recorded durably, hinted on this renderer's shared cache across re-activation, rejected
  // without a superseding durable delete in this session, or still in flight.
  function hasPendingDeletes(storage) {
    if (!storage || typeof storage !== "object") return false;
    if (getPendingDeletes(storage).length > 0) return true;
    if (hasAnySharedCacheDeleteHint(storage)) return true;
    const journal = storageJournals.get(storage);
    if (!journal) return false;
    for (const [storageKey, entry] of journal.keys) {
      if (!sharedHintKey(storageKey)) continue;
      if (entry.pendingDeletes.size > 0 || hasUnresolvedDeleteFailure(storage, storageKey)) {
        return true;
      }
    }
    return false;
  }

  function rawStorageSetPromise(storage, key, value) {
    if (!storage || typeof storage.set !== "function") {
      return Promise.reject(new Error("Storage unavailable"));
    }
    try {
      return Promise.resolve(storage.set(key, value));
    } catch (err) {
      return Promise.reject(err);
    }
  }

  function normNullableString(val) {
    if (typeof val !== "string") return null;
    const t = val.trim();
    return t.length > 0 ? t : null;
  }

  function clonePrefs(p) {
    return {
      trackingEnabled: p.trackingEnabled,
      showCornerPill: p.showCornerPill,
      inactivityPauseEnabled: p.inactivityPauseEnabled,
      showCacheTimer: p.showCacheTimer,
      cacheTtlOverrides: Logic.sanitizeCacheTtlOverrides(p.cacheTtlOverrides),
      retentionDays: p.retentionDays,
      maxIdleCapMinutes: p.maxIdleCapMinutes,
    };
  }

  function sanitizePrefs(raw) {
    const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    return {
      trackingEnabled:
        typeof src.trackingEnabled === "boolean"
          ? src.trackingEnabled
          : DEFAULT_PREFS.trackingEnabled,
      showCornerPill:
        typeof src.showCornerPill === "boolean"
          ? src.showCornerPill
          : DEFAULT_PREFS.showCornerPill,
      inactivityPauseEnabled:
        typeof src.inactivityPauseEnabled === "boolean"
          ? src.inactivityPauseEnabled
          : DEFAULT_PREFS.inactivityPauseEnabled,
      showCacheTimer:
        typeof src.showCacheTimer === "boolean"
          ? src.showCacheTimer
          : DEFAULT_PREFS.showCacheTimer,
      cacheTtlOverrides: Logic.sanitizeCacheTtlOverrides(src.cacheTtlOverrides),
      retentionDays: Logic.VALID_RETENTION_DAYS.includes(src.retentionDays)
        ? src.retentionDays
        : DEFAULT_PREFS.retentionDays,
      maxIdleCapMinutes: Logic.VALID_IDLE_CAP_MINUTES.includes(src.maxIdleCapMinutes)
        ? src.maxIdleCapMinutes
        : DEFAULT_PREFS.maxIdleCapMinutes,
    };
  }

  function prefsEqual(a, b) {
    if (!a || !b) return false;
    return (
      a.trackingEnabled === b.trackingEnabled &&
      a.showCornerPill === b.showCornerPill &&
      a.inactivityPauseEnabled === b.inactivityPauseEnabled &&
      a.showCacheTimer === b.showCacheTimer &&
      Logic.cacheTtlOverridesEqual(a.cacheTtlOverrides, b.cacheTtlOverrides) &&
      a.retentionDays === b.retentionDays &&
      a.maxIdleCapMinutes === b.maxIdleCapMinutes
    );
  }

  function getPrefs(storage) {
    const raw = safeStorageGet(storage, KEY_PREFS, null);
    const sanitized = sanitizePrefs(raw);
    const state = getSharedDeleteState(storage, false);
    if (
      state &&
      state.prefsWriteFailed &&
      !(state.prefsPendingCount > 0) &&
      state.lastConfirmedPrefs &&
      state.lastFailedPrefs &&
      prefsEqual(sanitized, state.lastFailedPrefs)
    ) {
      return clonePrefs(state.lastConfirmedPrefs);
    }
    return sanitized;
  }

  function setPrefsWithStatus(storage, patch) {
    const current = getPrefs(storage);
    const p = patch && typeof patch === "object" && !Array.isArray(patch) ? patch : {};
    const next = sanitizePrefs({
      trackingEnabled:
        typeof p.trackingEnabled === "boolean" ? p.trackingEnabled : current.trackingEnabled,
      showCornerPill:
        typeof p.showCornerPill === "boolean" ? p.showCornerPill : current.showCornerPill,
      inactivityPauseEnabled:
        typeof p.inactivityPauseEnabled === "boolean"
          ? p.inactivityPauseEnabled
          : current.inactivityPauseEnabled,
      showCacheTimer:
        typeof p.showCacheTimer === "boolean" ? p.showCacheTimer : current.showCacheTimer,
      cacheTtlOverrides:
        p.cacheTtlOverrides && typeof p.cacheTtlOverrides === "object" && !Array.isArray(p.cacheTtlOverrides)
          ? p.cacheTtlOverrides
          : current.cacheTtlOverrides,
      retentionDays: Logic.VALID_RETENTION_DAYS.includes(p.retentionDays)
        ? p.retentionDays
        : current.retentionDays,
      maxIdleCapMinutes: Logic.VALID_IDLE_CAP_MINUTES.includes(p.maxIdleCapMinutes)
        ? p.maxIdleCapMinutes
        : current.maxIdleCapMinutes,
    });

    const sharedState = getSharedDeleteState(storage, false);
    const hadFailedPrefsWrite = Boolean(sharedState && sharedState.prefsWriteFailed);
    const unchanged =
      !hadFailedPrefsWrite &&
      prefsEqual(next, current) &&
      safeStorageGet(storage, KEY_PREFS, null) !== null;

    if (unchanged) {
      return Promise.resolve({ prefs: clonePrefs(next), ok: true });
    }

    const writeState = getSharedDeleteState(storage, true);
    let seq = 0;
    if (writeState) {
      if (
        !writeState.lastConfirmedPrefs ||
        (!(writeState.prefsPendingCount > 0) && !writeState.prefsWriteFailed)
      ) {
        writeState.lastConfirmedPrefs = clonePrefs(current);
      }
      writeState.prefsSeq = (writeState.prefsSeq || 0) + 1;
      seq = writeState.prefsSeq;
      writeState.prefsPendingCount = (writeState.prefsPendingCount || 0) + 1;
    }

    return safeStorageSet(storage, KEY_PREFS, clonePrefs(next)).then(
      () => {
        if (writeState) {
          writeState.prefsPendingCount = Math.max(0, (writeState.prefsPendingCount || 1) - 1);
          if (seq >= (writeState.lastConfirmedPrefsSeq || 0)) {
            writeState.lastConfirmedPrefsSeq = seq;
            writeState.lastConfirmedPrefs = clonePrefs(next);
            writeState.prefsWriteFailed = false;
            writeState.lastFailedPrefs = null;
          }
          emitChange(storage);
        }
        return { prefs: clonePrefs(next), ok: true };
      },
      () => {
        if (writeState) {
          writeState.prefsPendingCount = Math.max(0, (writeState.prefsPendingCount || 1) - 1);
          if (seq >= (writeState.lastConfirmedPrefsSeq || 0) && seq === writeState.prefsSeq) {
            writeState.prefsWriteFailed = true;
            writeState.lastFailedPrefs = clonePrefs(next);
            emitChange(storage);
          }
        }
        return { prefs: clonePrefs(next), ok: false };
      },
    );
  }

  function hasFailedPrefsWrite(storage) {
    const state = getSharedDeleteState(storage, false);
    return Boolean(state && state.prefsWriteFailed);
  }

  function setPrefs(storage, patch) {
    return setPrefsWithStatus(storage, patch).then((res) => res.prefs);
  }

  // Every valid day the persisted index references, including days whose prune is in flight.
  function getPersistedIndexDays(storage) {
    const raw = safeStorageGet(storage, KEY_INDEX, null);
    const rawDays = Array.isArray(raw?.days) ? raw.days : [];
    const seen = new Set();
    for (const d of rawDays) {
      if (Logic.isValidDayKey(d)) {
        seen.add(d);
      }
    }
    return Array.from(seen).sort();
  }

  // The logical index: persisted days minus those whose retention delete is still in flight.
  function getIndex(storage) {
    const persisted = getPersistedIndexDays(storage);
    const journal = storage && typeof storage === "object" ? storageJournals.get(storage) : null;
    const days =
      journal && journal.inFlightPruneDays.size > 0
        ? persisted.filter((d) => !journal.inFlightPruneDays.has(d))
        : persisted;
    return { version: 1, days };
  }

  // The day list to persist for a logical index of `keptDays`: write-ahead keeps every day whose
  // prune is still in flight (`prunedDays` just issued, plus earlier ones still referenced).
  function withInFlightPruneDays(storage, keptDays, prunedDays) {
    const days = new Set([...keptDays, ...prunedDays]);
    const journal = storage && typeof storage === "object" ? storageJournals.get(storage) : null;
    if (journal && journal.inFlightPruneDays.size > 0) {
      for (const d of getPersistedIndexDays(storage)) {
        if (journal.inFlightPruneDays.has(d)) days.add(d);
      }
    }
    return Array.from(days).sort();
  }

  /**
   * Issue the bucket deletes for `prunedDays` and shrink the persisted index only afterwards.
   * Write-ahead rule: a pruned day stays referenced by the persisted index until its bucket delete
   * is durable (or superseded by a durable delete), or the day is durably recorded in the
   * pending-delete list. Until then the day is hidden from `getIndex` via `inFlightPruneDays`.
   * Never rejects.
   */
  function pruneDaysAndConfirmIndex(storage, prunedDays, gateOpts) {
    if (!storage || typeof storage.set !== "function" || prunedDays.length === 0) {
      return Promise.resolve();
    }
    // A day whose locator is only optimistic (its gate puts are unsettled, or every put listing it
    // aborted, possibly in an earlier activation) is not referenced durably: route it through the
    // locator gate instead of trusting the cached `index` / `pendingDeletes`.
    const unlocated = prunedDays.filter((d) => hasFailedOrGatedLocator(storage, d));
    if (unlocated.length === 0) return pruneLocatedDays(storage, prunedDays);
    const unlocatedSet = new Set(unlocated);
    return Promise.all([
      pruneLocatedDays(
        storage,
        prunedDays.filter((d) => !unlocatedSet.has(d)),
      ),
      gateUnlocatedPrune(storage, unlocated, gateOpts),
    ]).then(
      () => {},
      () => {},
    );
  }

  function pruneLocatedDays(storage, prunedDays) {
    if (prunedDays.length === 0) return Promise.resolve();
    const journal = getJournal(storage);
    const startClearIndexSeq = journal ? journal.clearIndexSeq : 0;
    const tasks = prunedDays.map((day) => {
      const storageKey = dayStorageKey(day);
      const record = issueJournaledDelete(storage, storageKey, false, false);
      if (journal) journal.inFlightPruneDays.set(day, record);
      return { day, storageKey, record };
    });
    return confirmPrunedDays(storage, journal, tasks, startClearIndexSeq).then(
      () => emitChange(storage),
      () => emitChange(storage),
    );
  }

  // Retention currently in force: the stored prefs when present, else the caller's value,
  // widened to avoid destructive pruning based on an unconfirmed prefs write or pending confirm.
  function liveRetentionDays(storage, fallbackRetentionDays) {
    const base =
      safeStorageGet(storage, KEY_PREFS, null) !== null
        ? getPrefs(storage).retentionDays
        : fallbackRetentionDays;
    return effectivePruneRetentionDays(storage, base);
  }

  /**
   * Locator gate for expired days no durable `index` / `pendingDeletes` entry references.
   * Writes both locators ahead (reusing `opts.indexPut` when the caller already issued an `index`
   * put listing `days`), hides the days from `getIndex` meanwhile, and issues the bucket deletes
   * only after at least one locator put fulfilled. When both abort, no delete is issued and the
   * buckets stay intact and visible. The continuation re-reads retention, so a day the user has
   * since chosen to keep (Forever, or a wider window) is kept indexed instead of pruned.
   * Never rejects.
   */
  function gateUnlocatedPrune(storage, days, opts) {
    if (days.length === 0) return Promise.resolve();
    const journal = getJournal(storage);
    const startClearIndexSeq = journal ? journal.clearIndexSeq : 0;
    const startOpSeq = journal ? journal.opSeq : 0;
    const referenceDay = opts ? opts.referenceDay : null;
    const startRetentionDays = opts ? opts.retentionDays : undefined;

    let indexPut = opts && opts.indexPut ? opts.indexPut : null;
    if (!indexPut) {
      const listedDays = Array.from(new Set([...getPersistedIndexDays(storage), ...days])).sort();
      indexPut = safeStorageSet(storage, KEY_INDEX, { version: 1, days: listedDays });
      journalWrite(storage, KEY_INDEX);
      trackIndexPut(storage, listedDays, indexPut);
    }
    const pendingPut = safeStorageSet(
      storage,
      KEY_PENDING_DELETES,
      Array.from(new Set([...getPendingDeletes(storage), ...days])).sort(),
    );
    journalWrite(storage, KEY_PENDING_DELETES);
    trackLocatorPut(storage, days, indexPut, true);
    trackLocatorPut(storage, days, pendingPut, true);

    const sentinels = new Map();
    if (journal) {
      for (const d of days) {
        const sentinel = { seq: 0, writeSeqBeforeDelete: 0, isClear: false, settled: null };
        sentinels.set(d, sentinel);
        journal.inFlightPruneDays.set(d, sentinel);
      }
    }
    const clearOwnsIndex = () =>
      hasActiveClearForStorage(storage) ||
      Boolean(journal && journal.clearIndexSeq > startClearIndexSeq);

    const release = (confirmedDays, indexDurable) => {
        if (journal) {
          for (const [d, sentinel] of sentinels) {
            if (journal.inFlightPruneDays.get(d) === sentinel) {
              journal.inFlightPruneDays.delete(d);
            }
          }
        }
        if (confirmedDays.length === 0 || disposedStorages.has(storage) || clearOwnsIndex()) return;

        const liveCutoff = computeRetentionCutoffKey(
          referenceDay,
          liveRetentionDays(storage, startRetentionDays),
        );
        const daysToPrune = [];
        const daysToKeep = [];
        for (const d of confirmedDays) {
          // A day re-created meanwhile is owned by its commitSpan (index write + ledger handoff).
          const entry = getJournalEntry(storage, dayStorageKey(d));
          if (entry && entry.lastWriteSeq > startOpSeq) continue;
          if (liveCutoff && d < liveCutoff) daysToPrune.push(d);
          else daysToKeep.push(d);
        }
        if (daysToKeep.length > 0) {
          // Retention no longer covers these days: they stay indexed, and leave the pending-delete
          // list only once an `index` put listing them is durable.
          const handOff = () => {
            if (!disposedStorages.has(storage) && !clearOwnsIndex()) {
              removePendingDeleteDays(storage, daysToKeep);
              emitChange(storage);
            }
          };
          if (indexDurable) {
            handOff();
          } else {
            const listedDays = Array.from(
              new Set([...getPersistedIndexDays(storage), ...daysToKeep]),
            ).sort();
            const retryPut = safeStorageSet(storage, KEY_INDEX, { version: 1, days: listedDays });
            journalWrite(storage, KEY_INDEX);
            trackIndexPut(storage, listedDays, retryPut);
            Promise.resolve(retryPut).then(handOff, () => {});
          }
        }
        if (daysToPrune.length > 0) {
          pruneLocatedDays(storage, daysToPrune);
        }
    };

    return Promise.allSettled([Promise.resolve(indexPut), Promise.resolve(pendingPut)])
      .then(([indexRes, pendingRes]) => {
        const indexDurable = indexRes.status === "fulfilled";
        if (indexDurable || pendingRes.status === "fulfilled") return release(days, indexDurable);
        // Both of this gate's puts aborted. A put an earlier activation issued for the same day
        // may still be in flight or have fulfilled already: the day is located iff it has left
        // the unconfirmed-locator record once every such put has settled.
        return settleLocatorPuts(storage, days).then(() =>
          release(
            days.filter((d) => !hasUnconfirmedLocator(storage, d)),
            false,
          ),
        );
      })
      .then(
        () => emitChange(storage),
        () => emitChange(storage),
      );
  }

  async function confirmPrunedDays(storage, journal, tasks, startClearIndexSeq) {
    const safeToDrop = new Set();
    const confirmedDeleted = [];
    const clearOwnsIndex = () =>
      hasActiveClearForStorage(storage) ||
      Boolean(journal && journal.clearIndexSeq > startClearIndexSeq);
    try {
      const outcomes = await Promise.all(tasks.map((t) => t.record.settled));
      const unconfirmedFailed = [];
      // A bucket cached again was re-created (possibly unjournaled) after its delete was issued.
      for (const t of tasks) syncUnjournaledCacheWrite(storage, t.storageKey);
      tasks.forEach((t, i) => {
        if (
          outcomes[i] ||
          isDeleteSuperseded(
            storage,
            t.storageKey,
            t.record.writeSeqBeforeDelete,
            t.record.sharedWriteSeqBeforeDelete,
          )
        ) {
          confirmedDeleted.push(t.day);
          safeToDrop.add(t.day);
        } else {
          unconfirmedFailed.push(t.day);
        }
      });
      if (unconfirmedFailed.length > 0 && !clearOwnsIndex()) {
        // One batched put, always issued: the cached list is optimistic, so only a fulfilled put
        // proves the failed days are durably recorded. Skip when a concurrent clear owns `index`.
        const merged = Array.from(
          new Set([...getPendingDeletes(storage), ...unconfirmedFailed]),
        ).sort();
        const pendingPut = rawStorageSetPromise(storage, KEY_PENDING_DELETES, merged);
        journalWrite(storage, KEY_PENDING_DELETES);
        const res = await Promise.allSettled([pendingPut]);
        if (res[0].status === "fulfilled" && !clearOwnsIndex()) {
          for (const d of unconfirmedFailed) safeToDrop.add(d);
        }
      }
    } finally {
      // Days that are neither deleted nor durably listed become visible in the index again.
      if (journal) {
        for (const t of tasks) {
          if (journal.inFlightPruneDays.get(t.day) === t.record) {
            journal.inFlightPruneDays.delete(t.day);
          }
        }
      }
    }

    for (const t of tasks) syncUnjournaledCacheWrite(storage, t.storageKey);
    if (safeToDrop.size > 0) {
      // Re-read: a clear may have removed or rewritten the index (or moved a survivor from
      // pendingDeletes back into index) meanwhile. A day re-created after its delete was issued
      // stays indexed, and an unconfirmed failure is dropped only while no concurrent clear owns
      // the index and pendingDeletes still lists it.
      const rawIndex = safeStorageGet(storage, KEY_INDEX, null);
      if (rawIndex && Array.isArray(rawIndex.days)) {
        const taskByDay = new Map(tasks.map((t) => [t.day, t]));
        const confirmedDeletedSet = new Set(confirmedDeleted);
        const currentPendingSet = new Set(getPendingDeletes(storage));
        const clearTookOwnership = clearOwnsIndex();
        const nextDays = rawIndex.days.filter((d) => {
          const t = taskByDay.get(d);
          if (!t || !safeToDrop.has(d)) return true;
          if (!confirmedDeletedSet.has(d) && (clearTookOwnership || !currentPendingSet.has(d))) {
            return true;
          }
          const entry = getJournalEntry(storage, t.storageKey);
          return Boolean(entry && entry.lastWriteSeq > t.record.seq);
        });
        if (nextDays.length !== rawIndex.days.length) {
          const shrunkPut = safeStorageSet(storage, KEY_INDEX, { version: 1, days: nextDays });
          journalWrite(storage, KEY_INDEX);
          trackIndexPut(storage, nextDays, shrunkPut);
        }
      }
    }
    if (confirmedDeleted.length > 0) {
      const durablyAbsentDays = confirmedDeleted.filter((d) =>
        isDurablyAbsent(storage, dayStorageKey(d)),
      );
      if (durablyAbsentDays.length > 0) {
        removePendingDeleteDays(storage, durablyAbsentDays);
      }
    }
  }

  function getDayBucket(storage, dayKey) {
    if (!Logic.isValidDayKey(dayKey)) return null;
    const raw = safeStorageGet(storage, dayStorageKey(dayKey), null);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;

    const hourlyMs = new Array(24).fill(0);
    let hourlySum = 0;
    if (Array.isArray(raw.hourlyMs)) {
      for (let h = 0; h < 24; h += 1) {
        const v = raw.hourlyMs[h];
        if (Number.isFinite(v) && v >= 0) {
          const rounded = Math.round(v);
          hourlyMs[h] = rounded;
          hourlySum += rounded;
        }
      }
    }

    const threads = {};
    let threadSum = 0;
    if (raw.threads && typeof raw.threads === "object" && !Array.isArray(raw.threads)) {
      for (const [k, entry] of Object.entries(raw.threads)) {
        if (!k || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const ms = Number.isFinite(entry.ms) && entry.ms >= 0 ? Math.round(entry.ms) : 0;
        const visits =
          Number.isFinite(entry.visits) && entry.visits >= 0 ? Math.trunc(entry.visits) : 0;
        const firstAt =
          Number.isFinite(entry.firstAt) && entry.firstAt > 0 ? Math.round(entry.firstAt) : 0;
        const lastAt =
          Number.isFinite(entry.lastAt) && entry.lastAt > 0 ? Math.round(entry.lastAt) : 0;
        let threadModels = {};
        let threadModelSum = 0;
        if (entry.models && typeof entry.models === "object" && !Array.isArray(entry.models)) {
          for (const [mName, mMs] of Object.entries(entry.models)) {
            if (typeof mName === "string" && mName.trim() && Number.isFinite(mMs)) {
              const rounded = Math.round(mMs);
              if (rounded > 0) {
                Logic.safeAddCount(threadModels, mName.trim(), rounded);
                threadModelSum += rounded;
              }
            }
          }
        }
        if (threadModelSum > ms) {
          threadModels = {};
        }
        let threadHourly = {};
        let threadHourlySum = 0;
        if (entry.hourly && typeof entry.hourly === "object" && !Array.isArray(entry.hourly)) {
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
                Logic.safeAddCount(threadHourly, cleanKey, rounded);
                threadHourlySum += rounded;
              }
            }
          }
        }
        if (threadHourlySum > ms) {
          threadHourly = {};
        }
        Logic.safeSetOwn(threads, k, {
          ms,
          visits,
          firstAt,
          lastAt,
          models: threadModels,
          hourly: threadHourly,
        });
        threadSum += ms;
      }
    }

    const models = {};
    if (raw.models && typeof raw.models === "object" && !Array.isArray(raw.models)) {
      for (const [mName, mMs] of Object.entries(raw.models)) {
        if (typeof mName === "string" && mName.trim() && Number.isFinite(mMs) && mMs >= 0) {
          Logic.safeAddCount(models, mName.trim(), Math.round(mMs));
        }
      }
    }

    const totalMs =
      Number.isFinite(raw.totalMs) && raw.totalMs >= 0
        ? Math.round(raw.totalMs)
        : Math.max(threadSum, hourlySum);
    const commits =
      Number.isFinite(raw.commits) && raw.commits >= 0 ? Math.trunc(raw.commits) : 0;

    return {
      day: dayKey,
      totalMs,
      commits,
      threads,
      models,
      hourlyMs,
    };
  }

  function sanitizeMetaEntry(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const entry = {
      environmentId: normNullableString(raw.environmentId),
      threadId: normNullableString(raw.threadId),
      projectId: normNullableString(raw.projectId),
    };
    const title = normNullableString(raw.title);
    const projectTitle = normNullableString(raw.projectTitle);
    const model = normNullableString(raw.model);
    const driver = normNullableString(raw.driver);
    if (title) entry.title = title;
    if (projectTitle) entry.projectTitle = projectTitle;
    if (model) entry.model = model;
    if (driver) entry.driver = driver;
    return entry;
  }

  function metaEntriesEqual(a, b) {
    if (!a || !b) return false;
    return (
      (a.environmentId ?? null) === (b.environmentId ?? null) &&
      (a.threadId ?? null) === (b.threadId ?? null) &&
      (a.projectId ?? null) === (b.projectId ?? null) &&
      (a.title ?? null) === (b.title ?? null) &&
      (a.projectTitle ?? null) === (b.projectTitle ?? null) &&
      (a.model ?? null) === (b.model ?? null) &&
      (a.driver ?? null) === (b.driver ?? null)
    );
  }

  function getMetaMap(storage) {
    const raw = safeStorageGet(storage, KEY_META, null);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
      if (!k) continue;
      const clean = sanitizeMetaEntry(v);
      if (clean) Logic.safeSetOwn(out, k, clean);
    }
    return out;
  }

  function computeRetentionCutoffKey(todayKey, retentionDays) {
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) return null;
    const safeToday = Logic.isValidDayKey(todayKey) ? todayKey : Logic.localDayKey(Date.now());
    const windowDays = Math.max(1, Math.trunc(retentionDays));
    return Logic.shiftLocalDayKey(safeToday, -(windowDays - 1));
  }

  function arraysEqual(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  /**
   * Persist one committed span across affected local day bucket(s).
   * Writes index ONLY when new day key(s) are added; prunes ONLY on new-day boundary.
   * Never throws.
   */
  function commitSpan(storage, span, prefs) {
    try {
      if (!storage || !span || typeof span !== "object") {
        return { writtenDays: [], indexUpdated: false, prunedDays: [] };
      }
      const key =
        typeof span.key === "string" && span.key
          ? span.key
          : typeof span.identity?.key === "string" && span.identity.key
            ? span.identity.key
            : null;
      const startedWallMs = span.startedWallMs;
      const durationMs = span.durationMs;

      if (!key || !Number.isFinite(startedWallMs) || !Number.isFinite(durationMs) || durationMs <= 0) {
        return { writtenDays: [], indexUpdated: false, prunedDays: [] };
      }

      const slices = Logic.splitSpanByLocalDay(startedWallMs, durationMs);
      if (slices.length === 0) {
        return { writtenDays: [], indexUpdated: false, prunedDays: [] };
      }

      const currentIndex = getIndex(storage);
      const daySet = new Set(currentIndex.days);
      const isNewVisit =
        span.isNewVisit !== undefined ? Boolean(span.isNewVisit) : !span.continuation;
      const model = normNullableString(span.model);

      const writtenDays = [];
      const addedDays = [];

      for (let i = 0; i < slices.length; i += 1) {
        const slice = slices[i];
        const existingBucket = getDayBucket(storage, slice.day);
        const nextBucket = Logic.applySliceToDayBucket(existingBucket, key, slice, {
          isVisit: isNewVisit && i === 0,
          model,
          incrementCommits: true,
        });
        safeStorageSet(storage, dayStorageKey(slice.day), nextBucket);
        noteDayWritten(storage, slice.day);
        writtenDays.push(slice.day);
        if (!daySet.has(slice.day)) {
          daySet.add(slice.day);
          addedDays.push(slice.day);
        }
      }

      // A written day whose cached index entry was never confirmed durable (its earlier `index`
      // put aborted, or the locator gate listed it) needs a fresh put. A put merely in flight is
      // not a failure, so back-to-back same-day commits still cost one write each.
      const unlocatedWritten = writtenDays.filter((d) => hasFailedOrGatedLocator(storage, d));

      if (addedDays.length === 0 && unlocatedWritten.length === 0) {
        return { writtenDays, indexUpdated: false, prunedDays: [] };
      }

      // New-day boundary: evaluate retention against the committed span's latest day
      const effectivePrefs =
        prefs && typeof prefs === "object" ? sanitizePrefs(prefs) : getPrefs(storage);
      const pruneRetentionWindow = effectivePruneRetentionDays(
        storage,
        effectivePrefs.retentionDays,
      );
      const referenceDay = slices[slices.length - 1].day;
      const cutoffKey = computeRetentionCutoffKey(referenceDay, pruneRetentionWindow);
      const writtenSet = new Set(writtenDays);
      const keptDays = [];
      const prunedDays = [];

      for (const d of Array.from(daySet).sort()) {
        if (cutoffKey && d < cutoffKey && !writtenSet.has(d)) {
          prunedDays.push(d);
        } else {
          keptDays.push(d);
        }
      }
      pruneDaysAndConfirmIndex(storage, prunedDays, {
        referenceDay,
        retentionDays: pruneRetentionWindow,
      });

      // The new day is indexed now; pruned days stay referenced until their deletes are confirmed.
      let indexUpdated = false;
      if (!arraysEqual(currentIndex.days, keptDays) || unlocatedWritten.length > 0) {
        const journal = getJournal(storage);
        const startClearIndexSeq = journal ? journal.clearIndexSeq : 0;
        const writtenInPending = writtenDays.filter((d) =>
          getPendingDeletes(storage).includes(d),
        );
        const listedDays = withInFlightPruneDays(storage, keptDays, prunedDays);
        const indexPut = safeStorageSet(storage, KEY_INDEX, { version: 1, days: listedDays });
        journalWrite(storage, KEY_INDEX);
        // The added days are only optimistically indexed until this (or a later) put fulfils.
        trackLocatorPut(
          storage,
          Array.from(new Set([...addedDays, ...unlocatedWritten])),
          indexPut,
          false,
        );
        trackIndexPut(storage, listedDays, indexPut);
        if (writtenInPending.length > 0) {
          Promise.resolve(indexPut).then(
            () => {
              if (
                !hasActiveClearForStorage(storage) &&
                !(journal && journal.clearIndexSeq > startClearIndexSeq)
              ) {
                removePendingDeleteDays(storage, writtenInPending);
              }
            },
            () => {},
          );
        }
        indexUpdated = true;
      }

      return { writtenDays, indexUpdated, prunedDays };
    } catch {
      return { writtenDays: [], indexUpdated: false, prunedDays: [] };
    }
  }

  /**
   * Upsert structural metadata from chat.overlay ONLY when environmentId/threadId/projectId/model/driver change.
   * Insertion-order LRU eviction only on new key above MAX_META_ENTRIES.
   */
  function upsertThreadMeta(storage, key, patch) {
    try {
      if (!storage || typeof key !== "string" || !key || !patch || typeof patch !== "object") {
        return false;
      }
      const currentMap = getMetaMap(storage);
      const hasExisting = Logic.hasOwn(currentMap, key);
      const existing = hasExisting ? currentMap[key] : null;

      const candidate = sanitizeMetaEntry({
        environmentId:
          patch.environmentId !== undefined
            ? normNullableString(patch.environmentId)
            : existing?.environmentId ?? null,
        threadId:
          patch.threadId !== undefined
            ? normNullableString(patch.threadId)
            : existing?.threadId ?? null,
        projectId:
          patch.projectId !== undefined
            ? normNullableString(patch.projectId)
            : existing?.projectId ?? null,
        title:
          patch.title !== undefined
            ? normNullableString(patch.title)
            : existing?.title ?? null,
        projectTitle:
          patch.projectTitle !== undefined
            ? normNullableString(patch.projectTitle)
            : existing?.projectTitle ?? null,
        model:
          patch.model !== undefined
            ? normNullableString(patch.model)
            : existing?.model ?? null,
        driver:
          patch.driver !== undefined
            ? normNullableString(patch.driver)
            : existing?.driver ?? null,
      });

      if (!candidate) return false;
      if (existing && metaEntriesEqual(existing, candidate)) {
        return false;
      }

      const entries = Object.entries(currentMap);
      if (!hasExisting && entries.length >= MAX_META_ENTRIES) {
        const dropCount = entries.length - MAX_META_ENTRIES + 1;
        entries.splice(0, dropCount);
      }

      const nextMap = {};
      for (const [k, v] of entries) {
        Logic.safeSetOwn(nextMap, k, k === key ? candidate : v);
      }
      if (!hasExisting) {
        Logic.safeSetOwn(nextMap, key, candidate);
      }

      safeStorageSet(storage, KEY_META, nextMap);
      journalWrite(storage, KEY_META);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Migrate all indexed day-bucket entries and slim meta from `fromKey` (e.g. `raw:draft:<id>`)
   * into `toKey` (e.g. `<env>/<threadId>`) without losing time, model breakdowns, or invariants.
   * Performs 0 day writes when `fromKey` has no committed spans, and at most 1 `meta` write.
   * Never throws.
   */
  function migrateThreadKey(storage, fromKey, toKey, opts) {
    try {
      if (
        !storage ||
        typeof fromKey !== "string" ||
        !fromKey ||
        typeof toKey !== "string" ||
        !toKey ||
        fromKey === toKey
      ) {
        return { migratedDays: [], metaMigrated: false };
      }
      const options = opts && typeof opts === "object" ? opts : {};
      const currentIndex = getIndex(storage);
      const migratedDays = [];

      for (const day of currentIndex.days) {
        const bucket = getDayBucket(storage, day);
        if (!bucket || !bucket.threads || !Logic.hasOwn(bucket.threads, fromKey)) {
          continue;
        }
        const fromEntry = Logic.safeGetOwn(bucket.threads, fromKey);
        const toEntry = Logic.hasOwn(bucket.threads, toKey)
          ? Logic.safeGetOwn(bucket.threads, toKey)
          : null;

        const mergedMs = (toEntry ? toEntry.ms : 0) + fromEntry.ms;
        let mergedVisits = (toEntry ? toEntry.visits : 0) + fromEntry.visits;
        if (options.sameVisit && toEntry && toEntry.visits > 0 && fromEntry.visits > 0) {
          mergedVisits = Math.max(1, mergedVisits - 1);
        }
        const mergedFirstAt =
          toEntry && toEntry.firstAt > 0 && fromEntry.firstAt > 0
            ? Math.min(toEntry.firstAt, fromEntry.firstAt)
            : toEntry && toEntry.firstAt > 0
              ? toEntry.firstAt
              : fromEntry.firstAt;
        const mergedLastAt = Math.max(toEntry ? toEntry.lastAt : 0, fromEntry.lastAt);

        const mergedModels = {};
        if (toEntry && toEntry.models) {
          for (const [mName, mMs] of Object.entries(toEntry.models)) {
            if (mMs > 0) Logic.safeAddCount(mergedModels, mName, mMs);
          }
        }
        if (fromEntry.models) {
          for (const [mName, mMs] of Object.entries(fromEntry.models)) {
            if (mMs > 0) Logic.safeAddCount(mergedModels, mName, mMs);
          }
        }

        let mergedHourly = {};
        let mergedHourlySum = 0;
        if (toEntry && toEntry.hourly) {
          for (const [hKey, hMs] of Object.entries(toEntry.hourly)) {
            if (hMs > 0) {
              Logic.safeAddCount(mergedHourly, hKey, hMs);
              mergedHourlySum += hMs;
            }
          }
        }
        if (fromEntry.hourly) {
          for (const [hKey, hMs] of Object.entries(fromEntry.hourly)) {
            if (hMs > 0) {
              Logic.safeAddCount(mergedHourly, hKey, hMs);
              mergedHourlySum += hMs;
            }
          }
        }
        if (mergedHourlySum > mergedMs) {
          mergedHourly = {};
        }

        const nextThreads = {};
        for (const [k, entry] of Object.entries(bucket.threads)) {
          if (k === fromKey || k === toKey) continue;
          Logic.safeSetOwn(nextThreads, k, entry);
        }
        Logic.safeSetOwn(nextThreads, toKey, {
          ms: mergedMs,
          visits: mergedVisits,
          firstAt: mergedFirstAt,
          lastAt: mergedLastAt,
          models: mergedModels,
          hourly: mergedHourly,
        });

        const nextBucket = {
          day: bucket.day,
          totalMs: bucket.totalMs,
          commits: bucket.commits,
          threads: nextThreads,
          models: bucket.models,
          hourlyMs: bucket.hourlyMs,
        };
        safeStorageSet(storage, dayStorageKey(day), nextBucket);
        noteDayWritten(storage, day);
        migratedDays.push(day);
      }

      let metaMigrated = false;
      const metaPatch =
        options.metaPatch && typeof options.metaPatch === "object" ? options.metaPatch : null;
      const currentMap = getMetaMap(storage);
      const hasFromMeta = Logic.hasOwn(currentMap, fromKey);
      const hasToMeta = Logic.hasOwn(currentMap, toKey);

      if (hasFromMeta) {
        const fromMeta = Logic.safeGetOwn(currentMap, fromKey);
        const toMeta = hasToMeta ? Logic.safeGetOwn(currentMap, toKey) : null;
        const candidate = sanitizeMetaEntry({
          environmentId:
            metaPatch && metaPatch.environmentId !== undefined
              ? normNullableString(metaPatch.environmentId)
              : (toMeta?.environmentId ?? fromMeta?.environmentId ?? null),
          threadId:
            metaPatch && metaPatch.threadId !== undefined
              ? normNullableString(metaPatch.threadId)
              : (toMeta?.threadId ?? fromMeta?.threadId ?? null),
          projectId:
            metaPatch && metaPatch.projectId !== undefined
              ? normNullableString(metaPatch.projectId)
              : (toMeta?.projectId ?? fromMeta?.projectId ?? null),
          title:
            metaPatch && metaPatch.title !== undefined
              ? normNullableString(metaPatch.title)
              : (toMeta?.title ?? fromMeta?.title ?? null),
          projectTitle:
            metaPatch && metaPatch.projectTitle !== undefined
              ? normNullableString(metaPatch.projectTitle)
              : (toMeta?.projectTitle ?? fromMeta?.projectTitle ?? null),
          model:
            metaPatch && metaPatch.model !== undefined
              ? normNullableString(metaPatch.model)
              : (toMeta?.model ?? fromMeta?.model ?? null),
          driver:
            metaPatch && metaPatch.driver !== undefined
              ? normNullableString(metaPatch.driver)
              : (toMeta?.driver ?? fromMeta?.driver ?? null),
        });

        const entries = Object.entries(currentMap).filter(([k]) => k !== fromKey);
        if (!hasToMeta && candidate && entries.length >= MAX_META_ENTRIES) {
          const dropCount = entries.length - MAX_META_ENTRIES + 1;
          entries.splice(0, dropCount);
        }
        const nextMap = {};
        for (const [k, v] of entries) {
          Logic.safeSetOwn(nextMap, k, k === toKey && candidate ? candidate : v);
        }
        if (!hasToMeta && candidate) {
          Logic.safeSetOwn(nextMap, toKey, candidate);
        }
        safeStorageSet(storage, KEY_META, nextMap);
        journalWrite(storage, KEY_META);
        metaMigrated = true;
      } else if (metaPatch) {
        metaMigrated = upsertThreadMeta(storage, toKey, metaPatch);
      }

      return { migratedDays, metaMigrated };
    } catch {
      return { migratedDays: [], metaMigrated: false };
    }
  }

  /**
   * Batch-sync live thread titles and project titles from Settings dashboard in at most ONE write.
   */
  function batchSyncMetaTitles(storage, liveThreads, liveProjects) {
    try {
      if (!storage) return false;
      const currentMap = getMetaMap(storage);
      const keys = Object.keys(currentMap);

      // Also include any tracked thread keys from indexed buckets that were missing in meta (up to MAX_META_ENTRIES)
      const trackedKeys = new Set(keys);
      if (trackedKeys.size < MAX_META_ENTRIES) {
        const idx = getIndex(storage);
        for (let i = idx.days.length - 1; i >= 0 && trackedKeys.size < MAX_META_ENTRIES; i -= 1) {
          const b = getDayBucket(storage, idx.days[i]);
          if (b?.threads) {
            for (const tk of Object.keys(b.threads)) {
              if (trackedKeys.size >= MAX_META_ENTRIES) break;
              trackedKeys.add(tk);
            }
          }
        }
      }

      if (trackedKeys.size === 0) return false;

      const liveThreadsByKey = new Map();
      if (Array.isArray(liveThreads)) {
        for (const lt of liveThreads) {
          const envId = normNullableString(lt?.environmentId);
          const tId = normNullableString(lt?.threadId);
          if (envId && tId) {
            liveThreadsByKey.set(`${encodeURIComponent(envId)}/${encodeURIComponent(tId)}`, lt);
          }
        }
      }

      const liveProjByEnvId = new Map();
      const liveProjById = new Map();
      if (Array.isArray(liveProjects)) {
        for (const lp of liveProjects) {
          const pId = normNullableString(lp?.projectId);
          const envId = normNullableString(lp?.environmentId);
          if (pId) {
            if (envId) liveProjByEnvId.set(`${envId}\0${pId}`, lp);
            if (!liveProjById.has(pId)) liveProjById.set(pId, lp);
          }
        }
      }

      let changed = false;
      const nextMap = {};

      for (const k of trackedKeys) {
        const existing = Logic.safeGetOwn(currentMap, k) || null;
        const lt = liveThreadsByKey.get(k) || null;
        if (!existing && !lt) continue;

        const envId = normNullableString(lt?.environmentId) ?? existing?.environmentId ?? null;
        const threadId = normNullableString(lt?.threadId) ?? existing?.threadId ?? null;
        const projectId = normNullableString(lt?.projectId) ?? existing?.projectId ?? null;

        const lp =
          (envId && projectId ? liveProjByEnvId.get(`${envId}\0${projectId}`) : null) ||
          (projectId ? liveProjById.get(projectId) : null) ||
          null;

        const candidate = sanitizeMetaEntry({
          environmentId: envId,
          threadId,
          projectId,
          title: normNullableString(lt?.title) ?? existing?.title ?? null,
          projectTitle: normNullableString(lp?.title) ?? existing?.projectTitle ?? null,
          model: normNullableString(lt?.model) ?? existing?.model ?? null,
          driver: existing?.driver ?? null,
        });

        if (!candidate) continue;
        if (!existing || !metaEntriesEqual(existing, candidate)) {
          changed = true;
        }
        Logic.safeSetOwn(nextMap, k, candidate);
      }

      if (!changed) return false;
      safeStorageSet(storage, KEY_META, nextMap);
      journalWrite(storage, KEY_META);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Count how many existing indexed days would be deleted under a candidate retentionDays value.
   */
  function countExpiredDays(storage, todayKey, retentionDays) {
    const cutoffKey = computeRetentionCutoffKey(todayKey, retentionDays);
    if (!cutoffKey) return 0;
    const idx = getIndex(storage);
    let count = 0;
    for (const d of idx.days) {
      if (d < cutoffKey) count += 1;
    }
    return count;
  }

  /**
   * Prune day buckets strictly older than the retention window.
   */
  function pruneRetention(storage, todayKey, retentionDays) {
    try {
      const safeRetention = effectivePruneRetentionDays(storage, retentionDays);
      const cutoffKey = computeRetentionCutoffKey(todayKey, safeRetention);
      if (!cutoffKey) return [];
      const currentIndex = getIndex(storage);
      const prunedDays = [];

      for (const d of currentIndex.days) {
        if (d < cutoffKey) {
          prunedDays.push(d);
        }
      }

      // No synchronous index write: the index shrinks once the deletes are confirmed.
      pruneDaysAndConfirmIndex(storage, prunedDays, {
        referenceDay: todayKey,
        retentionDays: safeRetention,
      });
      return prunedDays;
    } catch {
      return [];
    }
  }

  /**
   * Activation-time self-heal: scan synchronous in-memory storage from today - max(retention, 400) to today + 1,
   * fold any unindexed day:* keys into index, and prune expired days.
   */
  function reconcileOnStartup(storage, todayKey, retentionDays) {
    try {
      if (!storage) return { recoveredDays: [], prunedDays: [], droppedDays: [] };
      const safeToday = Logic.isValidDayKey(todayKey) ? todayKey : Logic.localDayKey(Date.now());
      const requestedRetention =
        Number.isFinite(retentionDays) && retentionDays >= 0
          ? Math.trunc(retentionDays)
          : getPrefs(storage).retentionDays;
      const effRetention = effectivePruneRetentionDays(storage, requestedRetention);
      const scanBack = Math.max(effRetention || MIN_SCAN_DAYS, MIN_SCAN_DAYS);
      const cutoffKey = computeRetentionCutoffKey(safeToday, effRetention);

      const currentIndex = getIndex(storage);
      const indexedSet = new Set(currentIndex.days);
      const allFoundSet = new Set();
      const droppedDays = [];

      for (const d of currentIndex.days) {
        if (getDayBucket(storage, d) !== null) {
          allFoundSet.add(d);
        } else if (
          (cutoffKey && d < cutoffKey) ||
          hasUnresolvedDeleteFailure(storage, dayStorageKey(d)) ||
          hasInFlightDelete(storage, dayStorageKey(d)) ||
          hasSharedCacheDeleteHint(storage, d)
        ) {
          // An indexed day absent from the optimistic cache may still exist on disk if an earlier
          // delete rejected or is still in flight (including across re-activation on the host's
          // shared cache). Keep it in the reconcile pipeline rather than silently dropping it.
          allFoundSet.add(d);
        } else {
          droppedDays.push(d);
        }
      }

      const unindexedFound = new Set();
      for (let offset = -scanBack; offset <= 1; offset += 1) {
        const candidateDay = Logic.shiftLocalDayKey(safeToday, offset);
        if (!allFoundSet.has(candidateDay)) {
          const bucket = getDayBucket(storage, candidateDay);
          if (bucket !== null) {
            allFoundSet.add(candidateDay);
            if (!indexedSet.has(candidateDay)) {
              unindexedFound.add(candidateDay);
            }
          }
        }
      }

      // `pendingDeletes` is a locator, not a delete instruction: a listed day whose bucket still
      // exists (anywhere, including beyond the scan window) joins the pipeline so retention alone
      // decides whether it is pruned or recovered into `index`.
      const currentPending = getPendingDeletes(storage);
      // A listed day the user now keeps whose bucket is missing from the optimistic cache only
      // because a delete of it rejected or is still in flight (across re-activation too) may still
      // be on disk: it is recovered as well, never retried as a delete.
      for (const d of currentPending) {
        if (allFoundSet.has(d)) continue;
        const storageKey = dayStorageKey(d);
        if (
          getDayBucket(storage, d) !== null ||
          ((!cutoffKey || d >= cutoffKey) &&
            (hasSharedCacheDeleteHint(storage, d) ||
              hasUnresolvedDeleteFailure(storage, storageKey) ||
              hasInFlightDelete(storage, storageKey)))
        ) {
          allFoundSet.add(d);
          if (!indexedSet.has(d)) {
            unindexedFound.add(d);
          }
        }
      }

      const keptDays = [];
      const recoveredDays = [];
      const prunedDays = [];

      for (const d of Array.from(allFoundSet).sort()) {
        if (cutoffKey && d < cutoffKey) {
          prunedDays.push(d);
        } else {
          keptDays.push(d);
          if (unindexedFound.has(d)) {
            recoveredDays.push(d);
          }
        }
      }

      // Inspect the durable pending-delete list before issuing any writes or deletes:
      // - kept days stay in `pendingDeletes` until their replacement `index` write fulfils;
      // - listed days neither kept nor in this prune pass are retried via `deleteDayBucket`;
      // - newly discovered expired orphans absent from both `index` and `pendingDeletes` MUST be
      //   durably recorded ahead of their delete so a rejected delete (or deactivation before
      //   settlement) can never let them age out of the scan window unreachable.
      const keptSet = new Set(keptDays);
      const prunedSet = new Set(prunedDays);
      const currentPendingSet = new Set(currentPending);
      const pendingToClearAfterIndex = [];
      const pendingToRetry = [];
      for (const d of currentPending) {
        if (keptSet.has(d)) {
          pendingToClearAfterIndex.push(d);
        } else if (!prunedSet.has(d)) {
          pendingToRetry.push(d);
        }
      }

      // Cached `index` / `pendingDeletes` entries whose write-ahead puts were never confirmed
      // durable (still in flight, or all aborted, in this renderer's earlier activation) are not
      // references: such expired days go through the locator gate again, and such kept days get a
      // fresh `index` put.
      const unreferencedPruned = prunedDays.filter(
        (d) =>
          (!indexedSet.has(d) && !currentPendingSet.has(d)) || hasUnconfirmedLocator(storage, d),
      );
      const unlocatedKept = keptDays.filter((d) => hasUnconfirmedLocator(storage, d));
      const unreferencedPrunedSet = new Set(unreferencedPruned);
      const prunedToKeepInIndex = prunedDays.filter(
        (d) => indexedSet.has(d) || unreferencedPrunedSet.has(d),
      );

      // Write-ahead: pruned days stay referenced until their deletes are confirmed
      // (pruneDaysAndConfirmIndex shrinks `index` and `pendingDeletes`), so a normal indexed prune
      // alone writes nothing here. Any recovery, dangling-entry drop, unreferenced expired orphan,
      // shape repair, or kept-day handoff writes `index` ahead of the deletes. Unreferenced
      // expired orphans are also written into `pendingDeletes` ahead of time, and their bucket
      // delete is gated on at least one locator write (`index` or `pendingDeletes`) fulfilling so
      // startup never issues a delete without a confirmed durable locator.
      const rawIndex = safeStorageGet(storage, KEY_INDEX, null);
      const expectedPersisted = withInFlightPruneDays(storage, keptDays, prunedToKeepInIndex);
      const rawNeedsRepair =
        rawIndex !== null &&
        (!Array.isArray(rawIndex?.days) || !arraysEqual(rawIndex.days, expectedPersisted));

      const journal = getJournal(storage);
      const startClearIndexSeq = journal ? journal.clearIndexSeq : 0;
      let unrefIndexPut = null;

      if (
        recoveredDays.length > 0 ||
        droppedDays.length > 0 ||
        unreferencedPruned.length > 0 ||
        unlocatedKept.length > 0 ||
        rawNeedsRepair ||
        pendingToClearAfterIndex.length > 0
      ) {
        const indexPut = safeStorageSet(storage, KEY_INDEX, {
          version: 1,
          days: expectedPersisted,
        });
        journalWrite(storage, KEY_INDEX);
        // Recovered days are only optimistically indexed until this (or a later) put fulfils.
        trackLocatorPut(
          storage,
          Array.from(new Set([...recoveredDays, ...unlocatedKept])),
          indexPut,
          false,
        );
        trackIndexPut(storage, expectedPersisted, indexPut);
        if (unreferencedPruned.length > 0) {
          unrefIndexPut = indexPut;
        }
        if (pendingToClearAfterIndex.length > 0) {
          Promise.resolve(indexPut).then(
            () => {
              if (
                !hasActiveClearForStorage(storage) &&
                !(journal && journal.clearIndexSeq > startClearIndexSeq)
              ) {
                removePendingDeleteDays(storage, pendingToClearAfterIndex);
              }
            },
            () => {},
          );
        }
      }

      // Locator gate first (its `pendingDeletes` put directly follows the `index` put above),
      // then the deletes of days that already have a durable locator.
      gateUnlocatedPrune(storage, unreferencedPruned, {
        indexPut: unrefIndexPut,
        referenceDay: safeToday,
        retentionDays: effRetention,
      });
      pruneLocatedDays(
        storage,
        prunedDays.filter((d) => !unreferencedPrunedSet.has(d)),
      );
      for (const d of pendingToRetry) {
        deleteDayBucket(storage, d);
      }

      return { recoveredDays, prunedDays, droppedDays };
    } catch {
      return { recoveredDays: [], prunedDays: [], droppedDays: [] };
    }
  }

  async function clearAllData(storage) {
    if (!storage || typeof storage.set !== "function") {
      return { ok: false, failedKeys: [] };
    }
    const retryRec = getClearRetryRecord(storage);
    const clearSeq = retryRec ? ++retryRec.nextSeq : 0;
    const tracker = { storage, newlyWrittenDays: new Set(), failedByPeerDays: new Set() };
    try {
      const idx = getIndex(storage);
      const daysToDelete = new Set(idx.days);
      const todayKey = Logic.localDayKey(Date.now());

      for (let offset = -MIN_SCAN_DAYS; offset <= 1; offset += 1) {
        const d = Logic.shiftLocalDayKey(todayKey, offset);
        if (safeStorageGet(storage, dayStorageKey(d), null) !== null) {
          daysToDelete.add(d);
        }
      }

      // Days whose retention delete rejected in this or an earlier session.
      for (const d of getPendingDeletes(storage)) {
        daysToDelete.add(d);
      }

      // The optimistic cache and index forget a day as soon as a delete is issued, so the journal
      // is the live witness of deletes that have not (or not yet) become durable. A day with an
      // unsuperseded rejected delete or a non-clear delete still in flight stays in this clear's
      // own delete pass; a day only a peer clear is still deleting is awaited rather than deleted twice.
      const peerPendingDays = new Set();
      const journal = storageJournals.get(storage);
      if (journal) {
        for (const [storageKey, entry] of journal.keys) {
          if (!storageKey.startsWith(DAY_PREFIX)) continue;
          const d = storageKey.slice(DAY_PREFIX.length);
          if (!Logic.isValidDayKey(d)) continue;
          let hasPendingClear = false;
          let hasPendingNonClear = false;
          for (const record of entry.pendingDeletes) {
            if (record.isClear) hasPendingClear = true;
            else hasPendingNonClear = true;
          }
          if (hasUnresolvedDeleteFailure(storage, storageKey) || hasPendingNonClear) {
            daysToDelete.add(d);
          } else if (hasPendingClear && !daysToDelete.has(d)) {
            peerPendingDays.add(d);
          }
        }
      }
      // Also include any day whose delete failed or is still in flight from a prior activation on
      // the same renderer cache (skipping days already awaited via this activation's `peerPendingDays`).
      for (const map of getSharedHintMaps(storage, false)) {
        for (const [hintKey, hint] of map.entries()) {
          if (
            Logic.isValidDayKey(hintKey) &&
            hint &&
            (hint.pendingCount > 0 || hint.hadFailure) &&
            !peerPendingDays.has(hintKey)
          ) {
            daysToDelete.add(hintKey);
          }
        }
      }

      const dayTasks = Array.from(daysToDelete)
        .sort()
        .map((d) => {
          const key = dayStorageKey(d);
          return {
            day: d,
            record: issueJournaledDelete(storage, key, true, true),
          };
        });
      const metaRecord = issueJournaledDelete(storage, KEY_META, true, true);
      activeClearTrackers.add(tracker);

      const outcomes = await Promise.all([
        ...dayTasks.map((t) => t.record.settled),
        metaRecord.settled,
      ]);
      const initialFailedDays = dayTasks.filter((t, i) => !outcomes[i]).map((t) => t.day);
      const metaRejected = !outcomes[dayTasks.length];

      // A rejected delete only matters if nothing else removed the key, so let every other
      // in-flight delete of a candidate key (retention prune, peer clear) reach the journal first.
      await awaitPendingDeletes(storage, () => {
        const storageKeys = [];
        for (const d of initialFailedDays) storageKeys.push(dayStorageKey(d));
        for (const d of tracker.failedByPeerDays) storageKeys.push(dayStorageKey(d));
        for (const d of peerPendingDays) storageKeys.push(dayStorageKey(d));
        if (metaRejected) storageKeys.push(KEY_META);
        return storageKeys;
      });

      // A rejected delete fails this clear only while the data it was issued against is still
      // there: a durable delete newer than that data (an earlier peer clear, a later prune)
      // supersedes it, even if the key has been written again since.
      const failedDays = dayTasks
        .filter(
          (t, i) =>
            !outcomes[i] &&
            !isDeleteSuperseded(
              storage,
              dayStorageKey(t.day),
              t.record.writeSeqBeforeDelete,
              t.record.sharedWriteSeqBeforeDelete,
            ),
        )
        .map((t) => t.day);
      // A day a peer clear failed to delete is still on disk, so it fails this clear as well
      // (a peer delete that succeeded before a newer commitSpan re-wrote the day is not a failure).
      const remainingPeerFailedDays = Array.from(
        new Set([...tracker.failedByPeerDays, ...peerPendingDays]),
      ).filter((d) => hasUnresolvedDeleteFailure(storage, dayStorageKey(d)));
      const failedKeys = Array.from(new Set([...failedDays, ...remainingPeerFailedDays]))
        .sort()
        .map(dayStorageKey);
      if (
        metaRejected &&
        !isDeleteSuperseded(
          storage,
          KEY_META,
          metaRecord.writeSeqBeforeDelete,
          metaRecord.sharedWriteSeqBeforeDelete,
        )
      ) {
        failedKeys.push(KEY_META);
      }
      // Also detect any out-of-band external `storage.set("day:...", ...)` replacement written
      // after Clear issued its delete, not only `commitSpan` calls tracked in `newlyWrittenDays`.
      for (const t of dayTasks) syncUnjournaledCacheWrite(storage, dayStorageKey(t.day));
      for (const d of peerPendingDays) syncUnjournaledCacheWrite(storage, dayStorageKey(d));
      const candidateLiveDays = new Set([
        ...tracker.newlyWrittenDays,
        ...daysToDelete,
        ...peerPendingDays,
      ]);
      const stillPresentNewlyWrittenDays = Array.from(candidateLiveDays).filter(
        (d) =>
          !isDurablyAbsent(storage, dayStorageKey(d)) &&
          safeStorageGet(storage, dayStorageKey(d), null) !== null,
      );

      activeClearTrackers.delete(tracker);
      for (const peer of activeClearTrackers) {
        if (peer.storage === storage) {
          for (const d of failedDays) peer.failedByPeerDays.add(d);
        }
      }

      const survivingDays = Array.from(
        new Set([...failedDays, ...remainingPeerFailedDays, ...stillPresentNewlyWrittenDays]),
      ).sort();

      const clearJournal = getJournal(storage);
      if (clearJournal) {
        clearJournal.clearIndexSeq += 1;
      }
      let indexRejected = false;
      if (survivingDays.length > 0) {
        const idxPut = rawStorageSetPromise(storage, KEY_INDEX, {
          version: 1,
          days: survivingDays,
        });
        journalWrite(storage, KEY_INDEX);
        trackIndexPut(storage, survivingDays, idxPut);
        const idxRes = await Promise.allSettled([idxPut]);
        indexRejected = idxRes[0].status === "rejected";
      } else {
        const idxRecord = issueJournaledDelete(storage, KEY_INDEX, true, true);
        const idxDeleted = await idxRecord.settled;
        if (!idxDeleted) {
          await awaitPendingDeletes(storage, () => [KEY_INDEX]);
          indexRejected = !isDeleteSuperseded(
            storage,
            KEY_INDEX,
            idxRecord.writeSeqBeforeDelete,
            idxRecord.sharedWriteSeqBeforeDelete,
          );
        }
      }
      // If an external caller replaced a candidate bucket while Clear's KEY_INDEX put or delete
      // was in flight (without writing KEY_INDEX itself), re-index it immediately so Clear cannot
      // strand an out-of-scan replacement bucket.
      if (!indexRejected) {
        for (const d of candidateLiveDays) syncUnjournaledCacheWrite(storage, dayStorageKey(d));
        const alreadyIndexedSet = new Set(getPersistedIndexDays(storage));
        const lateSurvivors = Array.from(candidateLiveDays)
          .filter(
            (d) =>
              !alreadyIndexedSet.has(d) &&
              !isDurablyAbsent(storage, dayStorageKey(d)) &&
              safeStorageGet(storage, dayStorageKey(d), null) !== null,
          )
          .sort();
        if (lateSurvivors.length > 0) {
          survivingDays.push(...lateSurvivors);
          const repairDays = Array.from(
            new Set([...alreadyIndexedSet, ...lateSurvivors]),
          ).sort();
          const repairPut = rawStorageSetPromise(storage, KEY_INDEX, {
            version: 1,
            days: repairDays,
          });
          journalWrite(storage, KEY_INDEX);
          trackIndexPut(storage, repairDays, repairPut);
          const repairRes = await Promise.allSettled([repairPut]);
          if (repairRes[0].status === "rejected") {
            indexRejected = true;
          }
        }
      }
      if (indexRejected) {
        failedKeys.push(KEY_INDEX);
      }

      // The pending-delete list is only touched when it exists (or has an in-flight/failed delete
      // on this renderer's cache). A listed day leaves only when it was actually deleted (or
      // superseded); any day outside this clear's scope, any still-failed day, or any survivor
      // whose `index` write rejected stays durably listed.
      if (
        safeStorageGet(storage, KEY_PENDING_DELETES, null) !== null ||
        hasSharedCacheDeleteHint(storage, KEY_PENDING_DELETES) ||
        hasUnresolvedDeleteFailure(storage, KEY_PENDING_DELETES) ||
        hasInFlightDelete(storage, KEY_PENDING_DELETES)
      ) {
        const survivingSet = new Set(survivingDays);
        const stillFailedSet = new Set([...failedDays, ...remainingPeerFailedDays]);
        const deleteRecordByDay = new Map(dayTasks.map((t) => [t.day, t.record]));
        // A bucket cached again was re-created (possibly unjournaled) after its delete was issued.
        for (const t of dayTasks) syncUnjournaledCacheWrite(storage, dayStorageKey(t.day));
        // A day a commitSpan re-created after this clear's delete (e.g. once the `index` stage
        // had begun) is not durably absent; unless this clear's own `index` put durably lists it,
        // the ledger entry may be its only locator and stays (that commitSpan hands it off once
        // its own `index` put fulfils).
        const remainingPendingDeletes = getPendingDeletes(storage).filter(
          (d) =>
            !daysToDelete.has(d) ||
            stillFailedSet.has(d) ||
            (survivingSet.has(d)
              ? indexRejected
              : wasWrittenAfterDelete(storage, dayStorageKey(d), deleteRecordByDay.get(d))),
        );
        if (remainingPendingDeletes.length > 0) {
          const pendingPut = rawStorageSetPromise(
            storage,
            KEY_PENDING_DELETES,
            remainingPendingDeletes,
          );
          journalWrite(storage, KEY_PENDING_DELETES);
          const pendingRes = await Promise.allSettled([pendingPut]);
          if (pendingRes[0].status === "rejected") {
            failedKeys.push(KEY_PENDING_DELETES);
          }
        } else {
          const pendingRecord = issueJournaledDelete(storage, KEY_PENDING_DELETES, true, true);
          const pendingDeleted = await pendingRecord.settled;
          if (!pendingDeleted) {
            await awaitPendingDeletes(storage, () => [KEY_PENDING_DELETES]);
            if (
              !isDeleteSuperseded(
                storage,
                KEY_PENDING_DELETES,
                pendingRecord.writeSeqBeforeDelete,
                pendingRecord.sharedWriteSeqBeforeDelete,
              )
            ) {
              failedKeys.push(KEY_PENDING_DELETES);
            }
          }
        }
      }

      const ok = failedKeys.length === 0;
      updateClearRetryState(retryRec, clearSeq, ok);
      return { ok, failedKeys };
    } catch {
      updateClearRetryState(retryRec, clearSeq, false);
      return { ok: false, failedKeys: [] };
    } finally {
      activeClearTrackers.delete(tracker);
    }
  }

  /**
   * Sum saved foreground screen time (ms) for a single thread across all indexed days
   * (optionally excluding `excludeDayKey`, e.g. today, when caller reads today's bucket separately).
   * Fast targeted read: inspects ONLY `raw.threads[threadKey].ms` without deep-cloning every bucket.
   * Pure synchronous in-memory read; zero writes, zero mutations, zero throws.
   */
  function getThreadSavedMs(storage, threadKey, excludeDayKey) {
    try {
      if (!storage || typeof threadKey !== "string" || !threadKey) return 0;
      const idx = getIndex(storage);
      let sum = 0;
      for (const d of idx.days) {
        if (excludeDayKey && d === excludeDayKey) continue;
        const raw = safeStorageGet(storage, dayStorageKey(d), null);
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
        const threads = raw.threads;
        if (!threads || typeof threads !== "object" || Array.isArray(threads)) continue;
        const entry = Logic.safeGetOwn(threads, threadKey);
        if (
          entry &&
          typeof entry === "object" &&
          !Array.isArray(entry) &&
          Number.isFinite(entry.ms) &&
          entry.ms > 0
        ) {
          sum += Math.round(entry.ms);
        }
      }
      return sum;
    } catch {
      return 0;
    }
  }

  function loadAllData(storage) {
    const index = getIndex(storage);
    const buckets = {};
    for (const d of index.days) {
      const b = getDayBucket(storage, d);
      if (b) {
        Logic.safeSetOwn(buckets, d, b);
      }
    }
    const meta = getMetaMap(storage);
    return { index, buckets, meta };
  }

  return {
    KEY_PREFS,
    KEY_INDEX,
    KEY_META,
    KEY_PENDING_DELETES,
    DAY_PREFIX,
    MAX_META_ENTRIES,
    MIN_SCAN_DAYS,
    DEFAULT_PREFS,
    prefsEqual,
    dayStorageKey,
    getPrefs,
    setPrefs,
    setPrefsWithStatus,
    hasFailedPrefsWrite,
    beginRetentionConfirm,
    getIndex,
    getDayBucket,
    getThreadSavedMs,
    getMetaMap,
    commitSpan,
    migrateThreadKey,
    upsertThreadMeta,
    batchSyncMetaTitles,
    countExpiredDays,
    pruneRetention,
    reconcileOnStartup,
    reconcileIndexOnStartup: reconcileOnStartup,
    hasPendingClearRetry,
    hasPendingDeletes,
    markDisposed,
    setChangeListener,
    clearAllData,
    loadAllData,
  };
})(typeof ScreenTimeLogic !== "undefined" ? ScreenTimeLogic : require("./logic.js"));

if (typeof module === "object" && module.exports) module.exports = ScreenTimeStorage;
