"use strict";
// Zero-dependency Node >= 22 test suite for Agent Screen Time (agent-screen-time).
// Covers packaging, zero-timer static & runtime gates, tracker state machine,
// 4-timezone DST splitting (incl. Australia/Lord_Howe 30-min DST), storage <=1 write/commit,
// shape repair, export RFC 4180 CSV neutralization, and full mock-host UI/overlay lifecycle.

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const Logic = require("../logic.js");
const Storage = require("../storage.js");
const UI = require("../ui.js");

const queue = [];
function test(name, fn) {
  queue.push([name, fn]);
}

// ---------------------------------------------------------------------------
// Helpers: In-memory mock storage & mini React hook renderer
// ---------------------------------------------------------------------------

function createMockStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  const subs = new Map();
  const writes = [];
  let alive = true;

  return {
    data,
    writes,
    setAlive(next) {
      alive = next;
    },
    resetWriteCount() {
      writes.length = 0;
    },
    get(key, fallback) {
      return data.has(key) ? data.get(key) : fallback;
    },
    set(key, value) {
      writes.push({ key, value });
      if (!alive) {
        return Promise.reject(new Error("The extension is disabled"));
      }
      if (value === undefined) {
        data.delete(key);
      } else {
        data.set(key, value);
      }
      const keySubs = subs.get(key);
      if (keySubs) {
        for (const fn of Array.from(keySubs)) fn();
      }
      return Promise.resolve();
    },
    subscribe(key, fn) {
      if (!subs.has(key)) subs.set(key, new Set());
      subs.get(key).add(fn);
      return () => {
        subs.get(key)?.delete(fn);
      };
    },
    activeSubscriberCount() {
      let total = 0;
      for (const s of subs.values()) total += s.size;
      return total;
    },
  };
}

function depsSame(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

/**
 * Lightweight synchronous React-compatible hook & VNode test renderer (zero external deps).
 */
function createMiniReact() {
  let currentInstance = null;

  function h(type, props, ...children) {
    const flat = [];
    const pushChild = (c) => {
      if (Array.isArray(c)) {
        for (const item of c) pushChild(item);
      } else if (c !== null && c !== undefined && c !== false && c !== true) {
        flat.push(c);
      }
    };
    for (const ch of children) pushChild(ch);
    return {
      $$vnode: true,
      type,
      props: { ...(props || {}), ...(flat.length > 0 ? { children: flat.length === 1 ? flat[0] : flat } : {}) },
      children: flat,
    };
  }

  const React = {
    createElement: h,
    useState(initial) {
      const inst = currentInstance;
      const idx = inst.hookIndex++;
      if (idx >= inst.hooks.length) {
        const val = typeof initial === "function" ? initial() : initial;
        inst.hooks.push({ kind: "state", value: val });
      }
      const slot = inst.hooks[idx];
      const setState = (updater) => {
        const next = typeof updater === "function" ? updater(slot.value) : updater;
        if (!Object.is(next, slot.value)) {
          slot.value = next;
          inst.root.rerender();
        }
      };
      return [slot.value, setState];
    },
    useRef(initial) {
      const inst = currentInstance;
      const idx = inst.hookIndex++;
      if (idx >= inst.hooks.length) {
        inst.hooks.push({ kind: "ref", ref: { current: initial } });
      }
      return inst.hooks[idx].ref;
    },
    useMemo(factory, deps) {
      const inst = currentInstance;
      const idx = inst.hookIndex++;
      if (idx >= inst.hooks.length) {
        const value = factory();
        inst.hooks.push({ kind: "memo", value, deps });
        return value;
      }
      const slot = inst.hooks[idx];
      if (!depsSame(slot.deps, deps)) {
        slot.value = factory();
        slot.deps = deps;
      }
      return slot.value;
    },
    useEffect(effectFn, deps) {
      const inst = currentInstance;
      const idx = inst.hookIndex++;
      if (idx >= inst.hooks.length) {
        const slot = { kind: "effect", deps, cleanup: null, pending: effectFn, needsRun: true };
        inst.hooks.push(slot);
      } else {
        const slot = inst.hooks[idx];
        if (!deps || !depsSame(slot.deps, deps)) {
          slot.deps = deps;
          slot.pending = effectFn;
          slot.needsRun = true;
        }
      }
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const inst = currentInstance;
      const idx = inst.hookIndex++;
      const snap = getSnapshot();
      if (idx >= inst.hooks.length) {
        const slot = { kind: "store", value: snap, unsub: null };
        slot.unsub = subscribe(() => {
          const next = getSnapshot();
          if (!Object.is(next, slot.value)) {
            slot.value = next;
            if (!inst.unmounted) inst.root.rerender();
          }
        });
        inst.hooks.push(slot);
      } else {
        inst.hooks[idx].value = snap;
      }
      return snap;
    },
  };

  function unmountInstance(inst) {
    if (!inst || inst.unmounted) return;
    inst.unmounted = true;
    for (const childInst of inst.childInstances.values()) {
      unmountInstance(childInst);
    }
    inst.childInstances.clear();
    for (const slot of inst.hooks) {
      if (slot.kind === "effect" && typeof slot.cleanup === "function") {
        const fn = slot.cleanup;
        slot.cleanup = null;
        fn();
      } else if (slot.kind === "store" && typeof slot.unsub === "function") {
        const fn = slot.unsub;
        slot.unsub = null;
        fn();
      }
    }
  }

  function createRoot() {
    let rootComponent = null;
    let rootProps = null;
    let rootTree = null;
    const rootInstances = new Map();
    let isRendering = false;
    let queuedRender = false;

    const rootApi = {
      mount(Component, props) {
        rootComponent = Component;
        rootProps = props || {};
        rootApi.rerender();
        return rootTree;
      },
      update(props) {
        rootProps = props || {};
        rootApi.rerender();
        return rootTree;
      },
      rerender() {
        if (isRendering) {
          queuedRender = true;
          return rootTree;
        }
        isRendering = true;
        try {
          do {
            queuedRender = false;
            const pendingEffects = [];
            const seenKeys = new Set();

            const renderNode = (node, parentMap, pathKey) => {
              if (node === null || node === undefined || typeof node === "boolean") return null;
              if (typeof node === "string" || typeof node === "number") return String(node);
              if (Array.isArray(node)) {
                return node.map((n, i) => renderNode(n, parentMap, `${pathKey}.${i}`)).filter((x) => x !== null);
              }
              if (!node.$$vnode) return node;

              if (typeof node.type === "function") {
                const compKey = `${pathKey}:${node.type.name || "anon"}`;
                seenKeys.add(compKey);
                let inst = parentMap.get(compKey);
                if (!inst || inst.type !== node.type) {
                  if (inst) unmountInstance(inst);
                  inst = {
                    type: node.type,
                    hooks: [],
                    hookIndex: 0,
                    childInstances: new Map(),
                    unmounted: false,
                    root: rootApi,
                  };
                  parentMap.set(compKey, inst);
                }
                inst.hookIndex = 0;
                const prevInst = currentInstance;
                currentInstance = inst;
                let rendered;
                try {
                  rendered = node.type(node.props || {});
                } finally {
                  currentInstance = prevInst;
                }

                const prevChildKeys = new Set(inst.childInstances.keys());
                const childSeen = new Set();
                const subRender = (childNode, subKey) => {
                  if (childNode && childNode.$$vnode && typeof childNode.type === "function") {
                    const ck = `${subKey}:${childNode.type.name || "anon"}`;
                    childSeen.add(ck);
                  }
                  return renderNode(childNode, inst.childInstances, subKey);
                };
                const out = subRender(rendered, compKey);
                for (const oldKey of prevChildKeys) {
                  if (!inst.childInstances.get(oldKey)) continue;
                  // Clean up any direct child component instances that were not visited in this pass
                }
                void childSeen;
                pendingEffects.push(inst);
                return out;
              }

              // Intrinsic HTML element
              const renderedChildren = [];
              for (let i = 0; i < node.children.length; i += 1) {
                const rc = renderNode(node.children[i], parentMap, `${pathKey}/${i}`);
                if (Array.isArray(rc)) renderedChildren.push(...rc);
                else if (rc !== null) renderedChildren.push(rc);
              }
              return {
                tag: node.type,
                props: node.props || {},
                children: renderedChildren,
              };
            };

            const prevKeys = Array.from(rootInstances.keys());
            const vnode = h(rootComponent, rootProps);
            rootTree = renderNode(vnode, rootInstances, "root");

            // Unmount any top/nested instances whose parent paths disappeared
            const pruneUnused = (map, activePrefixSet) => {
              for (const [k, inst] of Array.from(map.entries())) {
                if (!activePrefixSet.has(k)) {
                  unmountInstance(inst);
                  map.delete(k);
                } else {
                  pruneUnused(inst.childInstances, activePrefixSet);
                }
              }
            };
            void prevKeys;
            pruneUnused(rootInstances, seenKeys);

            // Flush scheduled effects synchronously in commit order
            for (const inst of pendingEffects) {
              if (inst.unmounted) continue;
              for (const slot of inst.hooks) {
                if (slot.kind === "effect" && slot.needsRun) {
                  slot.needsRun = false;
                  if (typeof slot.cleanup === "function") {
                    const clean = slot.cleanup;
                    slot.cleanup = null;
                    clean();
                  }
                  const cleanup = slot.pending();
                  slot.cleanup = typeof cleanup === "function" ? cleanup : null;
                }
              }
            }
          } while (queuedRender);
        } finally {
          isRendering = false;
        }
        return rootTree;
      },
      getTree: () => rootTree,
      unmount() {
        for (const inst of rootInstances.values()) {
          unmountInstance(inst);
        }
        rootInstances.clear();
        rootTree = null;
      },
    };

    return rootApi;
  }

  return { React, h, createRoot };
}

function findNodes(tree, predicate, out = []) {
  if (!tree) return out;
  if (Array.isArray(tree)) {
    for (const item of tree) findNodes(item, predicate, out);
    return out;
  }
  if (typeof tree === "object" && tree.tag) {
    if (predicate(tree)) out.push(tree);
    if (Array.isArray(tree.children)) {
      for (const ch of tree.children) findNodes(ch, predicate, out);
    }
  }
  return out;
}

function textContent(tree) {
  if (tree === null || tree === undefined) return "";
  if (typeof tree === "string" || typeof tree === "number") return String(tree);
  if (Array.isArray(tree)) return tree.map(textContent).join("");
  if (typeof tree === "object" && Array.isArray(tree.children)) {
    return tree.children.map(textContent).join("");
  }
  return "";
}

// ---------------------------------------------------------------------------
// 1. Packaging & Static Invariants
// ---------------------------------------------------------------------------

test("manifest complies with t3code-extensions apiVersion 7 rules", () => {
  const m = JSON.parse(read("plugin.json"));
  assert.equal(m.id, "agent-screen-time");
  assert.equal(m.apiVersion, 7);
  assert.ok(typeof m.name === "string" && m.name.trim().length > 0 && m.name.length <= 60);
  assert.match(m.version, /^\d+\.\d+\.\d+/);
  assert.ok(m.locales?.en?.name && m.locales?.en?.description);
  assert.deepEqual(m.permissions, ["ui", "agent"]);
  const webFiles = Array.isArray(m.entries?.web) ? m.entries.web : [m.entries?.web];
  assert.deepEqual(webFiles, ["logic.js", "storage.js", "ui.js", "web.js"]);
  const seen = new Set();
  for (const rel of [...webFiles, ...(m.entries?.styles ?? [])]) {
    assert.equal(seen.has(rel), false, `Duplicate entry path: ${rel}`);
    seen.add(rel);
    assert.match(rel, /^(?!\/)(?!.*\.\.)[\w./-]+$/);
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `Missing declared file: ${rel}`);
  }
});

test("concatenated entries.web compiles cleanly inside function(host) and has no ES module syntax", () => {
  const m = JSON.parse(read("plugin.json"));
  const webFiles = m.entries.web;
  const esModuleSyntax = /^\s*(?:import|export)\b/m;
  for (const rel of webFiles) {
    const src = read(rel);
    assert.equal(esModuleSyntax.test(src), false, `ES module syntax prohibited in ${rel}`);
  }
  const bundle = webFiles.map(read).join("\n;\n");
  const fn = new Function("host", `"use strict";\n${bundle}\n`);
  assert.equal(typeof fn, "function");
});

test("zero timers anywhere in production entries.web scripts", () => {
  const m = JSON.parse(read("plugin.json"));
  const banned = /\b(?:setInterval|setTimeout|setImmediate|requestAnimationFrame|requestIdleCallback)\b/;
  for (const rel of m.entries.web) {
    const src = read(rel);
    assert.equal(banned.test(src), false, `Found prohibited timer identifier in ${rel}`);
  }
});

test("styles.css uses T3 theme CSS variables and includes html.dark rules", () => {
  const css = read("styles.css");
  assert.ok(css.includes("var(--foreground)"));
  assert.ok(css.includes("var(--muted-foreground)"));
  assert.ok(css.includes("var(--border)"));
  assert.ok(css.includes("var(--muted)"));
  assert.ok(css.includes("html.dark"));
});

// ---------------------------------------------------------------------------
// 2. Logic: Identity & Route Parsing
// ---------------------------------------------------------------------------

test("parseThreadRouteHash handles encoded segments, query strings, and rejects settings routes", () => {
  assert.deepEqual(Logic.parseThreadRouteHash("#/local/thread-123"), {
    environmentId: "local",
    threadId: "thread-123",
  });
  assert.deepEqual(
    Logic.parseThreadRouteHash("#/env%3Aremote%2F1/thread%3Asub%3A99?tab=files#anchor"),
    {
      environmentId: "env:remote/1",
      threadId: "thread:sub:99",
    },
  );
  assert.deepEqual(Logic.parseThreadRouteHash("#/local/t-1/extra-segment"), {
    environmentId: "local",
    threadId: "t-1",
  });
  assert.equal(Logic.parseThreadRouteHash("#/settings"), null);
  assert.equal(Logic.parseThreadRouteHash("#/settings/extensions"), null);
  assert.equal(Logic.parseThreadRouteHash("#/"), null);
  assert.equal(Logic.parseThreadRouteHash("#/%E0%A4%A/bad-uri"), null);
  assert.equal(Logic.parseThreadRouteHash(""), null);
  assert.equal(Logic.parseThreadRouteHash(null), null);
});

test("parseThreadIdentity resolves colons safely without blind splitting", () => {
  // Colon-heavy threadId stripped via environmentId prefix
  const colonThread = Logic.parseThreadIdentity({
    threadKey: "env-1:thread:delegated-task:abc:123",
    environmentId: "env-1",
    projectId: "proj-9",
  });
  assert.deepEqual(colonThread, {
    key: "env-1/thread%3Adelegated-task%3Aabc%3A123",
    threadKey: "env-1:thread:delegated-task:abc:123",
    environmentId: "env-1",
    threadId: "thread:delegated-task:abc:123",
    projectId: "proj-9",
    openable: true,
  });

  // Missing environmentId recovered from routeHash even when both env and threadId contain colons
  const fromHash = Logic.parseThreadIdentity({
    threadKey: "ssh:box:1:agent:run:2",
    environmentId: null,
    projectId: "p1",
    routeHash: "#/ssh%3Abox%3A1/agent%3Arun%3A2?view=chat",
  });
  assert.deepEqual(fromHash, {
    key: "ssh%3Abox%3A1/agent%3Arun%3A2",
    threadKey: "ssh:box:1:agent:run:2",
    environmentId: "ssh:box:1",
    threadId: "agent:run:2",
    projectId: "p1",
    openable: true,
  });

  // Draft / unopenable fallback to raw:<threadKey>
  const draft = Logic.parseThreadIdentity({
    threadKey: "draft-pending-thread",
    environmentId: null,
    projectId: "p1",
    routeHash: "#/",
  });
  assert.deepEqual(draft, {
    key: "raw:draft-pending-thread",
    threadKey: "draft-pending-thread",
    environmentId: null,
    threadId: null,
    projectId: "p1",
    openable: false,
  });

  // Invalid / empty threadKey returns null
  assert.equal(Logic.parseThreadIdentity({ threadKey: "   ", environmentId: "local" }), null);
  assert.equal(Logic.parseThreadIdentity({ threadKey: null }), null);
  assert.equal(Logic.parseThreadIdentity(null), null);
});

// ---------------------------------------------------------------------------
// 3. Logic: Tracker State Machine Edge Cases
// ---------------------------------------------------------------------------

test("tracker engine defaults initialFocused/initialVisible to false and obeys single eligibility rule", () => {
  const commits = [];
  const engine = Logic.createTrackerEngine({
    onCommit: (c) => commits.push(c),
  });
  const owner = Symbol("o1");
  const idA = Logic.parseThreadIdentity({ threadKey: "local:t1", environmentId: "local" });

  // Not focused or visible by default -> must NOT open span
  engine.setTarget(owner, idA, "claude-opus-4-6", 1000, 0);
  assert.equal(engine.getState().openSpan, null);

  // Visible only -> still ineligible
  engine.setVisible(true, 2000, 1000);
  assert.equal(engine.getState().openSpan, null);

  // Focused + visible -> opens span at mono = 2000
  engine.setFocused(true, 3000, 2000);
  assert.notEqual(engine.getState().openSpan, null);
  assert.equal(engine.getLiveElapsedMs(3500, idA.key), 1500);
  assert.equal(engine.getLiveElapsedMs(3500, "local/other"), 0);

  // Sub-500ms span discarded on blur? Let's test 400ms first on a second span, commit 2500ms here
  engine.setFocused(false, 5500, 4500);
  assert.equal(commits.length, 1);
  assert.equal(commits[0].durationMs, 2500);
  assert.equal(commits[0].startedWallMs, 3000);
  assert.equal(commits[0].reason, "blur");
  assert.equal(commits[0].isNewVisit, true);

  // Sub-minSpanMs (< 500ms) glitch discarded
  engine.setFocused(true, 6000, 5000);
  engine.setFocused(false, 6499, 5499);
  assert.equal(commits.length, 1);
});

test("tracker owner tokens isolate concurrent overlay mount/unmount and mid-thread setModel", () => {
  const commits = [];
  const engine = Logic.createTrackerEngine({
    initialFocused: true,
    initialVisible: true,
    onCommit: (c) => commits.push(c),
  });
  const owner1 = Symbol("overlay-1");
  const owner2 = Symbol("overlay-2");
  const id1 = Logic.parseThreadIdentity({ threadKey: "local:t1", environmentId: "local" });
  const id2 = Logic.parseThreadIdentity({ threadKey: "local:t2", environmentId: "local" });

  engine.setTarget(owner1, id1, "model-a", 10_000, 0);
  // Mid-thread model change after 2000ms flushes model-a and continues visit on model-b
  engine.setModel(owner1, "model-b", 12_000, 2000);
  assert.equal(commits.length, 1);
  assert.equal(commits[0].model, "model-a");
  assert.equal(commits[0].durationMs, 2000);
  assert.equal(commits[0].reason, "model_change");
  assert.equal(commits[0].isNewVisit, true);

  // Stale owner setModel / clearTarget must be ignored once owner2 takes over
  engine.setTarget(owner2, id2, "model-c", 15_000, 5000);
  assert.equal(commits.length, 2);
  assert.equal(commits[1].key, id1.key);
  assert.equal(commits[1].model, "model-b");
  assert.equal(commits[1].durationMs, 3000);
  assert.equal(commits[1].isNewVisit, false); // continuation from model_change!

  // Late cleanup from owner1 must NOT clear owner2's active span!
  engine.setModel(owner1, "wrong-model", 16_000, 6000);
  engine.clearTarget(owner1, 16_500, 6500);
  assert.equal(engine.getState().openSpan?.key, id2.key);
  assert.equal(engine.getState().model, "model-c");

  engine.clearTarget(owner2, 19_000, 9000);
  assert.equal(commits.length, 3);
  assert.equal(commits[2].key, id2.key);
  assert.equal(commits[2].durationMs, 4000);
  assert.equal(commits[2].isNewVisit, true);

  // Sub-minSpanMs model resolution (e.g. model arrives 100ms after mount) must preserve isNewVisit: true
  engine.setTarget(owner2, id2, null, 20_000, 10_000);
  engine.setModel(owner2, "claude-opus-4-6", 20_100, 10_100); // 100ms < 500ms -> discarded
  engine.clearTarget(owner2, 25_100, 15_100);
  assert.equal(commits.length, 4);
  assert.equal(commits[3].model, "claude-opus-4-6");
  assert.equal(commits[3].durationMs, 5000);
  assert.equal(commits[3].isNewVisit, true);
});

test("tracker observe() handles system sleep / clock_jump at lastSeenMono and 5-min checkpoint keeping lastActivityMono", () => {
  const commits = [];
  const engine = Logic.createTrackerEngine({
    initialFocused: true,
    initialVisible: true,
    maxIdleCapMinutes: 30,
    onCommit: (c) => commits.push(c),
  });
  const owner = Symbol("o");
  const id = Logic.parseThreadIdentity({ threadKey: "local:t1", environmentId: "local" });

  // Start at wall=1_000_000, mono=0
  engine.setTarget(owner, id, "opus", 1_000_000, 0);
  // User active at 2 min (120_000)
  engine.noteActivity(1_120_000, 120_000);

  // Laptop sleeps 2 hours: wall jumps +7_200_000 while mono only advances +30_000 -> drift > 5000ms
  // Must close at lastSeenMono (120_000) with reason "clock_jump", then reopen at wake timestamp
  engine.noteActivity(8_350_000, 150_000);
  assert.equal(commits.length, 1);
  assert.equal(commits[0].reason, "clock_jump");
  assert.equal(commits[0].startedWallMs, 1_000_000);
  assert.equal(commits[0].durationMs, 120_000);
  assert.equal(commits[0].isNewVisit, true);

  // Now active from mono=150_000 (wall=8_350_000). Trigger 5-min checkpoint via setModel at +6 min (mono=510_000)
  // without human input since mono=150_000
  engine.setModel(owner, "sonnet", 8_710_000, 510_000);
  assert.equal(commits.length, 2);
  assert.equal(commits[1].reason, "checkpoint");
  assert.equal(commits[1].durationMs, 360_000);
  assert.equal(commits[1].isNewVisit, false);
  // Critical invariant: checkpoint + setModel preserved lastActivityMono at 150_000!
  assert.equal(engine.getState().openSpan.lastActivityMono, 150_000);

  // User remains completely idle until mono=150_000 + 40 min (2_550_000) and blurs.
  // Total human time since 150_000 must be capped to 30 min (1_800_000 total -> 1_440_000 remaining after 360_000 checkpoint)!
  engine.setFocused(false, 10_750_000, 2_550_000);
  assert.equal(commits.length, 3);
  assert.equal(commits[2].reason, "idle_capped");
  assert.equal(commits[2].durationMs, 1_440_000);
  assert.equal(commits[1].durationMs + commits[2].durationMs, 30 * 60_000);
});

test("noteActivity splits idle gap with default 5-min checkpoint, blocks non-human revival, and starts a new visit", () => {
  const commits = [];
  const engine = Logic.createTrackerEngine({
    initialFocused: true,
    initialVisible: true,
    maxIdleCapMinutes: 15,
    onCommit: (c) => commits.push(c),
  });
  const owner = Symbol("o");
  const id = Logic.parseThreadIdentity({ threadKey: "local:t1", environmentId: "local" });

  const t0 = 10_000_000;
  engine.setTarget(owner, id, "gpt-5", t0, 0);

  // User leaves screen unlocked; at 30m a non-human setModel/flush arrives -> caps at 15m and must NOT revive!
  const m30 = 30 * 60_000;
  engine.setModel(owner, "gpt-5.4", t0 + m30, m30);
  engine.flush("manual", t0 + m30 + 10_000, m30 + 10_000);
  engine.setIdleCapMinutes(30, t0 + m30 + 20_000, m30 + 20_000);
  assert.equal(commits.length, 1);
  assert.equal(commits[0].reason, "idle_capped");
  assert.equal(commits[0].durationMs, 15 * 60_000);
  assert.equal(commits[0].isNewVisit, true);
  assert.equal(engine.getState().openSpan, null);
  assert.equal(engine.getState().awaitingHumanResume, true);

  // User returns and types at mono = 45m -> human activity clears awaitingHumanResume and opens a fresh visit
  const m45 = 45 * 60_000;
  engine.noteActivity(t0 + m45, m45);
  assert.equal(engine.getState().awaitingHumanResume, false);
  assert.equal(engine.getState().openSpan.continuation, false);
  assert.equal(engine.getState().openSpan.lastActivityMono, m45);
  assert.equal(engine.getState().openSpan.model, "gpt-5.4");

  // Work 4 more minutes and blur -> 2nd visit committed!
  const m49 = 49 * 60_000;
  engine.setFocused(false, t0 + m49, m49);
  assert.equal(commits.length, 2);
  assert.equal(commits[1].durationMs, 4 * 60_000);
  assert.equal(commits[1].reason, "blur");
  assert.equal(commits[1].isNewVisit, true);
});

test("tracker catches onCommit errors and dispose() drops open span without committing", () => {
  let calls = 0;
  const engine = Logic.createTrackerEngine({
    initialFocused: true,
    initialVisible: true,
    onCommit: () => {
      calls += 1;
      throw new Error("storage exploded");
    },
  });
  const owner = Symbol("o");
  const id = Logic.parseThreadIdentity({ threadKey: "local:t1", environmentId: "local" });

  engine.setTarget(owner, id, "opus", 1000, 0);
  assert.doesNotThrow(() => engine.setFocused(false, 3000, 2000));
  assert.equal(calls, 1);

  // Reopen, then dispose -> must NOT call onCommit, and subsequent calls are no-ops
  engine.setFocused(true, 4000, 3000);
  assert.notEqual(engine.getState().openSpan, null);
  engine.dispose();
  assert.equal(calls, 1);
  assert.equal(engine.getState().openSpan, null);
  assert.equal(engine.getState().disposed, true);

  engine.clearTarget(owner, 8000, 7000);
  engine.setFocused(false, 9000, 8000);
  assert.equal(calls, 1);
});

// ---------------------------------------------------------------------------
// 4. Logic: DST-Safe Calendar & Hourly Splitting Across 4 Time Zones
// ---------------------------------------------------------------------------

test("DST & local calendar invariants across America/New_York, Europe/London, Australia/Lord_Howe, Pacific/Chatham, Asia/Shanghai", () => {
  const childScript = `
    "use strict";
    const assert = require("node:assert/strict");
    const Logic = require(${JSON.stringify(path.join(ROOT, "logic.js"))});
    const tz = process.env.TZ;

    function verifyInvariants(startMs, durMs) {
      const slices = Logic.splitSpanByLocalDay(startMs, durMs);
      const totalSlices = slices.reduce((acc, s) => acc + s.durationMs, 0);
      assert.equal(totalSlices, durMs, tz + ": slice sum mismatch");
      for (const s of slices) {
        const hSum = s.hourlyMs.reduce((a, b) => a + b, 0);
        const dSum = s.hourlyDeltas.reduce((a, [, ms]) => a + ms, 0);
        assert.equal(hSum, s.durationMs, tz + ": hourlyMs sum mismatch on " + s.day);
        assert.equal(dSum, s.durationMs, tz + ": hourlyDeltas sum mismatch on " + s.day);
      }
      return slices;
    }

    if (tz === "America/New_York") {
      // Spring-forward: 2026-03-08 01:30 EST -> 03:30 EDT (elapsed = 60 min; 02:xx skipped)
      const sfStart = new Date(2026, 2, 8, 1, 30, 0, 0).getTime();
      const sfSlices = verifyInvariants(sfStart, 60 * 60_000);
      assert.equal(sfSlices.length, 1);
      assert.equal(sfSlices[0].day, "2026-03-08");
      assert.equal(sfSlices[0].hourlyMs[1], 30 * 60_000);
      assert.equal(sfSlices[0].hourlyMs[2], 0);
      assert.equal(sfSlices[0].hourlyMs[3], 30 * 60_000);

      // Fall-back: 2026-11-01 00:30 EDT -> +3 hours (02:30 EST; 01:xx repeated twice = 120 min)
      const fbStart = new Date(2026, 10, 1, 0, 30, 0, 0).getTime();
      const fbSlices = verifyInvariants(fbStart, 180 * 60_000);
      assert.equal(fbSlices.length, 1);
      assert.equal(fbSlices[0].hourlyMs[0], 30 * 60_000);
      assert.equal(fbSlices[0].hourlyMs[1], 120 * 60_000);
      assert.equal(fbSlices[0].hourlyMs[2], 30 * 60_000);

      // Calendar dayRangeKeys across spring-forward and fall-back without duplicate/skipped days
      assert.deepEqual(Logic.dayRangeKeys("7d", "2026-03-10", []), [
        "2026-03-04", "2026-03-05", "2026-03-06", "2026-03-07", "2026-03-08", "2026-03-09", "2026-03-10",
      ]);
      assert.deepEqual(Logic.dayRangeKeys("7d", "2026-11-03", []), [
        "2026-10-28", "2026-10-29", "2026-10-30", "2026-10-31", "2026-11-01", "2026-11-02", "2026-11-03",
      ]);
    } else if (tz === "Europe/London") {
      // Spring-forward: 2026-03-29 00:30 GMT -> +60 min (02:30 BST; 01:xx skipped)
      const sfStart = new Date(2026, 2, 29, 0, 30, 0, 0).getTime();
      const sfSlices = verifyInvariants(sfStart, 60 * 60_000);
      assert.equal(sfSlices[0].hourlyMs[0], 30 * 60_000);
      assert.equal(sfSlices[0].hourlyMs[1], 0);
      assert.equal(sfSlices[0].hourlyMs[2], 30 * 60_000);

      // Fall-back: 2026-10-25 00:30 BST -> +180 min (02:30 GMT; 01:xx = 120 min)
      const fbStart = new Date(2026, 9, 25, 0, 30, 0, 0).getTime();
      const fbSlices = verifyInvariants(fbStart, 180 * 60_000);
      assert.equal(fbSlices[0].hourlyMs[0], 30 * 60_000);
      assert.equal(fbSlices[0].hourlyMs[1], 120 * 60_000);
      assert.equal(fbSlices[0].hourlyMs[2], 30 * 60_000);
    } else if (tz === "Australia/Lord_Howe") {
      // 30-min spring-forward: 2026-10-04 01:45 (+10:30) -> +60 min (03:15 +11:00; 02:00..02:29 skipped!)
      const sfStart = Date.UTC(2026, 9, 3, 15, 15, 0, 0); // 01:45 local (+10:30)
      const sfSlices = verifyInvariants(sfStart, 60 * 60_000);
      assert.equal(sfSlices.length, 1);
      assert.equal(sfSlices[0].day, "2026-10-04");
      assert.equal(sfSlices[0].hourlyMs[1], 15 * 60_000);
      assert.equal(sfSlices[0].hourlyMs[2], 30 * 60_000);
      assert.equal(sfSlices[0].hourlyMs[3], 15 * 60_000);

      // 30-min fall-back: 2026-04-05 01:15 (+11:00) -> +90 min (02:15 +10:30; hour 1 lasts 45m + 30m = 75m!)
      const fbStart = Date.UTC(2026, 3, 4, 14, 15, 0, 0); // 01:15 local (+11:00)
      const fbSlices = verifyInvariants(fbStart, 90 * 60_000);
      assert.equal(fbSlices.length, 1);
      assert.equal(fbSlices[0].day, "2026-04-05");
      assert.equal(fbSlices[0].hourlyMs[1], 75 * 60_000);
      assert.equal(fbSlices[0].hourlyMs[2], 15 * 60_000);
    } else if (tz === "Pacific/Chatham") {
      // 45-min offset spring-forward: 2026-09-27 02:15 (+12:45) -> +60 min (jumps 02:45 -> 03:45 +13:45, ends 04:15 +13:45)
      const sfStart = Date.UTC(2026, 8, 26, 13, 30, 0, 0);
      const sfSlices = verifyInvariants(sfStart, 60 * 60_000);
      assert.equal(sfSlices.length, 1);
      assert.equal(sfSlices[0].day, "2026-09-27");
      assert.equal(sfSlices[0].hourlyMs[2], 30 * 60_000);
      assert.equal(sfSlices[0].hourlyMs[3], 15 * 60_000);
      assert.equal(sfSlices[0].hourlyMs[4], 15 * 60_000);

      // 45-min offset fall-back: 2026-04-05 03:15 (+13:45) -> +120 min (jumps 03:45 -> 02:45 +12:45, ends 04:15 +12:45)
      // Re-enters hour 2 for 15m after 30m in hour 3, then 60m in hour 3, then 15m in hour 4!
      const fbStart = Date.UTC(2026, 3, 4, 13, 30, 0, 0);
      const fbSlices = verifyInvariants(fbStart, 120 * 60_000);
      assert.equal(fbSlices.length, 1);
      assert.equal(fbSlices[0].day, "2026-04-05");
      assert.equal(fbSlices[0].hourlyMs[2], 15 * 60_000);
      assert.equal(fbSlices[0].hourlyMs[3], 90 * 60_000);
      assert.equal(fbSlices[0].hourlyMs[4], 15 * 60_000);
    } else if (tz === "Asia/Shanghai") {
      // Cross-midnight multi-day span: 2026-06-01 23:50 -> +26h 25m (2026-06-03 02:15)
      const start = new Date(2026, 5, 1, 23, 50, 0, 0).getTime();
      const dur = (26 * 60 + 25) * 60_000;
      const slices = verifyInvariants(start, dur);
      assert.equal(slices.length, 3);
      assert.equal(slices[0].day, "2026-06-01");
      assert.equal(slices[0].durationMs, 10 * 60_000);
      assert.equal(slices[0].hourlyMs[23], 10 * 60_000);
      assert.equal(slices[1].day, "2026-06-02");
      assert.equal(slices[1].durationMs, 24 * 60 * 60_000);
      assert.equal(slices[2].day, "2026-06-03");
      assert.equal(slices[2].durationMs, 135 * 60_000);
      assert.equal(slices[2].hourlyMs[0], 60 * 60_000);
      assert.equal(slices[2].hourlyMs[1], 60 * 60_000);
      assert.equal(slices[2].hourlyMs[2], 15 * 60_000);
    }
  `;

  for (const tz of [
    "America/New_York",
    "Europe/London",
    "Australia/Lord_Howe",
    "Pacific/Chatham",
    "Asia/Shanghai",
  ]) {
    execFileSync(process.execPath, ["-e", childScript], {
      env: { ...process.env, TZ: tz },
      stdio: "pipe",
    });
  }
});

// ---------------------------------------------------------------------------
// 5. Logic: Aggregation, Formatting, and CSV/JSON Export
// ---------------------------------------------------------------------------

test("formatDuration rounds down strictly in zh and en", () => {
  assert.equal(Logic.formatDuration(0, "en"), "0s");
  assert.equal(Logic.formatDuration(0, "zh"), "0秒");
  assert.equal(Logic.formatDuration(-500, "en"), "0s");
  assert.equal(Logic.formatDuration(45_999, "en"), "45s");
  assert.equal(Logic.formatDuration(45_999, "zh"), "45秒");
  assert.equal(Logic.formatDuration(59_999, "en"), "59s");
  assert.equal(Logic.formatDuration(60_000, "en"), "1m");
  assert.equal(Logic.formatDuration(60_000, "zh"), "1分钟");
  assert.equal(Logic.formatDuration(12 * 60_000 + 59_000, "en"), "12m");
  assert.equal(Logic.formatDuration(12 * 60_000 + 59_000, "zh"), "12分钟");
  assert.equal(Logic.formatDuration(2 * 3_600_000 + 40_000, "en"), "2h");
  assert.equal(Logic.formatDuration(2 * 3_600_000 + 40_000, "zh"), "2小时");
  assert.equal(Logic.formatDuration(84 * 60_000 + 59_999, "en"), "1h 24m");
  assert.equal(Logic.formatDuration(84 * 60_000 + 59_999, "zh"), "1小时24分");
});

test("aggregateBuckets bounds daily average from first tracked day and ranks threads/projects/models", () => {
  const store = createMockStorage();
  // Commit on 2026-05-09 (60m) and 2026-05-10 (30m)
  const d1 = new Date(2026, 4, 9, 10, 0, 0, 0).getTime();
  const d2 = new Date(2026, 4, 10, 14, 0, 0, 0).getTime();

  Storage.commitSpan(store, {
    key: "local/t-1",
    model: "claude-opus-4-6",
    startedWallMs: d1,
    durationMs: 60 * 60_000,
    isNewVisit: true,
  });
  Storage.commitSpan(store, {
    key: "local/t-2",
    model: "gpt-5.4",
    startedWallMs: d2,
    durationMs: 30 * 60_000,
    isNewVisit: true,
  });

  const all = Storage.loadAllData(store);
  const agg30 = Logic.aggregateBuckets(
    all.buckets,
    all.meta,
    [
      { environmentId: "local", threadId: "t-1", projectId: "p-1", title: "Refactor Auth", model: "claude-opus-4-6" },
      { environmentId: "local", threadId: "t-2", projectId: "p-1", title: "Fix Tests", model: "gpt-5.4" },
    ],
    [{ environmentId: "local", projectId: "p-1", title: "Core Repo" }],
    {
      range: "30d",
      todayKey: "2026-05-10",
      indexedDays: all.index.days,
    },
  );

  // Even on 30d view, install started 2026-05-09 -> calendarDaysInRange = 2 (NOT 30!)
  assert.equal(agg30.totalMs, 90 * 60_000);
  assert.equal(agg30.calendarDaysInRange, 2);
  assert.equal(agg30.avgDailyMs, 45 * 60_000);
  assert.equal(agg30.activeDays, 2);
  assert.equal(agg30.threadCount, 2);
  assert.equal(agg30.dailySeries.length, 30);
  assert.equal(agg30.byThread[0].title, "Refactor Auth");
  assert.equal(agg30.byProject[0].title, "Core Repo");
  assert.equal(agg30.byModel[0].model, "claude-opus-4-6");
  assert.equal(agg30.byModel[1].model, "gpt-5.4");
});

