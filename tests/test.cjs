"use strict";
// Zero-dependency Node >= 22 test runner for Agent Screen Time (agent-screen-time).
// Usage: npm test

const assert = require("node:assert/strict");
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

test("manifest complies with t3code-extensions rules", () => {
  const m = JSON.parse(read("plugin.json"));
  assert.match(m.id, /^[a-z0-9][a-z0-9.-]{1,63}$/);
  assert.ok(Number.isInteger(m.apiVersion) && m.apiVersion >= 1 && m.apiVersion <= 9);
  assert.ok(typeof m.name === "string" && m.name.trim().length > 0 && m.name.length <= 60);
  assert.match(m.version, /^\d+\.\d+\.\d+/);
  assert.ok(Array.isArray(m.permissions) && m.permissions.includes("ui") && m.permissions.includes("agent"));
  const webFiles = Array.isArray(m.entries?.web) ? m.entries.web : [m.entries?.web];
  assert.ok(webFiles.length >= 1);
  for (const rel of [...webFiles, ...(m.entries?.styles ?? [])]) {
    assert.match(rel, /^(?!\/)(?!.*\.\.)[\w./-]+$/);
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `Missing declared file: ${rel}`);
  }
});

test("concatenated entries.web compiles cleanly inside function(host)", () => {
  const m = JSON.parse(read("plugin.json"));
  const webFiles = Array.isArray(m.entries.web) ? m.entries.web : [m.entries.web];
  const bundle = webFiles.map(read).join("\n;\n");
  const fn = new Function("host", `"use strict";\n${bundle}\n`);
  assert.equal(typeof fn, "function");
});

test("zero timers in production scripts", () => {
  const m = JSON.parse(read("plugin.json"));
  const webFiles = Array.isArray(m.entries.web) ? m.entries.web : [m.entries.web];
  const banned = /\b(?:setInterval|setTimeout|setImmediate|requestAnimationFrame|requestIdleCallback)\s*\(/;
  for (const rel of webFiles) {
    const src = read(rel);
    assert.equal(banned.test(src), false, `Found prohibited timer in ${rel}`);
  }
});

test("module exports smoke check", () => {
  assert.equal(typeof Logic.createTrackerEngine, "function");
  assert.equal(typeof Storage.commitSpan, "function");
  assert.equal(typeof UI.createSettingsComponent, "function");
});

(async () => {
  let passed = 0;
  for (const [name, fn] of queue) {
    await fn();
    passed += 1;
    console.log(`✓ ${name}`);
  }
  console.log(`\nAll tests passed (${passed})`);
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
