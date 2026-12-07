// Extension entry point wired into T3 Code Extensions: function (host) { "use strict"; ... }.
// Pure event-driven lifecycle wiring with zero background timers and strict disposal cleanup.

const { React, h } = host;
const ST_Logic = ScreenTimeLogic;
const ST_Storage = ScreenTimeStorage;
const ST_UI = ScreenTimeUI;

// TODO(implement): wire startup reconciliation, controller { version, subscribe, notify, revokeExportUrl },
// tracker engine with DOM initial focus/visibility, window/document passive listeners,
// chat.overlay silent tracker (+ optional CornerPill) with owner tokens & separate model effect,
// host.settings dashboard, and clean disposer calling engine.dispose().
const listeners = new Set();
let version = 0;

const controller = {
  getVersion: () => version,
  subscribe: (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  notify: () => {
    version += 1;
    for (const fn of listeners) fn();
  },
  getPrefs: () => ST_Storage.getPrefs(host.storage),
  getState: () => ({ openSpan: null }),
  getLiveElapsedMs: () => 0,
  trackExportUrl: () => {},
  revokeExportUrl: () => {},
};

const CornerPill = ST_UI.createCornerPill(host, controller);
const SettingsView = ST_UI.createSettingsComponent(host, controller);

function ScreenTimeOverlay(props) {
  if (props?.embedded) return null;
  return h(CornerPill, { identity: null });
}

host.register("chat.overlay", ScreenTimeOverlay);
host.settings(SettingsView);

return () => {
  listeners.clear();
  controller.revokeExportUrl();
};