test("buildCsvExport enforces UTF-8 BOM, CRLF, RFC 4180 quoting, and formula-injection neutralization", () => {
  const csv = Logic.buildCsvExport([
    {
      day: "2026-05-10",
      environmentId: "local",
      threadId: "t-1",
      projectId: "+proj",
      projectTitle: '-Proj, "Alpha"',
      threadTitle: "=SUM(1,2)\nSecond line",
      model: "@opus",
      ms: 90_000,
      visits: 2,
      firstAt: 1_700_000_000_000,
      lastAt: 1_700_000_090_000,
    },
    {
      day: "2026-05-10",
      environmentId: "\ttab-env",
      threadId: "\rcr-thread",
      projectId: "",
      projectTitle: "",
      threadTitle: "Normal Title",
      model: "gpt-5",
      ms: 30_000,
      visits: 1,
      firstAt: "",
      lastAt: "",
    },
  ]);

  assert.ok(csv.startsWith("\uFEFFday,environmentId,threadId,projectId,projectTitle,threadTitle,model,ms,minutes,visits,firstAt,lastAt\r\n"));
  // Verify CRLF record separators (Note: first row intentionally contains an embedded \n inside quotes)
  const records = csv.slice(1).split("\r\n");
  assert.equal(records.length, 3);
  assert.ok(records[1].includes(`"'+proj"`));
  assert.ok(records[1].includes(`"'-Proj, ""Alpha"""`));
  assert.ok(records[1].includes(`"'=SUM(1,2)\nSecond line"`));
  assert.ok(records[1].includes(`"'@opus"`));
  assert.ok(records[1].includes(`,90000,1.5,2,`));
  assert.ok(records[2].includes(`"'\ttab-env"`));
  assert.ok(records[2].includes(`"'\rcr-thread"`));
});

// ---------------------------------------------------------------------------
// 6. Storage: <=1 Write/Commit, Immutability, LRU Meta, Retention & Repair
// ---------------------------------------------------------------------------

test("storage commitSpan performs 1 write per normal same-day commit and credits visits only to start day of non-continuation", () => {
  const store = createMockStorage();
  const sameDayStart = new Date(2026, 5, 15, 10, 0, 0, 0).getTime();

  // First commit of a brand new day: writes day:2026-06-15 + index (2 writes)
  Storage.commitSpan(store, {
    key: "local/t-1",
    model: "opus",
    startedWallMs: sameDayStart,
    durationMs: 60_000,
    isNewVisit: true,
  });
  assert.equal(store.writes.length, 2);

  // Subsequent commits on the SAME day: strictly 1 write (day bucket ONLY, index untouched!)
  store.resetWriteCount();
  Storage.commitSpan(store, {
    key: "local/t-1",
    model: "opus",
    startedWallMs: sameDayStart + 120_000,
    durationMs: 60_000,
    isNewVisit: false, // continuation -> 0 visits added
  });
  assert.equal(store.writes.length, 1);
  assert.equal(store.writes[0].key, "day:2026-06-15");

  store.resetWriteCount();
  Storage.commitSpan(store, {
    key: "local/t-2",
    model: "sonnet",
    startedWallMs: sameDayStart + 300_000,
    durationMs: 45_000,
    isNewVisit: true,
  });
  assert.equal(store.writes.length, 1);
  assert.equal(store.writes[0].key, "day:2026-06-15");

  const bucket = Storage.getDayBucket(store, "2026-06-15");
  assert.equal(bucket.commits, 3);
  assert.equal(bucket.threads["local/t-1"].ms, 120_000);
  assert.equal(bucket.threads["local/t-1"].visits, 1);
  assert.equal(bucket.threads["local/t-2"].visits, 1);

  // Cross-midnight commit credits visit ONLY to start day (2026-06-15), 0 visits to 2026-06-16
  const crossStart = new Date(2026, 5, 15, 23, 55, 0, 0).getTime();
  Storage.commitSpan(store, {
    key: "local/t-1",
    model: "opus",
    startedWallMs: crossStart,
    durationMs: 15 * 60_000,
    isNewVisit: true,
  });
  assert.equal(Storage.getDayBucket(store, "2026-06-15").threads["local/t-1"].visits, 2);
  assert.equal(Storage.getDayBucket(store, "2026-06-16").threads["local/t-1"].visits, 0);
  assert.equal(Storage.getDayBucket(store, "2026-06-16").threads["local/t-1"].ms, 10 * 60_000);
});

test("storage reads are immutable, corrupted shapes repair without throwing, and meta enforces 500 LRU + 1-write batch sync", () => {
  const store = createMockStorage({
    prefs: { trackingEnabled: "bad", showCornerPill: true, retentionDays: 999, maxIdleCapMinutes: -5 },
    index: { version: 99, days: ["2026-06-10", "not-a-date", "2026-06-09", "2026-06-10"] },
    "day:2026-06-10": { totalMs: -10, commits: "nan", threads: "corrupt", models: null, hourlyMs: [1000, "bad"] },
    meta: "corrupted-meta",
  });

  const prefs = Storage.getPrefs(store);
  assert.deepEqual(prefs, {
    trackingEnabled: true,
    showCornerPill: true,
    retentionDays: 90,
    maxIdleCapMinutes: 30,
  });

  const idx = Storage.getIndex(store);
  assert.deepEqual(idx, { version: 1, days: ["2026-06-09", "2026-06-10"] });
  idx.days.push("2099-01-01");
  assert.deepEqual(Storage.getIndex(store).days, ["2026-06-09", "2026-06-10"]);

  const repairedBucket = Storage.getDayBucket(store, "2026-06-10");
  assert.equal(repairedBucket.totalMs, 1000);
  assert.equal(repairedBucket.hourlyMs.length, 24);
  assert.equal(repairedBucket.hourlyMs[0], 1000);
  repairedBucket.hourlyMs[0] = 999_999;
  assert.equal(Storage.getDayBucket(store, "2026-06-10").hourlyMs[0], 1000);

  // Meta LRU eviction at 500 + zero-write on unchanged upsert
  store.data.delete("meta");
  store.resetWriteCount();
  for (let i = 0; i < 505; i += 1) {
    Storage.upsertThreadMeta(store, `local/t-${i}`, {
      environmentId: "local",
      threadId: `t-${i}`,
      projectId: "p-1",
      model: "opus",
    });
  }
  const metaAfter505 = Storage.getMetaMap(store);
  const metaKeys = Object.keys(metaAfter505);
  assert.equal(metaKeys.length, 500);
  assert.equal("local/t-0" in metaAfter505, false);
  assert.equal("local/t-4" in metaAfter505, false);
  assert.equal("local/t-5" in metaAfter505, true);
  assert.equal("local/t-504" in metaAfter505, true);

  // Calling upsertThreadMeta again with identical fields -> 0 writes
  store.resetWriteCount();
  assert.equal(
    Storage.upsertThreadMeta(store, "local/t-504", {
      environmentId: "local",
      threadId: "t-504",
      projectId: "p-1",
      model: "opus",
    }),
    false,
  );
  assert.equal(store.writes.length, 0);

  // batchSyncMetaTitles updates multiple entries in AT MOST 1 write, then 0 writes when repeated
  const synced = Storage.batchSyncMetaTitles(
    store,
    [
      { environmentId: "local", threadId: "t-503", projectId: "p-1", title: "Thread 503" },
      { environmentId: "local", threadId: "t-504", projectId: "p-1", title: "Thread 504" },
    ],
    [{ environmentId: "local", projectId: "p-1", title: "My Project" }],
  );
  assert.equal(synced, true);
  assert.equal(store.writes.length, 1);
  assert.equal(Storage.getMetaMap(store)["local/t-504"].title, "Thread 504");
  assert.equal(Storage.getMetaMap(store)["local/t-504"].projectTitle, "My Project");

  store.resetWriteCount();
  assert.equal(
    Storage.batchSyncMetaTitles(
      store,
      [
        { environmentId: "local", threadId: "t-503", projectId: "p-1", title: "Thread 503" },
        { environmentId: "local", threadId: "t-504", projectId: "p-1", title: "Thread 504" },
      ],
      [{ environmentId: "local", projectId: "p-1", title: "My Project" }],
    ),
    false,
  );
  assert.equal(store.writes.length, 0);
});

test("reconcileOnStartup recovers unindexed orphan day buckets, prunes expired days, and clearAllData preserves prefs", async () => {
  const store = createMockStorage();
  await Storage.setPrefs(store, { showCornerPill: true, retentionDays: 30 });

  // Seed an orphan recent bucket (not in index!) and an expired bucket (>30d old)
  store.data.set("index", { version: 1, days: ["2026-04-01"] });
  store.data.set("day:2026-04-01", { day: "2026-04-01", totalMs: 5000, commits: 1, threads: {}, models: {}, hourlyMs: new Array(24).fill(0) });
  store.data.set("day:2026-05-18", { day: "2026-05-18", totalMs: 9000, commits: 1, threads: {}, models: {}, hourlyMs: new Array(24).fill(0) });

  const res = Storage.reconcileOnStartup(store, "2026-05-20", 30);
  assert.deepEqual(res.recoveredDays, ["2026-05-18"]);
  assert.deepEqual(res.prunedDays, ["2026-04-01"]);
  assert.equal(Storage.getDayBucket(store, "2026-04-01"), null);
  assert.deepEqual(Storage.getIndex(store).days, ["2026-05-18"]);

  assert.equal(Storage.countExpiredDays(store, "2026-06-25", 30), 1);
  assert.equal(Storage.countExpiredDays(store, "2026-06-25", 0), 0);

  await Storage.clearAllData(store);
  assert.deepEqual(Storage.getIndex(store).days, []);
  assert.equal(Storage.getDayBucket(store, "2026-05-18"), null);
  assert.equal(Storage.getPrefs(store).showCornerPill, true);
});

// ---------------------------------------------------------------------------
// 7. End-to-End Mock-Host Bundle Execution, Runtime Zero-Timer Spy & UI Tests
// ---------------------------------------------------------------------------

test("end-to-end mock host lifecycle: 0 runtime timers, 0 streaming writes, full Settings UI & clean teardown", async () => {
  const m = JSON.parse(read("plugin.json"));
  const bundle = m.entries.web.map(read).join("\n;\n");
  const activateExtension = new Function("host", `"use strict";\n${bundle}\n`);

  // Save globals to restore cleanly after test
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const origURL = globalThis.URL;
  const origBlob = globalThis.Blob;
  const origDateNow = Date.now;
  const origPerfNow = performance.now;
  const origNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");

  const timerFns = ["setInterval", "setTimeout", "setImmediate", "requestAnimationFrame", "requestIdleCallback"];
  const savedTimers = {};
  let scheduledTimersCount = 0;

  for (const fnName of timerFns) {
    savedTimers[fnName] = globalThis[fnName];
    globalThis[fnName] = () => {
      scheduledTimersCount += 1;
      throw new Error(`Prohibited runtime timer call: ${fnName}`);
    };
  }

  let fakeWall = new Date(2026, 6, 15, 14, 0, 0, 0).getTime();
  let fakeMono = 1000;
  Date.now = () => fakeWall;
  performance.now = () => fakeMono;

  const advanceClock = (ms) => {
    fakeWall += ms;
    fakeMono += ms;
  };

  const winListeners = new Map();
  const docListeners = new Map();
  let docFocused = true;
  let docVisibility = "visible";
  const createdUrls = [];
  const revokedUrls = [];
  const clickedDownloads = [];
  let clipboardText = null;

  globalThis.window = {
    location: { hash: "#/local/thread-main" },
    addEventListener(evt, fn) {
      if (!winListeners.has(evt)) winListeners.set(evt, new Set());
      winListeners.get(evt).add(fn);
    },
    removeEventListener(evt, fn) {
      winListeners.get(evt)?.delete(fn);
    },
    dispatch(evt) {
      for (const fn of Array.from(winListeners.get(evt) || [])) fn();
    },
  };

  globalThis.document = {
    hasFocus: () => docFocused,
    get visibilityState() {
      return docVisibility;
    },
    body: {
      appendChild(el) {
        el.parentNode = globalThis.document.body;
      },
      removeChild(el) {
        el.parentNode = null;
      },
    },
    createElement(tag) {
      return {
        tag,
        style: {},
        parentNode: null,
        click() {
          clickedDownloads.push({ href: this.href, download: this.download });
        },
      };
    },
    addEventListener(evt, fn, opts) {
      if (!docListeners.has(evt)) docListeners.set(evt, new Map());
      docListeners.get(evt).set(fn, opts);
    },
    removeEventListener(evt, fn) {
      docListeners.get(evt)?.delete(fn);
    },
    dispatch(evt) {
      for (const fn of Array.from(docListeners.get(evt)?.keys() || [])) fn();
    },
  };

  globalThis.Blob = class MockBlob {
    constructor(parts, opts) {
      this.content = parts.join("");
      this.type = opts?.type || "";
    }
  };
  globalThis.URL = {
    createObjectURL(blob) {
      const u = `blob:t3x-test/${createdUrls.length + 1}`;
      createdUrls.push({ url: u, content: blob.content });
      return u;
    },
    revokeObjectURL(u) {
      revokedUrls.push(u);
    },
  };
  Object.defineProperty(globalThis, "navigator", {
    value: {
      clipboard: {
        async writeText(txt) {
          clipboardText = txt;
        },
      },
    },
    configurable: true,
  });

  try {
    const mini = createMiniReact();
    const storage = createMockStorage();
    const slots = new Map();
    let registeredSettings = null;
    let useThreadsCalls = 0;
    let openSettingsCalls = 0;
    const openedThreads = [];
    const toasts = [];
    const confirmPrompts = [];
    let nextConfirmResult = true;
    let shouldOpenThrow = false;
    let currentLang = "en";

    const liveThreads = [
      {
        environmentId: "local",
        threadId: "thread-main",
        projectId: "proj-1",
        title: "Build Screen Time Extension",
        model: "claude-opus-4-6",
      },
      {
        environmentId: "local",
        threadId: "thread-second",
        projectId: "proj-1",
        title: "Audit Storage Layer",
        model: "gpt-5.4",
      },
    ];
    const liveProjects = [
      { environmentId: "local", projectId: "proj-1", title: "agentscreentime" },
    ];

    const host = {
      React: mini.React,
      h: mini.h,
      storage,
      useLang: () => currentLang,
      t: (zh, en) => (currentLang === "en" ? en : zh),
      openSettings: () => {
        openSettingsCalls += 1;
      },
      confirm: async (message, opts) => {
        confirmPrompts.push({ message, opts });
        return nextConfirmResult;
      },
      agent: {
        useThreads(opts) {
          useThreadsCalls += 1;
          assert.equal(opts?.allEnvironments, true);
          return liveThreads;
        },
        useProjects(opts) {
          assert.equal(opts?.allEnvironments, true);
          return liveProjects;
        },
        open(target) {
          if (shouldOpenThrow) throw new Error("router failed");
          openedThreads.push(target);
        },
      },
      register(slot, Comp) {
        slots.set(slot, Comp);
        return () => slots.delete(slot);
      },
      settings(Comp) {
        registeredSettings = Comp;
        return () => {
          registeredSettings = null;
        };
      },
    };

    const disposeExtension = activateExtension(host);
    assert.equal(typeof disposeExtension, "function");
    assert.equal(typeof slots.get("chat.overlay"), "function");
    assert.equal(typeof registeredSettings, "function");

    // Verify strictly NO pointermove / mousemove listeners, and passive capture on activity events
    assert.equal(docListeners.has("pointermove"), false);
    assert.equal(docListeners.has("mousemove"), false);
    assert.equal(winListeners.has("pointermove"), false);
    for (const evt of ["pointerdown", "keydown", "wheel", "touchstart"]) {
      const entries = Array.from(docListeners.get(evt)?.values() || []);
      assert.equal(entries.length, 1);
      assert.deepEqual(entries[0], { capture: true, passive: true });
    }

    const Overlay = slots.get("chat.overlay");
    const mainRoot = mini.createRoot();
    const sideRoot = mini.createRoot();

    // Mount main chat overlay -> default showCornerPill: false renders null!
    const treeDefault = mainRoot.mount(Overlay, {
      threadKey: "local:thread-main",
      environmentId: "local",
      projectId: "proj-1",
      embedded: false,
      model: "claude-opus-4-6",
      driver: "claude",
      working: false,
    });
    assert.equal(treeDefault, null);
    assert.equal(useThreadsCalls, 0, "chat.overlay must NEVER call useThreads");
    assert.equal(storage.writes.length, 1); // initial meta upsert only

    // Mount & unmount embedded side chat -> must render null and NEVER interrupt main thread span
    advanceClock(5000);
    assert.equal(
      sideRoot.mount(Overlay, {
        threadKey: "local:side-chat",
        environmentId: "local",
        projectId: "proj-1",
        embedded: true,
        model: "claude-haiku",
      }),
      null,
    );
    advanceClock(5000);
    sideRoot.unmount();

    // 50 streaming re-renders with changing tokens/working status -> ZERO storage writes!
    storage.resetWriteCount();
    for (let i = 1; i <= 50; i += 1) {
      advanceClock(200);
      mainRoot.update({
        threadKey: "local:thread-main",
        environmentId: "local",
        projectId: "proj-1",
        embedded: false,
        model: "claude-opus-4-6",
        driver: "claude",
        working: true,
        runStatus: "running",
        context: { usedTokens: i * 1000, maxTokens: 200_000, usedPercentage: i * 0.5 },
      });
    }
    assert.equal(storage.writes.length, 0, "0 storage writes during agent streaming re-renders");

    // User input activity + hashchange away to #/settings/extensions closes & commits the 20s span!
    globalThis.document.dispatch("keydown");
    globalThis.window.location.hash = "#/settings/extensions";
    globalThis.window.dispatch("hashchange");

    const todayKey = Logic.localDayKey(fakeWall);
    const bucketAfterRouteLeave = Storage.getDayBucket(storage, todayKey);
    assert.equal(bucketAfterRouteLeave.totalMs, 20_000);
    assert.equal(bucketAfterRouteLeave.threads["local/thread-main"].visits, 1);

    // Return to draft route, switch to draft (non-openable) thread, then blur
    globalThis.window.location.hash = "#/draft/draft-only-session";
    globalThis.window.dispatch("hashchange");
    mainRoot.update({
      threadKey: "draft-only-session",
      environmentId: null,
      projectId: "proj-1",
      embedded: false,
      model: "gpt-5.4",
    });
    advanceClock(15_000);
    globalThis.window.dispatch("blur");
    docFocused = false;
    assert.equal(Storage.getDayBucket(storage, todayKey).totalMs, 35_000);

    // Refocus on thread-main and enable CornerPill via prefs
    globalThis.window.location.hash = "#/local/thread-main";
    globalThis.window.dispatch("hashchange");
    docFocused = true;
    globalThis.window.dispatch("focus");
    mainRoot.update({
      threadKey: "local:thread-main",
      environmentId: "local",
      projectId: "proj-1",
      embedded: false,
      model: "claude-opus-4-6",
    });
    advanceClock(40_000);
    await Storage.setPrefs(storage, { showCornerPill: true });

    // Re-render overlay to read live elapsed (20s saved + 40s live = 1m!)
    const pillTree = mainRoot.rerender();
    assert.equal(pillTree.tag, "button");
    assert.equal(textContent(pillTree), "1m");
    pillTree.props.onClick();
    assert.equal(openSettingsCalls, 1);

    // Flush active span on pagehide before inspecting Settings dashboard
    globalThis.window.dispatch("pagehide");
    assert.equal(Storage.getDayBucket(storage, todayKey).totalMs, 75_000);

    // Render Settings Dashboard with native T3 ui components
    const mockUi = {
      Section: ({ title, children }) => mini.h("section", { "data-section": title }, children),
      Row: ({ title, control }) => mini.h("div", { "data-row": title }, control),
      Switch: (props) => mini.h("button", { "data-switch": props["aria-label"], checked: props.checked, onClick: () => props.onCheckedChange(!props.checked) }),
      Button: (props) => mini.h("button", { "data-btn": true, variant: props.variant, disabled: props.disabled, onClick: props.onClick }, props.children),
      Badge: (props) => mini.h("span", { "data-badge": true }, props.children),
      Select: (props) => mini.h("div", { "data-select": true, value: props.value, onValueChange: props.onValueChange }, props.children),
      SelectTrigger: (props) => mini.h("button", { "data-select-trigger": props["aria-label"] }, props.children),
      SelectValue: (props) => mini.h("span", { "data-select-value": true }, props.children),
      SelectPopup: (props) => mini.h("div", { "data-select-popup": true }, props.children),
      SelectItem: (props) => mini.h("div", { "data-select-item": props.value }, props.children),
      toast: {
        add(item) {
          toasts.push(item);
        },
      },
    };

    const settingsRoot = mini.createRoot();
    const settingsTree = settingsRoot.mount(registeredSettings, { ui: mockUi });
    assert.ok(useThreadsCalls >= 1, "Settings calls useThreads({ allEnvironments: true })");
    assert.equal(Storage.getMetaMap(storage)["local/thread-main"].title, "Build Screen Time Extension");

    // Verify openable row click opens thread & catches open() errors gracefully, while draft row says Draft / unavailable
    const fullText = textContent(settingsTree);
    assert.ok(fullText.includes("Build Screen Time Extension"));
    assert.ok(fullText.includes("Draft / unavailable"));

    const clickableRows = findNodes(settingsTree, (n) =>
      typeof n.props?.className === "string" && n.props.className.includes("t3x-st-item is-clickable"),
    );
    assert.equal(clickableRows.length, 1);
    clickableRows[0].props.onClick();
    assert.deepEqual(openedThreads, [{ environmentId: "local", threadId: "thread-main" }]);

    shouldOpenThrow = true;
    assert.doesNotThrow(() => clickableRows[0].props.onClick());
    assert.equal(toasts[toasts.length - 1]?.type, "error");
    shouldOpenThrow = false;

    // Test Range Today (24 hourly bars) & Group tabs (Projects / Models)
    const tabButtons = findNodes(settingsTree, (n) => n.props?.role === "tab");
    const todayTab = tabButtons.find((b) => textContent(b) === "Today");
    todayTab.props.onClick();
    const hourlyBars = findNodes(settingsRoot.getTree(), (n) => n.props?.className === "t3x-st-bar-col");
    assert.equal(hourlyBars.length, 24);

    const projectsTab = findNodes(settingsRoot.getTree(), (n) => n.props?.role === "tab").find(
      (b) => textContent(b) === "Projects",
    );
    projectsTab.props.onClick();
    assert.ok(textContent(settingsRoot.getTree()).includes("agentscreentime"));

    const modelsTab = findNodes(settingsRoot.getTree(), (n) => n.props?.role === "tab").find(
      (b) => textContent(b) === "Models",
    );
    modelsTab.props.onClick();
    assert.ok(textContent(settingsRoot.getTree()).includes("claude-opus-4-6"));

    // Test Export JSON + Export CSV revoking previous Blob URL with 0 timers
    const exportBtns = findNodes(settingsRoot.getTree(), (n) => n.props?.["data-btn"] === true);
    const exportJsonBtn = exportBtns.find((b) => textContent(b) === "Export JSON");
    const exportCsvBtn = exportBtns.find((b) => textContent(b) === "Export CSV");
    await exportJsonBtn.props.onClick();
    assert.equal(createdUrls.length, 1);
    assert.equal(revokedUrls.length, 0);
    assert.equal(JSON.parse(createdUrls[0].content).schema, 1);

    await exportCsvBtn.props.onClick();
    assert.equal(createdUrls.length, 2);
    assert.deepEqual(revokedUrls, [createdUrls[0].url], "Previous export Blob URL revoked immediately");
    assert.ok(createdUrls[1].content.startsWith("\uFEFFday,environmentId,"));

    // Test Export Tier 2 (clipboard) and Tier 3 (textarea) fallbacks
    globalThis.Blob = undefined;
    await exportJsonBtn.props.onClick();
    assert.ok(clipboardText && clipboardText.includes('"schema": 1'));

    Object.defineProperty(globalThis, "navigator", { value: {}, configurable: true });
    await exportCsvBtn.props.onClick();
    const fallbackTextarea = findNodes(settingsRoot.getTree(), (n) => n.tag === "textarea");
    assert.equal(fallbackTextarea.length, 1);
    assert.ok(fallbackTextarea[0].props.value.startsWith("\uFEFFday,"));

    // Test destructive retention reduction confirmation when old days would be pruned
    const oldDay = Logic.shiftLocalDayKey(todayKey, -45);
    storage.data.set("index", { version: 1, days: [oldDay, todayKey] });
    storage.data.set(`day:${oldDay}`, { day: oldDay, totalMs: 5000, commits: 1, threads: {}, models: {}, hourlyMs: new Array(24).fill(0) });
    settingsRoot.rerender();

    const selects = findNodes(settingsRoot.getTree(), (n) => n.props?.["data-select"] === true);
    const retentionSelect = selects[1];
    nextConfirmResult = false; // Cancel destructive retention reduction
    await retentionSelect.props.onValueChange("30");
    assert.equal(confirmPrompts.length, 1);
    assert.equal(confirmPrompts[0].opts?.variant, "destructive");
    assert.notEqual(Storage.getDayBucket(storage, oldDay), null, "Canceled confirm keeps old days");

    nextConfirmResult = true; // Confirm retention reduction
    await retentionSelect.props.onValueChange("30");
    assert.equal(Storage.getDayBucket(storage, oldDay), null, "Confirmed retention reduction prunes expired days");

    // Test Clear History destructive confirmation
    const clearBtn = findNodes(settingsRoot.getTree(), (n) => n.props?.["data-btn"] === true).find(
      (b) => textContent(b) === "Clear History",
    );
    await clearBtn.props.onClick();
    assert.deepEqual(Storage.getIndex(storage).days, []);
    assert.equal(Storage.getPrefs(storage).showCornerPill, true, "Preferences preserved after Clear History");

    // Simulate host deactivate(): life.alive = false BEFORE calling disposer, then React unmounts asynchronously
    globalThis.window.dispatch("pageshow");
    advanceClock(5000);
    storage.setAlive(false);
    storage.resetWriteCount();

    disposeExtension();
    assert.equal(storage.writes.length, 0, "Disposer drops open span without calling host.storage.set");
    assert.ok(revokedUrls.includes(createdUrls[1].url), "Disposer revokes active export Blob URL");

    // Async React unmounts after deactivate() must be clean no-ops
    mainRoot.unmount();
    settingsRoot.unmount();
    assert.equal(storage.writes.length, 0);

    // Every single window & document listener and storage subscription removed
    for (const [evt, set] of winListeners.entries()) {
      assert.equal(set.size, 0, `Leaked window listener for ${evt}`);
    }
    for (const [evt, map] of docListeners.entries()) {
      assert.equal(map.size, 0, `Leaked document listener for ${evt}`);
    }
    assert.equal(storage.activeSubscriberCount(), 0);
    assert.equal(scheduledTimersCount, 0);
  } finally {
    globalThis.window = origWindow;
    globalThis.document = origDocument;
    globalThis.URL = origURL;
    globalThis.Blob = origBlob;
    Date.now = origDateNow;
    performance.now = origPerfNow;
    if (origNavigatorDesc) {
      Object.defineProperty(globalThis, "navigator", origNavigatorDesc);
    }
    for (const fnName of timerFns) {
      globalThis[fnName] = savedTimers[fnName];
    }
  }
});

// ---------------------------------------------------------------------------
// 8. Codex Adversarial Review Coverage Additions (Groups 1 - 4)
// ---------------------------------------------------------------------------

test("Codex Group 1: history.pushState/replaceState + popstate behind Settings, delayed overlay handoff, and #/draft/<id> tracking", () => {
  const m = JSON.parse(read("plugin.json"));
  const bundle = m.entries.web.map(read).join("\n;\n");
  const activateExtension = new Function("host", `"use strict";\n${bundle}\n`);

  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const origDateNow = Date.now;
  const origPerfNow = performance.now;

  let fakeWall = new Date(2026, 7, 10, 10, 0, 0, 0).getTime();
  let fakeMono = 5000;
  Date.now = () => fakeWall;
  performance.now = () => fakeMono;
  const advance = (ms) => {
    fakeWall += ms;
    fakeMono += ms;
  };

  const winListeners = new Map();
  const docListeners = new Map();
  const applyUrlToLocation = (url) => {
    if (typeof url !== "string") return;
    if (url.startsWith("#")) {
      globalThis.window.location.hash = url;
    } else {
      const hashIdx = url.indexOf("#");
      if (hashIdx >= 0) {
        globalThis.window.location.pathname = url.slice(0, hashIdx) || "/";
        globalThis.window.location.hash = url.slice(hashIdx);
      } else {
        globalThis.window.location.pathname = url || "/";
        globalThis.window.location.hash = "";
      }
    }
  };

  const basePushState = function pushState(_state, _title, url) {
    applyUrlToLocation(url);
  };
  const baseReplaceState = function replaceState(_state, _title, url) {
    applyUrlToLocation(url);
  };

  globalThis.window = {
    location: { pathname: "/", hash: "#/local/thread-a" },
    history: {
      pushState: basePushState,
      replaceState: baseReplaceState,
    },
    addEventListener(evt, fn) {
      if (!winListeners.has(evt)) winListeners.set(evt, new Set());
      winListeners.get(evt).add(fn);
    },
    removeEventListener(evt, fn) {
      winListeners.get(evt)?.delete(fn);
    },
    dispatch(evt) {
      for (const fn of Array.from(winListeners.get(evt) || [])) fn();
    },
  };

  globalThis.document = {
    hasFocus: () => true,
    visibilityState: "visible",
    addEventListener(evt, fn, opts) {
      if (!docListeners.has(evt)) docListeners.set(evt, new Map());
      docListeners.get(evt).set(fn, opts);
    },
    removeEventListener(evt, fn) {
      docListeners.get(evt)?.delete(fn);
    },
    dispatch(evt) {
      for (const fn of Array.from(docListeners.get(evt)?.keys() || [])) fn();
    },
  };

  try {
    const mini = createMiniReact();
    const storage = createMockStorage();
    const slots = new Map();
    let registeredSettings = null;

    const host = {
      React: mini.React,
      h: mini.h,
      storage,
      useLang: () => "en",
      t: (_zh, en) => en,
      agent: {
        useThreads: () => [],
        useProjects: () => [],
      },
      register(slot, Comp) {
        slots.set(slot, Comp);
        return () => slots.delete(slot);
      },
      settings(Comp) {
        registeredSettings = Comp;
        return () => {
          registeredSettings = null;
        };
      },
    };

    const dispose = activateExtension(host);
    assert.notEqual(globalThis.window.history.pushState, basePushState);
    assert.notEqual(globalThis.window.history.replaceState, baseReplaceState);
    assert.equal(winListeners.get("popstate")?.size, 1);
    assert.equal(winListeners.get("hashchange")?.size, 1);

    const Overlay = slots.get("chat.overlay");
    const overlayRoot = mini.createRoot();
    const settingsRoot = mini.createRoot();
    const todayKey = Logic.localDayKey(fakeWall);

    // 1. Mount Thread A on #/local/thread-a -> 1 meta write, 0 day writes while open
    storage.resetWriteCount();
    overlayRoot.mount(Overlay, {
      threadKey: "local:thread-a",
      environmentId: "local",
      projectId: "proj-1",
      model: "claude-opus-4-6",
      driver: "claude",
    });
    assert.equal(storage.writes.length, 1);
    assert.equal(storage.writes[0].key, "meta");

    // 2. Spend 10s on Thread A, then navigate to Settings via history.pushState (NO hashchange!)
    // while keeping Thread A's overlay mounted in the background.
    storage.resetWriteCount();
    advance(10_000);
    globalThis.window.history.pushState(null, "", "#/settings/extensions");

    let bucket = Storage.getDayBucket(storage, todayKey);
    assert.equal(bucket.threads["local/thread-a"].ms, 10_000);
    assert.equal(bucket.threads["local/thread-a"].visits, 1);
    assert.equal(storage.writes.length, 2); // first commit of day writes day:* + index

    // 3. Stay in Settings for 25s with keyboard activity & mounted Settings panel -> 0 writes, 0ms added!
    storage.resetWriteCount();
    settingsRoot.mount(registeredSettings, {});
    advance(15_000);
    globalThis.document.dispatch("keydown");
    advance(10_000);
    settingsRoot.unmount();
    assert.equal(storage.writes.length, 0);
    assert.equal(Storage.getDayBucket(storage, todayKey).threads["local/thread-a"].ms, 10_000);

    // 4. Delayed overlay handoff: router replaceState navigates to #/local/thread-b 7s BEFORE React updates overlay props!
    globalThis.window.history.replaceState(null, "", "#/local/thread-b");
    advance(7_000);
    // Still-mounted Thread A overlay must NOT be opened or credited during the 7s handoff!
    assert.equal(storage.writes.length, 0);
    assert.equal(Storage.getDayBucket(storage, todayKey).threads["local/thread-a"].ms, 10_000);
    assert.equal(Storage.getDayBucket(storage, todayKey).threads["local/thread-a"].visits, 1);

    // Now Thread B's overlay props arrive; spend 12s on Thread B, then leave via popstate to #/usage
    overlayRoot.update({
      threadKey: "local:thread-b",
      environmentId: "local",
      projectId: "proj-1",
      model: "gpt-5.4",
      driver: "codex",
    });
    assert.equal(storage.writes.length, 1); // meta write for thread-b
    assert.equal(storage.writes[0].key, "meta");

    storage.resetWriteCount();
    advance(12_000);
    globalThis.window.location.hash = "#/usage";
    globalThis.window.dispatch("popstate");

    // Same-day commit -> strictly 1 storage write (day bucket only)
    assert.equal(storage.writes.length, 1);
    assert.equal(storage.writes[0].key, `day:${todayKey}`);
    bucket = Storage.getDayBucket(storage, todayKey);
    assert.equal(bucket.threads["local/thread-a"].ms, 10_000);
    assert.equal(bucket.threads["local/thread-a"].visits, 1);
    assert.equal(bucket.threads["local/thread-b"].ms, 12_000);
    assert.equal(bucket.threads["local/thread-b"].visits, 1);

    // 5. Belt-and-suspenders: Settings mount closes active span even if location.hash never changed!
    globalThis.window.history.pushState(null, "", "#/local/thread-b");
    advance(5_000);
    storage.resetWriteCount();
    settingsRoot.mount(registeredSettings, {}); // location.hash is still "#/local/thread-b"!
    assert.equal(storage.writes.length, 1);
    assert.equal(Storage.getDayBucket(storage, todayKey).threads["local/thread-b"].ms, 17_000);
    assert.equal(Storage.getDayBucket(storage, todayKey).threads["local/thread-b"].visits, 2);

    advance(9_000);
    settingsRoot.unmount(); // unmounting restores eligibility on "#/local/thread-b"
    advance(3_000);
    globalThis.window.history.pushState(null, "", "/"); // empty hash after navigation -> non_thread!
    assert.equal(Storage.getDayBucket(storage, todayKey).threads["local/thread-b"].ms, 20_000);
    assert.equal(Storage.getDayBucket(storage, todayKey).threads["local/thread-b"].visits, 3);

    // 6. Native draft route #/draft/<id> with environmentId + prefixed threadKey -> openable: false, raw:draft:<id>
    storage.resetWriteCount();
    globalThis.window.history.pushState(null, "", "#/draft/draft-42");
    advance(4_000); // Still mounted openable thread-b must NOT track on draft route!
    assert.equal(Storage.getDayBucket(storage, todayKey).threads["local/thread-b"].ms, 20_000);

    overlayRoot.update({
      threadKey: "local:draft-42",
      environmentId: "local",
      projectId: "proj-1",
      model: "gpt-5.4",
    });
    advance(8_000);
    globalThis.window.history.pushState(null, "", "#/");

    bucket = Storage.getDayBucket(storage, todayKey);
    assert.equal(bucket.threads["raw:draft:draft-42"].ms, 8_000);
    assert.equal(bucket.threads["raw:draft:draft-42"].visits, 1);
    assert.equal("local/draft-42" in bucket.threads, false);
    const metaMap = Storage.getMetaMap(storage);
    assert.equal(metaMap["raw:draft:draft-42"].threadId, null);

    const allData = Storage.loadAllData(storage);
    const agg = Logic.aggregateBuckets(allData.buckets, allData.meta, [], [], {
      range: "today",
      todayKey,
    });
    const draftRow = agg.byThread.find((r) => r.key === "raw:draft:draft-42");
    assert.ok(draftRow);
    assert.equal(draftRow.openable, false);

    // 7. Disposer restores original history.pushState / replaceState and removes popstate + hashchange
    dispose();
    assert.equal(globalThis.window.history.pushState, basePushState);
    assert.equal(globalThis.window.history.replaceState, baseReplaceState);
    assert.equal(winListeners.get("popstate")?.size || 0, 0);
    assert.equal(winListeners.get("hashchange")?.size || 0, 0);
  } finally {
    globalThis.window = origWindow;
    globalThis.document = origDocument;
    Date.now = origDateNow;
    performance.now = origPerfNow;
  }
});

