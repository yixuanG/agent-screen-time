# Agent Screen Time

A zero-timer, low-power, zero-friction per-thread screen time extension for [T3 Code Extensions](https://github.com/ZiHao256/t3code-extensions).

## Highlights

- **Zero timers**: No `setInterval` or periodic `setTimeout` loops — purely driven by focus, visibility, active thread, and page-lifecycle edges.
- **Zero friction**: Renders nothing in the chat view by default (optional minimal corner pill available), requires no macOS Accessibility or Screen Recording permissions.
- **Partitioned local storage**: Compact per-day buckets in IndexedDB (`host.storage`), zero writes when idle or unfocused, never touches T3 Code's `statev2.sqlite`.
- **Sleep & idle-cap protection**: Dual wall-clock + monotonic-clock drift detection strips system sleep automatically, with an optional close-time idle cap to prevent overnight unlocked-screen inflation.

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
