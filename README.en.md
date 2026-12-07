# Agent Screen Time

A zero-timer, low-power, zero-friction per-thread screen time extension for [T3 Code Extensions](https://github.com/ZiHao256/t3code-extensions).

## Highlights

- **Zero timers**: No `setInterval` or periodic `setTimeout` loops — purely driven by focus, visibility, active thread, and page-lifecycle edges.
- **Zero friction & multi-axis analytics**: Renders nothing in the chat view by default (optional static corner pill available), requires no macOS Accessibility or Screen Recording permissions, and breaks down foreground usage by thread, project, model, and range (`Today / 7d / 30d / All`) in **Settings → Extensions → Agent Screen Time**.
- **Partitioned local storage & retention**: Compact per-day buckets in IndexedDB (`host.storage`) with configurable retention (`30 / 90 / 365 days` or `Forever`), zero writes when idle or unfocused, never touching T3 Code's `statev2.sqlite`.
- **Sleep/idle-cap protection & export**: Dual wall-clock + monotonic-clock drift detection strips system sleep automatically, configurable max idle cap (`15 / 30 / 60 / 120 min`) prevents unlocked-screen inflation, and built-in export supports full JSON backups and spreadsheet-safe UTF-8 CSV.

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