test("Codex Group 2: sub-minSpanMs clock jump visit preservation, post-expiry clock jump setModel 0ms, stale-owner 6-min checkpoint guard, and CornerPill midnight clipping", async () => {
  // 2a. Clock jump before minSpanMs (< 500ms) preserves visits = 1
  {
    const store = createMockStorage();
    const engine = Logic.createTrackerEngine({
      initialFocused: true,
      initialVisible: true,
      onCommit: (span) => Storage.commitSpan(store, span),
    });
    const owner = Symbol("o");
    const id = Logic.parseThreadIdentity({ threadKey: "local:t-jump", environmentId: "local" });
    const startWall = new Date(2026, 7, 11, 9, 0, 0, 0).getTime();

    engine.setTarget(owner, id, "opus", startWall, 0);
    // At 200ms (< 500ms minSpanMs), wall clock jumps +30s (e.g. NTP sync)
    engine.noteActivity(startWall + 30_200, 200);
    assert.equal(store.writes.length, 0);
    assert.equal(engine.getState().openSpan.continuation, false);

    // Work 3s and blur -> committed span MUST retain isNewVisit: true (visits = 1)!
    engine.setFocused(false, startWall + 33_200, 3_200);
    const dayKey = Logic.localDayKey(startWall);
    const bucket = Storage.getDayBucket(store, dayKey);
    assert.equal(bucket.threads[id.key].ms, 3_000);
    assert.equal(bucket.threads[id.key].visits, 1);
  }

  // 2b. Clock jump after idle expiry on setModel credits 0ms (and non-expired jump preserves idle age)
  {
    const commits = [];
    const engine = Logic.createTrackerEngine({
      initialFocused: true,
      initialVisible: true,
      maxIdleCapMinutes: 15,
      onCommit: (c) => commits.push(c),
    });
    const owner = Symbol("o");
    const id = Logic.parseThreadIdentity({ threadKey: "local:t-idle-jump", environmentId: "local" });
    const t0 = 50_000_000;

    engine.setTarget(owner, id, "model-a", t0, 0);
    // Non-human flush at 10m updates lastSeenMono = 10m (ageBeforeJump = 10m < 15m)
    const m10 = 10 * 60_000;
    engine.flush("sync", t0 + m10, m10);
    assert.equal(commits.length, 1);
    assert.equal(commits[0].durationMs, m10);

    // At 11m (continuous monotonic clock), wall clock jumps +1h on non-human setModel("model-b") ->
    // keeps lastActivityMono = 0 unchanged (11m elapsed, so only 4m of 15m idle budget remain!)
    const m11 = 11 * 60_000;
    const jumpOffset = 3_600_000;
    engine.setModel(owner, "model-b", t0 + jumpOffset + m11, m11);
    assert.equal(engine.getState().openSpan.lastActivityMono, 0);

    // Advance normally (no drift) to 18m on flush -> model-b is capped at remaining 4m (15m - 11m) and expires!
    const m18 = 18 * 60_000;
    engine.flush("sync-2", t0 + jumpOffset + m18, m18);
    assert.equal(engine.getState().openSpan, null);
    assert.equal(engine.getState().awaitingHumanResume, true);

    // Now advance to 30m WITH another clock jump (+2h) on setModel("model-c"), then blur at 40m -> model-c gets 0ms!
    const m30 = 30 * 60_000;
    const jumpOffset2 = 7_200_000;
    engine.setModel(owner, "model-c", t0 + jumpOffset2 + m30, m30);
    const m40 = 40 * 60_000;
    engine.setFocused(false, t0 + jumpOffset2 + m40, m40);

    const modelBMs = commits
      .filter((c) => c.model === "model-b")
      .reduce((sum, c) => sum + c.durationMs, 0);
    const modelCMs = commits
      .filter((c) => c.model === "model-c")
      .reduce((sum, c) => sum + c.durationMs, 0);
    assert.equal(modelBMs, 4 * 60_000);
    assert.equal(modelCMs, 0);
    const totalCredited = commits.reduce((sum, c) => sum + c.durationMs, 0);
    assert.equal(totalCredited, 14 * 60_000);

    // Also test direct pre-jump ageBeforeJump >= capMs with backward mono on setModel -> 0ms for new model
    commits.length = 0;
    const engine2 = Logic.createTrackerEngine({
      initialFocused: true,
      initialVisible: true,
      maxIdleCapMinutes: 15,
      checkpointMs: 60 * 60_000,
      onCommit: (c) => commits.push(c),
    });
    engine2.setTarget(owner, id, "m1", t0, 0);
    engine2.setIdleCapMinutes(15, t0 + 20 * 60_000, 20 * 60_000); // sets lastSeenMono = 20m >= 15m
    // Mono goes backward (clock reset) on setModel("m2")
    engine2.setModel(owner, "m2", t0 + 50 * 60_000, 1_000);
    assert.equal(engine2.getState().openSpan, null);
    assert.equal(engine2.getState().awaitingHumanResume, true);
    engine2.setFocused(false, t0 + 55 * 60_000, 5 * 60_000 + 1_000);
    assert.equal(
      commits.filter((c) => c.model === "m2").reduce((s, c) => s + c.durationMs, 0),
      0,
    );
  }

  // 2c. Stale-owner clearTarget / setModel / setTarget(null) at 6-min checkpoint emit 0 commits
  {
    const commits = [];
    const engine = Logic.createTrackerEngine({
      initialFocused: true,
      initialVisible: true,
      onCommit: (c) => commits.push(c),
    });
    const activeOwner = Symbol("active");
    const staleOwner = Symbol("stale");
    const id = Logic.parseThreadIdentity({ threadKey: "local:t-owner", environmentId: "local" });

    engine.setTarget(activeOwner, id, "opus", 1_000_000, 0);
    const m6 = 6 * 60_000; // > 5-min default checkpointMs
    engine.setModel(staleOwner, "haiku", 1_000_000 + m6, m6);
    engine.clearTarget(staleOwner, 1_000_000 + m6 + 1000, m6 + 1000);
    engine.setTarget(staleOwner, null, null, 1_000_000 + m6 + 2000, m6 + 2000);

    assert.equal(commits.length, 0);
    assert.equal(engine.getState().openSpan.startMono, 0);
    assert.equal(engine.getState().model, "opus");
  }

  // 2d. Midnight clipping through storage AND CornerPill (23:59:30 -> 00:00:15 displays 15s, not 45s)
  {
    const m = JSON.parse(read("plugin.json"));
    const bundle = m.entries.web.map(read).join("\n;\n");
    const activateExtension = new Function("host", `"use strict";\n${bundle}\n`);

    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    const origDateNow = Date.now;
    const origPerfNow = performance.now;

    let fakeWall = new Date(2026, 6, 15, 23, 59, 30, 0).getTime();
    let fakeMono = 10_000;
    Date.now = () => fakeWall;
    performance.now = () => fakeMono;

    globalThis.window = {
      location: { pathname: "/", hash: "#/local/t-midnight" },
      addEventListener() {},
      removeEventListener() {},
    };
    globalThis.document = {
      hasFocus: () => true,
      visibilityState: "visible",
      addEventListener() {},
      removeEventListener() {},
    };

    let blurHandler = null;
    globalThis.window.addEventListener = (evt, fn) => {
      if (evt === "blur") blurHandler = fn;
    };

    try {
      const mini = createMiniReact();
      const storage = createMockStorage({
        prefs: {
          trackingEnabled: true,
          showCornerPill: true,
          retentionDays: 90,
          maxIdleCapMinutes: 30,
        },
      });
      let Overlay = null;
      const dispose = activateExtension({
        React: mini.React,
        h: mini.h,
        storage,
        useLang: () => "en",
        t: (_zh, en) => en,
        register(slot, Comp) {
          if (slot === "chat.overlay") Overlay = Comp;
          return () => {};
        },
        settings: () => () => {},
      });

      const root = mini.createRoot();
      root.mount(Overlay, {
        threadKey: "local:t-midnight",
        environmentId: "local",
        projectId: "p1",
        model: "opus",
      });

      // Advance 45s across midnight to 2026-07-16 00:00:15 while span is STILL OPEN
      fakeWall += 45_000;
      fakeMono += 45_000;
      const livePill = root.rerender();
      assert.equal(textContent(livePill), "15s");

      // Commit via blur at 00:00:15 -> yesterday gets 30s (1 visit), today gets 15s (0 visits), pill still says 15s!
      blurHandler();
      const day1 = Storage.getDayBucket(storage, "2026-07-15");
      const day2 = Storage.getDayBucket(storage, "2026-07-16");
      assert.equal(day1.threads["local/t-midnight"].ms, 30_000);
      assert.equal(day1.threads["local/t-midnight"].visits, 1);
      assert.equal(day2.threads["local/t-midnight"].ms, 15_000);
      assert.equal(day2.threads["local/t-midnight"].visits, 0);
      assert.equal(textContent(root.rerender()), "15s");

      dispose();
    } finally {
      globalThis.window = origWindow;
      globalThis.document = origDocument;
      Date.now = origDateNow;
      performance.now = origPerfNow;
    }
  }
});

test("Codex Group 3: two-tier memory vs durable storage clearAllData partial failure & retry, dangling index cleanup, impossible dates, and explicit null meta clears", async () => {
  // 3a. Impossible calendar dates rejected
  assert.equal(Logic.isValidDayKey("2026-02-31"), false);
  assert.equal(Logic.isValidDayKey("2026-04-31"), false);
  assert.equal(Logic.isValidDayKey("2025-02-29"), false);
  assert.equal(Logic.isValidDayKey("2026-02-29"), false);
  assert.equal(Logic.parseDayKeyParts("2026-02-31"), null);
  assert.equal(Logic.isValidDayKey("2024-02-29"), true);

  // 3b. Dangling index entries do not dilute aggregateBuckets daily average AND are removed on reconcileOnStartup
  {
    const store = createMockStorage({
      index: { version: 1, days: ["2026-02-31", "2026-04-01", "2026-05-10"] },
      "day:2026-05-10": {
        day: "2026-05-10",
        totalMs: 60_000,
        commits: 1,
        threads: { "local/t-1": { ms: 60_000, visits: 1, firstAt: 1000, lastAt: 61_000 } },
        models: { opus: 60_000 },
        hourlyMs: [60_000, ...new Array(23).fill(0)],
      },
    });

    const preReconcile = Storage.loadAllData(store);
    const aggBefore = Logic.aggregateBuckets(preReconcile.buckets, preReconcile.meta, [], [], {
      range: "all",
      todayKey: "2026-05-10",
      indexedDays: preReconcile.index.days,
    });
    assert.equal(aggBefore.calendarDaysInRange, 1);
    assert.equal(aggBefore.avgDailyMs, 60_000);

    store.resetWriteCount();
    const rec = Storage.reconcileOnStartup(store, "2026-05-10", 0);
    assert.deepEqual(rec.droppedDays, ["2026-04-01"]);
    assert.deepEqual(Storage.getIndex(store).days, ["2026-05-10"]);
    assert.equal(store.writes.length, 1);
    assert.equal(store.writes[0].key, "index");
  }

  // 3c. upsertThreadMeta respects explicit null clears while undefined preserves existing titles
  {
    const store = createMockStorage();
    Storage.upsertThreadMeta(store, "local/t-meta", {
      environmentId: "local",
      threadId: "t-meta",
      projectId: "proj-1",
      title: "Preserved Title",
      projectTitle: "Preserved Project",
      model: "claude-opus-4-6",
      driver: "claude",
    });
    Storage.upsertThreadMeta(store, "local/t-meta", {
      projectId: null,
      model: null,
    });
    const entry = Storage.getMetaMap(store)["local/t-meta"];
    assert.equal(entry.projectId, null);
    assert.equal(entry.model, undefined);
    assert.equal(entry.title, "Preserved Title");
    assert.equal(entry.projectTitle, "Preserved Project");
    assert.equal(entry.driver, "claude");
  }

  // 3d. Two-tier memory cache vs durable backing store: single day:* write rejection during Clear History
  const cloneVal = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const durableStore = new Map();
  let failingKeys = new Set();

  function createSessionFromDurable() {
    const memoryCache = new Map();
    for (const [k, v] of durableStore.entries()) {
      memoryCache.set(k, cloneVal(v));
    }
    const subs = new Map();
    return {
      memoryCache,
      get(key, fallback) {
        return memoryCache.has(key) ? memoryCache.get(key) : fallback;
      },
      set(key, value) {
        // Optimistic memory update (mirrors host cache behavior) while durable store may reject!
        if (value === undefined) {
          memoryCache.delete(key);
        } else {
          memoryCache.set(key, cloneVal(value));
        }
        const notify = () => {
          for (const fn of Array.from(subs.get(key) || [])) fn();
        };
        if (failingKeys.has(key)) {
          return Promise.reject(new Error(`IDB write failed for ${key}`));
        }
        if (value === undefined) {
          durableStore.delete(key);
        } else {
          durableStore.set(key, cloneVal(value));
        }
        notify();
        return Promise.resolve();
      },
      subscribe(key, fn) {
        if (!subs.has(key)) subs.set(key, new Set());
        subs.get(key).add(fn);
        return () => subs.get(key)?.delete(fn);
      },
    };
  }

  // Seed durable store with an older day (>400d old so index survival is mandatory!) + recent day + prefs + meta
  const session1 = createSessionFromDurable();
  await Storage.setPrefs(session1, { showCornerPill: true, retentionDays: 0 });
  const oldWall = new Date(2024, 0, 15, 12, 0, 0, 0).getTime();
  const newWall = new Date(2026, 6, 15, 12, 0, 0, 0).getTime();
  Storage.commitSpan(session1, {
    key: "local/t-old",
    model: "opus",
    startedWallMs: oldWall,
    durationMs: 120_000,
    isNewVisit: true,
  });
  Storage.commitSpan(session1, {
    key: "local/t-new",
    model: "sonnet",
    startedWallMs: newWall,
    durationMs: 60_000,
    isNewVisit: true,
  });
  Storage.upsertThreadMeta(session1, "local/t-old", {
    environmentId: "local",
    threadId: "t-old",
    title: "Historic Thread",
  });

  // Fail ONLY day:2024-01-15 during Clear History via Settings UI
  failingKeys = new Set(["day:2024-01-15"]);
  const mini = createMiniReact();
  const toasts = [];
  let version = 0;
  const subs = new Set();
  const makeController = () => ({
    getVersion: () => version,
    subscribe: (fn) => {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    notify: () => {
      version += 1;
      for (const fn of Array.from(subs)) fn();
    },
    getPrefs: () => Storage.getPrefs(session1),
    getLiveElapsedMs: () => 0,
    getLiveTodayElapsedMs: () => 0,
    trackExportUrl() {},
    revokeExportUrl() {},
  });

  const mockUi = {
    Button: (props) =>
      mini.h(
        "button",
        { "data-btn": true, disabled: props.disabled, onClick: props.onClick },
        props.children,
      ),
    toast: {
      add(item) {
        toasts.push(item);
      },
    },
  };

  const Settings1 = UI.createSettingsComponent(
    {
      React: mini.React,
      h: mini.h,
      storage: session1,
      useLang: () => "en",
      t: (_zh, en) => en,
      confirm: async () => true,
    },
    makeController(),
  );
  const root1 = mini.createRoot();
  root1.mount(Settings1, { ui: mockUi });
  const clearBtn1 = findNodes(root1.getTree(), (n) => n.props?.["data-btn"] === true).find(
    (b) => textContent(b) === "Clear History",
  );
  await clearBtn1.props.onClick();

  // Error toast surfaced, durable store retained day:2024-01-15 AND persisted index with ["2024-01-15"]!
  assert.equal(toasts[toasts.length - 1]?.type, "error");
  assert.equal(durableStore.has("day:2026-07-15"), false);
  assert.equal(durableStore.has("day:2024-01-15"), true);
  assert.deepEqual(durableStore.get("index"), { version: 1, days: ["2024-01-15"] });
  root1.unmount();

  // Reload fresh session strictly from durable backing store and verify survival + successful retry!
  failingKeys = new Set();
  const session2 = createSessionFromDurable();
  Storage.reconcileOnStartup(session2, "2026-07-15", 0);
  assert.deepEqual(Storage.getIndex(session2).days, ["2024-01-15"]);
  assert.equal(Storage.getDayBucket(session2, "2024-01-15")?.totalMs, 120_000);

  const Settings2 = UI.createSettingsComponent(
    {
      React: mini.React,
      h: mini.h,
      storage: session2,
      useLang: () => "en",
      t: (_zh, en) => en,
      confirm: async () => true,
    },
    makeController(),
  );
  const root2 = mini.createRoot();
  root2.mount(Settings2, { ui: mockUi });
  const clearBtn2 = findNodes(root2.getTree(), (n) => n.props?.["data-btn"] === true).find(
    (b) => textContent(b) === "Clear History",
  );
  assert.equal(Boolean(clearBtn2.props.disabled), false);
  await clearBtn2.props.onClick();

  assert.equal(toasts[toasts.length - 1]?.type, "success");
  assert.equal(durableStore.has("day:2024-01-15"), false);
  assert.equal(durableStore.has("index"), false);
  assert.equal(durableStore.has("meta"), false);
  assert.equal(Storage.getPrefs(session2).showCornerPill, true);
  root2.unmount();
});

function parseRfc4180Csv(rawInput) {
  const input = rawInput.startsWith("\uFEFF") ? rawInput.slice(1) : rawInput;
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  let i = 0;

  while (i < input.length) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i += 1;
        }
      } else {
        field += ch;
        i += 1;
      }
    } else if (ch === '"' && field.length === 0) {
      inQuotes = true;
      i += 1;
    } else if (ch === ",") {
      row.push(field);
      field = "";
      i += 1;
    } else if (ch === "\r" && input[i + 1] === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i += 2;
    } else {
      field += ch;
      i += 1;
    }
  }
  assert.equal(inQuotes, false, "Unclosed quote in CSV");
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  const [header, ...dataRows] = rows;
  return {
    header,
    records: dataRows.map((cells) => {
      const obj = {};
      for (let c = 0; c < header.length; c += 1) {
        obj[header[c]] = cells[c];
      }
      return obj;
    }),
  };
}

test("Codex Group 4: independent RFC 4180 CSV parser, historical multi-model CSV attribution, whitespace formula neutralization, throwing download anchor cleanup, and Blob URL revocation on clipboard fallback", async () => {
  // 4a. Multi-model historical attribution + legacy unattributed bucket + embedded CRLF/quotes + whitespace formula neutralization
  const store = createMockStorage();
  const day1Wall = new Date(2026, 7, 1, 10, 0, 0, 0).getTime();

  // Thread 1 on Day 1: model-a (1000ms visit 1 + 500ms visit 2 = 1500ms) and model-b (2000ms continuation) -> total 3500ms, 2 visits
  Storage.commitSpan(store, {
    key: "local/t-multi",
    model: "model-a",
    startedWallMs: day1Wall,
    durationMs: 1000,
    isNewVisit: true,
  });
  Storage.commitSpan(store, {
    key: "local/t-multi",
    model: "model-b",
    startedWallMs: day1Wall + 1000,
    durationMs: 2000,
    isNewVisit: false,
  });
  Storage.commitSpan(store, {
    key: "local/t-multi",
    model: "model-a",
    startedWallMs: day1Wall + 10_000,
    durationMs: 500,
    isNewVisit: true,
  });

  // Thread 2 on Day 1: tied ms (alpha: 1500ms, beta: 1500ms), 3 visits -> alphabetical tie-break credits 3 visits to "alpha"
  Storage.commitSpan(store, {
    key: "local/t-tie",
    model: "beta",
    startedWallMs: day1Wall + 20_000,
    durationMs: 1500,
    isNewVisit: true,
  });
  Storage.commitSpan(store, {
    key: "local/t-tie",
    model: "alpha",
    startedWallMs: day1Wall + 30_000,
    durationMs: 1500,
    isNewVisit: true,
  });

  // Thread 3 on Day 1: unknown model (null) -> CSV model column must be ""
  Storage.commitSpan(store, {
    key: "local/t-unknown",
    model: null,
    startedWallMs: day1Wall + 40_000,
    durationMs: 1200,
    isNewVisit: true,
  });

  // Legacy Day 2 bucket with NO per-thread models map -> must emit model: "" (never stamping liveThreads latest model!)
  store.data.set("index", { version: 1, days: ["2026-08-01", "2026-08-02"] });
  store.data.set("day:2026-08-02", {
    day: "2026-08-02",
    totalMs: 5000,
    commits: 1,
    threads: {
      "local/t-multi": { ms: 5000, visits: 1, firstAt: day1Wall + 86_400_000, lastAt: day1Wall + 86_405_000 },
    },
    models: {},
    hourlyMs: [5000, ...new Array(23).fill(0)],
  });

  const loaded = Storage.loadAllData(store);
  const liveThreads = [
    {
      environmentId: "local",
      threadId: "t-multi",
      projectId: "p-formula",
      title: "Line 1\r\nLine 2, \"Quoted\"",
      model: "latest-live-model-should-not-overwrite-history",
    },
    {
      environmentId: "local",
      threadId: "t-tie",
      projectId: null,
      title: "  =1+1",
      model: "alpha",
    },
    {
      environmentId: "local",
      threadId: "t-unknown",
      projectId: null,
      title: null,
      model: null,
    },
  ];
  const liveProjects = [
    { environmentId: "local", projectId: "p-formula", title: "  @SUM(A1:A5)" },
  ];

  const csvRows = Logic.buildCsvRows(loaded.buckets, loaded.meta, liveThreads, liveProjects);
  const csvText = Logic.buildCsvExport(csvRows);
  const parsed = parseRfc4180Csv(csvText);

  assert.deepEqual(parsed.header, [
    "day",
    "environmentId",
    "threadId",
    "projectId",
    "projectTitle",
    "threadTitle",
    "model",
    "ms",
    "minutes",
    "visits",
    "firstAt",
    "lastAt",
  ]);

  // Day 1 t-multi has 2 rows (model-a: 1500ms, 0 visits; model-b: 2000ms, 2 visits)
  const day1Multi = parsed.records.filter((r) => r.day === "2026-08-01" && r.threadId === "t-multi");
  assert.equal(day1Multi.length, 2);
  assert.equal(day1Multi[0].model, "model-a");
  assert.equal(day1Multi[0].ms, "1500");
  assert.equal(day1Multi[0].visits, "0");
  assert.equal(day1Multi[0].threadTitle, 'Line 1\r\nLine 2, "Quoted"');
  assert.equal(day1Multi[0].projectTitle, "'  @SUM(A1:A5)");
  assert.equal(day1Multi[1].model, "model-b");
  assert.equal(day1Multi[1].ms, "2000");
  assert.equal(day1Multi[1].visits, "2");

  // Day 1 t-tie tie-breaks alphabetically ("alpha" gets visits, "beta" gets 0) and neutralizes "  =1+1" -> "'  =1+1"
  const day1Tie = parsed.records.filter((r) => r.day === "2026-08-01" && r.threadId === "t-tie");
  assert.equal(day1Tie.length, 2);
  assert.equal(day1Tie[0].model, "alpha");
  assert.equal(day1Tie[0].visits, "2");
  assert.equal(day1Tie[0].threadTitle, "'  =1+1");
  assert.equal(day1Tie[0].projectId, "");
  assert.equal(day1Tie[1].model, "beta");
  assert.equal(day1Tie[1].visits, "0");

  // Day 1 t-unknown maps "unknown" -> "" and null fields -> ""
  const day1Unknown = parsed.records.find((r) => r.day === "2026-08-01" && r.threadId === "t-unknown");
  assert.equal(day1Unknown.model, "");
  assert.equal(day1Unknown.threadTitle, "");
  assert.equal(day1Unknown.projectId, "");

  // Day 2 legacy t-multi row leaves model: "" (does NOT stamp latest-live-model)
  const day2Legacy = parsed.records.find((r) => r.day === "2026-08-02" && r.threadId === "t-multi");
  assert.equal(day2Legacy.model, "");
  assert.equal(day2Legacy.ms, "5000");
  assert.equal(day2Legacy.visits, "1");

  // Exact SUM(ms) and SUM(visits) preservation across all CSV rows
  const csvSumMs = parsed.records.reduce((s, r) => s + Number(r.ms), 0);
  const csvSumVisits = parsed.records.reduce((s, r) => s + Number(r.visits), 0);
  assert.equal(csvSumMs, 3500 + 3000 + 1200 + 5000);
  assert.equal(csvSumVisits, 2 + 2 + 1 + 1);

  // 4b. Download anchor cleanup when anchor.click() throws + previous Blob URL revocation on clipboard fallback
  const origDocument = globalThis.document;
  const origURL = globalThis.URL;
  const origBlob = globalThis.Blob;
  const origNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");

  const bodyChildren = [];
  const createdUrls = [];
  const revokedUrls = [];
  let shouldClickThrow = false;
  let clipboardOut = null;

  globalThis.document = {
    body: {
      appendChild(el) {
        el.parentNode = globalThis.document.body;
        bodyChildren.push(el);
      },
      removeChild(el) {
        const idx = bodyChildren.indexOf(el);
        if (idx >= 0) bodyChildren.splice(idx, 1);
        el.parentNode = null;
      },
    },
    createElement(tag) {
      return {
        tag,
        style: {},
        parentNode: null,
        click() {
          if (shouldClickThrow) {
            throw new Error("Simulated download click block");
          }
        },
      };
    },
  };
  globalThis.Blob = class MockBlob {
    constructor(parts) {
      this.content = parts.join("");
    }
  };
  globalThis.URL = {
    createObjectURL() {
      const u = `blob:export/${createdUrls.length + 1}`;
      createdUrls.push(u);
      return u;
    },
    revokeObjectURL(u) {
      revokedUrls.push(u);
    },
  };
  Object.defineProperty(globalThis, "navigator", {
    value: {
      clipboard: {
        async writeText(txt) {
          clipboardOut = txt;
        },
      },
    },
    configurable: true,
  });

  try {
    const mini = createMiniReact();
    let activeUrl = null;
    const controller = {
      getVersion: () => 0,
      subscribe: () => () => {},
      notify() {},
      getPrefs: () => Storage.getPrefs(store),
      getLiveElapsedMs: () => 0,
      getLiveTodayElapsedMs: () => 0,
      trackExportUrl(u) {
        if (activeUrl && activeUrl !== u) {
          globalThis.URL.revokeObjectURL(activeUrl);
        }
        activeUrl = u;
      },
      revokeExportUrl() {
        if (activeUrl) {
          globalThis.URL.revokeObjectURL(activeUrl);
          activeUrl = null;
        }
      },
    };
    const SettingsComp = UI.createSettingsComponent(
      {
        React: mini.React,
        h: mini.h,
        storage: store,
        useLang: () => "en",
        t: (_zh, en) => en,
      },
      controller,
    );
    const root = mini.createRoot();
    root.mount(SettingsComp, {
      ui: {
        Button: (p) => mini.h("button", { "data-btn": true, onClick: p.onClick }, p.children),
      },
    });
    const getExportJsonBtn = () =>
      findNodes(root.getTree(), (n) => n.props?.["data-btn"] === true).find(
        (b) => textContent(b) === "Export JSON",
      );

    // Export 1: normal Tier 1 download creates blob:export/1 and cleans up anchor
    await getExportJsonBtn().props.onClick();
    assert.equal(createdUrls.length, 1);
    assert.equal(activeUrl, "blob:export/1");
    assert.equal(bodyChildren.length, 0);

    // Export 2: anchor.click() throws -> finally MUST remove anchor from document.body, revoke URLs, and fall back to clipboard!
    shouldClickThrow = true;
    await getExportJsonBtn().props.onClick();
    assert.equal(bodyChildren.length, 0, "Anchor removed in finally even when click() threw");
    assert.ok(revokedUrls.includes("blob:export/1"));
    assert.ok(revokedUrls.includes("blob:export/2"));
    assert.equal(activeUrl, null);
    assert.ok(clipboardOut && clipboardOut.includes('"schema": 1'));

    // Export 3: normal Tier 1 download creates blob:export/3
    shouldClickThrow = false;
    clipboardOut = null;
    await getExportJsonBtn().props.onClick();
    assert.equal(activeUrl, "blob:export/3");

    // Export 4: Blob unavailable -> clipboard fallback MUST revoke blob:export/3 at start of deliverExportFile!
    globalThis.Blob = undefined;
    await getExportJsonBtn().props.onClick();
    assert.ok(revokedUrls.includes("blob:export/3"), "Previous Blob URL revoked on clipboard fallback");
    assert.equal(activeUrl, null);
    assert.ok(clipboardOut && clipboardOut.includes('"schema": 1'));

    root.unmount();
  } finally {
    globalThis.document = origDocument;
    globalThis.URL = origURL;
    globalThis.Blob = origBlob;
    if (origNavigatorDesc) {
      Object.defineProperty(globalThis, "navigator", origNavigatorDesc);
    }
  }
});

// ---------------------------------------------------------------------------
// 9. Codex Round 2 Targeted Regression Suite (All 6 Findings)
// ---------------------------------------------------------------------------

test("Codex R2 #1: delayed Draft A -> Draft B handoff (1s not 6s), retained saved-thread overlay behind #/draft/D2 (0ms), and in-place draft->saved promotion", () => {
  // Verify parseThreadIdentity stores draftId ONLY on #/draft/<draftId>
  const draftIdentity = Logic.parseThreadIdentity({
    threadKey: "local:prealloc-a",
    environmentId: "local",
    projectId: "p1",
    routeHash: "#/draft/A",
  });
  assert.deepEqual(draftIdentity, {
    key: "raw:draft:A",
    threadKey: "local:prealloc-a",
    environmentId: "local",
    threadId: null,
    draftId: "A",
    projectId: "p1",
    openable: false,
  });

  const bareDraft = Logic.parseThreadIdentity({
    threadKey: "draft-bare",
    environmentId: null,
    routeHash: "#/draft",
  });
  assert.equal("draftId" in bareDraft, false);
  assert.equal(bareDraft.key, "raw:draft-bare");

  const m = JSON.parse(read("plugin.json"));
  const bundle = m.entries.web.map(read).join("\n;\n");
  const activateExtension = new Function("host", `"use strict";\n${bundle}\n`);

  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const origDateNow = Date.now;
  const origPerfNow = performance.now;

  let fakeWall = new Date(2026, 8, 5, 10, 0, 0, 0).getTime();
  let fakeMono = 1_000;
  Date.now = () => fakeWall;
  performance.now = () => fakeMono;
  const advance = (ms) => {
    fakeWall += ms;
    fakeMono += ms;
  };

  const winListeners = new Map();
  const docListeners = new Map();
  const applyUrlToLocation = (url) => {
    if (typeof url !== "string") return;
    if (url.startsWith("#")) {
      globalThis.window.location.hash = url;
    } else {
      const hashIdx = url.indexOf("#");
      if (hashIdx >= 0) {
        globalThis.window.location.pathname = url.slice(0, hashIdx) || "/";
        globalThis.window.location.hash = url.slice(hashIdx);
      } else {
        globalThis.window.location.pathname = url || "/";
        globalThis.window.location.hash = "";
      }
    }
  };

  globalThis.window = {
    location: { pathname: "/", hash: "#/draft/A" },
    history: {
      pushState(_s, _t, url) {
        applyUrlToLocation(url);
      },
      replaceState(_s, _t, url) {
        applyUrlToLocation(url);
      },
    },
    addEventListener(evt, fn) {
      if (!winListeners.has(evt)) winListeners.set(evt, new Set());
      winListeners.get(evt).add(fn);
    },
    removeEventListener(evt, fn) {
      winListeners.get(evt)?.delete(fn);
    },
  };
  globalThis.document = {
    hasFocus: () => true,
    visibilityState: "visible",
    addEventListener(evt, fn) {
      if (!docListeners.has(evt)) docListeners.set(evt, new Set());
      docListeners.get(evt).add(fn);
    },
    removeEventListener(evt, fn) {
      docListeners.get(evt)?.delete(fn);
    },
    dispatch(evt) {
      for (const fn of Array.from(docListeners.get(evt) || [])) fn();
    },
  };

  try {
    const mini = createMiniReact();
    const storage = createMockStorage({
      prefs: {
        trackingEnabled: true,
        showCornerPill: true,
        retentionDays: 90,
        maxIdleCapMinutes: 30,
      },
    });
    let Overlay = null;
    const dispose = activateExtension({
      React: mini.React,
      h: mini.h,
      storage,
      useLang: () => "en",
      t: (_zh, en) => en,
      register(slot, Comp) {
        if (slot === "chat.overlay") Overlay = Comp;
        return () => {};
      },
      settings: () => () => {},
    });

    const todayKey = Logic.localDayKey(fakeWall);
    const rootA = mini.createRoot();

    // 1a. Mount Draft A on #/draft/A for 1s, then pushState("#/draft/B") 5s BEFORE Draft B's overlay mounts!
    rootA.mount(Overlay, {
      threadKey: "local:prealloc-a",
      environmentId: "local",
      projectId: "proj-1",
      model: "opus-draft-a",
    });
    advance(1_000);
    globalThis.window.history.pushState(null, "", "#/draft/B");

    // Draft A overlay stays retained for 5s and even rerenders / updates working & model props during handoff!
    advance(2_000);
    rootA.update({
      threadKey: "local:prealloc-a",
      environmentId: "local",
      projectId: "proj-1",
      model: "opus-draft-a",
      working: true,
    });
    globalThis.document.dispatch("keydown");
    advance(3_000);

    // Now Draft B props arrive after 5s delay; stay 3s on Draft B, then leave to #/
    rootA.update({
      threadKey: "local:prealloc-b",
      environmentId: "local",
      projectId: "proj-1",
      model: "sonnet-draft-b",
    });
    advance(3_000);
    globalThis.window.history.pushState(null, "", "#/");

    let bucket = Storage.getDayBucket(storage, todayKey);
    assert.equal(bucket.threads["raw:draft:A"].ms, 1_000, "Draft A gets strictly 1s, NOT 6s");
    assert.equal(bucket.threads["raw:draft:A"].visits, 1);
    assert.equal(bucket.threads["raw:draft:B"].ms, 3_000, "Draft B gets strictly 3s");
    assert.equal(bucket.threads["raw:draft:B"].visits, 1);
    assert.equal(bucket.models["opus-draft-a"], 1_000);
    assert.equal(bucket.models["sonnet-draft-b"], 3_000);
    rootA.unmount();

    // 1b. Retained saved-thread overlay behind #/draft/D2 credits 0ms to saved thread, draft D2, or its model!
    const rootSaved = mini.createRoot();
    globalThis.window.history.pushState(null, "", "#/local/saved-thread");
    rootSaved.mount(Overlay, {
      threadKey: "local:saved-thread",
      environmentId: "local",
      projectId: "proj-1",
      model: "saved-model-v1",
    });
    advance(2_000);

    // Navigate to #/draft/D2 while saved-thread overlay remains retained and rerenders multiple times!
    globalThis.window.history.pushState(null, "", "#/draft/D2");
    bucket = Storage.getDayBucket(storage, todayKey);
    assert.equal(bucket.threads["local/saved-thread"].ms, 2_000);
    assert.equal(bucket.models["saved-model-v1"], 2_000);

    advance(4_000);
    rootSaved.rerender();
    rootSaved.update({
      threadKey: "local:saved-thread",
      environmentId: "local",
      projectId: "proj-2", // even projectId & model changes on retained saved overlay must NOT morph into raw:draft:D2!
      model: "saved-model-v2",
      working: false,
    });
    globalThis.document.dispatch("pointerdown");
    advance(6_000);
    globalThis.window.history.pushState(null, "", "#/");

    bucket = Storage.getDayBucket(storage, todayKey);
    assert.equal(bucket.threads["local/saved-thread"].ms, 2_000, "0ms added to retained saved thread");
    assert.equal("raw:draft:D2" in bucket.threads, false, "Retained overlay never morphed into raw:draft:D2");
    assert.equal(bucket.models["saved-model-v1"], 2_000, "0ms added to saved-model-v1");
    assert.equal("saved-model-v2" in bucket.models, false, "0ms credited to saved-model-v2");
    rootSaved.unmount();

    // 1c. In-place draft -> saved-thread promotion (same threadKey "local:preallocated-id" transitioning #/draft/D1 -> #/local/preallocated-id)
    const rootPromo = mini.createRoot();
    globalThis.window.history.pushState(null, "", "#/draft/D1");
    rootPromo.mount(Overlay, {
      threadKey: "local:preallocated-id",
      environmentId: "local",
      projectId: "proj-1",
      model: "promo-model-1",
    });
    advance(4_000);
    // Promote in-place via history.replaceState without changing overlay threadKey!
    globalThis.window.history.replaceState(null, "", "#/local/preallocated-id");
    advance(5_000);
    assert.equal(textContent(rootPromo.rerender()), "5s", "CornerPill reflects promoted saved thread live time");
    rootPromo.update({
      threadKey: "local:preallocated-id",
      environmentId: "local",
      projectId: "proj-1",
      model: "promo-model-2",
    });
    advance(2_000);
    globalThis.window.history.pushState(null, "", "#/");

    bucket = Storage.getDayBucket(storage, todayKey);
    assert.equal(bucket.threads["raw:draft:D1"].ms, 4_000);
    assert.equal(bucket.threads["raw:draft:D1"].visits, 1);
    assert.equal(bucket.threads["local/preallocated-id"].ms, 7_000);
    assert.equal(bucket.threads["local/preallocated-id"].visits, 1);
    assert.equal(bucket.threads["local/preallocated-id"].models["promo-model-1"], 5_000);
    assert.equal(bucket.threads["local/preallocated-id"].models["promo-model-2"], 2_000);
    assert.equal(Storage.getMetaMap(storage)["local/preallocated-id"].model, "promo-model-2");

    rootPromo.unmount();
    dispose();
  } finally {
    globalThis.window = origWindow;
    globalThis.document = origDocument;
    Date.now = origDateNow;
    performance.now = origPerfNow;
  }
});

