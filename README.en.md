# Agent Screen Time

A zero-timer, low-power, zero-friction per-thread screen time extension for [T3 Code Extensions](https://github.com/ZiHao256/t3code-extensions).

## Highlights

- **Zero timers**: No `setInterval` or periodic `setTimeout` loops — purely driven by focus, visibility, active thread, and page-lifecycle edges.
- **Zero friction & unified multi-axis analytics**: Renders nothing in the chat view by default (optional corner pill uses zero-timer C-flip discrete CSS swaps for smooth second/minute ticking, automatic 1-min idle pause dot transition, and continuous multi-day per-thread totals across switches and midnight), requires no macOS Accessibility or Screen Recording permissions, and offers a unified Overview chart in **Settings → Extensions → Agent Screen Time** covering **Day (hourly) / Week (daily) / Month (weekly) / All** with both **mixed project stacks** and **one-click per-project solo** synchronized with thread, project, and model breakdowns.
- **Optional per-harness prompt cache freshness timer (off by default)**: Enable **Show per-harness cache timer** in Preferences to see remaining prompt cache window & dwell time when a thread is idle or awaiting approval/input (auto-classified by `(driver, providerInstanceId, model)` for Claude, OpenAI GPT-5.6+, Gemini, DeepSeek, Grok, and multi-model gateways, with per-harness overrides). Built with **C-flip delayed discrete 1ms CSS visibility swaps** (0 JS timers, 0 continuous animations, ≤16 pending flips) and exact-second hover tooltips.
- **Partitioned local storage & retention**: Compact per-day buckets in IndexedDB (`host.storage`) with configurable retention (`30 / 90 / 365 days` or `Forever`), zero writes when idle or unfocused, never touching T3 Code's `statev2.sqlite`.
- **Inactivity auto-pause, sleep protection & export**: Automatically pauses after **1 minute without user actions** (mouse movement `>= 2px`, clicks, manual wheel/touch/keyboard/scrollbar scrolling, or composer input/IME/paste; strictly excludes LLM streaming auto-scroll and synthetic events; toggleable in Preferences), strips system sleep via dual wall + monotonic clocks, keeps a fallback max idle cap (`15 / 30 / 60 / 120 min`), and exports full JSON backups and spreadsheet-safe UTF-8 CSV.

See [docs/DESIGN.md](docs/DESIGN.md) for the full architecture specification and state-machine invariants.

## Local Installation

1. Install [T3 Code Extensions](https://github.com/ZiHao256/t3code-extensions) (`apiVersion: 7` / host v0.8.0+).
2. Open **Settings → Extensions → Add local extension** and select this repository root.

## Testing

Requires Node.js >= 22 (zero npm dependencies):

```bash
npm test
```

## License

[MIT](LICENSE)