test("Codex R2 #2: idle expiry on 14:59 model change -> 15:01 route leave -> programmatic return (0ms), and continuous-mono 14:59 wall jump leaving only 1s grace", () => {
  // 2a. 14:59 model change -> 15:01 route leave -> programmatic return credits 0ms without human input
  {
    const commits = [];
    const routeT = {
      kind: "thread",
      environmentId: "local",
      threadId: "t-idle-route",
      key: "local/t-idle-route",
    };
    const engine = Logic.createTrackerEngine({
      initialFocused: true,
      initialVisible: true,
      initialRoute: routeT,
      maxIdleCapMinutes: 15,
      onCommit: (c) => commits.push(c),
    });
    const owner = Symbol("o");
    const id = Logic.parseThreadIdentity({
      threadKey: "local:t-idle-route",
      environmentId: "local",
    });
    const w0 = 100_000_000;

    engine.setTarget(owner, id, "model-1", w0, 0);
    // Checkpoints at 5:00 and 10:00 via non-human route/model or flush? Even with default 5m checkpoint:
    // At 14:59 (899_000ms), model changes to "model-2"
    const m14_59 = 14 * 60_000 + 59_000;
    engine.setModel(owner, "model-2", w0 + m14_59, m14_59);
    assert.notEqual(engine.getState().openSpan, null);
    assert.equal(engine.getState().openSpan.lastActivityMono, 0);

    // At 15:01 (901_000ms), route leaves -> caps model-2 at 15:00 (1,000ms) AND sets awaitingHumanResume = true!
    const m15_01 = 15 * 60_000 + 1_000;
    engine.setRoute({ kind: "non_thread" }, w0 + m15_01, m15_01);
    assert.equal(engine.getState().openSpan, null);
    assert.equal(engine.getState().awaitingHumanResume, true);

    // Programmatic return to route at 15:02 (plus redundant setFocused(true) while already focused!)
    const m15_02 = 15 * 60_000 + 2_000;
    engine.setRoute(routeT, w0 + m15_02, m15_02);
    engine.setFocused(true, w0 + m15_02 + 100, m15_02 + 100);
    assert.equal(engine.getState().awaitingHumanResume, true);
    assert.equal(engine.getState().openSpan, null);

    // Wait 60s and leave route again -> 0ms credited without human input!
    const m16_02 = 16 * 60_000 + 2_000;
    engine.setRoute({ kind: "non_thread" }, w0 + m16_02, m16_02);
    const totalCredited = commits.reduce((s, c) => s + c.durationMs, 0);
    assert.equal(totalCredited, 15 * 60_000);
    const model2Credited = commits
      .filter((c) => c.model === "model-2")
      .reduce((s, c) => s + c.durationMs, 0);
    assert.equal(model2Credited, 1_000);

    // Return to route + genuine human input at 17:00 resumes tracking as a fresh visit
    const m17_00 = 17 * 60_000;
    engine.setRoute(routeT, w0 + m17_00, m17_00);
    assert.equal(engine.getState().openSpan, null);
    engine.noteActivity(w0 + m17_00 + 1_000, m17_00 + 1_000);
    assert.notEqual(engine.getState().openSpan, null);
    engine.setFocused(false, w0 + m17_00 + 6_000, m17_00 + 6_000);
    assert.equal(commits[commits.length - 1].durationMs, 5_000);
    assert.equal(commits[commits.length - 1].isNewVisit, true);
  }

  // 2b. Continuous-mono forward wall-clock jump at 14:59 (lastSeenMono = 10:00) leaves strictly 1s of grace (NOT 5m!)
  {
    const commits = [];
    const engine = Logic.createTrackerEngine({
      initialFocused: true,
      initialVisible: true,
      maxIdleCapMinutes: 15,
      onCommit: (c) => commits.push(c),
    });
    const owner = Symbol("o");
    const id = Logic.parseThreadIdentity({
      threadKey: "local:t-wall-jump",
      environmentId: "local",
    });
    const w0 = 200_000_000;

    engine.setTarget(owner, id, "opus", w0, 0);
    // At 10:00 (600_000ms), non-human flush updates lastSeenMono = 10:00 while lastActivityMono remains 0
    const m10_00 = 10 * 60_000;
    engine.flush("periodic", w0 + m10_00, m10_00);

    // At 14:59 (899_000ms), wall clock jumps +30m while monotonic clock is continuous (!isMonoBackward)
    const m14_59 = 14 * 60_000 + 59_000;
    const wallJump = 30 * 60_000;
    engine.setModel(owner, "sonnet", w0 + wallJump + m14_59, m14_59);

    assert.notEqual(engine.getState().openSpan, null);
    assert.equal(
      engine.getState().openSpan.lastActivityMono,
      0,
      "Continuous monotonic clock carries span.lastActivityMono = 0 unchanged",
    );

    // Stay idle until 20:00 (1_200_000ms) and blur -> sonnet gets ONLY the remaining 1s (1,000ms), NOT 5m!
    const m20_00 = 20 * 60_000;
    engine.setFocused(false, w0 + wallJump + m20_00, m20_00);
    assert.equal(engine.getState().awaitingHumanResume, true);

    const sonnetMs = commits
      .filter((c) => c.model === "sonnet")
      .reduce((s, c) => s + c.durationMs, 0);
    assert.equal(sonnetMs, 1_000, "Only 1s of grace remained at 14:59, not 5m");
  }
});

test("Codex R2 #3: mixed legacy (60,000ms without models) + new commit (30,000ms on opus) exports full 90,000ms in CSV with blank-model remainder", () => {
  const dayWall = new Date(2026, 7, 10, 12, 0, 0, 0).getTime();
  const dayKey = Logic.localDayKey(dayWall);
  const store = createMockStorage({
    index: { version: 1, days: [dayKey] },
    [`day:${dayKey}`]: {
      day: dayKey,
      totalMs: 60_000,
      commits: 2,
      threads: {
        "local/t-mixed": {
          ms: 60_000,
          visits: 2,
          firstAt: dayWall,
          lastAt: dayWall + 60_000,
          // Legacy record: no models property!
        },
      },
      hourlyMs: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 60_000, ...new Array(11).fill(0)],
    },
  });

  // New 30,000ms commit on "opus" (new visit -> total ms = 90,000, total visits = 3)
  Storage.commitSpan(store, {
    key: "local/t-mixed",
    model: "opus",
    startedWallMs: dayWall + 120_000,
    durationMs: 30_000,
    isNewVisit: true,
  });

  const loaded = Storage.loadAllData(store);
  assert.equal(loaded.buckets[dayKey].threads["local/t-mixed"].ms, 90_000);
  assert.equal(loaded.buckets[dayKey].threads["local/t-mixed"].visits, 3);

  const csvRows = Logic.buildCsvRows(loaded.buckets, loaded.meta, [], []);
  const parsed = parseRfc4180Csv(Logic.buildCsvExport(csvRows));

  assert.equal(parsed.records.length, 2);
  // Row 0: "" (60,000ms > 30,000ms, gets all 3 visits); Row 1: "opus" (30,000ms, 0 visits)
  assert.equal(parsed.records[0].threadId, "t-mixed");
  assert.equal(parsed.records[0].model, "");
  assert.equal(parsed.records[0].ms, "60000");
  assert.equal(parsed.records[0].minutes, "1");
  assert.equal(parsed.records[0].visits, "3");

  assert.equal(parsed.records[1].threadId, "t-mixed");
  assert.equal(parsed.records[1].model, "opus");
  assert.equal(parsed.records[1].ms, "30000");
  assert.equal(parsed.records[1].minutes, "0.5");
  assert.equal(parsed.records[1].visits, "0");

  const sumMs = parsed.records.reduce((s, r) => s + Number(r.ms), 0);
  const sumVisits = parsed.records.reduce((s, r) => s + Number(r.visits), 0);
  assert.equal(sumMs, 90_000);
  assert.equal(sumVisits, 3);
});

test("Codex R2 #4: concurrent commitSpan during pending clearAllData keeps new day in index and visible immediately", async () => {
  const cloneVal = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const durableStore = new Map([
    ["index", { version: 1, days: ["2025-01-10"] }],
    [
      "day:2025-01-10",
      {
        day: "2025-01-10",
        totalMs: 10_000,
        commits: 1,
        threads: { "local/t-old": { ms: 10_000, visits: 1, firstAt: 1000, lastAt: 11_000 } },
        models: { haiku: 10_000 },
        hourlyMs: [10_000, ...new Array(23).fill(0)],
      },
    ],
    ["meta", { "local/t-old": { environmentId: "local", threadId: "t-old", title: "Old" } }],
  ]);

  const memoryCache = new Map();
  for (const [k, v] of durableStore.entries()) memoryCache.set(k, cloneVal(v));

  let releasePendingOldDelete = null;
  const pendingOldDeleteGate = new Promise((resolve) => {
    releasePendingOldDelete = resolve;
  });

  const storage = {
    get(key, fallback) {
      return memoryCache.has(key) ? memoryCache.get(key) : fallback;
    },
    set(key, value) {
      if (value === undefined) {
        memoryCache.delete(key);
      } else {
        memoryCache.set(key, cloneVal(value));
      }
      if (key === "day:2025-01-10" && value === undefined) {
        return pendingOldDeleteGate.then(() => {
          durableStore.delete(key);
        });
      }
      if (value === undefined) {
        durableStore.delete(key);
      } else {
        durableStore.set(key, cloneVal(value));
      }
      return Promise.resolve();
    },
  };

  // Start clearAllData: day:2025-01-10 deletion is now pending in flight!
  const clearPromise = Storage.clearAllData(storage);

  // Concurrently commit a brand new day (2026-09-01) + meta while clearAllData is still awaiting day:2025-01-10!
  const newDayWall = new Date(2026, 8, 1, 15, 0, 0, 0).getTime();
  const newDayKey = Logic.localDayKey(newDayWall);
  Storage.commitSpan(storage, {
    key: "local/t-concurrent",
    model: "claude-opus-4-6",
    startedWallMs: newDayWall,
    durationMs: 45_000,
    isNewVisit: true,
  });
  Storage.upsertThreadMeta(storage, "local/t-concurrent", {
    environmentId: "local",
    threadId: "t-concurrent",
    title: "Concurrent Session",
  });

  // Now finish the pending old-day deletion
  releasePendingOldDelete();
  const clearResult = await clearPromise;

  assert.deepEqual(clearResult, { ok: true, failedKeys: [] });
  assert.deepEqual(Storage.getIndex(storage).days, [newDayKey]);
  assert.deepEqual(durableStore.get("index"), { version: 1, days: [newDayKey] });
  assert.equal(durableStore.has("day:2025-01-10"), false);
  assert.equal(Storage.getDayBucket(storage, newDayKey)?.totalMs, 45_000);

  const loaded = Storage.loadAllData(storage);
  assert.deepEqual(loaded.index.days, [newDayKey]);
  assert.equal(loaded.buckets[newDayKey]?.threads["local/t-concurrent"]?.ms, 45_000);
  assert.equal(loaded.meta["local/t-concurrent"]?.title, "Concurrent Session");
});

test("Codex R2 #5: rejecting only meta or index deletion in clearAllData keeps Clear History button enabled with Retry Clear label", async () => {
  const cloneVal = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

  for (const rejectedKey of ["meta", "index"]) {
    const durableStore = new Map();
    let failingKeys = new Set();
    const memoryCache = new Map();

    const storage = {
      get(key, fallback) {
        return memoryCache.has(key) ? memoryCache.get(key) : fallback;
      },
      set(key, value) {
        // Optimistic host cache deletes immediately even if durable IDB write rejects!
        if (value === undefined) {
          memoryCache.delete(key);
        } else {
          memoryCache.set(key, cloneVal(value));
        }
        if (failingKeys.has(key)) {
          return Promise.reject(new Error(`Durable delete failed for ${key}`));
        }
        if (value === undefined) {
          durableStore.delete(key);
        } else {
          durableStore.set(key, cloneVal(value));
        }
        return Promise.resolve();
      },
    };

    const wall = new Date(2026, 7, 20, 11, 0, 0, 0).getTime();
    Storage.commitSpan(storage, {
      key: "local/t-retry",
      model: "opus",
      startedWallMs: wall,
      durationMs: 25_000,
      isNewVisit: true,
    });
    Storage.upsertThreadMeta(storage, "local/t-retry", {
      environmentId: "local",
      threadId: "t-retry",
      title: "Retry Meta",
    });

    const mini = createMiniReact();
    let version = 0;
    const subs = new Set();
    const toasts = [];
    const controller = {
      getVersion: () => version,
      subscribe: (fn) => {
        subs.add(fn);
        return () => subs.delete(fn);
      },
      notify: () => {
        version += 1;
        for (const fn of Array.from(subs)) fn();
      },
      getPrefs: () => Storage.getPrefs(storage),
      getLiveElapsedMs: () => 0,
      getLiveTodayElapsedMs: () => 0,
      trackExportUrl() {},
      revokeExportUrl() {},
    };
    const mockUi = {
      Button: (p) =>
        mini.h("button", { "data-btn": true, disabled: p.disabled, onClick: p.onClick }, p.children),
      toast: {
        add(item) {
          toasts.push(item);
        },
      },
    };

    const SettingsComp = UI.createSettingsComponent(
      {
        React: mini.React,
        h: mini.h,
        storage,
        useLang: () => "en",
        t: (_zh, en) => en,
        confirm: async () => true,
      },
      controller,
    );
    const root = mini.createRoot();
    root.mount(SettingsComp, { ui: mockUi });

    // Reject ONLY `meta` (or ONLY `index`) during Clear History
    failingKeys = new Set([rejectedKey]);
    const initialBtn = findNodes(root.getTree(), (n) => n.props?.["data-btn"] === true).find(
      (b) => textContent(b) === "Clear History",
    );
    assert.equal(Boolean(initialBtn.props.disabled), false);
    await initialBtn.props.onClick();

    // Optimistic memory cache now has 0 tracked days and 0 meta entries, yet durable store still has rejectedKey!
    assert.equal(Storage.getIndex(storage).days.length, 0);
    assert.equal(Object.keys(Storage.getMetaMap(storage)).length, 0);
    assert.equal(durableStore.has(rejectedKey), true);
    assert.equal(toasts[toasts.length - 1]?.type, "error");

    // Button MUST remain enabled (`disabled === false`) and show "Retry Clear"!
    const retryBtn = findNodes(root.getTree(), (n) => n.props?.["data-btn"] === true).find(
      (b) => textContent(b) === "Retry Clear",
    );
    assert.ok(retryBtn, `Retry Clear button rendered when ${rejectedKey} rejected`);
    assert.equal(Boolean(retryBtn.props.disabled), false, `Retry Clear enabled when ${rejectedKey} rejected`);

    // Allow durable storage to succeed and click Retry Clear directly on the same mounted view
    failingKeys.clear();
    await retryBtn.props.onClick();

    assert.equal(durableStore.has(rejectedKey), false);
    assert.equal(toasts[toasts.length - 1]?.type, "success");
    const postSuccessBtn = findNodes(root.getTree(), (n) => n.props?.["data-btn"] === true).find(
      (b) => textContent(b) === "Clear History",
    );
    assert.ok(postSuccessBtn);
    assert.equal(Boolean(postSuccessBtn.props.disabled), true);
    root.unmount();
  }
});

test("Codex R2 #6: prototype-key model names (constructor, toString, valueOf, __proto__) accumulate safely across storage, aggregation, and CSV", () => {
  const store = createMockStorage();
  const wall = new Date(2026, 8, 12, 9, 0, 0, 0).getTime();
  const dayKey = Logic.localDayKey(wall);

  const commits = [
    { model: "constructor", durationMs: 1_500, isNewVisit: true },
    { model: "constructor", durationMs: 2_500, isNewVisit: false },
    { model: "toString", durationMs: 3_000, isNewVisit: true },
    { model: "valueOf", durationMs: 1_000, isNewVisit: false },
    { model: "__proto__", durationMs: 5_000, isNewVisit: true },
  ];

  let offset = 0;
  for (const c of commits) {
    Storage.commitSpan(store, {
      key: "local/t-proto",
      model: c.model,
      startedWallMs: wall + offset,
      durationMs: c.durationMs,
      isNewVisit: c.isNewVisit,
    });
    offset += c.durationMs + 1_000;
  }

  Storage.upsertThreadMeta(store, "constructor", {
    environmentId: "local",
    threadId: "proto-meta",
    model: "constructor",
  });
  assert.equal(Storage.getMetaMap(store).constructor.model, "constructor");

  const bucket = Storage.getDayBucket(store, dayKey);
  assert.equal(Object.getPrototypeOf(bucket.models), Object.prototype);
  assert.equal(Object.prototype.hasOwnProperty.call(bucket.models, "constructor"), true);
  assert.equal(Object.prototype.hasOwnProperty.call(bucket.models, "toString"), true);
  assert.equal(Object.prototype.hasOwnProperty.call(bucket.models, "valueOf"), true);
  assert.equal(Object.prototype.hasOwnProperty.call(bucket.models, "__proto__"), true);
  assert.equal(bucket.models.constructor, 4_000);
  assert.equal(bucket.models.toString, 3_000);
  assert.equal(bucket.models.valueOf, 1_000);
  assert.equal(bucket.models["__proto__"], 5_000);

  const tRec = bucket.threads["local/t-proto"];
  assert.equal(tRec.ms, 13_000);
  assert.equal(tRec.visits, 3);
  assert.equal(tRec.models.constructor, 4_000);
  assert.equal(tRec.models.toString, 3_000);
  assert.equal(tRec.models.valueOf, 1_000);
  assert.equal(tRec.models["__proto__"], 5_000);

  const loaded = Storage.loadAllData(store);
  const agg = Logic.aggregateBuckets(loaded.buckets, loaded.meta, [], [], {
    range: "today",
    todayKey: dayKey,
  });
  assert.equal(agg.totalMs, 13_000);
  assert.deepEqual(
    agg.byModel.map((m) => [m.model, m.ms]),
    [
      ["__proto__", 5_000],
      ["constructor", 4_000],
      ["toString", 3_000],
      ["valueOf", 1_000],
    ],
  );

  const csvRows = Logic.buildCsvRows(loaded.buckets, loaded.meta, [], []);
  const parsed = parseRfc4180Csv(Logic.buildCsvExport(csvRows));
  assert.equal(parsed.records.length, 4);

  const byModelCsv = new Map(parsed.records.map((r) => [r.model, r]));
  assert.equal(byModelCsv.get("__proto__")?.ms, "5000");
  assert.equal(byModelCsv.get("__proto__")?.visits, "3"); // largest ms (5000) gets all 3 visits
  assert.equal(byModelCsv.get("constructor")?.ms, "4000");
  assert.equal(byModelCsv.get("constructor")?.visits, "0");
  assert.equal(byModelCsv.get("toString")?.ms, "3000");
  assert.equal(byModelCsv.get("toString")?.visits, "0");
  assert.equal(byModelCsv.get("valueOf")?.ms, "1000");
  assert.equal(byModelCsv.get("valueOf")?.visits, "0");
});

// ---------------------------------------------------------------------------
// 9. Codex Round 3 Regressions (2 P1 + 3 P2)
// ---------------------------------------------------------------------------

test("Codex R3 #1: pre-flush overlay props ahead of deferred URL pushState track Draft A -> Draft B, Saved <-> Draft, and repeat draft revisits without bogus meta", () => {
  const m = JSON.parse(read("plugin.json"));
  const bundle = m.entries.web.map(read).join("\n;\n");
  const activateExtension = new Function("host", `"use strict";\n${bundle}\n`);

  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const origDateNow = Date.now;
  const origPerfNow = performance.now;

  let fakeWall = new Date(2026, 10, 12, 10, 0, 0, 0).getTime();
  let fakeMono = 500;
  Date.now = () => fakeWall;
  performance.now = () => fakeMono;
  const advance = (ms) => {
    fakeWall += ms;
    fakeMono += ms;
  };

  const winListeners = new Map();
  const docListeners = new Map();
  globalThis.window = {
    location: { pathname: "/", hash: "#/draft/A" },
    history: {
      pushState(_s, _t, url) {
        if (typeof url === "string") {
          globalThis.window.location.hash = url.startsWith("#") ? url : `#${url}`;
        }
      },
      replaceState(_s, _t, url) {
        if (typeof url === "string") {
          globalThis.window.location.hash = url.startsWith("#") ? url : `#${url}`;
        }
      },
    },
    addEventListener(evt, fn) {
      if (!winListeners.has(evt)) winListeners.set(evt, new Set());
      winListeners.get(evt).add(fn);
    },
    removeEventListener(evt, fn) {
      winListeners.get(evt)?.delete(fn);
    },
  };
  globalThis.document = {
    hasFocus: () => true,
    visibilityState: "visible",
    addEventListener(evt, fn) {
      if (!docListeners.has(evt)) docListeners.set(evt, new Set());
      docListeners.get(evt).add(fn);
    },
    removeEventListener(evt, fn) {
      docListeners.get(evt)?.delete(fn);
    },
  };

  try {
    const mini = createMiniReact();
    const storage = createMockStorage({
      prefs: {
        trackingEnabled: true,
        showCornerPill: true,
        retentionDays: 90,
        maxIdleCapMinutes: 30,
      },
    });
    let Overlay = null;
    const dispose = activateExtension({
      React: mini.React,
      h: mini.h,
      storage,
      useLang: () => "en",
      t: (_zh, en) => en,
      register(slot, Comp) {
        if (slot === "chat.overlay") Overlay = Comp;
        return () => {};
      },
      settings: () => () => {},
    });

    const todayKey = Logic.localDayKey(fakeWall);
    const root = mini.createRoot();

    // 1. Start on #/draft/A for 1,000ms
    root.mount(Overlay, {
      threadKey: "local:provisional-a",
      environmentId: "local",
      projectId: "proj-r3",
      model: "opus",
    });
    advance(1_000);

    // 2. Router subscriber delivers Draft B props BEFORE history.pushState("#/draft/B") flushes URL!
    root.update({
      threadKey: "local:provisional-b",
      environmentId: "local",
      projectId: "proj-r3",
      model: "sonnet",
    });
    // Now URL flushes to #/draft/B
    globalThis.window.history.pushState(null, "", "#/draft/B");
    advance(4_000);
    assert.equal(textContent(root.rerender()), "4s", "CornerPill reflects bound Draft B live time");

    // Mid-draft model switch on bound Draft B
    root.update({
      threadKey: "local:provisional-b",
      environmentId: "local",
      projectId: "proj-r3",
      model: "haiku",
    });
    advance(1_500);

    // 3. Pre-flush Draft B -> Saved S before pushState("#/local/saved-s")
    root.update({
      threadKey: "local:saved-s",
      environmentId: "local",
      projectId: "proj-r3",
      model: "opus",
    });
    globalThis.window.history.pushState(null, "", "#/local/saved-s");
    advance(2_500);

    // 4. Pre-flush Saved S -> Draft C before pushState("#/draft/C")
    root.update({
      threadKey: "local:provisional-c",
      environmentId: "local",
      projectId: "proj-r3",
      model: "sonnet",
    });
    globalThis.window.history.pushState(null, "", "#/draft/C");
    advance(3_000);

    // 5. Pre-flush revisit Draft C -> Draft B (tests stale override generation guard across B -> ... -> B)
    root.update({
      threadKey: "local:provisional-b",
      environmentId: "local",
      projectId: "proj-r3",
      model: "sonnet",
    });
    globalThis.window.history.pushState(null, "", "#/draft/B");
    advance(2_000);

    // Leave to #/settings
    globalThis.window.history.pushState(null, "", "#/settings");

    const bucket = Storage.getDayBucket(storage, todayKey);
    assert.equal(bucket.threads["raw:draft:A"]?.ms, 1_000);
    assert.equal(bucket.threads["raw:draft:B"]?.ms, 7_500);
    assert.deepEqual(bucket.threads["raw:draft:B"]?.models, { sonnet: 6_000, haiku: 1_500 });
    assert.equal(bucket.threads["local/saved-s"]?.ms, 2_500);
    assert.equal(bucket.threads["raw:draft:C"]?.ms, 3_000);

    // Bogus provisional saved keys must NEVER be written to threads or meta!
    const meta = Storage.getMetaMap(storage);
    assert.equal("local/provisional-a" in bucket.threads, false);
    assert.equal("local/provisional-b" in bucket.threads, false);
    assert.equal("local/provisional-c" in bucket.threads, false);
    assert.equal("local/provisional-a" in meta, false);
    assert.equal("local/provisional-b" in meta, false);
    assert.equal("local/provisional-c" in meta, false);
    assert.equal(meta["raw:draft:B"]?.threadId, null);
    assert.equal(meta["local/saved-s"]?.threadId, "saved-s");

    root.unmount();
    dispose();
  } finally {
    globalThis.window = origWindow;
    globalThis.document = origDocument;
    Date.now = origDateNow;
    performance.now = origPerfNow;
  }
});

test("Codex R3 #2: same-thread overlay unmount/remount preserves awaitingHumanResume and partial idle age without blocking switch to a different thread", () => {
  // 2a. Full web.js overlay unmount + remount after 15m idle expiry credits 0ms until human input
  const m = JSON.parse(read("plugin.json"));
  const bundle = m.entries.web.map(read).join("\n;\n");
  const activateExtension = new Function("host", `"use strict";\n${bundle}\n`);

  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const origDateNow = Date.now;
  const origPerfNow = performance.now;

  let fakeWall = new Date(2026, 10, 13, 9, 0, 0, 0).getTime();
  let fakeMono = 100;
  Date.now = () => fakeWall;
  performance.now = () => fakeMono;
  const advance = (ms) => {
    fakeWall += ms;
    fakeMono += ms;
  };

  const winListeners = new Map();
  const docListeners = new Map();
  globalThis.window = {
    location: { pathname: "/", hash: "#/local/idle-remount" },
    history: {
      pushState(_s, _t, url) {
        if (typeof url === "string") globalThis.window.location.hash = url;
      },
      replaceState(_s, _t, url) {
        if (typeof url === "string") globalThis.window.location.hash = url;
      },
    },
    addEventListener(evt, fn) {
      if (!winListeners.has(evt)) winListeners.set(evt, new Set());
      winListeners.get(evt).add(fn);
    },
    removeEventListener(evt, fn) {
      winListeners.get(evt)?.delete(fn);
    },
  };
  globalThis.document = {
    hasFocus: () => true,
    visibilityState: "visible",
    addEventListener(evt, fn) {
      if (!docListeners.has(evt)) docListeners.set(evt, new Set());
      docListeners.get(evt).add(fn);
    },
    removeEventListener(evt, fn) {
      docListeners.get(evt)?.delete(fn);
    },
    dispatch(evt) {
      for (const fn of Array.from(docListeners.get(evt) || [])) fn();
    },
  };

  try {
    const mini = createMiniReact();
    const storage = createMockStorage({
      prefs: {
        trackingEnabled: true,
        showCornerPill: false,
        retentionDays: 90,
        maxIdleCapMinutes: 15,
      },
    });
    let Overlay = null;
    const dispose = activateExtension({
      React: mini.React,
      h: mini.h,
      storage,
      register(slot, Comp) {
        if (slot === "chat.overlay") Overlay = Comp;
        return () => {};
      },
      settings: () => () => {},
    });

    const todayKey = Logic.localDayKey(fakeWall);
    const firstMount = mini.createRoot();
    firstMount.mount(Overlay, {
      threadKey: "local:idle-remount",
      environmentId: "local",
      model: "opus",
    });

    advance(899_000); // 14m 59s
    firstMount.update({
      threadKey: "local:idle-remount",
      environmentId: "local",
      model: "sonnet",
    });
    advance(2_000); // 15m 01s -> idle cap reached
    globalThis.window.history.pushState(null, "", "#/settings");
    firstMount.unmount();

    // Programmatic return + brand new overlay remount for the SAME thread -> 0ms extra credited!
    globalThis.window.history.pushState(null, "", "#/local/idle-remount");
    const remount = mini.createRoot();
    remount.mount(Overlay, {
      threadKey: "local:idle-remount",
      environmentId: "local",
      model: "opus",
    });
    advance(5_000);
    globalThis.window.history.pushState(null, "", "#/settings");
    assert.equal(Storage.getDayBucket(storage, todayKey).threads["local/idle-remount"].ms, 900_000);

    // Human pointerdown after returning resumes tracking cleanly
    globalThis.window.history.pushState(null, "", "#/local/idle-remount");
    globalThis.document.dispatch("pointerdown");
    advance(2_500);
    globalThis.window.history.pushState(null, "", "#/settings");
    assert.equal(Storage.getDayBucket(storage, todayKey).threads["local/idle-remount"].ms, 902_500);

    remount.unmount();
    dispose();
  } finally {
    globalThis.window = origWindow;
    globalThis.document = origDocument;
    Date.now = origDateNow;
    performance.now = origPerfNow;
  }

  // 2b. Engine-level: pre-expiry unmount/remount preserves remaining 1s idle grace, while switching to a DIFFERENT thread resets latch
  {
    const commits = [];
    const idA = { key: "local/t-a", openable: true };
    const idB = { key: "local/t-b", openable: true };
    const engine = Logic.createTrackerEngine({
      initialFocused: true,
      initialVisible: true,
      maxIdleCapMinutes: 15,
      onCommit: (c) => commits.push(c),
    });
    const w0 = 500_000_000;
    const owner1 = Symbol("o1");
    engine.setTarget(owner1, idA, "opus", w0, 0);
    // Unmount at 14:58 (before 15:00 cap!)
    engine.clearTarget(owner1, w0 + 898_000, 898_000);
    assert.equal(engine.getState().awaitingHumanResume, false);

    // Remount SAME thread at 14:59 without human input -> only 1s of grace remains!
    const owner2 = Symbol("o2");
    engine.setTarget(owner2, idA, "opus", w0 + 899_000, 899_000);
    engine.clearTarget(owner2, w0 + 910_000, 910_000);
    assert.equal(engine.getState().awaitingHumanResume, true);
    const totalA = commits.filter((c) => c.key === "local/t-a").reduce((s, c) => s + c.durationMs, 0);
    assert.equal(totalA, 899_000, "898s + 1s remaining grace = 899s");

    // Mounting a DIFFERENT thread clears awaitingHumanResume and tracks immediately
    const owner3 = Symbol("o3");
    engine.setTarget(owner3, idB, "sonnet", w0 + 911_000, 911_000);
    assert.equal(engine.getState().awaitingHumanResume, false);
    engine.clearTarget(owner3, w0 + 914_000, 914_000);
    const totalB = commits.filter((c) => c.key === "local/t-b").reduce((s, c) => s + c.durationMs, 0);
    assert.equal(totalB, 3_000);
  }
});

test("Codex R3 #3: meta-only and index-only durable failure preserves Retry Clear state across Settings unmount and remount", async () => {
  const cloneVal = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

  for (const rejectedKey of ["meta", "index"]) {
    const durableStore = new Map();
    const memoryCache = new Map();
    const failingKeys = new Set();

    const storage = {
      get(key, fallback) {
        return memoryCache.has(key) ? memoryCache.get(key) : fallback;
      },
      set(key, value) {
        if (value === undefined) memoryCache.delete(key);
        else memoryCache.set(key, cloneVal(value));

        if (failingKeys.has(key) && value === undefined) {
          return Promise.reject(new Error(`Durable delete rejected for ${key}`));
        }
        if (value === undefined) durableStore.delete(key);
        else durableStore.set(key, cloneVal(value));
        return Promise.resolve();
      },
    };

    const wall = new Date(2026, 9, 5, 11, 0, 0, 0).getTime();
    Storage.commitSpan(storage, {
      key: "local/t-remount-retry",
      model: "opus",
      startedWallMs: wall,
      durationMs: 12_000,
      isNewVisit: true,
    });
    Storage.upsertThreadMeta(storage, "local/t-remount-retry", {
      environmentId: "local",
      threadId: "t-remount-retry",
      title: "Retry Across Remount",
    });
    assert.equal(Storage.hasPendingClearRetry(storage), false);

    const mountPanel = (lang = "en") => {
      const mini = createMiniReact();
      const SettingsComp = UI.createSettingsComponent(
        {
          React: mini.React,
          h: mini.h,
          storage,
          useLang: () => lang,
          confirm: async () => true,
        },
        { subscribe: () => () => {}, getVersion: () => 0, notify() {} },
      );
      const mockUi = {
        Button: (p) =>
          mini.h("button", { "data-btn": true, disabled: p.disabled, onClick: p.onClick }, p.children),
      };
      const root = mini.createRoot();
      root.mount(SettingsComp, { ui: mockUi });
      const getClearBtn = () =>
        findNodes(root.getTree(), (n) => n.props?.["data-btn"] === true).find((b) =>
          /^(Clear History|Retry Clear|清空记录|重试清空)$/.test(textContent(b)),
        );
      return { root, getClearBtn };
    };

    // 1. Fail durable deletion on first Settings mount, then unmount Settings
    const first = mountPanel("en");
    failingKeys.add(rejectedKey);
    await first.getClearBtn().props.onClick();
    assert.equal(Storage.hasPendingClearRetry(storage), true);
    assert.equal(durableStore.has(rejectedKey), true);
    first.root.unmount();

    // 2. Remount Settings (even before and after clearing the transient failure) -> button MUST stay actionable!
    failingKeys.delete(rejectedKey);
    const secondZh = mountPanel("zh");
    assert.equal(textContent(secondZh.getClearBtn()), "重试清空");
    assert.equal(Boolean(secondZh.getClearBtn().props.disabled), false);
    secondZh.root.unmount();

    const thirdEn = mountPanel("en");
    assert.equal(textContent(thirdEn.getClearBtn()), "Retry Clear");
    assert.equal(Boolean(thirdEn.getClearBtn().props.disabled), false);

    // 3. Click Retry Clear on remounted panel -> durable residue deleted & retry latch cleared
    await thirdEn.getClearBtn().props.onClick();
    assert.equal(durableStore.has(rejectedKey), false);
    assert.equal(Storage.hasPendingClearRetry(storage), false);
    assert.equal(textContent(thirdEn.getClearBtn()), "Clear History");
    assert.equal(Boolean(thirdEn.getClearBtn().props.disabled), true);
    thirdEn.root.unmount();
  }
});

test("Codex R3 #4: pending clearAllData does not resurrect index entries for concurrently pruned days while preserving peer-clear failed days", async () => {
  const cloneVal = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

  function makeControllableStorage() {
    const cache = new Map();
    const durable = new Map();
    const heldDeletes = new Map();
    const failDeletes = new Set();

    return {
      cache,
      durable,
      heldDeletes,
      failDeletes,
      holdDelete(key) {
        let release;
        const gate = new Promise((res) => {
          release = res;
        });
        heldDeletes.set(key, { gate, release });
      },
      get(key, fallback) {
        return cache.has(key) ? cache.get(key) : fallback;
      },
      set(key, value) {
        if (value === undefined) cache.delete(key);
        else cache.set(key, cloneVal(value));

        if (value === undefined && failDeletes.has(key)) {
          return Promise.reject(new Error(`Delete failed for ${key}`));
        }
        if (value === undefined && heldDeletes.has(key)) {
          const { gate } = heldDeletes.get(key);
          heldDeletes.delete(key);
          return gate.then(() => {
            durable.delete(key);
          });
        }
        if (value === undefined) durable.delete(key);
        else durable.set(key, cloneVal(value));
        return Promise.resolve();
      },
    };
  }

  const todayWall = new Date(2026, 11, 7, 11, 0, 0, 0).getTime();
  const todayKey = Logic.localDayKey(todayWall);
  const yesterdayKey = Logic.shiftLocalDayKey(todayKey, -1);
  const backdatedWall = new Date(2026, 9, 1, 11, 0, 0, 0).getTime();
  const backdatedKey = Logic.localDayKey(backdatedWall);

  // 4a. Explicit pruneRetention during pending clearAllData
  {
    const storage = makeControllableStorage();
    Storage.commitSpan(storage, {
      key: "local/t-old",
      model: "opus",
      startedWallMs: todayWall - 86_400_000,
      durationMs: 2_000,
    });
    storage.holdDelete(`day:${yesterdayKey}`);
    const releaseOld = storage.heldDeletes.get(`day:${yesterdayKey}`).release;

    const clearPromise = Storage.clearAllData(storage);
    Storage.commitSpan(
      storage,
      { key: "local/t-back", model: "opus", startedWallMs: backdatedWall, durationMs: 1_000 },
      { retentionDays: 0 },
    );
    Storage.pruneRetention(storage, todayKey, 30);
    assert.equal(storage.durable.has(`day:${backdatedKey}`), false);

    releaseOld();
    const res = await clearPromise;
    assert.deepEqual(res, { ok: true, failedKeys: [] });
    assert.equal(storage.durable.has(`day:${backdatedKey}`), false);
    assert.deepEqual(Storage.getIndex(storage).days, []);
    assert.equal(storage.durable.has("index"), false);
  }

  // 4b. commitSpan new-day rollover pruning during pending clearAllData
  {
    const storage = makeControllableStorage();
    Storage.commitSpan(storage, {
      key: "local/t-old",
      model: "opus",
      startedWallMs: todayWall - 86_400_000,
      durationMs: 2_000,
    });
    storage.holdDelete(`day:${yesterdayKey}`);
    const releaseOld = storage.heldDeletes.get(`day:${yesterdayKey}`).release;

    const clearPromise = Storage.clearAllData(storage);
    Storage.commitSpan(
      storage,
      { key: "local/t-back", model: "opus", startedWallMs: backdatedWall, durationMs: 1_000 },
      { retentionDays: 0 },
    );
    // Commit today with retentionDays: 30 -> automatically prunes backdatedKey!
    Storage.commitSpan(
      storage,
      { key: "local/t-today", model: "sonnet", startedWallMs: todayWall, durationMs: 3_000 },
      { retentionDays: 30 },
    );

    releaseOld();
    const res = await clearPromise;
    assert.deepEqual(res, { ok: true, failedKeys: [] });
    assert.deepEqual(Storage.getIndex(storage).days, [todayKey]);
    assert.deepEqual(storage.durable.get("index").days, [todayKey]);
  }

  // 4c. Overlapping clears where peer clear B fails durable deletion of middle day before clear A finishes
  {
    const storage = makeControllableStorage();
    Storage.commitSpan(storage, {
      key: "local/t-old",
      model: "opus",
      startedWallMs: todayWall - 86_400_000,
      durationMs: 2_000,
    });
    storage.holdDelete(`day:${yesterdayKey}`);
    const releaseA = storage.heldDeletes.get(`day:${yesterdayKey}`).release;

    const clearA = Storage.clearAllData(storage);
    Storage.commitSpan(storage, {
      key: "local/t-mid",
      model: "opus",
      startedWallMs: todayWall,
      durationMs: 4_000,
    });

    storage.failDeletes.add(`day:${todayKey}`);
    const resB = await Storage.clearAllData(storage);
    assert.equal(resB.ok, false);
    assert.equal(storage.durable.has(`day:${todayKey}`), true);

    releaseA();
    const resA = await clearA;
    // Codex R6 #1: day:todayKey survived peer clear B's failed delete, so clear A fails on it too.
    assert.deepEqual(resA, { ok: false, failedKeys: [`day:${todayKey}`] });
    assert.equal(Storage.hasPendingClearRetry(storage), true);
    // Clear A MUST preserve todayKey in durable index via failedByPeerDays so durable day:todayKey is not orphaned!
    assert.deepEqual(Storage.getIndex(storage).days, [todayKey]);
    assert.deepEqual(storage.durable.get("index").days, [todayKey]);
  }
});

test("Codex R3 #5: over-attributed per-thread model subtotals are sanitized by getDayBucket and conserved by buildCsvRows", () => {
  const dayWall = new Date(2026, 11, 6, 14, 0, 0, 0).getTime();
  const dayKey = Logic.localDayKey(dayWall);

  // 5a. Corrupted stored bucket via Storage.getDayBucket + Storage.loadAllData -> buildCsvRows
  const store = createMockStorage();
  Storage.commitSpan(store, {
    key: "local/t-corrupt",
    model: "opus",
    startedWallMs: dayWall,
    durationMs: 60_000,
    isNewVisit: true,
  });
  const mutated = JSON.parse(JSON.stringify(store.get(`day:${dayKey}`)));
  mutated.threads["local/t-corrupt"].visits = 2;
  mutated.threads["local/t-corrupt"].models = { opus: 60_000, sonnet: 30_000 };
  store.set(`day:${dayKey}`, mutated);

  const repairedBucket = Storage.getDayBucket(store, dayKey);
  assert.equal(repairedBucket.threads["local/t-corrupt"].ms, 60_000);
  assert.deepEqual(
    repairedBucket.threads["local/t-corrupt"].models,
    {},
    "Over-attributed per-thread models map dropped to {} so thread ms remains authoritative",
  );

  const loaded = Storage.loadAllData(store);
  const sanitizedRows = Logic.buildCsvRows(loaded.buckets, loaded.meta, [], []);
  assert.equal(sanitizedRows.length, 1);
  assert.equal(sanitizedRows[0].model, "");
  assert.equal(sanitizedRows[0].ms, 60_000);
  assert.equal(sanitizedRows[0].visits, 2);

  // 5b. Direct raw bucket passed straight to Logic.buildCsvRows (bypassing Storage.getDayBucket)
  const rawBuckets = {
    [dayKey]: {
      day: dayKey,
      totalMs: 60_000,
      commits: 3,
      threads: {
        "local/t-raw-over": {
          ms: 60_000,
          visits: 3,
          firstAt: dayWall,
          lastAt: dayWall + 60_000,
          models: { opus: 45_000, sonnet: 20_000 },
        },
        "local/t-zero-over": {
          ms: 0,
          visits: 1,
          firstAt: dayWall,
          lastAt: dayWall,
          models: { opus: 5_000 },
        },
      },
    },
  };
  const rawRows = Logic.buildCsvRows(rawBuckets, {}, [], []);
  assert.equal(rawRows.length, 2);
  const overRow = rawRows.find((r) => r.threadId === "t-raw-over");
  const zeroRow = rawRows.find((r) => r.threadId === "t-zero-over");
  assert.deepEqual(
    [overRow.model, overRow.ms, overRow.visits],
    ["", 60_000, 3],
  );
  assert.deepEqual(
    [zeroRow.model, zeroRow.ms, zeroRow.visits],
    ["", 0, 1],
  );
});

// ---------------------------------------------------------------------------
// 10. Codex Round 4 Regressions (2 P1 + 3 P2)
// ---------------------------------------------------------------------------

function createDeferrableMiniReact() {
  const mini = createMiniReact();
  const baseUseEffect = mini.React.useEffect;
  let deferEffects = false;
  const deferredQueue = [];
  mini.React.useEffect = (effectFn, deps) => {
    baseUseEffect(() => {
      if (!deferEffects) {
        return effectFn();
      }
      let cleanup = null;
      let cancelled = false;
      deferredQueue.push(() => {
        if (!cancelled) {
          cleanup = effectFn() || null;
        }
      });
      return () => {
        cancelled = true;
        if (typeof cleanup === "function") {
          const fn = cleanup;
          cleanup = null;
          fn();
        }
      };
    }, deps);
  };
  return {
    ...mini,
    setDeferEffects(flag) {
      deferEffects = flag;
    },
    flushDeferredEffects() {
      const batch = deferredQueue.splice(0, deferredQueue.length);
      for (const run of batch) run();
    },
    pendingDeferredCount() {
      return deferredQueue.length;
    },
  };
}

test("Codex R4 #1: new overlay rendering ahead of URL flush with passive useEffect registration after pushState binds and tracks across Draft->Draft, Saved->Draft, and Draft->Saved", () => {
  const m = JSON.parse(read("plugin.json"));
  const bundle = m.entries.web.map(read).join("\n;\n");
  const activateExtension = new Function("host", `"use strict";\n${bundle}\n`);

  const cases = [
    ["#/draft/A", "local:prov-a", "raw:draft:A", "#/draft/B", "local:prov-b", "raw:draft:B"],
    ["#/local/S", "local:S", "local/S", "#/draft/B", "local:prov-b", "raw:draft:B"],
    ["#/draft/A", "local:prov-a", "raw:draft:A", "#/local/S", "local:S", "local/S"],
  ];

  for (const [initialHash, oldProp, expectedOldKey, destHash, nextProp, expectedNextKey] of cases) {
    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    const origDateNow = Date.now;
    const origPerfNow = performance.now;

    let fakeWall = new Date(2026, 11, 7, 10, 0, 0, 0).getTime();
    let fakeMono = 1_000;
    Date.now = () => fakeWall;
    performance.now = () => fakeMono;
    const advance = (ms) => {
      fakeWall += ms;
      fakeMono += ms;
    };

    const winListeners = new Map();
    const docListeners = new Map();
    globalThis.window = {
      location: { pathname: "/", hash: initialHash },
      history: {
        pushState(_s, _t, url) {
          if (typeof url === "string") {
            globalThis.window.location.hash = url.startsWith("#") ? url : `#${url}`;
          }
        },
        replaceState(_s, _t, url) {
          if (typeof url === "string") {
            globalThis.window.location.hash = url.startsWith("#") ? url : `#${url}`;
          }
        },
      },
      addEventListener(evt, fn) {
        if (!winListeners.has(evt)) winListeners.set(evt, new Set());
        winListeners.get(evt).add(fn);
      },
      removeEventListener(evt, fn) {
        winListeners.get(evt)?.delete(fn);
      },
    };
    globalThis.document = {
      hasFocus: () => true,
      visibilityState: "visible",
      addEventListener(evt, fn) {
        if (!docListeners.has(evt)) docListeners.set(evt, new Set());
        docListeners.get(evt).add(fn);
      },
      removeEventListener(evt, fn) {
        docListeners.get(evt)?.delete(fn);
      },
      dispatch(evt) {
        for (const fn of Array.from(docListeners.get(evt) || [])) fn();
      },
    };

    try {
      const mini = createDeferrableMiniReact();
      const storage = createMockStorage();
      let Overlay = null;
      const dispose = activateExtension({
        React: mini.React,
        h: mini.h,
        storage,
        register(slot, Comp) {
          if (slot === "chat.overlay") Overlay = Comp;
          return () => {};
        },
        settings: () => () => {},
      });

      const todayKey = Logic.localDayKey(fakeWall);
      const rootA = mini.createRoot();
      rootA.mount(Overlay, {
        threadKey: oldProp,
        environmentId: "local",
        model: "opus",
      });
      advance(1_000);

      // Render new overlay B ahead of pushState while deferring its passive effects until AFTER pushState!
      mini.setDeferEffects(true);
      const rootB = mini.createRoot();
      rootB.mount(Overlay, {
        threadKey: nextProp,
        environmentId: "local",
        model: "sonnet",
      });
      assert.ok(mini.pendingDeferredCount() > 0);

      // URL flushes before rootB's passive registry/identity effects run
      globalThis.window.history.pushState(null, "", destHash);
      mini.setDeferEffects(false);
      mini.flushDeferredEffects();

      rootA.unmount();
      globalThis.document.dispatch("keydown");
      advance(4_000);
      globalThis.window.history.pushState(null, "", "#/settings");

      const bucket = Storage.getDayBucket(storage, todayKey);
      assert.equal(
        bucket.threads[expectedOldKey]?.ms,
        1_000,
        `${initialHash} -> ${destHash}: initial thread credited 1000ms`,
      );
      assert.equal(
        bucket.threads[expectedNextKey]?.ms,
        4_000,
        `${initialHash} -> ${destHash}: destination thread credited 4000ms`,
      );
      assert.equal(bucket.threads[expectedNextKey]?.models?.sonnet, 4_000);

      rootB.unmount();
      dispose();
    } finally {
      globalThis.window = origWindow;
      globalThis.document = origDocument;
      Date.now = origDateNow;
      performance.now = origPerfNow;
    }
  }
});

test("Codex R4 #2: known saved, promoted, or previously-claimed draft composites never steal an unclaimed draft on remount", () => {
  const m = JSON.parse(read("plugin.json"));
  const bundle = m.entries.web.map(read).join("\n;\n");
  const activateExtension = new Function("host", `"use strict";\n${bundle}\n`);

  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const origDateNow = Date.now;
  const origPerfNow = performance.now;

  let fakeWall = new Date(2026, 11, 7, 11, 0, 0, 0).getTime();
  let fakeMono = 500;
  Date.now = () => fakeWall;
  performance.now = () => fakeMono;
  const advance = (ms) => {
    fakeWall += ms;
    fakeMono += ms;
  };

  const winListeners = new Map();
  const docListeners = new Map();
  globalThis.window = {
    location: { pathname: "/", hash: "#/local/S" },
    history: {
      pushState(_s, _t, url) {
        if (typeof url === "string") globalThis.window.location.hash = url;
      },
      replaceState(_s, _t, url) {
        if (typeof url === "string") globalThis.window.location.hash = url;
      },
    },
    addEventListener(evt, fn) {
      if (!winListeners.has(evt)) winListeners.set(evt, new Set());
      winListeners.get(evt).add(fn);
    },
    removeEventListener(evt, fn) {
      winListeners.get(evt)?.delete(fn);
    },
  };
  globalThis.document = {
    hasFocus: () => true,
    visibilityState: "visible",
    addEventListener(evt, fn) {
      if (!docListeners.has(evt)) docListeners.set(evt, new Set());
      docListeners.get(evt).add(fn);
    },
    removeEventListener(evt, fn) {
      docListeners.get(evt)?.delete(fn);
    },
  };

  try {
    const mini = createMiniReact();
    const storage = createMockStorage();
    let Overlay = null;
    const dispose = activateExtension({
      React: mini.React,
      h: mini.h,
      storage,
      register(slot, Comp) {
        if (slot === "chat.overlay") Overlay = Comp;
        return () => {};
      },
      settings: () => () => {},
    });

    const todayKey = Logic.localDayKey(fakeWall);

    // 2a. Known saved composite remounts on #/draft/D before D's real overlay mounts
    const s1 = mini.createRoot();
    s1.mount(Overlay, { threadKey: "local:S", environmentId: "local", model: "opus" });
    advance(1_000);
    globalThis.window.history.pushState(null, "", "#/draft/D");
    s1.unmount();

    const retainedSaved = mini.createRoot();
    retainedSaved.mount(Overlay, { threadKey: "local:S", environmentId: "local", model: "opus" });
    advance(3_000);

    const draftD = mini.createRoot();
    draftD.mount(Overlay, { threadKey: "local:provisional-d", environmentId: "local", model: "sonnet" });
    retainedSaved.unmount();
    advance(2_000);

    // 2b. Known draft composite ("local:provisional-d" -> D) remounts on unclaimed #/draft/D2 before D2's real overlay mounts
    globalThis.window.history.pushState(null, "", "#/draft/D2");
    draftD.unmount();

    const retainedDraftD = mini.createRoot();
    retainedDraftD.mount(Overlay, {
      threadKey: "local:provisional-d",
      environmentId: "local",
      model: "sonnet",
    });
    advance(2_500);

    const draftD2 = mini.createRoot();
    draftD2.mount(Overlay, {
      threadKey: "local:provisional-d2",
      environmentId: "local",
      model: "haiku",
    });
    retainedDraftD.unmount();
    advance(1_500);

    // 2c. Promote D2 in-place to #/local/provisional-d2, unmount, then remount on unclaimed #/draft/D3
    globalThis.window.history.replaceState(null, "", "#/local/provisional-d2");
    advance(1_200);
    globalThis.window.history.pushState(null, "", "#/draft/D3");
    draftD2.unmount();

    const retainedPromoted = mini.createRoot();
    retainedPromoted.mount(Overlay, {
      threadKey: "local:provisional-d2",
      environmentId: "local",
      model: "haiku",
    });
    advance(2_000);

    const draftD3 = mini.createRoot();
    draftD3.mount(Overlay, {
      threadKey: "local:provisional-d3",
      environmentId: "local",
      model: "opus",
    });
    retainedPromoted.unmount();
    advance(1_800);
    globalThis.window.history.pushState(null, "", "#/settings");

    const threads = Storage.getDayBucket(storage, todayKey).threads;
    assert.equal(threads["local/S"]?.ms, 1_000);
    assert.equal(threads["raw:draft:D"]?.ms, 2_000, "Saved remount credited 0ms to D and did not steal D");
    assert.equal(threads["raw:draft:D2"]?.ms, 1_500, "Draft D remount credited 0ms to D2 and did not steal D2");
    assert.equal(threads["local/provisional-d2"]?.ms, 1_200);
    assert.equal(threads["raw:draft:D3"]?.ms, 1_800, "Promoted remount credited 0ms to D3 and did not steal D3");

    draftD3.unmount();
    dispose();
  } finally {
    globalThis.window = origWindow;
    globalThis.document = origDocument;
    Date.now = origDateNow;
    performance.now = origPerfNow;
  }
});

test("Codex R4 #3: clearAllData failed day/meta deletions are superseded when durably deleted by peer clear or FIFO retention prune without reindexing deleted days", async () => {
  const cloneVal = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const todayWall = new Date(2026, 11, 7, 11, 0, 0, 0).getTime();
  const todayKey = Logic.localDayKey(todayWall);

  // 3a. Peer Clear #2 succeeds on day + meta while older Clear #1 failed day + meta and held on another key
  {
    const cache = new Map();
    const durable = new Map();
    const pending = [];
    const fail = new Set();
    const hold = new Set();

    const storage = {
      get(k, fb) {
        return cache.has(k) ? cache.get(k) : fb;
      },
      set(k, v) {
        if (v === undefined) cache.delete(k);
        else cache.set(k, cloneVal(v));
        if (fail.has(k) && v === undefined) {
          return Promise.reject(new Error(`failed ${k}`));
        }
        if (hold.has(k) && v === undefined) {
          return new Promise((resolve) => {
            pending.push(() => {
              if (v === undefined) durable.delete(k);
              else durable.set(k, cloneVal(v));
              resolve();
            });
          });
        }
        if (v === undefined) durable.delete(k);
        else durable.set(k, cloneVal(v));
        return Promise.resolve();
      },
    };

    const yesterdayWall = todayWall - 86_400_000;
    const yesterdayKey = Logic.localDayKey(yesterdayWall);
    Storage.commitSpan(storage, {
      key: "local/T",
      model: "opus",
      startedWallMs: yesterdayWall,
      durationMs: 1_000,
    });
    Storage.commitSpan(storage, {
      key: "local/T",
      model: "opus",
      startedWallMs: todayWall,
      durationMs: 1_000,
    });
    Storage.upsertThreadMeta(storage, "local/T", { environmentId: "local", threadId: "T" });

    hold.add(`day:${yesterdayKey}`);
    fail.add(`day:${todayKey}`);
    fail.add("meta");
    const older = Storage.clearAllData(storage);

    hold.delete(`day:${yesterdayKey}`);
    fail.delete(`day:${todayKey}`);
    fail.delete("meta");
    const newerRes = await Storage.clearAllData(storage);
    assert.deepEqual(newerRes, { ok: true, failedKeys: [] });
    assert.equal(durable.has(`day:${todayKey}`), false);
    assert.equal(durable.has("meta"), false);

    pending.shift()();
    const olderRes = await older;
    assert.deepEqual(olderRes, { ok: true, failedKeys: [] });
    assert.deepEqual(Storage.getIndex(storage).days, []);
    assert.equal(durable.has("index"), false);
    assert.equal(Storage.hasPendingClearRetry(storage), false);
  }

  // 3b. FIFO durability queue: Clear #1 fails durable day delete, subsequent pruneRetention succeeds in FIFO order -> index stays []
  {
    const cache = new Map();
    const durable = new Map();
    const queued = [];
    let rejectNextDayDelete = false;

    const storage = {
      get(k, fb) {
        return cache.has(k) ? cache.get(k) : fb;
      },
      set(k, v) {
        if (v === undefined) cache.delete(k);
        else cache.set(k, cloneVal(v));
        const shouldFail = rejectNextDayDelete && k.startsWith("day:") && v === undefined;
        if (shouldFail) rejectNextDayDelete = false;
        return new Promise((resolve, reject) => {
          queued.push(() => {
            if (shouldFail) {
              reject(new Error("transient durable delete failure"));
              return;
            }
            if (v === undefined) durable.delete(k);
            else durable.set(k, cloneVal(v));
            resolve();
          });
        });
      },
    };

    const flushFifo = async () => {
      while (queued.length > 0) {
        queued.shift()();
        for (let i = 0; i < 5; i += 1) {
          await Promise.resolve();
        }
      }
    };

    const expiredWall = new Date(2026, 10, 4, 11, 0, 0, 0).getTime();
    const expiredKey = Logic.localDayKey(expiredWall);
    Storage.commitSpan(
      storage,
      { key: "local/T", model: "opus", startedWallMs: expiredWall, durationMs: 1_000 },
      { retentionDays: 0 },
    );
    await flushFifo();

    rejectNextDayDelete = true;
    const clearPromise = Storage.clearAllData(storage);
    assert.deepEqual(Storage.pruneRetention(storage, todayKey, 30), [expiredKey]);
    await flushFifo();
    const clearRes = await clearPromise;

    assert.deepEqual(clearRes, { ok: true, failedKeys: [] });
    assert.equal(durable.has(`day:${expiredKey}`), false);
    assert.deepEqual(Storage.getIndex(storage).days, []);
    assert.deepEqual(durable.get("index")?.days ?? [], []);
    assert.equal(Storage.hasPendingClearRetry(storage), false);
  }
});

test("Codex R4 #4: older Clear finishing ok out of order never clears a newer Clear's pending retry flag for day or meta failures", async () => {
  const cloneVal = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const todayWall = new Date(2026, 11, 7, 11, 0, 0, 0).getTime();
  const todayKey = Logic.localDayKey(todayWall);
  const firstDay = Logic.shiftLocalDayKey(todayKey, -1);

  for (const failureMode of ["meta", "day"]) {
    const cache = new Map();
    const durable = new Map();
    const pending = [];
    const fail = new Set();
    const hold = new Set();

    const storage = {
      get(k, fb) {
        return cache.has(k) ? cache.get(k) : fb;
      },
      set(k, v) {
        if (v === undefined) cache.delete(k);
        else cache.set(k, cloneVal(v));
        if (fail.has(k) && v === undefined) {
          return Promise.reject(new Error(`failed ${k}`));
        }
        if (hold.has(k) && v === undefined) {
          return new Promise((resolve) => {
            pending.push(() => {
              if (v === undefined) durable.delete(k);
              else durable.set(k, cloneVal(v));
              resolve();
            });
          });
        }
        if (v === undefined) durable.delete(k);
        else durable.set(k, cloneVal(v));
        return Promise.resolve();
      },
    };

    Storage.commitSpan(storage, {
      key: "local/T",
      model: "opus",
      startedWallMs: todayWall - 86_400_000,
      durationMs: 1_000,
    });
    hold.add(`day:${firstDay}`);
    const older = Storage.clearAllData(storage);
    hold.delete(`day:${firstDay}`);

    if (failureMode === "meta") {
      Storage.upsertThreadMeta(storage, "local/T", { title: "Unremoved Title" });
      fail.add("meta");
    } else {
      Storage.commitSpan(storage, {
        key: "local/T",
        model: "opus",
        startedWallMs: todayWall,
        durationMs: 1_000,
      });
      fail.add(`day:${todayKey}`);
    }

    const expectedFailedKey = failureMode === "meta" ? "meta" : `day:${todayKey}`;
    const newerRes = await Storage.clearAllData(storage);
    assert.deepEqual(newerRes, { ok: false, failedKeys: [expectedFailedKey] });
    assert.equal(Storage.hasPendingClearRetry(storage), true);

    // Finish older Clear #1 out of order (older's own operations all succeeded!)
    pending.shift()();
    await older;
    assert.equal(durable.has(expectedFailedKey), true);
    assert.equal(
      Storage.hasPendingClearRetry(storage),
      true,
      `Older clear must not erase pending retry flag after newer ${failureMode} failure`,
    );

    // Mount fresh Settings UI -> button MUST render enabled "Retry Clear" and succeed when clicked!
    const mini = createMiniReact();
    const SettingsComp = UI.createSettingsComponent(
      {
        storage,
        h: mini.h,
        React: mini.React,
        useLang: () => "en",
        confirm: async () => true,
      },
      { subscribe: () => () => {}, getVersion: () => 0, notify() {} },
    );
    const root = mini.createRoot();
    root.mount(SettingsComp, {
      ui: { Button: (p) => mini.h("button", p, p.children) },
    });
    const getClearBtn = () =>
      findNodes(
        root.getTree(),
        (n) => n.tag === "button" && /^(Retry Clear|Clear History)$/.test(textContent(n)),
      )[0];

    assert.equal(textContent(getClearBtn()), "Retry Clear");
    assert.equal(Boolean(getClearBtn().props.disabled), false);

    fail.delete(expectedFailedKey);
    await getClearBtn().props.onClick();

    assert.equal(durable.has(expectedFailedKey), false);
    assert.equal(Storage.hasPendingClearRetry(storage), false);
    assert.equal(textContent(getClearBtn()), "Clear History");
    assert.equal(Boolean(getClearBtn().props.disabled), true);
    root.unmount();
  }
});

// ---------------------------------------------------------------------------
// 11. Codex Round 5 Regressions (2 P1 + 2 P2)
// ---------------------------------------------------------------------------

function withOverlayHarness(initialHash, fn) {
  const m = JSON.parse(read("plugin.json"));
  const bundle = m.entries.web.map(read).join("\n;\n");
  const activateExtension = new Function("host", `"use strict";\n${bundle}\n`);

  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const origDateNow = Date.now;
  const origPerfNow = performance.now;

  let fakeWall = new Date(2026, 11, 7, 10, 0, 0, 0).getTime();
  let fakeMono = 1_000;
  Date.now = () => fakeWall;
  performance.now = () => fakeMono;

  const docListeners = new Map();
  const setHash = (url) => {
    if (typeof url === "string") {
      globalThis.window.location.hash = url.startsWith("#") ? url : `#${url}`;
    }
  };
  globalThis.window = {
    location: { pathname: "/", hash: initialHash },
    history: {
      pushState: (_s, _t, url) => setHash(url),
      replaceState: (_s, _t, url) => setHash(url),
    },
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.document = {
    hasFocus: () => true,
    visibilityState: "visible",
    addEventListener(evt, handler) {
      if (!docListeners.has(evt)) docListeners.set(evt, new Set());
      docListeners.get(evt).add(handler);
    },
    removeEventListener(evt, handler) {
      docListeners.get(evt)?.delete(handler);
    },
  };

  try {
    const mini = createDeferrableMiniReact();
    const storage = createMockStorage();
    let Overlay = null;
    const dispose = activateExtension({
      React: mini.React,
      h: mini.h,
      storage,
      register(slot, Comp) {
        if (slot === "chat.overlay") Overlay = Comp;
        return () => {};
      },
      settings: () => () => {},
    });
    const todayKey = Logic.localDayKey(fakeWall);
    try {
      fn({
        mini,
        storage,
        advance(ms) {
          fakeWall += ms;
          fakeMono += ms;
        },
        mountOverlay(props) {
          const root = mini.createRoot();
          root.mount(Overlay, props);
          return root;
        },
        keydown() {
          for (const handler of Array.from(docListeners.get("keydown") || [])) handler();
        },
        threads: () => Storage.getDayBucket(storage, todayKey)?.threads ?? {},
      });
    } finally {
      dispose();
    }
  } finally {
    globalThis.window = origWindow;
    globalThis.document = origDocument;
    Date.now = origDateNow;
    performance.now = origPerfNow;
  }
}

test("Codex R5 #1: Saved -> Draft binds a pre-flush overlay however late its passive effects run (no time window), without letting known composites claim the draft", () => {
  for (const passiveDelayMs of [250, 251, 3_600_000]) {
    withOverlayHarness("#/local/S", ({ mini, advance, mountOverlay, keydown, threads }) => {
      const saved = mountOverlay({ threadKey: "local:S", model: "opus" });
      advance(1_000);

      // The draft overlay renders while the hash is still #/local/S; its effects run long after the flush.
      mini.setDeferEffects(true);
      const draft = mountOverlay({ threadKey: "local:provisional-d", model: "sonnet" });
      assert.ok(mini.pendingDeferredCount() > 0);
      globalThis.window.history.pushState(null, "", "#/draft/D");
      advance(passiveDelayMs);
      mini.setDeferEffects(false);
      mini.flushDeferredEffects();

      saved.unmount();
      keydown();
      advance(4_000);
      globalThis.window.history.pushState(null, "", "#/settings");

      assert.equal(threads()["local/S"]?.ms, 1_000, `delay ${passiveDelayMs}ms: saved thread`);
      assert.equal(threads()["raw:draft:D"]?.ms, 4_000, `delay ${passiveDelayMs}ms: draft`);
      assert.equal(threads()["raw:draft:D"]?.models?.sonnet, 4_000);
      draft.unmount();
    });
  }

  // Without a window, eligibility is purely structural: a retained saved overlay and a draft overlay
  // that already claimed A must never claim the unclaimed draft B, no matter how much time passes.
  withOverlayHarness("#/local/S", ({ advance, mountOverlay, keydown, threads }) => {
    const saved = mountOverlay({ threadKey: "local:S", model: "opus" });
    advance(1_000);
    globalThis.window.history.pushState(null, "", "#/draft/A");
    const draftA = mountOverlay({ threadKey: "local:provisional-a", model: "opus" });
    keydown();
    advance(2_000);
    globalThis.window.history.pushState(null, "", "#/draft/B");
    keydown();
    advance(4_000);
    draftA.update({ threadKey: "local:provisional-a", model: "sonnet", projectId: "p1" });
    saved.update({ threadKey: "local:S", model: "sonnet" });
    keydown();
    advance(4_000);
    globalThis.window.history.pushState(null, "", "#/settings");

    assert.equal(threads()["local/S"]?.ms, 1_000);
    assert.equal(threads()["raw:draft:A"]?.ms, 2_000);
    assert.equal(threads()["raw:draft:B"], undefined);
    draftA.unmount();
    saved.unmount();
  });

  // An abandoned unbound overlay rendered under a non-matching route two or more distinct
  // navigations earlier must NOT hijack a future unclaimed draft (route-epoch bound, zero timers).
  withOverlayHarness("#/local/S", ({ advance, mountOverlay, keydown, threads }) => {
    const staleUnbound = mountOverlay({ threadKey: "local:abandoned", model: "opus" });
    advance(1_000);
    globalThis.window.history.pushState(null, "", "#/settings");
    advance(1_000);
    globalThis.window.history.pushState(null, "", "#/draft/Z");
    keydown();
    advance(3_000);
    globalThis.window.history.pushState(null, "", "#/settings");

    assert.equal(threads()["raw:draft:Z"], undefined);
    staleUnbound.unmount();
  });
});

test("Codex R5 #2: draft overlay remounting during promotion to its matching saved thread keeps tracking, whether the old owner unmounts before or after the URL flush", () => {
  for (const environmentId of [undefined, "local"]) {
    for (const unmountBeforeFlush of [false, true]) {
      const label = `environmentId=${environmentId} unmountBeforeFlush=${unmountBeforeFlush}`;
      withOverlayHarness("#/draft/D", ({ mini, storage, advance, mountOverlay, keydown, threads }) => {
        const props = { threadKey: "local:preallocated", model: "opus" };
        if (environmentId) props.environmentId = environmentId;
        const old = mountOverlay(props);
        advance(1_000);

        // Remount renders while the hash is still #/draft/D; replaceState flushes before its effects.
        if (unmountBeforeFlush) old.unmount();
        mini.setDeferEffects(true);
        const next = mountOverlay(props);
        assert.ok(mini.pendingDeferredCount() > 0);
        globalThis.window.history.replaceState(null, "", "#/local/preallocated");
        mini.setDeferEffects(false);
        mini.flushDeferredEffects();
        if (!unmountBeforeFlush) old.unmount();

        keydown();
        advance(4_000);
        globalThis.window.history.pushState(null, "", "#/settings");

        assert.equal(threads()["raw:draft:D"]?.ms, 1_000, label);
        assert.equal(threads()["local/preallocated"]?.ms, 4_000, label);
        assert.equal(Storage.getMetaMap(storage)["local/preallocated"]?.threadId, "preallocated");
        next.unmount();
      });
    }
  }

  // The match is a function of (props, route) only: a route in another environment, or one the
  // overlay's own threadKey does not name, never adopts the remounted draft overlay.
  const mismatches = [
    [{ threadKey: "local:thread-p", model: "opus" }, "#/remote/thread-p", "remote/thread-p"],
    [{ threadKey: "local:thread-p", environmentId: "local", model: "opus" }, "#/remote/thread-p", "remote/thread-p"],
    [{ threadKey: "bare-draft-key", environmentId: "local", model: "opus" }, "#/local/other", "local/other"],
  ];
  for (const [props, destHash, forbiddenKey] of mismatches) {
    withOverlayHarness("#/draft/D", ({ mini, storage, advance, mountOverlay, keydown, threads }) => {
      const old = mountOverlay(props);
      advance(1_000);
      mini.setDeferEffects(true);
      const next = mountOverlay(props);
      globalThis.window.history.replaceState(null, "", destHash);
      mini.setDeferEffects(false);
      mini.flushDeferredEffects();
      old.unmount();
      keydown();
      advance(4_000);
      globalThis.window.history.pushState(null, "", "#/settings");

      assert.equal(threads()["raw:draft:D"]?.ms, 1_000, destHash);
      assert.equal(threads()[forbiddenKey], undefined, destHash);
      assert.equal(Storage.getMetaMap(storage)[forbiddenKey], undefined, destHash);
      next.unmount();
    });
  }
});

test("Codex R5 #3: a failed day/meta deletion is superseded exactly when the key journal shows a durable delete newer than the last write (FIFO older Clear success, newer Clear rejection)", async () => {
  const wall = new Date(2026, 11, 7, 11, 0, 0, 0).getTime();
  const day = Logic.localDayKey(wall);
  const dayKey = `day:${day}`;

  const createFifoStorage = () => {
    const cache = new Map();
    const durable = new Map();
    const queued = [];
    const failures = new Set();
    const apply = (map, key, value) => {
      if (value === undefined) map.delete(key);
      else map.set(key, structuredClone(value));
    };
    return {
      cache,
      durable,
      failures,
      get: (key, fallback) => (cache.has(key) ? cache.get(key) : fallback),
      set(key, value) {
        apply(cache, key, value);
        const shouldFail = value === undefined && failures.delete(key);
        return new Promise((resolve, reject) => {
          queued.push(() => {
            if (shouldFail) return reject(new Error(`Durable delete rejected: ${key}`));
            apply(durable, key, value);
            return resolve();
          });
        });
      },
      async flush() {
        while (queued.length) {
          queued.shift()();
          for (let turn = 0; turn < 12; turn += 1) await Promise.resolve();
        }
      },
    };
  };
  const snapshot = (storage, results) => ({
    results,
    index: Storage.getIndex(storage).days,
    durableIndex: storage.durable.get("index")?.days ?? [],
    hasBucket: storage.durable.has(dayKey),
    retry: Storage.hasPendingClearRetry(storage),
  });
  const clean = { ok: true, failedKeys: [] };

  for (const interveningWrite of [false, true]) {
    const storage = createFifoStorage();
    const commit = (model) =>
      Storage.commitSpan(storage, { key: "local/T", model, durationMs: 1_000, startedWallMs: wall });
    commit("opus");
    await storage.flush();

    const older = Storage.clearAllData(storage);
    if (interveningWrite) commit("sonnet");
    storage.failures.add(dayKey);
    const newer = Storage.clearAllData(storage);
    await storage.flush();

    assert.deepEqual(
      snapshot(storage, await Promise.all([older, newer])),
      {
        results: [clean, interveningWrite ? { ok: false, failedKeys: [dayKey] } : clean],
        index: interveningWrite ? [day] : [],
        durableIndex: interveningWrite ? [day] : [],
        hasBucket: interveningWrite,
        retry: interveningWrite,
      },
      `interveningWrite=${interveningWrite}`,
    );
  }

  // Same rule for meta: the older Clear's durable meta delete supersedes the newer rejection unless
  // meta was rewritten in between.
  for (const interveningWrite of [false, true]) {
    const storage = createFifoStorage();
    Storage.upsertThreadMeta(storage, "local/T", { title: "First" });
    await storage.flush();

    const older = Storage.clearAllData(storage);
    if (interveningWrite) Storage.upsertThreadMeta(storage, "local/T", { title: "Second" });
    storage.failures.add("meta");
    const newer = Storage.clearAllData(storage);
    await storage.flush();

    assert.deepEqual(
      [await older, await newer, storage.durable.has("meta"), Storage.hasPendingClearRetry(storage)],
      interveningWrite
        ? [clean, { ok: false, failedKeys: ["meta"] }, true, true]
        : [clean, clean, false, false],
      `meta interveningWrite=${interveningWrite}`,
    );
  }

  // A bucket the journal has never seen written or deleted is not "durably absent": one failed
  // delete of it stays failed and stays indexed.
  const preexisting = createFifoStorage();
  const bucket = { day, totalMs: 1_000, commits: 1, threads: {}, models: {}, hourlyMs: [] };
  preexisting.cache.set(dayKey, bucket);
  preexisting.durable.set(dayKey, bucket);
  preexisting.failures.add(dayKey);
  const lone = Storage.clearAllData(preexisting);
  await preexisting.flush();
  assert.deepEqual(snapshot(preexisting, [await lone]), {
    results: [{ ok: false, failedKeys: [dayKey] }],
    index: [day],
    durableIndex: [day],
    hasBucket: true,
    retry: true,
  });
});

test("Codex R5 #4: Retry Clear label follows Storage.hasPendingClearRetry alone, resetting after a successful retry on the same mount and on a Settings remount during the retry", async () => {
  const cloneVal = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  assert.doesNotMatch(read("ui.js"), /clearFailed/i, "no per-mount copy of the retry flag");

  for (const remountDuringRetry of [false, true]) {
    for (const liveController of [true, false]) {
      // A stubbed controller cannot reach a different mount, so that pairing has nothing to assert.
      if (remountDuringRetry && !liveController) continue;
      const label = `remountDuringRetry=${remountDuringRetry} liveController=${liveController}`;
      const cache = new Map();
      const durable = new Map();
      const pending = [];
      const fail = new Set();
      const hold = new Set();
      const storage = {
        get: (k, fb) => (cache.has(k) ? cache.get(k) : fb),
        set(k, v) {
          if (v === undefined) cache.delete(k);
          else cache.set(k, cloneVal(v));
          if (v === undefined && fail.has(k)) return Promise.reject(new Error(`failed ${k}`));
          const commit = () => {
            if (v === undefined) durable.delete(k);
            else durable.set(k, cloneVal(v));
          };
          if (v === undefined && hold.has(k)) {
            return new Promise((resolve) => {
              pending.push(() => {
                commit();
                resolve();
              });
            });
          }
          commit();
          return Promise.resolve();
        },
      };
      Storage.upsertThreadMeta(storage, "local/T", { title: "Test" });

      const mini = createMiniReact();
      const subscribers = new Set();
      let version = 0;
      const controller = liveController
        ? {
            subscribe(listener) {
              subscribers.add(listener);
              return () => subscribers.delete(listener);
            },
            getVersion: () => version,
            notify() {
              version += 1;
              for (const listener of Array.from(subscribers)) listener();
            },
          }
        : { subscribe: () => () => {}, getVersion: () => 0, notify() {} };
      const View = UI.createSettingsComponent(
        // No host.confirm: the click must reach Storage.clearAllData synchronously.
        { storage, React: mini.React, h: mini.h, useLang: () => "en" },
        controller,
      );
      const mount = () => {
        const root = mini.createRoot();
        root.mount(View, { ui: { Button: (p) => mini.h("button", p, p.children) } });
        return root;
      };
      const clearButton = (root) =>
        findNodes(
          root.getTree(),
          (n) => n.tag === "button" && /^(Retry Clear|Clear History)$/.test(textContent(n)),
        )[0];

      let panel = mount();
      fail.add("meta");
      await clearButton(panel).props.onClick();
      assert.equal(textContent(clearButton(panel)), "Retry Clear", label);

      fail.delete("meta");
      hold.add("meta");
      const retry = clearButton(panel).props.onClick();
      if (remountDuringRetry) {
        panel.unmount();
        panel = mount();
      }
      assert.equal(textContent(clearButton(panel)), "Retry Clear", label);
      pending.shift()();
      await retry;

      assert.equal(Storage.hasPendingClearRetry(storage), false, label);
      assert.equal(durable.has("meta"), false, label);
      const btn = clearButton(panel);
      assert.deepEqual([textContent(btn), Boolean(btn.props.disabled)], ["Clear History", true], label);
      panel.unmount();
    }
  }
});

// ---------------------------------------------------------------------------
// 12. Codex Round 6 Regressions (3 P1 + 1 P2)
// ---------------------------------------------------------------------------

test("Codex R6 #1: rejected or in-flight retention deletes stay in Clear History's scope, and no Clear reports ok while a peer Clear's day survives on disk", async () => {
  const createFifoStorage = (initial = {}) => {
    const cache = new Map(Object.entries(initial));
    const durable = new Map(Object.entries(initial));
    const queued = [];
    const failures = new Set();
    const apply = (map, key, value) => {
      if (value === undefined) map.delete(key);
      else map.set(key, structuredClone(value));
    };
    return {
      cache,
      durable,
      failures,
      get: (key, fallback) => (cache.has(key) ? cache.get(key) : fallback),
      set(key, value) {
        apply(cache, key, value);
        const shouldFail = value === undefined && failures.delete(key);
        return new Promise((resolve, reject) => {
          queued.push(() => {
            if (shouldFail) return reject(new Error(`Durable delete rejected: ${key}`));
            apply(durable, key, value);
            return resolve();
          });
        });
      },
      async flush() {
        while (queued.length) {
          queued.shift()();
          for (let turn = 0; turn < 12; turn += 1) await Promise.resolve();
        }
      },
    };
  };
  const today = Logic.localDayKey(Date.now());
  const bucket = (day) => ({ day, totalMs: 1_000, threads: { "local/T": { ms: 1_000, visits: 1 } } });

  // Retention prune drops the day from cache + index, then its durable delete rejects (settled
  // before the Clear, or still in flight when the Clear starts). The Clear must delete it itself.
  for (const pruneSettled of [false, true]) {
    const label = `pruneSettled=${pruneSettled}`;
    const oldDay = Logic.shiftLocalDayKey(today, -40);
    const oldKey = `day:${oldDay}`;
    const storage = createFifoStorage({
      index: { version: 1, days: [oldDay] },
      [oldKey]: bucket(oldDay),
    });
    storage.failures.add(oldKey);
    assert.deepEqual(Storage.pruneRetention(storage, today, 30), [oldDay], label);
    if (pruneSettled) {
      await storage.flush();
      assert.equal(storage.durable.has(oldKey), true, label);
    }
    const clear = Storage.clearAllData(storage);
    await storage.flush();
    assert.deepEqual(await clear, { ok: true, failedKeys: [] }, label);
    assert.equal(storage.durable.has(oldKey), false, label);
    assert.equal(Storage.hasPendingClearRetry(storage), false, label);

    // Once durably deleted, the stale failure no longer drags the day into later clears.
    const setsBefore = storage.durable.size;
    const again = Storage.clearAllData(storage);
    await storage.flush();
    assert.deepEqual(await again, { ok: true, failedKeys: [] }, label);
    assert.equal(storage.durable.size, setsBefore, label);
  }

  // Overlapping Clears on an unindexed day: the older one's delete rejects while the newer one no
  // longer sees the day in cache/index. Both must fail on that key and keep Retry Clear pending.
  {
    const key = `day:${today}`;
    const storage = createFifoStorage({ [key]: bucket(today) });
    storage.failures.add(key);
    let dayDeletes = 0;
    const origSet = storage.set;
    storage.set = (k, v) => {
      if (k === key && v === undefined) dayDeletes += 1;
      return origSet.call(storage, k, v);
    };
    const older = Storage.clearAllData(storage);
    const newer = Storage.clearAllData(storage);
    await storage.flush();
    assert.deepEqual(await older, { ok: false, failedKeys: [key] });
    assert.deepEqual(await newer, { ok: false, failedKeys: [key] });
    // The newer Clear waited on its peer's delete instead of issuing a duplicate.
    assert.equal(dayDeletes, 1);
    assert.equal(storage.durable.has(key), true);
    assert.deepEqual(storage.durable.get("index").days, [today]);
    assert.equal(Storage.hasPendingClearRetry(storage), true);

    const retry = Storage.clearAllData(storage);
    await storage.flush();
    assert.deepEqual(await retry, { ok: true, failedKeys: [] });
    assert.equal(storage.durable.has(key), false);
    assert.equal(storage.durable.has("index"), false);
    assert.equal(Storage.hasPendingClearRetry(storage), false);
  }
});

test("Codex R6 #2: a draft overlay that unmounts before its replaceState promotion keeps idle age and awaitingHumanResume on the saved-thread remount", () => {
  const capMs = Logic.DEFAULT_IDLE_CAP_MINUTES * 60_000;
  for (const unmountBeforeFlush of [false, true]) {
    for (const elapsed of [capMs - 1_000, capMs + 1_000]) {
      const label = `unmountBeforeFlush=${unmountBeforeFlush} elapsed=${elapsed}`;
      withOverlayHarness("#/draft/D", ({ mini, advance, mountOverlay, threads }) => {
        const props = { threadKey: "local:preallocated", model: "sonnet" };
        const old = mountOverlay(props);
        advance(elapsed);
        mini.setDeferEffects(true);
        const next = mountOverlay(props);
        if (unmountBeforeFlush) old.unmount();
        globalThis.window.history.replaceState(null, "", "#/local/preallocated");
        mini.setDeferEffects(false);
        mini.flushDeferredEffects();
        if (!unmountBeforeFlush) old.unmount();
        // No human input after the promotion: only the remaining idle budget may accrue.
        advance(4_000);
        globalThis.window.history.pushState(null, "", "#/settings");

        assert.equal(threads()["raw:draft:D"]?.ms, Math.min(elapsed, capMs), label);
        assert.equal(threads()["local/preallocated"]?.ms ?? 0, Math.max(capMs - elapsed, 0), label);
        next.unmount();
      });
    }
  }

  // Only the same conversation inherits the idle age: after the draft unmounts, a different
  // thread (other threadKey) or a draft under another environment starts a fresh visit.
  const fresh = [
    [{ threadKey: "local:other", model: "opus" }, "#/local/other", "local/other"],
    [
      { threadKey: "local:preallocated", environmentId: "remote", model: "opus" },
      "#/remote/local%3Apreallocated",
      "remote/local%3Apreallocated",
    ],
  ];
  for (const [nextProps, destHash, destKey] of fresh) {
    withOverlayHarness("#/draft/D", ({ advance, mountOverlay, threads }) => {
      const old = mountOverlay({ threadKey: "local:preallocated", environmentId: "local", model: "sonnet" });
      advance(capMs + 1_000);
      old.unmount();
      globalThis.window.history.pushState(null, "", destHash);
      const next = mountOverlay(nextProps);
      advance(4_000);
      globalThis.window.history.pushState(null, "", "#/settings");
      assert.equal(threads()["raw:draft:D"]?.ms, capMs, destHash);
      assert.equal(threads()[destKey]?.ms, 4_000, destHash);
      next.unmount();
    });
  }
});

test("Codex R6 #3: an overlay rendered pre-flush on an unclaimed draft route rebinds to the flushed draft, without moving claimed, saved, or abandoned overlays", () => {
  // No overlay ever mounted on #/draft/A; the overlay for B renders before pushState and its
  // passive effects run after it.
  withOverlayHarness("#/draft/A", ({ mini, storage, advance, mountOverlay, keydown, threads }) => {
    mini.setDeferEffects(true);
    const overlay = mountOverlay({ threadKey: "local:b", model: "sonnet" });
    assert.ok(mini.pendingDeferredCount() > 0);
    globalThis.window.history.pushState(null, "", "#/draft/B");
    mini.setDeferEffects(false);
    mini.flushDeferredEffects();
    keydown();
    advance(3_000);
    globalThis.window.history.pushState(null, "", "#/settings");

    assert.deepEqual(
      Object.fromEntries(Object.entries(threads()).map(([k, v]) => [k, v.ms])),
      { "raw:draft:B": 3_000 },
    );
    assert.equal(Storage.getMetaMap(storage)["raw:draft:A"], undefined);
    overlay.unmount();
  });

  // A composite that already claimed Draft A keeps A when its props change after a move to B.
  withOverlayHarness("#/draft/A", ({ advance, mountOverlay, keydown, threads }) => {
    const draftA = mountOverlay({ threadKey: "local:a", model: "opus" });
    advance(2_000);
    globalThis.window.history.pushState(null, "", "#/draft/B");
    draftA.update({ threadKey: "local:a", model: "opus", projectId: "p1" });
    keydown();
    advance(3_000);
    globalThis.window.history.pushState(null, "", "#/settings");
    assert.equal(threads()["raw:draft:A"]?.ms, 2_000);
    assert.equal(threads()["raw:draft:B"], undefined);
    draftA.unmount();
  });

  // A known saved composite remounting pre-flush never adopts the flushed draft.
  withOverlayHarness("#/local/S", ({ mini, advance, mountOverlay, keydown, threads }) => {
    const saved = mountOverlay({ threadKey: "local:S", model: "opus" });
    advance(1_000);
    saved.unmount();
    mini.setDeferEffects(true);
    const remount = mountOverlay({ threadKey: "local:S", model: "opus" });
    globalThis.window.history.pushState(null, "", "#/draft/B");
    mini.setDeferEffects(false);
    mini.flushDeferredEffects();
    keydown();
    advance(3_000);
    globalThis.window.history.pushState(null, "", "#/settings");
    assert.equal(threads()["local/S"]?.ms, 1_000);
    assert.equal(threads()["raw:draft:B"], undefined);
    remount.unmount();
  });

  // An unbound overlay whose effects run two distinct navigations later is abandoned, not rebound.
  withOverlayHarness("#/draft/A", ({ mini, advance, mountOverlay, keydown, threads }) => {
    mini.setDeferEffects(true);
    const stale = mountOverlay({ threadKey: "local:stale", model: "opus" });
    globalThis.window.history.pushState(null, "", "#/settings");
    globalThis.window.history.pushState(null, "", "#/draft/B");
    mini.setDeferEffects(false);
    mini.flushDeferredEffects();
    keydown();
    advance(3_000);
    globalThis.window.history.pushState(null, "", "#/settings");
    assert.equal(threads()["raw:draft:B"], undefined);
    stale.unmount();
  });
});

test("Codex R6 #4: a bare-key overlay bound to its own saved thread never borrows another thread's route or displaces the exact overlay", () => {
  withOverlayHarness("#/local/S", ({ storage, advance, mountOverlay, keydown, threads }) => {
    const exact = mountOverlay({ threadKey: "local:S", model: "sonnet" });
    globalThis.window.history.pushState(null, "", "#/local/A");
    const bare = mountOverlay({ threadKey: "A", model: "opus" });
    advance(1_000);
    globalThis.window.history.pushState(null, "", "#/local/S");
    keydown();
    advance(3_000);
    globalThis.window.history.pushState(null, "", "#/settings");

    assert.deepEqual(threads()["local/S"]?.models, { sonnet: 3_000 });
    assert.deepEqual(threads()["local/A"]?.models, { opus: 1_000 });
    assert.equal(Storage.getMetaMap(storage)["local/S"]?.model, "sonnet");
    assert.equal(Storage.getMetaMap(storage)["local/A"]?.model, "opus");
    bare.unmount();
    exact.unmount();
  });

  // With the exact overlay gone, the bare overlay bound to local/A still must not take local/S,
  // and a remount of that composite under #/local/S keeps its own local/A identity.
  withOverlayHarness("#/local/A", ({ storage, advance, mountOverlay, keydown, threads }) => {
    const bare = mountOverlay({ threadKey: "A", model: "opus" });
    advance(1_000);
    globalThis.window.history.pushState(null, "", "#/local/S");
    keydown();
    advance(3_000);
    bare.unmount();
    const remount = mountOverlay({ threadKey: "A", model: "opus" });
    keydown();
    advance(2_000);
    globalThis.window.history.pushState(null, "", "#/local/A");
    keydown();
    advance(5_000);
    globalThis.window.history.pushState(null, "", "#/settings");

    assert.equal(threads()["local/S"], undefined);
    assert.equal(threads()["raw:A"], undefined);
    assert.equal(Storage.getMetaMap(storage)["local/S"], undefined);
    assert.equal(Storage.getMetaMap(storage)["raw:A"], undefined);
    assert.equal(threads()["local/A"]?.ms, 6_000);
    remount.unmount();
  });
});

function createR7FifoStorage(durable, shouldFail = () => false) {
  const cache = new Map(durable);
  const queued = [];
  const calls = [];
  const apply = (map, key, value) => {
    if (value === undefined) map.delete(key);
    else map.set(key, structuredClone(value));
  };
  return {
    calls,
    get: (key, fallback) => (cache.has(key) ? cache.get(key) : fallback),
    set(key, value) {
      calls.push({ key, value });
      apply(cache, key, value);
      const rejectWrite = shouldFail(key, value);
      return new Promise((resolve, reject) => {
        queued.push(() => {
          if (rejectWrite) return reject(new Error(`Durable write rejected: ${key}`));
          apply(durable, key, value);
          return resolve();
        });
      });
    },
    async step() {
      for (let turn = 0; turn < 12; turn += 1) await Promise.resolve();
      assert.ok(queued.length > 0, "no queued storage operation to settle");
      queued.shift()();
      for (let turn = 0; turn < 12; turn += 1) await Promise.resolve();
    },
    async flush() {
      while (queued.length) {
        queued.shift()();
        for (let turn = 0; turn < 12; turn += 1) await Promise.resolve();
      }
    },
  };
}

test("Codex R7 #1: a rejected retention delete is recorded in pendingDeletes, survives a reload beyond the scan window, stays clearable, and keeps Clear History enabled", async () => {
  const wall = Date.now();
  const today = Logic.localDayKey(wall);
  const bucket = (day) => ({ day, totalMs: 1_000, threads: { "local/old": { ms: 1_000, visits: 1 } } });
  const isDayDelete = (key) => (name, value) => name === key && value === undefined;
  const pendingWrites = (storage) =>
    storage.calls.filter((call) => call.key === Storage.KEY_PENDING_DELETES);

  // Happy path: successful prunes, commits, and clears never touch pendingDeletes.
  {
    const old = Logic.shiftLocalDayKey(today, -40);
    const durable = new Map([
      [`day:${old}`, bucket(old)],
      ["index", { version: 1, days: [old] }],
    ]);
    const storage = createR7FifoStorage(durable);
    assert.deepEqual(Storage.reconcileOnStartup(storage, today, 30).prunedDays, [old]);
    Storage.commitSpan(storage, { key: "local/new", startedWallMs: wall, durationMs: 2_000 });
    await storage.flush();
    assert.equal(Storage.hasPendingDeletes(storage), false);
    const clear = Storage.clearAllData(storage);
    await storage.flush();
    assert.deepEqual(await clear, { ok: true, failedKeys: [] });
    assert.deepEqual(pendingWrites(storage), []);
    assert.equal(durable.has(Storage.KEY_PENDING_DELETES), false);
  }

  // A 500-day-old bucket whose startup delete rejects lies outside MIN_SCAN_DAYS after a reload.
  {
    const old = Logic.shiftLocalDayKey(today, -500);
    const key = `day:${old}`;
    const durable = new Map([[key, bucket(old)], ["index", { version: 1, days: [old] }]]);
    const first = createR7FifoStorage(durable, isDayDelete(key));
    assert.deepEqual(Storage.reconcileOnStartup(first, today, 30).prunedDays, [old]);
    await first.flush();
    assert.deepEqual(durable.get("index"), { version: 1, days: [] });
    assert.deepEqual(durable.get(Storage.KEY_PENDING_DELETES), [old]);
    assert.equal(durable.has(key), true);
    assert.equal(Storage.hasPendingDeletes(first), true);

    // Reload while the delete keeps failing: the day stays listed and Clear reports the failure.
    const stillFailing = createR7FifoStorage(durable, isDayDelete(key));
    Storage.reconcileOnStartup(stillFailing, today, 30);
    await stillFailing.flush();
    assert.deepEqual(durable.get(Storage.KEY_PENDING_DELETES), [old]);
    const failedClear = Storage.clearAllData(stillFailing);
    await stillFailing.flush();
    assert.deepEqual(await failedClear, { ok: false, failedKeys: [key] });
    assert.equal(durable.has(key), true);
    assert.deepEqual(durable.get("index"), { version: 1, days: [old] }, "the survivor is indexed again");
    assert.deepEqual(
      durable.get(Storage.KEY_PENDING_DELETES),
      [old],
      "still-failed day stays listed in pendingDeletes until durably deleted",
    );

    // Reload with a working store: startup retries the delete and Clear reports a real success.
    durable.set("index", { version: 1, days: [] });
    durable.set(Storage.KEY_PENDING_DELETES, [old]);
    const reloaded = createR7FifoStorage(durable);
    assert.equal(Storage.hasPendingDeletes(reloaded), true);
    Storage.reconcileOnStartup(reloaded, today, 30);
    const clear = Storage.clearAllData(reloaded);
    await reloaded.flush();
    assert.deepEqual(await clear, { ok: true, failedKeys: [] });
    assert.equal(durable.has(key), false);
    assert.equal(durable.has(Storage.KEY_PENDING_DELETES), false);
    assert.equal(Storage.hasPendingDeletes(reloaded), false);
  }

  // Startup alone retries a listed day, and drops a listed day that was re-created and kept.
  {
    const old = Logic.shiftLocalDayKey(today, -500);
    const durable = new Map([
      [`day:${old}`, bucket(old)],
      [`day:${today}`, bucket(today)],
      ["index", { version: 1, days: [today] }],
      [Storage.KEY_PENDING_DELETES, [old, today, "not-a-day", old]],
    ]);
    const storage = createR7FifoStorage(durable);
    Storage.reconcileOnStartup(storage, today, 30);
    await storage.flush();
    assert.equal(durable.has(`day:${old}`), false);
    assert.equal(durable.has(`day:${today}`), true);
    assert.equal(durable.has(Storage.KEY_PENDING_DELETES), false);
    assert.deepEqual(durable.get("index"), { version: 1, days: [today] });
  }

  // Live session: index and meta are empty, yet the Clear History button stays enabled.
  {
    const old = Logic.shiftLocalDayKey(today, -40);
    const key = `day:${old}`;
    const durable = new Map([[key, bucket(old)], ["index", { version: 1, days: [old] }]]);
    let fail = true;
    const storage = createR7FifoStorage(durable, (name, value) => fail && isDayDelete(key)(name, value));
    Storage.reconcileOnStartup(storage, today, 30);
    await storage.flush();
    const clearButtonDisabled = () => {
      const mini = createMiniReact();
      const View = UI.createSettingsComponent(
        { React: mini.React, h: mini.h, storage, useLang: () => "en" },
        { getVersion: () => 0, subscribe: () => () => {}, notify() {} },
      );
      const settings = mini.createRoot();
      settings.mount(View, {});
      const button = findNodes(
        settings.getTree(),
        (node) => node.tag === "button" && textContent(node) === "Clear History",
      )[0];
      const disabled = Boolean(button.props.disabled);
      settings.unmount();
      return disabled;
    };
    assert.equal(clearButtonDisabled(), false);
    fail = false;
    const clear = Storage.clearAllData(storage);
    await storage.flush();
    assert.deepEqual(await clear, { ok: true, failedKeys: [] });
    assert.equal(durable.has(key), false);
    assert.equal(Storage.hasPendingDeletes(storage), false);
    assert.equal(clearButtonDisabled(), true);
  }
});

test("Codex R7 #2: an overlay whose deferred effect runs after another overlay claimed the same draft hash never takes the target, the claim, or the meta entry", () => {
  for (const staleUnmountsFirst of [false, true]) {
    withOverlayHarness("#/draft/D", ({ mini, storage, advance, mountOverlay, threads }) => {
      mini.setDeferEffects(true);
      const current = mountOverlay({ threadKey: "local:current", environmentId: "local", model: "sonnet" });
      const stale = mountOverlay({ threadKey: "local:old", environmentId: "local", model: "opus" });
      mini.setDeferEffects(false);
      mini.flushDeferredEffects();
      advance(5_000);
      // A model change on the demoted overlay must not reach the owner's target or meta either.
      stale.update({ threadKey: "local:old", environmentId: "local", model: "haiku" });
      advance(1_000);
      if (staleUnmountsFirst) stale.unmount();
      advance(1_000);
      globalThis.window.history.pushState(null, "", "#/settings");

      assert.deepEqual(threads()["raw:draft:D"]?.models, { sonnet: 7_000 });
      assert.deepEqual(Object.keys(threads()), ["raw:draft:D"]);
      assert.equal(Storage.getMetaMap(storage)["raw:draft:D"].model, "sonnet");
      if (!staleUnmountsFirst) stale.unmount();
      current.unmount();
    });
  }
});

test("Codex R7 #3: a bare threadKey with an environmentId takes a saved route's threadId only when it names that thread", () => {
  const parse = (threadKey, environmentId, routeHash) =>
    Logic.parseThreadIdentity({ threadKey, environmentId, routeHash });
  assert.equal(parse("B", "local", "#/local/A").key, "raw:B");
  assert.equal(parse("other", "local", "#/local/S").key, "raw:other");
  assert.equal(parse("B", "local", "#/local/B").key, "local/B");
  assert.equal(parse("local:B", "local", "#/local/B").key, "local/B");
  assert.equal(parse("local:B", "local", "#/local/A").key, "local/B");
  assert.equal(parse("B", "local", "#/remote/B").key, "raw:B");
  assert.equal(
    parse("thread/with:colon", "local", "#/local/thread%2Fwith%3Acolon").key,
    "local/thread%2Fwith%3Acolon",
  );

  // Rendered under #/local/A before the URL flushes to #/local/B, with and without deferred effects.
  for (const defer of [false, true]) {
    withOverlayHarness("#/local/A", ({ mini, storage, advance, mountOverlay, keydown, threads }) => {
      const current = mountOverlay({ threadKey: "local:A", environmentId: "local", model: "sonnet" });
      advance(2_000);
      if (defer) mini.setDeferEffects(true);
      const next = mountOverlay({ threadKey: "B", environmentId: "local", model: "opus" });
      globalThis.window.history.pushState(null, "", "#/local/B");
      if (defer) {
        mini.setDeferEffects(false);
        mini.flushDeferredEffects();
      }
      current.unmount();
      keydown();
      advance(3_000);
      globalThis.window.history.pushState(null, "", "#/settings");

      assert.deepEqual(threads()["local/A"]?.models, { sonnet: 2_000 }, `defer=${defer}`);
      assert.deepEqual(threads()["local/B"]?.models, { opus: 3_000 }, `defer=${defer}`);
      assert.equal(Storage.getMetaMap(storage)["local/A"]?.model, "sonnet", `defer=${defer}`);
      next.unmount();
    });
  }

  // A pending unrelated bare overlay never borrows #/local/S before the exact overlay's effects run.
  withOverlayHarness("#/draft/D", ({ mini, storage, advance, mountOverlay, threads }) => {
    const draft = mountOverlay({ threadKey: "local:draft", environmentId: "local", model: "haiku" });
    const pending = mountOverlay({ threadKey: "other", environmentId: "local", model: "opus" });
    mini.setDeferEffects(true);
    const exact = mountOverlay({ threadKey: "local:S", environmentId: "local", model: "sonnet" });
    draft.unmount();
    globalThis.window.history.pushState(null, "", "#/local/S");
    advance(3_500);
    mini.setDeferEffects(false);
    mini.flushDeferredEffects();
    advance(2_000);
    globalThis.window.history.pushState(null, "", "#/settings");

    assert.deepEqual(threads()["local/S"]?.models, { sonnet: 2_000 });
    assert.equal(Storage.getMetaMap(storage)["local/S"]?.model, "sonnet");
    pending.unmount();
    exact.unmount();
  });
});

test("Codex R7 #4: a rejected duplicate Clear delete is judged against the write it was issued after, not against writes made after both Clears", async () => {
  const wall = Date.now();
  const today = Logic.localDayKey(wall);
  const key = `day:${today}`;
  const bucket = { day: today, totalMs: 1_000, threads: { "local/old": { ms: 1_000, visits: 1 } } };
  const commit = (storage) =>
    Storage.commitSpan(storage, { key: "local/new", model: "opus", startedWallMs: wall, durationMs: 2_000 });
  const run = async (commitBetweenClears) => {
    const durable = new Map([[key, bucket], ["index", { version: 1, days: [today] }]]);
    let dayDeletes = 0;
    const storage = createR7FifoStorage(
      durable,
      (name, value) => name === key && value === undefined && ++dayDeletes === 2,
    );
    const first = Storage.clearAllData(storage);
    if (commitBetweenClears) commit(storage);
    const second = Storage.clearAllData(storage);
    if (!commitBetweenClears) commit(storage);
    await storage.flush();
    return {
      first: await first,
      second: await second,
      retry: Storage.hasPendingClearRetry(storage),
      pending: Storage.hasPendingDeletes(storage),
      threads: Object.keys(durable.get(key)?.threads ?? {}),
      index: durable.get("index"),
    };
  };
  const success = { ok: true, failedKeys: [] };

  // The write came after both Clears: the first Clear's durable delete already removed everything
  // the rejected duplicate was issued against.
  assert.deepEqual(await run(false), {
    first: success,
    second: success,
    retry: false,
    pending: false,
    threads: ["local/new"],
    index: { version: 1, days: [today] },
  });

  // The write came between the Clears: the rejected second delete was issued against it, so the
  // bucket it failed to remove is still there and the second Clear must fail.
  const between = await run(true);
  assert.deepEqual(between.second, { ok: false, failedKeys: [key] });
  assert.equal(between.retry, true);
  assert.equal(between.pending, true);
  assert.deepEqual(between.threads, ["local/new"]);
  assert.deepEqual(between.index, { version: 1, days: [today] });
});

test("Codex R8 #1: a pruned day stays in the persisted index until its bucket delete or its pendingDeletes entry is durable", async () => {
  const wall = Date.now();
  const today = Logic.localDayKey(wall);
  const old = Logic.shiftLocalDayKey(today, -500);
  const oldKey = Storage.dayStorageKey(old);
  const index = (days) => ({ version: 1, days });
  const bucket = (day) => ({ day, totalMs: 1_000, threads: { "local/old": { ms: 1_000, visits: 1 } } });
  const seed = () => new Map([[oldKey, bucket(old)], ["index", index([old])]]);
  const isOldDelete = (key, value) => key === oldKey && value === undefined;
  const reloadAndClear = async (disk, keptDays = []) => {
    const reloaded = createR7FifoStorage(disk);
    assert.deepEqual(Storage.reconcileOnStartup(reloaded, today, 30).prunedDays, [old]);
    await reloaded.flush();
    assert.equal(disk.has(oldKey), false, "the reloaded session finds and removes the old bucket");
    assert.deepEqual(disk.get("index"), index(keptDays));
    const request = Storage.clearAllData(reloaded);
    await reloaded.flush();
    assert.deepEqual(await request, { ok: true, failedKeys: [] });
    assert.equal(disk.has(oldKey), false);
    assert.equal(disk.has("index"), false);
    assert.equal(Storage.hasPendingDeletes(reloaded), false);
  };

  // Happy path: the index shrinks only after the delete is durable, with no extra write.
  {
    const disk = seed();
    const storage = createR7FifoStorage(disk);
    assert.deepEqual(Storage.reconcileOnStartup(storage, today, 30).prunedDays, [old]);
    assert.deepEqual(Storage.getIndex(storage).days, [], "the pruned day is hidden synchronously");
    assert.deepEqual(storage.calls.map((call) => call.key), [oldKey], "no index write before the delete settles");
    await storage.flush();
    assert.deepEqual(storage.calls.map((call) => call.key), [oldKey, "index"]);
    assert.equal(disk.has(oldKey), false);
    assert.deepEqual(disk.get("index"), index([]));
    assert.equal(disk.has(Storage.KEY_PENDING_DELETES), false);
    assert.equal(Storage.hasPendingDeletes(storage), false);
  }

  // Rejected delete, durable ledger: the index may drop the day because pendingDeletes holds it.
  {
    const disk = seed();
    const storage = createR7FifoStorage(disk, isOldDelete);
    Storage.pruneRetention(storage, today, 30);
    await storage.flush();
    assert.equal(disk.has(oldKey), true);
    assert.deepEqual(disk.get(Storage.KEY_PENDING_DELETES), [old]);
    assert.deepEqual(disk.get("index"), index([]));
  }

  // Rejected delete AND rejected ledger put: the index keeps the only durable reference.
  {
    const disk = seed();
    const storage = createR7FifoStorage(
      disk,
      (key, value) => isOldDelete(key, value) || key === Storage.KEY_PENDING_DELETES,
    );
    Storage.reconcileOnStartup(storage, today, 30);
    assert.deepEqual(Storage.getIndex(storage).days, []);
    await storage.flush();
    assert.equal(Storage.hasPendingDeletes(storage), true);
    assert.equal(disk.has(oldKey), true);
    assert.equal(disk.has(Storage.KEY_PENDING_DELETES), false);
    assert.deepEqual(disk.get("index"), index([old]), "index is not shrunk without a durable reference");
    assert.deepEqual(Storage.getIndex(storage).days, [old], "the unresolved day is visible for a retry");
    await reloadAndClear(disk);
  }

  // The extension is disabled before the rejected delete settles: no later write can land.
  {
    const disk = seed();
    const backing = createR7FifoStorage(disk, isOldDelete);
    let enabled = true;
    const storage = {
      get: backing.get,
      set: (key, value) =>
        enabled ? backing.set(key, value) : Promise.reject(new Error("The extension is disabled")),
    };
    Storage.reconcileOnStartup(storage, today, 30);
    enabled = false;
    await backing.flush();
    assert.equal(disk.has(oldKey), true);
    assert.deepEqual(disk.get("index"), index([old]));
    assert.equal(disk.has(Storage.KEY_PENDING_DELETES), false);
    await reloadAndClear(disk);
  }

  // New-day rollover prune: the new day is indexed at once, the pruned day only leaves on confirmation.
  {
    const disk = seed();
    const storage = createR7FifoStorage(
      disk,
      (key, value) => isOldDelete(key, value) || key === Storage.KEY_PENDING_DELETES,
    );
    const result = Storage.commitSpan(
      storage,
      { key: "local/new", startedWallMs: wall, durationMs: 2_000 },
      { retentionDays: 30 },
    );
    assert.deepEqual(result.prunedDays, [old]);
    assert.deepEqual(Storage.getIndex(storage).days, [today]);
    await storage.flush();
    assert.deepEqual(disk.get("index"), index([old, today]));
    await reloadAndClear(disk, [today]);
  }

  // A day re-created while its prune is in flight stays indexed after the delete confirms.
  {
    const disk = seed();
    const storage = createR7FifoStorage(disk);
    Storage.pruneRetention(storage, today, 30);
    Storage.commitSpan(
      storage,
      { key: "local/old", startedWallMs: wall - 500 * 86_400_000, durationMs: 1_000 },
      { retentionDays: 0 },
    );
    const recreated = Storage.getIndex(storage).days;
    assert.equal(recreated.length, 1);
    await storage.flush();
    assert.deepEqual(disk.get("index"), index(recreated));
    assert.equal(disk.has(Storage.dayStorageKey(recreated[0])), true);
  }
});

test("Codex R8 #2: an overlay under a draft claimed by another composite never activates or rewrites its meta, even after the owner unmounted, and still binds to the next draft", () => {
  withOverlayHarness("#/draft/D", ({ mini, storage, mountOverlay, advance }) => {
    mini.setDeferEffects(true);
    const contender = mountOverlay({ threadKey: "local:contender", environmentId: "local", model: "opus" });
    mini.setDeferEffects(false);
    const actual = mountOverlay({ threadKey: "local:owner", environmentId: "local", model: "sonnet" });
    advance(2_000);
    actual.unmount();
    assert.equal(Storage.getMetaMap(storage)["raw:draft:D"].model, "sonnet");
    mini.flushDeferredEffects();
    assert.equal(
      Storage.getMetaMap(storage)["raw:draft:D"].model,
      "sonnet",
      "the contender's deferred effect must not overwrite the claimed draft's metadata",
    );
    advance(1_000);
    globalThis.window.history.pushState(null, "", "#/draft/D");
    assert.equal(Storage.getMetaMap(storage)["raw:draft:D"].model, "sonnet");
    contender.unmount();
  });

  withOverlayHarness("#/draft/D", ({ mini, storage, mountOverlay, advance, threads }) => {
    mini.setDeferEffects(true);
    const actual = mountOverlay({ threadKey: "local:owner", environmentId: "local", model: "sonnet" });
    const contender = mountOverlay({ threadKey: "local:contender", environmentId: "local", model: "opus" });
    mini.setDeferEffects(false);
    mini.flushDeferredEffects();
    advance(2_000);
    globalThis.window.history.pushState(null, "", "#/draft/E");
    advance(3_000);
    globalThis.window.history.pushState(null, "", "#/settings");
    assert.deepEqual(threads()["raw:draft:D"]?.models, { sonnet: 2_000 });
    assert.deepEqual(threads()["raw:draft:E"]?.models, { opus: 3_000 });
    assert.equal(Storage.getMetaMap(storage)["raw:draft:D"].model, "sonnet");
    assert.equal(Storage.getMetaMap(storage)["raw:draft:E"].model, "opus");
    actual.unmount();
    contender.unmount();
  });
});

// ---------------------------------------------------------------------------
// 15. Codex Round 9 Regressions (2 P1)
// ---------------------------------------------------------------------------

test("Codex R9 #1: overlapping pruneRetention and clearAllData both failing on a 500-day bucket preserve a durable reference across reload", async () => {
  const today = Logic.localDayKey(Date.now());
  const old = Logic.shiftLocalDayKey(today, -500);
  const oldKey = Storage.dayStorageKey(old);
  const disk = new Map([
    [oldKey, { day: old, totalMs: 1_000, threads: { "local/old": { ms: 1_000, visits: 1 } } }],
    [Storage.KEY_INDEX, { version: 1, days: [old] }],
  ]);

  const storage = createR7FifoStorage(disk, (key, value) => key === oldKey && value === undefined);
  assert.deepEqual(Storage.pruneRetention(storage, today, 30), [old]);
  const clear = Storage.clearAllData(storage);
  await storage.flush();
  assert.deepEqual(await clear, { ok: false, failedKeys: [oldKey] });
  assert.equal(disk.has(oldKey), true);
  assert.equal(
    (disk.get(Storage.KEY_INDEX)?.days || []).includes(old) ||
      (disk.get(Storage.KEY_PENDING_DELETES) || []).includes(old),
    true,
    "at least one durable reference to the surviving bucket must remain on disk",
  );

  const reload = createR7FifoStorage(disk);
  Storage.reconcileOnStartup(reload, today, 30);
  const clearAfterReload = Storage.clearAllData(reload);
  await reload.flush();
  assert.deepEqual(await clearAfterReload, { ok: true, failedKeys: [] });
  assert.equal(disk.has(oldKey), false, "Clear after reload must find and delete the 500-day bucket");
});

test("Codex R9 #2: re-enabling in the same renderer with a shared optimistic cache never drops a cache-missing indexed bucket before confirmation", async () => {
  const today = Logic.localDayKey(Date.now());
  const old = Logic.shiftLocalDayKey(today, -500);
  const key = Storage.dayStorageKey(old);
  const bucket = { day: old, totalMs: 1_000, threads: { "local/old": { ms: 1_000, visits: 1 } } };

  for (const reenableBeforeSettle of [false, true]) {
    for (const secondRetention of [30, 0]) {
      const disk = new Map([
        [key, bucket],
        [Storage.KEY_INDEX, { version: 1, days: [old] }],
      ]);
      const store = createR7FifoStorage(disk, (name, value) => name === key && value === undefined);
      const makeApi = (life) => ({
        get: store.get,
        set: (name, value) =>
          life.alive ? store.set(name, value) : Promise.reject(new Error("The extension is disabled")),
      });

      const firstLife = { alive: true };
      const first = makeApi(firstLife);
      assert.deepEqual(Storage.reconcileOnStartup(first, today, 30).prunedDays, [old]);
      firstLife.alive = false;
      if (!reenableBeforeSettle) await store.flush();
      assert.deepEqual(disk.get(Storage.KEY_INDEX), { version: 1, days: [old] });
      assert.equal(first.get(key, null), null);

      const second = makeApi({ alive: true });
      Storage.reconcileOnStartup(second, today, secondRetention);
      const clearInSameRenderer = Storage.clearAllData(second);
      await store.flush();
      assert.deepEqual(await clearInSameRenderer, { ok: false, failedKeys: [key] });
      assert.equal(disk.has(key), true);
      assert.equal(disk.has(Storage.KEY_PENDING_DELETES), false);

      const reloaded = createR7FifoStorage(disk);
      Storage.reconcileOnStartup(reloaded, today, secondRetention);
      const clearAfterReload = Storage.clearAllData(reloaded);
      await reloaded.flush();
      assert.deepEqual(await clearAfterReload, { ok: true, failedKeys: [] });
      assert.equal(
        disk.has(key),
        false,
        `reenableBeforeSettle=${reenableBeforeSettle}, secondRetention=${secondRetention}: bucket must be removed on reload`,
      );
    }
  }
});

// ---------------------------------------------------------------------------
// 16. Codex Round 10 Regressions (2 P1)
// ---------------------------------------------------------------------------

test("Codex R10 #1: re-enabling with a fresh bundle and fresh storage.get wrapper in the same window preserves durable index after rejected Clear or retention switch to Forever", async () => {
  const vm = require("node:vm");
  const today = Logic.localDayKey(Date.now());
  const old = Logic.shiftLocalDayKey(today, -500);
  const key = Storage.dayStorageKey(old);
  const bucket = { day: old, totalMs: 1_000, commits: 1, threads: { "local/old": { ms: 1_000 } } };
  const logicSrc = read("logic.js");
  const storageSrc = read("storage.js");

  const loadFreshStorageInWindow = (win) => {
    const ctx = vm.createContext({ window: win, Date, Math, Object, Array, Map, Set, WeakMap, Promise, Symbol, Error, Number, String, Boolean, JSON, encodeURIComponent, decodeURIComponent, Intl });
    vm.runInContext(`${logicSrc}\n;\n${storageSrc}\n;globalThis.__ST = ScreenTimeStorage;`, ctx);
    return ctx.__ST;
  };

  // 1a. Rejected Clear with retentionDays = 0, fresh storage.get wrapper + fresh bundle on re-enable
  for (const reenableWhileInFlight of [false, true]) {
    const disk = new Map([
      [key, bucket],
      [Storage.KEY_INDEX, { version: 1, days: [old] }],
    ]);
    const backing = createR7FifoStorage(disk, (k, v) => k === key && v === undefined);
    const sharedWindow = {};
    const makeFreshApi = (life) => ({
      get: (k, d) => backing.get(k, d),
      set: (k, v) => (life.alive ? backing.set(k, v) : Promise.reject(new Error("disabled"))),
    });

    const ST1 = loadFreshStorageInWindow(sharedWindow);
    const life1 = { alive: true };
    const api1 = makeFreshApi(life1);
    ST1.reconcileOnStartup(api1, today, 0);
    const clearP = ST1.clearAllData(api1);
    if (!reenableWhileInFlight) {
      await backing.flush();
      await clearP;
    }
    life1.alive = false;

    const ST2 = loadFreshStorageInWindow(sharedWindow);
    const api2 = makeFreshApi({ alive: true });
    assert.notEqual(api1.get, api2.get);
    ST2.reconcileOnStartup(api2, today, 0);
    await backing.flush();
    await clearP;
    assert.equal(disk.has(key), true);
    assert.deepEqual(disk.get(Storage.KEY_INDEX), { version: 1, days: [old] });

    // Fresh reload window still sees the bucket and Clear History stays actionable
    const reloadStorage = createR7FifoStorage(disk);
    const ST3 = loadFreshStorageInWindow({});
    ST3.reconcileOnStartup(reloadStorage, today, 0);
    await reloadStorage.flush();
    assert.equal(disk.has(key), true);
    assert.deepEqual(ST3.getIndex(reloadStorage).days, [old]);
  }

  // 1b. Failing startup prune at 30d followed by switch to Forever + fresh bundle re-enable
  {
    const disk = new Map([
      [key, bucket],
      [Storage.KEY_INDEX, { version: 1, days: [old] }],
    ]);
    const backing = createR7FifoStorage(disk, (k, v) => k === key && v === undefined);
    const sharedWindow = {};
    const makeFreshApi = (life) => ({
      get: (k, d) => backing.get(k, d),
      set: (k, v) => (life.alive ? backing.set(k, v) : Promise.reject(new Error("disabled"))),
    });
    const ST1 = loadFreshStorageInWindow(sharedWindow);
    const life1 = { alive: true };
    const api1 = makeFreshApi(life1);
    ST1.reconcileOnStartup(api1, today, 30);
    life1.alive = false;

    const ST2 = loadFreshStorageInWindow(sharedWindow);
    const api2 = makeFreshApi({ alive: true });
    ST2.reconcileOnStartup(api2, today, 0);
    await backing.flush();
    assert.equal(disk.has(key), true);
    assert.equal(
      Boolean(
        disk.get(Storage.KEY_INDEX)?.days?.includes(old) ||
          disk.get(Storage.KEY_PENDING_DELETES)?.includes(old),
      ),
      true,
    );
  }
});

test("Codex R10 #2: reconcileOnStartup never removes a kept day from pendingDeletes before its replacement index write is durable", async () => {
  const today = Logic.localDayKey(Date.now());

  // 2a. Rejected Clear index put followed by startup reconcile while index still fails
  {
    const old = Logic.shiftLocalDayKey(today, -500);
    const key = Storage.dayStorageKey(old);
    const disk = new Map([
      [key, { day: old, totalMs: 1_000, threads: { "local/old": { ms: 1_000, visits: 1 } } }],
      [Storage.KEY_PENDING_DELETES, [old]],
    ]);
    const storage = createR7FifoStorage(disk, (name) => name === key || name === Storage.KEY_INDEX);
    const clear = Storage.clearAllData(storage);
    await storage.flush();
    assert.deepEqual(await clear, { ok: false, failedKeys: [key, Storage.KEY_INDEX] });
    assert.equal(disk.has(Storage.KEY_INDEX), false);
    assert.deepEqual(disk.get(Storage.KEY_PENDING_DELETES), [old]);

    Storage.reconcileOnStartup(storage, today, 0);
    await storage.flush();
    assert.deepEqual(disk.get(Storage.KEY_PENDING_DELETES), [old]);

    const reload = createR7FifoStorage(disk);
    Storage.reconcileOnStartup(reload, today, 0);
    const retry = Storage.clearAllData(reload);
    await reload.flush();
    assert.deepEqual(await retry, { ok: true, failedKeys: [] });
    assert.equal(disk.has(key), false);
  }

  // 2b. Scan-boundary recovery where index put rejects preserves pendingDeletes beyond scan window
  {
    const boundaryDay = Logic.shiftLocalDayKey(today, -Storage.MIN_SCAN_DAYS);
    const key = Storage.dayStorageKey(boundaryDay);
    const disk = new Map([
      [key, { day: boundaryDay, totalMs: 1_000, threads: { "local/old": { ms: 1_000, visits: 1 } } }],
      [Storage.KEY_PENDING_DELETES, [boundaryDay]],
    ]);
    const storage = createR7FifoStorage(disk, (name) => name === Storage.KEY_INDEX);
    Storage.reconcileOnStartup(storage, today, 0);
    await storage.flush();
    assert.equal(disk.has(Storage.KEY_INDEX), false);
    assert.deepEqual(disk.get(Storage.KEY_PENDING_DELETES), [boundaryDay]);

    // Two days later the bucket falls outside MIN_SCAN_DAYS; reload still locates it via
    // pendingDeletes. Under Forever retention the ledger is a locator, not a delete instruction
    // (Codex R13 #2): the day is recovered into index, handed off, readable, and clearable.
    const laterToday = Logic.shiftLocalDayKey(today, 2);
    const reload = createR7FifoStorage(disk);
    const result = Storage.reconcileOnStartup(reload, laterToday, 0);
    assert.deepEqual(result.recoveredDays, [boundaryDay]);
    assert.deepEqual(result.prunedDays, []);
    await reload.flush();
    assert.equal(
      reload.calls.some((c) => c.key === key && c.value === undefined),
      false,
    );
    assert.deepEqual(disk.get(Storage.KEY_INDEX), { version: 1, days: [boundaryDay] });
    assert.equal(disk.has(Storage.KEY_PENDING_DELETES), false);
    assert.equal(disk.get(key)?.threads["local/old"]?.ms, 1_000);
    assert.deepEqual(Storage.getIndex(reload).days, [boundaryDay]);
    assert.equal(Storage.getDayBucket(reload, boundaryDay)?.totalMs, 1_000);

    const clear = Storage.clearAllData(reload);
    await reload.flush();
    assert.deepEqual(await clear, { ok: true, failedKeys: [] });
    assert.equal(disk.has(key), false);
    assert.equal(disk.has(Storage.KEY_INDEX), false);
    assert.equal(disk.has(Storage.KEY_PENDING_DELETES), false);
  }
});

test("Codex R11 #1: startup writes durable write-ahead locators before pruning an unindexed expired orphan", async () => {
  const today = Logic.localDayKey(Date.now());
  const boundaryDay = Logic.shiftLocalDayKey(today, -Storage.MIN_SCAN_DAYS);
  const laterToday = Logic.shiftLocalDayKey(today, 2);
  const key = Storage.dayStorageKey(boundaryDay);
  const makeOrphanDisk = async () => {
    const disk = new Map();
    const store = createR7FifoStorage(disk, (name) => name === Storage.KEY_INDEX);
    Storage.commitSpan(
      store,
      {
        key: "local/old",
        startedWallMs: new Date(`${boundaryDay}T12:00:00`).getTime(),
        durationMs: 1_000,
      },
      { retentionDays: 0 },
    );
    await store.flush();
    assert.deepEqual([...disk.keys()], [key]);
    return disk;
  };

  // 1a. Rejected day delete + rejected pendingDeletes write still preserves index locator across 48h reload,
  // and bucket deletion is gated until a locator write is durably confirmed.
  {
    const disk = await makeOrphanDisk();
    const storage = createR7FifoStorage(
      disk,
      (name) => name === key || name === Storage.KEY_PENDING_DELETES,
    );
    Storage.reconcileOnStartup(storage, today, 30);
    assert.deepEqual(
      storage.calls.map((c) => c.key),
      [Storage.KEY_INDEX, Storage.KEY_PENDING_DELETES],
      "no unlocated orphan delete before locator confirmation",
    );
    await storage.flush();
    assert.ok(storage.calls.some((c) => c.key === key && c.value === undefined));
    assert.equal(disk.has(key), true);
    assert.deepEqual(disk.get(Storage.KEY_INDEX), { version: 1, days: [boundaryDay] });

    const reload = createR7FifoStorage(disk);
    Storage.reconcileOnStartup(reload, laterToday, 30);
    await reload.flush();
    assert.equal(disk.has(key), false);
    assert.deepEqual(disk.get(Storage.KEY_INDEX), { version: 1, days: [] });
  }

  // 1b. Immediate deactivation before settlement + rejected day delete preserves durable locator
  for (const rejectIndexToo of [false, true]) {
    const disk = await makeOrphanDisk();
    const backing = createR7FifoStorage(
      disk,
      (name) => name === key || (rejectIndexToo && name === Storage.KEY_INDEX),
    );
    let alive = true;
    const storage = {
      get: backing.get,
      set: (k, v) => (alive ? backing.set(k, v) : Promise.reject(new Error("disabled"))),
    };
    Storage.reconcileOnStartup(storage, today, 30);
    alive = false;
    Storage.markDisposed(storage);
    await backing.flush();
    assert.equal(disk.has(key), true);
    const hasLocator =
      Boolean(disk.get(Storage.KEY_INDEX)?.days?.includes(boundaryDay)) ||
      Boolean(disk.get(Storage.KEY_PENDING_DELETES)?.includes(boundaryDay));
    assert.equal(hasLocator, true, `orphan must retain a durable locator (rejectIndexToo=${rejectIndexToo})`);

    const reload = createR7FifoStorage(disk);
    Storage.reconcileOnStartup(reload, laterToday, 30);
    await reload.flush();
    assert.equal(disk.has(key), false);
    assert.equal(disk.has(Storage.KEY_PENDING_DELETES), false);
  }

  // 1c. When BOTH locator writes reject, startup never issues an unlocated bucket delete or wipes cache
  {
    const disk = await makeOrphanDisk();
    const storage = createR7FifoStorage(
      disk,
      (name) => name === Storage.KEY_INDEX || name === Storage.KEY_PENDING_DELETES,
    );
    Storage.reconcileOnStartup(storage, today, 30);
    await storage.flush();
    assert.deepEqual(
      storage.calls.map((c) => c.key),
      [Storage.KEY_INDEX, Storage.KEY_PENDING_DELETES],
      "must not issue bucket delete when both locator writes fail",
    );
    assert.notEqual(storage.get(key, null), null, "optimistic cache keeps unpruned orphan readable");
    assert.equal(disk.has(key), true);
  }
});

test("Codex R11 #2: failed or in-flight meta/index/pendingDeletes Clear remains retryable across bundle re-execution", async () => {
  const vm = require("node:vm");
  const logicSrc = read("logic.js");
  const storageSrc = read("storage.js");
  const loadFreshStorage = (sharedWindow) => {
    const ctx = vm.createContext({ window: sharedWindow });
    return new vm.Script(`(function() { ${logicSrc}\n;\n${storageSrc}\nreturn ScreenTimeStorage; })()`).runInContext(ctx);
  };
  const wrapFifo = (fifo, aliveRef) => ({
    get: (k, fallback) => fifo.get(k, fallback),
    set: (k, v) => (aliveRef.alive ? fifo.set(k, v) : Promise.reject(new Error("disabled"))),
  });

  // 2a. Failed meta-only Clear (both settled and in-flight across disable -> re-enable)
  for (const inFlight of [false, true]) {
    const sharedWindow = {};
    const ST1 = loadFreshStorage(sharedWindow);
    const ST2 = loadFreshStorage(sharedWindow);
    const disk = new Map([
      [Storage.KEY_META, { "local/old": { environmentId: "local", threadId: "old", title: "Private" } }],
    ]);
    let rejectMeta = true;
    const fifo = createR7FifoStorage(disk, (k, v) => rejectMeta && k === Storage.KEY_META && v === undefined);
    const alive1 = { alive: true };
    const api1 = wrapFifo(fifo, alive1);
    const clear1 = ST1.clearAllData(api1);
    if (!inFlight) {
      await fifo.flush();
      const res1 = await clear1;
      assert.equal(res1.ok, false);
      assert.deepEqual([...res1.failedKeys], [Storage.KEY_META]);
    }
    alive1.alive = false;

    const alive2 = { alive: true };
    const api2 = wrapFifo(fifo, alive2);
    await fifo.flush();
    await clear1;

    assert.equal(api2.get(Storage.KEY_META, null), null, "optimistic cache hides durable meta");
    assert.equal(disk.has(Storage.KEY_META), true, "meta remains on disk");
    assert.equal(
      ST2.hasPendingDeletes(api2),
      true,
      `Clear must remain enabled across re-enable (inFlight=${inFlight})`,
    );

    rejectMeta = false;
    const retry = ST2.clearAllData(api2);
    await fifo.flush();
    const res2 = await retry;
    assert.equal(res2.ok, true);
    assert.deepEqual([...res2.failedKeys], []);
    assert.equal(disk.has(Storage.KEY_META), false);
    assert.equal(ST2.hasPendingDeletes(api2), false);
  }

  // 2b. Failed pendingDeletes=undefined Clear remains retryable and actually deletes pendingDeletes on retry
  {
    const sharedWindow = {};
    const ST1 = loadFreshStorage(sharedWindow);
    const ST2 = loadFreshStorage(sharedWindow);
    const oldDay = Logic.shiftLocalDayKey(Logic.localDayKey(Date.now()), -500);
    const disk = new Map([[Storage.KEY_PENDING_DELETES, [oldDay]]]);
    let rejectPending = true;
    const fifo = createR7FifoStorage(
      disk,
      (k, v) => rejectPending && k === Storage.KEY_PENDING_DELETES && v === undefined,
    );
    const alive1 = { alive: true };
    const api1 = wrapFifo(fifo, alive1);
    const clear1 = ST1.clearAllData(api1);
    await fifo.flush();
    const res1 = await clear1;
    assert.equal(res1.ok, false);
    assert.deepEqual([...res1.failedKeys], [Storage.KEY_PENDING_DELETES]);
    alive1.alive = false;

    const alive2 = { alive: true };
    const api2 = wrapFifo(fifo, alive2);
    assert.equal(api2.get(Storage.KEY_PENDING_DELETES, null), null);
    assert.equal(disk.has(Storage.KEY_PENDING_DELETES), true);
    assert.equal(ST2.hasPendingDeletes(api2), true);

    rejectPending = false;
    const retry = ST2.clearAllData(api2);
    await fifo.flush();
    const res2 = await retry;
    assert.equal(res2.ok, true);
    assert.deepEqual([...res2.failedKeys], []);
    assert.equal(disk.has(Storage.KEY_PENDING_DELETES), false);
    assert.equal(ST2.hasPendingDeletes(api2), false);
  }
});

test("Codex R12 #1: startup cleanup preserves pendingDeletes when commitSpan recreates a day whose replacement index put aborts", async () => {
  const today = Logic.localDayKey(Date.now());
  const boundaryDay = Logic.shiftLocalDayKey(today, -Storage.MIN_SCAN_DAYS);
  const ancientDay = Logic.shiftLocalDayKey(today, -501);

  for (const day of [boundaryDay, ancientDay]) {
    const key = Storage.dayStorageKey(day);
    const disk = new Map([
      [key, { day, totalMs: 1_800, commits: 1, threads: { "local/old": { ms: 1_800, visits: 1 } } }],
      [Storage.KEY_PENDING_DELETES, [day]],
      [Storage.KEY_PREFS, { retentionDays: 30 }],
    ]);
    const storage = createR7FifoStorage(disk, (name) => name === Storage.KEY_INDEX);
    Storage.reconcileOnStartup(storage, today, 30);
    const prefPromise = Storage.setPrefs(storage, { retentionDays: 0 });
    const commit = Storage.commitSpan(
      storage,
      {
        key: "local/new",
        startedWallMs: new Date(`${day}T12:00:00`).getTime(),
        durationMs: 2_000,
      },
      { retentionDays: 0 },
    );
    assert.deepEqual(commit.writtenDays, [day]);
    assert.equal(commit.indexUpdated, true);
    await storage.flush();
    await prefPromise;
    assert.equal(disk.get(key)?.threads["local/new"]?.ms, 2_000);
    assert.equal(disk.has(Storage.KEY_INDEX), false);
    assert.deepEqual(
      disk.get(Storage.KEY_PENDING_DELETES),
      [day],
      `pendingDeletes must retain ${day} when replacement index write aborts`,
    );
  }

  // Happy path: when commitSpan's replacement index put SUCCEEDS, pendingDeletes is handed off cleanly
  {
    const day = boundaryDay;
    const key = Storage.dayStorageKey(day);
    const disk = new Map([
      [key, { day, totalMs: 1_800, commits: 1, threads: { "local/old": { ms: 1_800, visits: 1 } } }],
      [Storage.KEY_PENDING_DELETES, [day]],
      [Storage.KEY_PREFS, { retentionDays: 30 }],
    ]);
    const storage = createR7FifoStorage(disk);
    Storage.reconcileOnStartup(storage, today, 30);
    Storage.commitSpan(
      storage,
      {
        key: "local/new",
        startedWallMs: new Date(`${day}T12:00:00`).getTime(),
        durationMs: 2_000,
      },
      { retentionDays: 0 },
    );
    await storage.flush();
    assert.deepEqual(disk.get(Storage.KEY_INDEX), { version: 1, days: [day] });
    assert.equal(disk.has(Storage.KEY_PENDING_DELETES), false);
  }
});

test("Codex R12 #2: duplicate meta/index/pendingDeletes rejections are superseded by an earlier durable delete across or within activations", async () => {
  const vm = require("node:vm");
  const logicSrc = read("logic.js");
  const storageSrc = read("storage.js");
  const loadFreshStorage = (sharedWindow) => {
    const ctx = vm.createContext({ window: sharedWindow });
    return new vm.Script(`(function() { ${logicSrc}\n;\n${storageSrc}\nreturn ScreenTimeStorage; })()`).runInContext(ctx);
  };
  const seededMeta = { "local/old": { environmentId: "local", threadId: "old", title: "Private" } };

  // 2a. Earlier successful meta delete supersedes later rejected duplicate across disable -> re-enable
  {
    const sharedWindow = {};
    const ST1 = loadFreshStorage(sharedWindow);
    const ST2 = loadFreshStorage(sharedWindow);
    const disk = new Map([[Storage.KEY_META, seededMeta]]);
    let metaDeletes = 0;
    const fifo = createR7FifoStorage(
      disk,
      (k, v) => k === Storage.KEY_META && v === undefined && ++metaDeletes === 2,
    );
    let alive1 = true;
    const api1 = {
      get: (k, fb) => fifo.get(k, fb),
      set: (k, v) => (alive1 ? fifo.set(k, v) : Promise.reject(new Error("disabled"))),
    };
    const clear1 = ST1.clearAllData(api1);
    alive1 = false;
    ST1.markDisposed(api1);

    const api2 = { get: (k, fb) => fifo.get(k, fb), set: (k, v) => fifo.set(k, v) };
    const clear2 = ST2.clearAllData(api2);
    await fifo.flush();
    await clear1;
    const res2 = await clear2;
    assert.equal(res2.ok, true);
    assert.deepEqual([...res2.failedKeys], []);
    assert.equal(disk.has(Storage.KEY_META), false);
    assert.equal(ST2.hasPendingDeletes(api2), false);
    assert.equal(ST2.hasPendingClearRetry(api2), false);
  }

  // 2b. Earlier successful index delete supersedes later rejected index delete in same activation
  {
    const disk = new Map([
      [Storage.KEY_META, seededMeta],
      [Storage.KEY_INDEX, { version: 1, days: [] }],
    ]);
    let rejectIndex = false;
    const storage = createR7FifoStorage(
      disk,
      (k, v) => rejectIndex && k === Storage.KEY_INDEX && v === undefined,
    );
    const c1 = Storage.clearAllData(storage);
    await storage.flush();
    assert.deepEqual(await c1, { ok: true, failedKeys: [] });

    rejectIndex = true;
    const w = storage.set(Storage.KEY_META, seededMeta);
    await storage.flush();
    await w;

    const c2 = Storage.clearAllData(storage);
    await storage.flush();
    assert.deepEqual(await c2, { ok: true, failedKeys: [] });
    assert.equal(Storage.hasPendingDeletes(storage), false);
    assert.equal(Storage.hasPendingClearRetry(storage), false);
  }

  // 2c. Earlier successful pendingDeletes delete supersedes overlapping rejected duplicate in same activation
  {
    const disk = new Map([
      [Storage.KEY_META, seededMeta],
      [Storage.KEY_PENDING_DELETES, []],
    ]);
    let pendingDeletes = 0;
    const storage = createR7FifoStorage(
      disk,
      (k, v) => k === Storage.KEY_PENDING_DELETES && v === undefined && ++pendingDeletes === 2,
    );
    const c1 = Storage.clearAllData(storage);
    const c2 = Storage.clearAllData(storage);
    await storage.flush();
    assert.deepEqual(await c1, { ok: true, failedKeys: [] });
    assert.deepEqual(await c2, { ok: true, failedKeys: [] });
    assert.equal(disk.size, 0);
    assert.equal(Storage.hasPendingDeletes(storage), false);
    assert.equal(Storage.hasPendingClearRetry(storage), false);
  }
});

// ---------------------------------------------------------------------------
// Codex Round 13
// ---------------------------------------------------------------------------

function loadR13FreshStorage(sharedWindow) {
  const vm = require("node:vm");
  const ctx = vm.createContext({ window: sharedWindow });
  return new vm.Script(
    `(function() { ${read("logic.js")}\n;\n${read("storage.js")}\nreturn ScreenTimeStorage; })()`,
  ).runInContext(ctx);
}

const r13Bucket = (day) => ({
  day,
  totalMs: 1_800,
  commits: 1,
  threads: { "local/old": { ms: 1_800, visits: 1 } },
});

test("Codex R13 #1: a re-enabled activation never treats unconfirmed optimistic locators as durable references", async () => {
  const today = Logic.localDayKey(Date.now());
  const boundaryDay = Logic.shiftLocalDayKey(today, -Storage.MIN_SCAN_DAYS);
  const key = Storage.dayStorageKey(boundaryDay);
  const isLocator = (name) => name === Storage.KEY_INDEX || name === Storage.KEY_PENDING_DELETES;
  const dayDeletes = (fifo) => fifo.calls.filter((c) => c.key === key && c.value === undefined);
  const makeApi = (fifo, life) => ({
    get: (k, fb) => fifo.get(k, fb),
    set: (k, v) => (life.alive ? fifo.set(k, v) : Promise.reject(new Error("disabled"))),
  });

  // Both locator puts abort in both activations: no bucket delete is ever issued, whether the
  // first activation's puts are still in flight or already rejected at re-enable.
  for (const [firstSettled, rejectDay] of [[false, true], [false, false], [true, true]]) {
    const disk = new Map([[key, r13Bucket(boundaryDay)], [Storage.KEY_PREFS, { retentionDays: 30 }]]);
    const fifo = createR7FifoStorage(disk, (name) => isLocator(name) || (rejectDay && name === key));
    const sharedWindow = {};
    const ST1 = loadR13FreshStorage(sharedWindow);
    const life1 = { alive: true };
    const api1 = makeApi(fifo, life1);
    ST1.reconcileOnStartup(api1, today, 30);
    if (firstSettled) await fifo.flush();
    life1.alive = false;
    ST1.markDisposed(api1);

    const ST2 = loadR13FreshStorage(sharedWindow);
    const api2 = makeApi(fifo, { alive: true });
    // The optimistic cache still lists the day in both locators.
    assert.deepEqual([...fifo.get(Storage.KEY_INDEX).days], [boundaryDay]);
    assert.deepEqual([...fifo.get(Storage.KEY_PENDING_DELETES)], [boundaryDay]);
    ST2.reconcileOnStartup(api2, today, 30);
    for (let turn = 0; turn < 24; turn += 1) await Promise.resolve();
    assert.equal(dayDeletes(fifo).length, 0, `no delete before settlement (${firstSettled}, ${rejectDay})`);
    assert.deepEqual([...ST2.getIndex(api2).days], [], "gated day is hidden while its locators are unsettled");
    await fifo.flush();
    assert.equal(dayDeletes(fifo).length, 0, `no unlocated delete (${firstSettled}, ${rejectDay})`);
    assert.equal(disk.has(key), true);
    assert.ok(api2.get(key, null), "the bucket stays intact in the optimistic cache");
    assert.deepEqual([...ST2.getIndex(api2).days], [boundaryDay]);
    assert.equal(disk.has(Storage.KEY_INDEX), false);
    assert.equal(disk.has(Storage.KEY_PENDING_DELETES), false);
  }

  // The second activation re-issues the write-ahead puts; once one is durable the prune proceeds.
  for (const durableLocator of [Storage.KEY_INDEX, Storage.KEY_PENDING_DELETES]) {
    const disk = new Map([[key, r13Bucket(boundaryDay)], [Storage.KEY_PREFS, { retentionDays: 30 }]]);
    let phase = 1;
    const fifo = createR7FifoStorage(
      disk,
      (name, value) => isLocator(name) && value !== undefined && (phase === 1 || name !== durableLocator),
    );
    const sharedWindow = {};
    const ST1 = loadR13FreshStorage(sharedWindow);
    const life1 = { alive: true };
    const api1 = makeApi(fifo, life1);
    ST1.reconcileOnStartup(api1, today, 30);
    await fifo.flush();
    life1.alive = false;
    ST1.markDisposed(api1);
    assert.equal(dayDeletes(fifo).length, 0);

    phase = 2;
    const ST2 = loadR13FreshStorage(sharedWindow);
    const api2 = makeApi(fifo, { alive: true });
    ST2.reconcileOnStartup(api2, today, 30);
    await fifo.step();
    await fifo.step();
    assert.equal(dayDeletes(fifo).length, 1, "delete issued only after a locator put fulfilled");
    await fifo.flush();
    assert.equal(disk.has(key), false);
    assert.deepEqual([...ST2.getIndex(api2).days], []);
    assert.equal(disk.has(Storage.KEY_PENDING_DELETES), false);
    assert.equal(ST2.hasPendingDeletes(api2), false);
  }

  // Same activation: a later retention prune of a day whose locator puts all aborted is gated too.
  {
    const disk = new Map([[key, r13Bucket(boundaryDay)], [Storage.KEY_PREFS, { retentionDays: 30 }]]);
    const fifo = createR7FifoStorage(disk, (name, value) => isLocator(name) && value !== undefined);
    globalThis.window = {};
    try {
      const ST = loadR13FreshStorage(globalThis.window);
      const api = makeApi(fifo, { alive: true });
      ST.reconcileOnStartup(api, today, 30);
      await fifo.flush();
      assert.deepEqual([...ST.getIndex(api).days], [boundaryDay]);
      assert.deepEqual([...ST.pruneRetention(api, today, 30)], [boundaryDay]);
      await fifo.flush();
      assert.equal(dayDeletes(fifo).length, 0);
      assert.equal(disk.has(key), true);
      assert.deepEqual([...ST.getIndex(api).days], [boundaryDay]);
    } finally {
      delete globalThis.window;
    }
  }
});

test("Codex R13 #2: pendingDeletes is a locator, so a fresh startup under Forever recovers a re-created day instead of deleting it", async () => {
  const today = Logic.localDayKey(Date.now());
  const laterToday = Logic.shiftLocalDayKey(today, 2);
  for (const offset of [-Storage.MIN_SCAN_DAYS, -501]) {
    const day = Logic.shiftLocalDayKey(today, offset);
    const key = Storage.dayStorageKey(day);
    const disk = new Map([
      [key, r13Bucket(day)],
      [Storage.KEY_PENDING_DELETES, [day]],
      [Storage.KEY_PREFS, { retentionDays: 30 }],
    ]);
    const storage = createR7FifoStorage(disk, (name) => name === Storage.KEY_INDEX);
    Storage.reconcileOnStartup(storage, today, 30);
    const prefs = Storage.setPrefs(storage, { retentionDays: 0 });
    Storage.commitSpan(
      storage,
      { key: "local/new", startedWallMs: new Date(`${day}T12:00:00`).getTime(), durationMs: 2_000 },
      { retentionDays: 0 },
    );
    await storage.flush();
    await prefs;
    assert.equal(disk.has(Storage.KEY_INDEX), false);
    assert.deepEqual(disk.get(Storage.KEY_PENDING_DELETES), [day]);
    assert.equal(disk.get(key)?.threads["local/new"]?.ms, 2_000);

    // Forever: recovered into index, ledger handed off only after the index put is durable.
    const reload = createR7FifoStorage(disk);
    Storage.reconcileOnStartup(reload, laterToday, 0);
    await reload.step();
    assert.deepEqual(disk.get(Storage.KEY_INDEX), { version: 1, days: [day] });
    assert.deepEqual(disk.get(Storage.KEY_PENDING_DELETES), [day]);
    await reload.flush();
    assert.equal(disk.get(key)?.threads["local/new"]?.ms, 2_000);
    assert.equal(disk.has(Storage.KEY_PENDING_DELETES), false);
    assert.deepEqual(Storage.getIndex(reload).days, [day]);
    assert.equal(reload.calls.some((c) => c.key === key), false);

    // A finite retention still prunes the same listed day.
    const disk30 = new Map([
      [key, r13Bucket(day)],
      [Storage.KEY_PENDING_DELETES, [day]],
    ]);
    const reload30 = createR7FifoStorage(disk30);
    Storage.reconcileOnStartup(reload30, laterToday, 30);
    await reload30.flush();
    assert.equal(disk30.size, 0);
  }
});

test("Codex R13 #3: Clear keeps the pendingDeletes locator of a day re-created after its index stage began", async () => {
  const today = Logic.localDayKey(Date.now());
  const day = Logic.shiftLocalDayKey(today, -501);
  const key = Storage.dayStorageKey(day);
  const commit = (storage) =>
    Storage.commitSpan(
      storage,
      { key: "local/new", startedWallMs: new Date(`${day}T12:00:00`).getTime(), durationMs: 2_000 },
      { retentionDays: 0 },
    );
  const seed = () =>
    new Map([
      [key, r13Bucket(day)],
      [Storage.KEY_PENDING_DELETES, [day]],
      [Storage.KEY_PREFS, { retentionDays: 0 }],
    ]);

  // The late commit's replacement index put aborts: the ledger entry is its only locator.
  {
    const disk = seed();
    let abortIndexPut = false;
    const storage = createR7FifoStorage(
      disk,
      (name, value) => abortIndexPut && name === Storage.KEY_INDEX && value !== undefined,
    );
    const clear = Storage.clearAllData(storage);
    await storage.step();
    await storage.step();
    assert.deepEqual(storage.calls.at(-1), { key: Storage.KEY_INDEX, value: undefined });
    abortIndexPut = true;
    assert.equal(commit(storage).indexUpdated, true);
    await storage.flush();
    assert.deepEqual(await clear, { ok: true, failedKeys: [] });
    assert.equal(disk.get(key)?.threads["local/new"]?.ms, 2_000);
    assert.equal(disk.has(Storage.KEY_INDEX), false);
    assert.deepEqual(disk.get(Storage.KEY_PENDING_DELETES), [day]);
    assert.equal(Storage.hasPendingDeletes(storage), true);

    // The surviving locator makes the day recoverable on the next startup.
    const reload = createR7FifoStorage(disk);
    Storage.reconcileOnStartup(reload, today, 0);
    await reload.flush();
    assert.deepEqual(disk.get(Storage.KEY_INDEX), { version: 1, days: [day] });
    assert.equal(disk.has(Storage.KEY_PENDING_DELETES), false);
  }

  // The late commit's index put succeeds: the day always keeps a durable locator, and a later
  // startup converges on index-only.
  {
    const disk = seed();
    const storage = createR7FifoStorage(disk);
    const clear = Storage.clearAllData(storage);
    await storage.step();
    await storage.step();
    commit(storage);
    await storage.flush();
    assert.deepEqual(await clear, { ok: true, failedKeys: [] });
    assert.deepEqual(disk.get(Storage.KEY_INDEX), { version: 1, days: [day] });
    const reload = createR7FifoStorage(disk);
    Storage.reconcileOnStartup(reload, today, 0);
    await reload.flush();
    assert.deepEqual(disk.get(Storage.KEY_INDEX), { version: 1, days: [day] });
    assert.equal(disk.has(Storage.KEY_PENDING_DELETES), false);
    assert.equal(disk.get(key)?.threads["local/new"]?.ms, 2_000);
  }

  // No late commit: Clear still removes the ledger with the day.
  {
    const disk = seed();
    const storage = createR7FifoStorage(disk);
    const clear = Storage.clearAllData(storage);
    await storage.flush();
    assert.deepEqual(await clear, { ok: true, failedKeys: [] });
    assert.deepEqual([...disk.keys()], [Storage.KEY_PREFS]);
  }
});

test("Codex R13 #4: the deferred startup locator gate re-reads retention before pruning", async () => {
  const today = Logic.localDayKey(Date.now());
  const boundaryDay = Logic.shiftLocalDayKey(today, -Storage.MIN_SCAN_DAYS);
  const key = Storage.dayStorageKey(boundaryDay);
  const dayDeletes = (fifo) => fifo.calls.filter((c) => c.key === key && c.value === undefined);

  for (const failFirst of [null, Storage.KEY_INDEX, Storage.KEY_PENDING_DELETES]) {
    const disk = new Map([[key, r13Bucket(boundaryDay)], [Storage.KEY_PREFS, { retentionDays: 30 }]]);
    let failures = 0;
    const storage = createR7FifoStorage(
      disk,
      (name, value) => name === failFirst && value !== undefined && ++failures === 1,
    );
    Storage.reconcileOnStartup(storage, today, 30);
    const prefs = Storage.setPrefs(storage, { retentionDays: 0 });
    await storage.flush();
    await prefs;
    assert.equal(disk.get(Storage.KEY_PREFS).retentionDays, 0);
    assert.equal(dayDeletes(storage).length, 0, `Forever cancels the deferred prune (${failFirst})`);
    assert.equal(disk.has(key), true);
    assert.deepEqual(disk.get(Storage.KEY_INDEX), { version: 1, days: [boundaryDay] });
    assert.equal(disk.has(Storage.KEY_PENDING_DELETES), false);
    assert.deepEqual(Storage.getIndex(storage).days, [boundaryDay]);
    assert.equal(Storage.hasPendingDeletes(storage), false);
  }

  // Unchanged (or still-expiring) retention prunes as before; absent prefs fall back to the
  // startup value.
  for (const prefsOnDisk of [{ retentionDays: 30 }, null]) {
    const disk = new Map([[key, r13Bucket(boundaryDay)]]);
    if (prefsOnDisk) disk.set(Storage.KEY_PREFS, prefsOnDisk);
    const storage = createR7FifoStorage(disk);
    Storage.reconcileOnStartup(storage, today, 30);
    const prefs = prefsOnDisk ? Storage.setPrefs(storage, { retentionDays: 90 }) : null;
    await storage.flush();
    await prefs;
    assert.equal(disk.has(key), false);
    assert.equal(disk.has(Storage.KEY_PENDING_DELETES), false);
    assert.deepEqual(Storage.getIndex(storage).days, []);
  }
});

test("Codex R13 #5: an external write after a still-in-flight delete is never superseded by that delete", async () => {
  const seededMeta = { "local/old": { environmentId: "local", threadId: "old", title: "Private" } };
  const recreated = { "local/new": { environmentId: "local", threadId: "new", title: "Recreated" } };

  // Same activation
  {
    const disk = new Map([[Storage.KEY_META, seededMeta]]);
    let rejectNow = false;
    const storage = createR7FifoStorage(
      disk,
      (k, v) => rejectNow && k === Storage.KEY_META && v === undefined,
    );
    const first = Storage.clearAllData(storage);
    const write = storage.set(Storage.KEY_META, recreated);
    rejectNow = true;
    const second = Storage.clearAllData(storage);
    await storage.flush();
    await write;
    assert.deepEqual(await first, { ok: true, failedKeys: [] });
    assert.deepEqual(await second, { ok: false, failedKeys: [Storage.KEY_META] });
    assert.deepEqual(disk.get(Storage.KEY_META), recreated);
    assert.equal(Storage.hasPendingDeletes(storage), true);
    assert.equal(Storage.hasPendingClearRetry(storage), true);

    rejectNow = false;
    const retry = Storage.clearAllData(storage);
    await storage.flush();
    assert.deepEqual(await retry, { ok: true, failedKeys: [] });
    assert.equal(disk.has(Storage.KEY_META), false);
    assert.equal(Storage.hasPendingDeletes(storage), false);
  }

  // Across disable -> re-enable (fresh bundle, shared renderer state)
  {
    const disk = new Map([[Storage.KEY_META, seededMeta]]);
    let rejectNow = false;
    const fifo = createR7FifoStorage(
      disk,
      (k, v) => rejectNow && k === Storage.KEY_META && v === undefined,
    );
    const sharedWindow = {};
    const ST1 = loadR13FreshStorage(sharedWindow);
    let alive1 = true;
    const api1 = {
      get: (k, fb) => fifo.get(k, fb),
      set: (k, v) => (alive1 ? fifo.set(k, v) : Promise.reject(new Error("disabled"))),
    };
    const first = ST1.clearAllData(api1);
    alive1 = false;
    ST1.markDisposed(api1);

    const ST2 = loadR13FreshStorage(sharedWindow);
    const api2 = { get: (k, fb) => fifo.get(k, fb), set: (k, v) => fifo.set(k, v) };
    const write = api2.set(Storage.KEY_META, recreated);
    rejectNow = true;
    const second = ST2.clearAllData(api2);
    await fifo.flush();
    await Promise.all([first, write]);
    const res2 = await second;
    assert.equal(res2.ok, false);
    assert.deepEqual([...res2.failedKeys], [Storage.KEY_META]);
    assert.deepEqual(disk.get(Storage.KEY_META), recreated);
    assert.equal(ST2.hasPendingDeletes(api2), true);
  }

  // A plain overlapping duplicate (no external write) is still superseded by the earlier delete.
  {
    const disk = new Map([[Storage.KEY_META, seededMeta]]);
    let metaDeletes = 0;
    const storage = createR7FifoStorage(
      disk,
      (k, v) => k === Storage.KEY_META && v === undefined && ++metaDeletes === 2,
    );
    const first = Storage.clearAllData(storage);
    const second = Storage.clearAllData(storage);
    await storage.flush();
    assert.deepEqual(await first, { ok: true, failedKeys: [] });
    assert.deepEqual(await second, { ok: true, failedKeys: [] });
    assert.equal(disk.has(Storage.KEY_META), false);
  }
});

test("Codex R13 #6: a mounted Settings panel refreshes when the startup locator gate settles, with zero timers", async () => {
  const today = Logic.localDayKey(Date.now());
  const boundaryDay = Logic.shiftLocalDayKey(today, -Storage.MIN_SCAN_DAYS);
  const key = Storage.dayStorageKey(boundaryDay);
  const isLocator = (name) => name === Storage.KEY_INDEX || name === Storage.KEY_PENDING_DELETES;

  // Storage contract: the listener fires on settlement, never after dispose or unsubscribe.
  {
    const disk = new Map([[key, r13Bucket(boundaryDay)], [Storage.KEY_PREFS, { retentionDays: 30 }]]);
    const storage = createR7FifoStorage(disk, isLocator);
    let changes = 0;
    const seenDays = [];
    const off = Storage.setChangeListener(storage, () => {
      changes += 1;
      seenDays.push(Storage.getIndex(storage).days.length);
    });
    Storage.reconcileOnStartup(storage, today, 30);
    assert.deepEqual(Storage.getIndex(storage).days, []);
    assert.equal(changes, 0);
    await storage.flush();
    assert.ok(changes >= 1);
    assert.equal(seenDays.at(-1), 1, "the listener observes the surviving bucket");
    off();
    const before = changes;
    Storage.pruneRetention(storage, today, 30);
    await storage.flush();
    assert.equal(changes, before);

    const disposedStorage = createR7FifoStorage(new Map(disk), isLocator);
    let disposedChanges = 0;
    Storage.setChangeListener(disposedStorage, () => { disposedChanges += 1; });
    Storage.reconcileOnStartup(disposedStorage, today, 30);
    Storage.markDisposed(disposedStorage);
    await disposedStorage.flush();
    assert.equal(disposedChanges, 0);
  }

  // Full bundle: the mounted Settings diagnostics follow the gate without a remount.
  const m = JSON.parse(read("plugin.json"));
  const bundle = m.entries.web.map(read).join("\n;\n");
  const activateExtension = new Function("host", `"use strict";\n${bundle}\n`);
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  globalThis.window = {
    location: { pathname: "/", hash: "#/settings/extensions" },
    history: { pushState() {}, replaceState() {} },
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.document = {
    hasFocus: () => true,
    visibilityState: "visible",
    addEventListener() {},
    removeEventListener() {},
  };
  try {
    const disk = new Map([[key, r13Bucket(boundaryDay)], [Storage.KEY_PREFS, { retentionDays: 30 }]]);
    const fifo = createR7FifoStorage(disk, isLocator);
    const mini = createMiniReact();
    let Settings = null;
    const dispose = activateExtension({
      React: mini.React,
      h: mini.React.createElement,
      storage: { get: fifo.get, set: fifo.set },
      register: () => () => {},
      settings: (Comp) => {
        Settings = Comp;
      },
    });
    try {
      const diagnostics = (root) =>
        findNodes(root.getTree(), (n) => n.props?.className === "t3x-st-diag-item").map(textContent);
      const root = mini.createRoot();
      root.mount(Settings, { ui: {} });
      const before = diagnostics(root);
      assert.ok(before.length > 0);
      await fifo.flush();
      const live = diagnostics(root);
      root.unmount();
      const remount = mini.createRoot();
      remount.mount(Settings, { ui: {} });
      const refreshed = diagnostics(remount);
      remount.unmount();
      assert.notDeepEqual(before, refreshed, "the surviving bucket changes the diagnostics");
      assert.deepEqual(live, refreshed);
    } finally {
      dispose();
    }
  } finally {
    globalThis.window = origWindow;
    globalThis.document = origDocument;
  }
});


// ---------------------------------------------------------------------------
// Codex Round 14
// ---------------------------------------------------------------------------

const r14Spin = async () => {
  for (let turn = 0; turn < 24; turn += 1) await Promise.resolve();
};
const r14Api = (fifo, life = { alive: true }) => ({
  get: (k, fb) => fifo.get(k, fb),
  set: (k, v) => (life.alive ? fifo.set(k, v) : Promise.reject(new Error("disabled"))),
});
const r14Location = (disk, day) => ({
  bucket: disk.has(Storage.dayStorageKey(day)),
  index: disk.get(Storage.KEY_INDEX)?.days.includes(day) ?? false,
  pending: disk.get(Storage.KEY_PENDING_DELETES)?.includes(day) ?? false,
});

test("Codex R14 #1: re-enabling under Forever recovers a pendingDeletes day whose earlier delete rejected instead of deleting it", async () => {
  const today = Logic.localDayKey(Date.now());
  const ancient = Logic.shiftLocalDayKey(today, -501);
  const key = Storage.dayStorageKey(ancient);
  const dayDeletes = (fifo) => fifo.calls.filter((c) => c.key === key && c.value === undefined);

  // The rejected startup prune empties the optimistic cache but leaves the bucket on disk.
  for (const nextRetention of [0, 3650]) {
    const disk = new Map([
      [key, r13Bucket(ancient)],
      [Storage.KEY_PENDING_DELETES, [ancient]],
      [Storage.KEY_PREFS, { retentionDays: 30 }],
    ]);
    let abort = true;
    const fifo = createR7FifoStorage(disk, (name, value) => abort && name === key && value === undefined);
    const sharedWindow = {};
    const ST1 = loadR13FreshStorage(sharedWindow);
    const life1 = { alive: true };
    const api1 = r14Api(fifo, life1);
    ST1.reconcileOnStartup(api1, today, 30);
    await fifo.flush();
    assert.deepEqual(r14Location(disk, ancient), { bucket: true, index: false, pending: true });
    assert.equal(fifo.get(key, null), null, "the optimistic cache forgot the bucket");
    life1.alive = false;
    ST1.markDisposed(api1);

    abort = false;
    const deletesBefore = dayDeletes(fifo).length;
    const ST2 = loadR13FreshStorage(sharedWindow);
    const api2 = r14Api(fifo);
    const res = ST2.reconcileOnStartup(api2, today, nextRetention);
    assert.deepEqual([...res.recoveredDays], [ancient]);
    await fifo.flush();
    assert.equal(dayDeletes(fifo).length, deletesBefore, `no delete under retention ${nextRetention}`);
    assert.deepEqual(r14Location(disk, ancient), { bucket: true, index: true, pending: false });
  }

  // Still expired on re-enable: the delete is retried and the ledger cleaned up.
  {
    const disk = new Map([
      [key, r13Bucket(ancient)],
      [Storage.KEY_PENDING_DELETES, [ancient]],
    ]);
    let abort = true;
    const fifo = createR7FifoStorage(disk, (name, value) => abort && name === key && value === undefined);
    const sharedWindow = {};
    const ST1 = loadR13FreshStorage(sharedWindow);
    const api1 = r14Api(fifo);
    ST1.reconcileOnStartup(api1, today, 30);
    await fifo.flush();
    ST1.markDisposed(api1);
    abort = false;
    const ST2 = loadR13FreshStorage(sharedWindow);
    const api2 = r14Api(fifo);
    ST2.reconcileOnStartup(api2, today, 30);
    await fifo.flush();
    assert.deepEqual(r14Location(disk, ancient), { bucket: false, index: false, pending: false });
    assert.equal(ST2.hasPendingDeletes(api2), false);
  }

  // A dangling ledger entry (no bucket, no delete hint) is still retried and removed.
  {
    const disk = new Map([[Storage.KEY_PENDING_DELETES, [ancient]]]);
    const fifo = createR7FifoStorage(disk);
    const res = Storage.reconcileOnStartup(fifo, today, 0);
    assert.deepEqual(res.recoveredDays, []);
    await fifo.flush();
    assert.equal(dayDeletes(fifo).length, 1);
    assert.equal(disk.has(Storage.KEY_PENDING_DELETES), false);
    assert.equal(disk.has(Storage.KEY_INDEX), false);
  }
});

test("Codex R14 #2: a superseded retention selection never prunes with its stale window", async () => {
  const today = Logic.localDayKey(Date.now());
  const day = Logic.shiftLocalDayKey(today, -45);
  const key = Storage.dayStorageKey(day);
  const m = JSON.parse(read("plugin.json"));
  const bundle = m.entries.web.map(read).join("\n;\n");
  const activateExtension = new Function("host", `"use strict";\n${bundle}\n`);
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  globalThis.window = {
    location: { pathname: "/", hash: "#/settings/extensions" },
    history: { pushState() {}, replaceState() {} },
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.document = {
    hasFocus: () => true,
    visibilityState: "visible",
    addEventListener() {},
    removeEventListener() {},
  };
  const run = async (confirm, scenario) => {
    const disk = new Map([
      [key, r13Bucket(day)],
      [Storage.KEY_INDEX, { version: 1, days: [day] }],
      [Storage.KEY_PREFS, { retentionDays: 90 }],
    ]);
    const fifo = createR7FifoStorage(disk);
    const mini = createMiniReact();
    let Settings = null;
    const host = {
      React: mini.React,
      h: mini.React.createElement,
      storage: { get: fifo.get, set: fifo.set },
      register: () => () => {},
      settings: (Comp) => {
        Settings = Comp;
      },
    };
    if (confirm) host.confirm = confirm;
    const dispose = activateExtension(host);
    const root = mini.createRoot();
    try {
      root.mount(Settings, { ui: {} });
      const select = () =>
        findNodes(root.getTree(), (n) => n.tag === "select" &&
          ["Data retention", "历史数据保留期"].includes(n.props["aria-label"]))[0];
      assert.equal(Number(select().props.value), 90);
      const change = (value) => select().props.onChange({ target: { value: String(value) } });
      await scenario({ change, select, fifo, disk });
      return { disk, fifo };
    } finally {
      root.unmount();
      dispose();
    }
  };
  const dayDeletes = (fifo) => fifo.calls.filter((c) => c.key === key && c.value === undefined);
  try {
    // 30 then Forever before the first prefs write settles.
    {
      const { disk, fifo } = await run(null, async ({ change, fifo: f }) => {
        const lower = change(30);
        await r14Spin();
        const forever = change(0);
        await r14Spin();
        await f.flush();
        await Promise.all([lower, forever]);
      });
      assert.equal(disk.get(Storage.KEY_PREFS).retentionDays, 0);
      assert.equal(dayDeletes(fifo).length, 0);
      assert.deepEqual(r14Location(disk, day), { bucket: true, index: true, pending: false });
    }
    // A confirm dialog answered after a newer selection is abandoned.
    {
      let answer = null;
      const confirm = () => new Promise((resolve) => { answer = resolve; });
      const { disk, fifo } = await run(confirm, async ({ change, fifo: f }) => {
        const lower = change(30);
        await r14Spin();
        assert.equal(typeof answer, "function");
        const forever = change(0);
        await r14Spin();
        answer(true);
        await r14Spin();
        await f.flush();
        await Promise.all([lower, forever]);
      });
      assert.equal(disk.get(Storage.KEY_PREFS).retentionDays, 0);
      assert.equal(dayDeletes(fifo).length, 0);
      assert.equal(disk.has(key), true);
    }
    // An unsuperseded selection still prunes, also when the same value is picked twice.
    {
      const { disk, fifo } = await run(null, async ({ change, fifo: f }) => {
        const first = change(30);
        const again = change(30);
        await f.flush();
        await Promise.all([first, again]);
      });
      assert.equal(disk.get(Storage.KEY_PREFS).retentionDays, 30);
      assert.equal(dayDeletes(fifo).length, 1);
      assert.deepEqual(r14Location(disk, day), { bucket: false, index: false, pending: false });
    }
  } finally {
    globalThis.window = origWindow;
    globalThis.document = origDocument;
  }
});

test("Codex R14 #3: an aborted first index put is repaired by the next same-day commit or re-enable, at one write per normal commit", async () => {
  const wall = Date.now();
  const today = Logic.localDayKey(new Date(new Date(wall).setHours(12, 0, 0, 0)).getTime());
  const noon = new Date(new Date(wall).setHours(12, 0, 0, 0)).getTime();
  const span = (n) => ({ key: "local/t", startedWallMs: noon + n * 2_000, durationMs: 1_000 });
  const indexPuts = (fifo) => fifo.calls.filter((c) => c.key === Storage.KEY_INDEX && c.value !== undefined);
  const failFirstIndexPut = () => {
    let failed = false;
    return (name, value) => {
      if (name !== Storage.KEY_INDEX || value === undefined || failed) return false;
      failed = true;
      return true;
    };
  };

  {
    const disk = new Map([[Storage.KEY_PREFS, { retentionDays: 0 }]]);
    const fifo = createR7FifoStorage(disk, failFirstIndexPut());
    assert.equal(Storage.commitSpan(fifo, span(0)).indexUpdated, true);
    // Back-to-back commit while the first index put is merely in flight: one write, no index put.
    const callsBefore = fifo.calls.length;
    assert.equal(Storage.commitSpan(fifo, span(1)).indexUpdated, false);
    assert.equal(fifo.calls.length, callsBefore + 1);
    await fifo.flush();
    assert.deepEqual(r14Location(disk, today), { bucket: true, index: false, pending: false });

    const repair = Storage.commitSpan(fifo, span(2));
    assert.equal(repair.indexUpdated, true, "the aborted index put is re-issued");
    assert.equal(indexPuts(fifo).length, 2);
    assert.equal(Storage.commitSpan(fifo, span(3)).indexUpdated, false, "repair put in flight");
    await fifo.flush();
    assert.deepEqual(r14Location(disk, today), { bucket: true, index: true, pending: false });
    const settledBefore = fifo.calls.length;
    assert.equal(Storage.commitSpan(fifo, span(4)).indexUpdated, false);
    assert.equal(fifo.calls.length, settledBefore + 1);
    assert.equal(indexPuts(fifo).length, 2);
    await fifo.flush();
  }

  // Any later fulfilled index put listing the day (here a next-day rollover) confirms it too.
  {
    const disk = new Map([[Storage.KEY_PREFS, { retentionDays: 0 }]]);
    const fifo = createR7FifoStorage(disk, failFirstIndexPut());
    Storage.commitSpan(fifo, span(0));
    await fifo.flush();
    Storage.commitSpan(fifo, { key: "local/t", startedWallMs: noon + 86_400_000, durationMs: 1_000 });
    await fifo.flush();
    assert.equal(disk.get(Storage.KEY_INDEX).days.includes(today), true);
    assert.equal(Storage.commitSpan(fifo, span(1)).indexUpdated, false);
    await fifo.flush();
  }

  // Re-enable in the same renderer: startup does not trust the optimistic index entry either.
  {
    const disk = new Map([[Storage.KEY_PREFS, { retentionDays: 0 }]]);
    const fifo = createR7FifoStorage(disk, failFirstIndexPut());
    const sharedWindow = {};
    const ST1 = loadR13FreshStorage(sharedWindow);
    const life1 = { alive: true };
    const api1 = r14Api(fifo, life1);
    ST1.commitSpan(api1, span(0));
    await fifo.flush();
    life1.alive = false;
    ST1.markDisposed(api1);
    assert.deepEqual([...fifo.get(Storage.KEY_INDEX).days], [today]);
    assert.equal(disk.has(Storage.KEY_INDEX), false);
    const ST2 = loadR13FreshStorage(sharedWindow);
    const api2 = r14Api(fifo);
    ST2.reconcileOnStartup(api2, today, 0);
    await fifo.flush();
    assert.deepEqual(r14Location(disk, today), { bucket: true, index: true, pending: false });
  }
});

test("Codex R14 #4: an external replacement write before a delete settles keeps its locators", async () => {
  const today = Logic.localDayKey(Date.now());
  const ancient = Logic.shiftLocalDayKey(today, -501);
  const key = Storage.dayStorageKey(ancient);
  const replacement = { ...r13Bucket(ancient), totalMs: 4_000 };

  // Retention prune (confirmPrunedDays).
  {
    const disk = new Map([
      [key, r13Bucket(ancient)],
      [Storage.KEY_INDEX, { version: 1, days: [ancient] }],
      [Storage.KEY_PENDING_DELETES, [ancient]],
    ]);
    const fifo = createR7FifoStorage(disk);
    assert.deepEqual(Storage.reconcileOnStartup(fifo, today, 30).prunedDays, [ancient]);
    fifo.set(key, replacement).catch(() => {});
    await fifo.flush();
    assert.deepEqual(r14Location(disk, ancient), { bucket: true, index: true, pending: true });
    assert.equal(disk.get(key).totalMs, 4_000);
    assert.deepEqual(Storage.getIndex(fifo).days, [ancient]);
    // The replacement is an ordinary expired day for the next prune.
    assert.deepEqual(Storage.pruneRetention(fifo, today, 30), [ancient]);
    await fifo.flush();
    assert.deepEqual(r14Location(disk, ancient), { bucket: false, index: false, pending: false });
  }

  // Pending-delete retry (deleteDayBucket).
  {
    const disk = new Map([[Storage.KEY_PENDING_DELETES, [ancient]]]);
    const fifo = createR7FifoStorage(disk);
    Storage.reconcileOnStartup(fifo, today, 0);
    fifo.set(key, replacement).catch(() => {});
    await fifo.flush();
    assert.deepEqual(r14Location(disk, ancient), { bucket: true, index: false, pending: true });
  }

  // Clear History: the ledger entry of a day re-created externally mid-clear stays.
  {
    const disk = new Map([
      [key, r13Bucket(ancient)],
      [Storage.KEY_PENDING_DELETES, [ancient]],
    ]);
    const fifo = createR7FifoStorage(disk);
    const clear = Storage.clearAllData(fifo);
    fifo.set(key, replacement).catch(() => {});
    await fifo.flush();
    await clear;
    const loc = r14Location(disk, ancient);
    assert.equal(loc.bucket, true);
    assert.ok(loc.index || loc.pending, "the replacement keeps a durable locator");
  }
});

test("Codex R14 #5: the change listener fires when the final pendingDeletes delete settles", async () => {
  const today = Logic.localDayKey(Date.now());
  const ancient = Logic.shiftLocalDayKey(today, -501);
  const disk = new Map([[Storage.KEY_PENDING_DELETES, [ancient]]]);
  const fifo = createR7FifoStorage(disk);
  const seen = [];
  Storage.setChangeListener(fifo, () => seen.push(Storage.hasPendingDeletes(fifo)));
  Storage.reconcileOnStartup(fifo, today, 0);
  assert.equal(Storage.hasPendingDeletes(fifo), true);
  await fifo.step();
  assert.equal(Storage.hasPendingDeletes(fifo), true, "the ledger delete is still in flight");
  assert.equal(seen.at(-1), true);
  await fifo.step();
  assert.equal(Storage.hasPendingDeletes(fifo), false);
  assert.equal(seen.at(-1), false, "the listener observed the final settlement");
  assert.equal(disk.has(Storage.KEY_PENDING_DELETES), false);

  // A rejected settlement notifies too, and nothing fires after dispose.
  const failing = createR7FifoStorage(
    new Map([[Storage.KEY_PENDING_DELETES, [ancient]]]),
    (name, value) => name === Storage.KEY_PENDING_DELETES && value === undefined,
  );
  let changes = 0;
  Storage.setChangeListener(failing, () => { changes += 1; });
  Storage.reconcileOnStartup(failing, today, 0);
  await failing.step();
  const afterDayDelete = changes;
  await failing.step();
  assert.ok(changes > afterDayDelete);
  assert.equal(Storage.hasPendingDeletes(failing), true);

  const disposed = createR7FifoStorage(new Map([[Storage.KEY_PENDING_DELETES, [ancient]]]));
  let disposedChanges = 0;
  Storage.setChangeListener(disposed, () => { disposedChanges += 1; });
  Storage.reconcileOnStartup(disposed, today, 0);
  Storage.markDisposed(disposed);
  await disposed.flush();
  assert.equal(disposedChanges, 0);
});

test("Codex R14 #6: locator puts fulfilled by the prior activation release the re-enabled gate", async () => {
  const today = Logic.localDayKey(Date.now());
  const boundaryDay = Logic.shiftLocalDayKey(today, -Storage.MIN_SCAN_DAYS);
  const key = Storage.dayStorageKey(boundaryDay);
  const isLocator = (name) => name === Storage.KEY_INDEX || name === Storage.KEY_PENDING_DELETES;

  // Manually settled storage: operations may settle out of issue order.
  const makeManual = (disk) => {
    const cache = new Map(disk);
    const ops = [];
    const apply = (map, k, v) => (v === undefined ? map.delete(k) : map.set(k, structuredClone(v)));
    return {
      ops,
      get: (k, fb) => (cache.has(k) ? cache.get(k) : fb),
      set(k, v) {
        apply(cache, k, v);
        return new Promise((resolve, reject) => {
          ops.push({
            key: k,
            value: v,
            done: false,
            ok() { this.done = true; apply(disk, k, v); resolve(); },
            fail() { this.done = true; reject(new Error(`abort ${k}`)); },
          });
        });
      },
      async drain() {
        for (;;) {
          await r14Spin();
          const next = ops.find((op) => !op.done);
          if (!next) return;
          next.ok();
        }
      },
    };
  };
  const dayDeletes = (manual) => manual.ops.filter((op) => op.key === key && op.value === undefined);

  for (const order of ["prior-first", "prior-last", "prior-pending-only"]) {
    const disk = new Map([[key, r13Bucket(boundaryDay)], [Storage.KEY_PREFS, { retentionDays: 30 }]]);
    const manual = makeManual(disk);
    const sharedWindow = {};
    const ST1 = loadR13FreshStorage(sharedWindow);
    const life1 = { alive: true };
    const api1 = r14Api(manual, life1);
    ST1.reconcileOnStartup(api1, today, 30);
    await r14Spin();
    const first = manual.ops.filter((op) => isLocator(op.key));
    assert.equal(first.length, 2);
    life1.alive = false;
    ST1.markDisposed(api1);

    const ST2 = loadR13FreshStorage(sharedWindow);
    const api2 = r14Api(manual);
    ST2.reconcileOnStartup(api2, today, 30);
    await r14Spin();
    const second = manual.ops.filter((op) => isLocator(op.key) && !first.includes(op));
    assert.equal(second.length, 2, "the second activation re-issues both locator puts");

    if (order === "prior-first") {
      for (const op of first) op.ok();
      await r14Spin();
      assert.equal(dayDeletes(manual).length, 0, "the gate still waits on its own puts");
      for (const op of second) op.fail();
    } else if (order === "prior-last") {
      for (const op of second) op.fail();
      await r14Spin();
      assert.equal(dayDeletes(manual).length, 0, "prior puts are still in flight");
      assert.deepEqual([...ST2.getIndex(api2).days], [], "the day stays hidden while undecided");
      for (const op of first) op.ok();
    } else {
      for (const op of second) op.fail();
      first.find((op) => op.key === Storage.KEY_INDEX).fail();
      await r14Spin();
      assert.equal(dayDeletes(manual).length, 0);
      first.find((op) => op.key === Storage.KEY_PENDING_DELETES).ok();
    }
    await r14Spin();
    assert.equal(dayDeletes(manual).length, 1, `prune released (${order})`);
    await manual.drain();
    assert.equal(disk.has(key), false, order);
    assert.equal(disk.has(Storage.KEY_PENDING_DELETES), false, order);
    assert.equal(disk.get(Storage.KEY_INDEX)?.days.includes(boundaryDay) ?? false, false, order);
    assert.equal(ST2.hasPendingDeletes(api2), false, order);
  }

  // Every put of both activations aborts: the day stays unconfirmed and no delete is issued.
  {
    const disk = new Map([[key, r13Bucket(boundaryDay)], [Storage.KEY_PREFS, { retentionDays: 30 }]]);
    const manual = makeManual(disk);
    const sharedWindow = {};
    const ST1 = loadR13FreshStorage(sharedWindow);
    const api1 = r14Api(manual);
    ST1.reconcileOnStartup(api1, today, 30);
    ST1.markDisposed(api1);
    const ST2 = loadR13FreshStorage(sharedWindow);
    const api2 = r14Api(manual);
    ST2.reconcileOnStartup(api2, today, 30);
    await r14Spin();
    for (const op of manual.ops.filter((o) => isLocator(o.key)).reverse()) {
      op.fail();
      await r14Spin();
    }
    assert.equal(dayDeletes(manual).length, 0);
    assert.equal(disk.has(key), true);
    assert.deepEqual([...ST2.getIndex(api2).days], [boundaryDay]);
  }
});

test("Codex R15 #1 & #2: retention handler respects newer pending confirm and never prunes on aborted prefs persistence", async () => {
  const today = Logic.localDayKey(Date.now());
  const within90 = Logic.shiftLocalDayKey(today, -45);
  const beyond90 = Logic.shiftLocalDayKey(today, -120);

  // #1: Selecting 30d -> confirming -> selecting 90d while 30d prefs write is pending must not prune 45d-old bucket
  {
    const disk = new Map([
      [Storage.KEY_PREFS, { retentionDays: 0 }],
      [Storage.KEY_INDEX, { version: 1, days: [beyond90, within90] }],
      [Storage.dayStorageKey(within90), r13Bucket(within90)],
      [Storage.dayStorageKey(beyond90), r13Bucket(beyond90)],
    ]);
    const fifo = createR7FifoStorage(disk);
    const confirms = [];
    const mini = createMiniReact();
    const Settings = UI.createSettingsComponent({
      React: mini.React,
      h: mini.React.createElement,
      lang: () => "en",
      storage: fifo,
      confirm: () => new Promise((resolve) => confirms.push(resolve)),
    }, {
      getVersion: () => 0,
      subscribe: () => () => {},
      notify: () => {},
    });
    const root = mini.createRoot();
    root.mount(Settings, { ui: {} });
    const select = () =>
      findNodes(
        root.getTree(),
        (n) => n.tag === "select" && ["Data retention", "历史数据保留期"].includes(n.props["aria-label"]),
      )[0];
    const p1 = select().props.onChange({ target: { value: "30" } });
    confirms[0](true);
    await r14Spin();
    const p2 = select().props.onChange({ target: { value: "90" } });
    assert.equal(confirms.length, 2);
    await fifo.step();
    await p1;
    assert.equal(disk.has(Storage.dayStorageKey(within90)), true, "stale 30d handler must not prune while 90d confirm is open");
    confirms[1](true);
    await r14Spin();
    await fifo.flush();
    await p2;
    assert.equal(disk.get(Storage.KEY_PREFS)?.retentionDays, 90);
    assert.equal(disk.has(Storage.dayStorageKey(within90)), true);
    assert.equal(disk.has(Storage.dayStorageKey(beyond90)), false);
    root.unmount();
  }

  // #2: Aborted prefs write must not prune history, reports error toast, and reverts Storage.getPrefs to durable value
  {
    const disk = new Map([
      [Storage.KEY_PREFS, { retentionDays: 0 }],
      [Storage.KEY_INDEX, { version: 1, days: [within90] }],
      [Storage.dayStorageKey(within90), r13Bucket(within90)],
    ]);
    const fifo = createR7FifoStorage(
      disk,
      (key, value) => key === Storage.KEY_PREFS && value?.retentionDays === 30,
    );
    const toasts = [];
    const mini = createMiniReact();
    const Settings = UI.createSettingsComponent({
      React: mini.React,
      h: mini.React.createElement,
      lang: () => "en",
      storage: fifo,
      confirm: async () => true,
    }, {
      getVersion: () => 0,
      subscribe: () => () => {},
      notify: () => {},
    });
    const root = mini.createRoot();
    root.mount(Settings, { ui: { toast: { add: (t) => toasts.push(t) } } });
    const select = () =>
      findNodes(
        root.getTree(),
        (n) => n.tag === "select" && ["Data retention", "历史数据保留期"].includes(n.props["aria-label"]),
      )[0];
    const p = select().props.onChange({ target: { value: "30" } });
    await r14Spin();
    await fifo.flush();
    await p;
    assert.equal(disk.get(Storage.KEY_PREFS)?.retentionDays, 0);
    assert.equal(disk.has(Storage.dayStorageKey(within90)), true, "aborted prefs write must not authorize deletion");
    assert.equal(Storage.getPrefs(fifo).retentionDays, 0, "Storage.getPrefs must revert to confirmed durable retention");
    assert.equal(toasts.at(-1)?.type, "error");
    root.unmount();
  }
});

test("Codex R15 #3: Clear History preserves index locator for an out-of-scan external replacement bucket", async () => {
  const today = Logic.localDayKey(Date.now());
  const ancient = Logic.shiftLocalDayKey(today, -501);
  const key = Storage.dayStorageKey(ancient);
  const disk = new Map([
    [key, r13Bucket(ancient)],
    [Storage.KEY_INDEX, { version: 1, days: [ancient] }],
    [Storage.KEY_PREFS, { retentionDays: 0 }],
  ]);
  const storage = createR7FifoStorage(disk);
  const clearing = Storage.clearAllData(storage);
  const replacement = storage.set(key, { ...r13Bucket(ancient), totalMs: 4_800 });
  await storage.flush();
  assert.deepEqual(await clearing, { ok: true, failedKeys: [] });
  await replacement;
  assert.equal(disk.has(key), true);
  assert.deepEqual(disk.get(Storage.KEY_INDEX), { version: 1, days: [ancient] });
});

test("Codex R15 #4: final pendingDeletes settlement from a disposed activation notifies the re-enabled activation's change listener", async () => {
  const today = Logic.localDayKey(Date.now());
  const ancient = Logic.shiftLocalDayKey(today, -501);
  const disk = new Map([
    [Storage.KEY_PENDING_DELETES, [ancient]],
    [Storage.KEY_PREFS, { retentionDays: 0 }],
  ]);
  const fifo = createR7FifoStorage(disk);
  const sharedWindow = {};
  const ST1 = loadR13FreshStorage(sharedWindow);
  const api1 = r14Api(fifo);
  ST1.reconcileOnStartup(api1, today, 0);
  await fifo.step(); // settles day:ancient delete, queues pendingDeletes=undefined
  ST1.markDisposed(api1);

  const ST2 = loadR13FreshStorage(sharedWindow);
  const api2 = r14Api(fifo);
  let notifications = 0;
  const off = ST2.setChangeListener(api2, () => {
    notifications += 1;
  });
  assert.equal(ST2.hasPendingDeletes(api2), true);
  await fifo.flush();
  off();
  assert.equal(ST2.hasPendingDeletes(api2), false);
  assert.ok(notifications >= 1, "active activation must receive cross-activation settlement notification");
});

test("Codex R15 #5: rejected prune preserves an externally replaced bucket in the live index", async () => {
  const today = Logic.localDayKey(Date.now());
  const ancient = Logic.shiftLocalDayKey(today, -501);
  const key = Storage.dayStorageKey(ancient);
  const disk = new Map([
    [key, r13Bucket(ancient)],
    [Storage.KEY_INDEX, { version: 1, days: [ancient] }],
    [Storage.KEY_PREFS, { retentionDays: 30 }],
  ]);
  const storage = createR7FifoStorage(disk, (name, value) => name === key && value === undefined);
  Storage.reconcileOnStartup(storage, today, 30);
  const replacement = storage.set(key, { ...r13Bucket(ancient), totalMs: 4_800 });
  await storage.flush();
  await replacement;
  assert.equal(disk.get(key)?.totalMs, 4_800);
  assert.equal(disk.get(Storage.KEY_INDEX)?.days.includes(ancient), true);
  assert.equal(Storage.getIndex(storage).days.includes(ancient), true);
});

test("Codex R16 #1: in-flight aborting retention tightening never prunes on re-enable or new-day rollover", async () => {
  const today = Logic.localDayKey(Date.now());
  const old = Logic.shiftLocalDayKey(today, -45);
  const laterToday = Logic.shiftLocalDayKey(today, 2);
  const oldKey = Storage.dayStorageKey(old);

  // 1a. Re-enable while setPrefs(30) is in flight and will abort
  {
    const disk = new Map([
      [Storage.KEY_PREFS, { retentionDays: 0 }],
      [Storage.KEY_INDEX, { version: 1, days: [old] }],
      [oldKey, r13Bucket(old)],
    ]);
    const fifo = createR7FifoStorage(
      disk,
      (k, v) => k === Storage.KEY_PREFS && v?.retentionDays === 30,
    );
    const sharedWindow = {};
    const ST1 = loadR13FreshStorage(sharedWindow);
    const ST2 = loadR13FreshStorage(sharedWindow);
    const api1 = r14Api(fifo);
    const api2 = r14Api(fifo);

    const p = ST1.setPrefsWithStatus(api1, { retentionDays: 30 });
    ST1.markDisposed(api1);
    ST2.reconcileOnStartup(api2, today, ST2.getPrefs(api2).retentionDays);
    await fifo.flush();
    assert.equal((await p).ok, false);
    assert.equal(disk.get(Storage.KEY_PREFS)?.retentionDays, 0);
    assert.equal(disk.has(oldKey), true);
    assert.equal(ST2.getPrefs(api2).retentionDays, 0);
  }

  // 1b. New-day commitSpan rollover while setPrefs(30) is in flight and will abort
  {
    const disk = new Map([
      [Storage.KEY_PREFS, { retentionDays: 0 }],
      [Storage.KEY_INDEX, { version: 1, days: [old] }],
      [oldKey, r13Bucket(old)],
    ]);
    const fifo = createR7FifoStorage(
      disk,
      (k, v) => k === Storage.KEY_PREFS && v?.retentionDays === 30,
    );
    const p = Storage.setPrefsWithStatus(fifo, { retentionDays: 30 });
    Storage.commitSpan(
      fifo,
      {
        key: "local/new",
        startedWallMs: new Date(`${laterToday}T12:00:00`).getTime(),
        durationMs: 2_000,
      },
      { retentionDays: 30 },
    );
    await fifo.flush();
    assert.equal((await p).ok, false);
    assert.equal(disk.has(oldKey), true);
    assert.equal(disk.get(Storage.dayStorageKey(laterToday))?.totalMs, 2_000);
  }
});

test("Codex R16 #2: open retention confirmation dialog prevents narrower new-day rollover pruning", async () => {
  const today = Logic.localDayKey(Date.now());
  const within90 = Logic.shiftLocalDayKey(today, -45);
  const beyond90 = Logic.shiftLocalDayKey(today, -120);
  const laterToday = Logic.shiftLocalDayKey(today, 2);
  const disk = new Map([
    [Storage.KEY_PREFS, { retentionDays: 30 }],
    [Storage.KEY_INDEX, { version: 1, days: [beyond90, within90] }],
    [Storage.dayStorageKey(within90), r13Bucket(within90)],
    [Storage.dayStorageKey(beyond90), r13Bucket(beyond90)],
  ]);
  const fifo = createR7FifoStorage(disk);
  const endConfirm = Storage.beginRetentionConfirm(fifo, 90);
  try {
    Storage.commitSpan(
      fifo,
      {
        key: "local/new",
        startedWallMs: new Date(`${laterToday}T12:00:00`).getTime(),
        durationMs: 2_000,
      },
      { retentionDays: 30 },
    );
    await fifo.flush();
  } finally {
    endConfirm();
  }
  assert.equal(disk.has(Storage.dayStorageKey(within90)), true, "45d bucket preserved while 90d confirm is open");
  assert.equal(disk.has(Storage.dayStorageKey(beyond90)), false, "120d bucket pruned under both 30d and 90d");
});

test("Codex R16 #3: failed prefs write rolls back to external prefs update rather than stale earlier baseline", async () => {
  const disk = new Map([[Storage.KEY_PREFS, { retentionDays: 0 }]]);
  const fifo = createR7FifoStorage(
    disk,
    (k, v) => k === Storage.KEY_PREFS && v?.retentionDays === 30,
  );
  const p90 = Storage.setPrefsWithStatus(fifo, { retentionDays: 90 });
  await fifo.flush();
  assert.equal((await p90).ok, true);

  const ext0 = fifo.set(Storage.KEY_PREFS, { retentionDays: 0 });
  await fifo.flush();
  await ext0;
  assert.equal(Storage.getPrefs(fifo).retentionDays, 0);

  const p30 = Storage.setPrefsWithStatus(fifo, { retentionDays: 30 });
  await fifo.flush();
  assert.equal((await p30).ok, false);
  assert.equal(Storage.getPrefs(fifo).retentionDays, 0, "must roll back to external 0, not stale 90");
});

test("Codex R16 #4: Clear repairs index if an external replacement bucket arrives while index deletion is in flight", async () => {
  const today = Logic.localDayKey(Date.now());
  const ancient = Logic.shiftLocalDayKey(today, -501);
  const key = Storage.dayStorageKey(ancient);
  const disk = new Map([
    [key, r13Bucket(ancient)],
    [Storage.KEY_INDEX, { version: 1, days: [ancient] }],
    [Storage.KEY_PREFS, { retentionDays: 0 }],
  ]);
  const fifo = createR7FifoStorage(disk);
  const clearing = Storage.clearAllData(fifo);
  await fifo.step(); // day delete
  await fifo.step(); // meta delete
  assert.equal(fifo.calls.at(-1)?.key, Storage.KEY_INDEX);
  const replacement = fifo.set(key, { ...r13Bucket(ancient), totalMs: 4_800 });
  await fifo.flush();
  assert.deepEqual(await clearing, { ok: true, failedKeys: [] });
  await replacement;
  assert.equal(disk.has(key), true);
  assert.deepEqual(disk.get(Storage.KEY_INDEX), { version: 1, days: [ancient] });
});

test("Codex R17 #1: Clear repairs index if an external replacement arrives while surviving-days index put is in flight", async () => {
  const today = Logic.localDayKey(Date.now());
  const d1 = Logic.shiftLocalDayKey(today, -502);
  const d2 = Logic.shiftLocalDayKey(today, -501);
  const k1 = Storage.dayStorageKey(d1);
  const k2 = Storage.dayStorageKey(d2);
  const disk = new Map([
    [k1, r13Bucket(d1)],
    [k2, r13Bucket(d2)],
    [Storage.KEY_INDEX, { version: 1, days: [d1, d2] }],
    [Storage.KEY_PREFS, { retentionDays: 0 }],
  ]);
  const fifo = createR7FifoStorage(disk, (k, v) => k === k1 && v === undefined);
  const clearing = Storage.clearAllData(fifo);
  await fifo.step(); // d1 delete (rejects)
  await fifo.step(); // d2 delete (succeeds)
  await fifo.step(); // meta delete (succeeds) -> Clear issues KEY_INDEX = [d1]
  assert.equal(fifo.calls.at(-1)?.key, Storage.KEY_INDEX);
  const replacement = fifo.set(k2, { ...r13Bucket(d2), totalMs: 4_800 });
  await fifo.flush();
  const res = await clearing;
  await replacement;
  assert.deepEqual(res, { ok: false, failedKeys: [k1] });
  assert.equal(disk.has(k1), true);
  assert.equal(disk.has(k2), true);
  assert.deepEqual(disk.get(Storage.KEY_INDEX), { version: 1, days: [d1, d2] });
});


// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

let runnerDone = false;
process.on("beforeExit", () => {
  if (!runnerDone) {
    console.error("Test runner exited before all tests completed!");
    process.exitCode = 1;
  }
});

(async () => {
  let passed = 0;
  for (const [name, fn] of queue) {
    await fn();
    passed += 1;
    console.log(`✓ ${name}`);
  }
  assert.equal(passed, queue.length);
  runnerDone = true;
  console.log(`\nAll tests passed (${passed})`);
})().catch((err) => {
  runnerDone = true;
  console.error(err);
  process.exitCode = 1;
});
