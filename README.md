# Exeygo Helper — fork

A userscript for exe.io / exey.io / exeygo.com short links: it follows the
site's own flow — **Continue → Human check → Get link → destination** —
without the global timer/window tampering upstream helpers used, which could
leave the human-check step spinning forever.

Fork of "Exeygo Helper 3.1.0". See the changelog comment at the top of the
script for the full v4.x notes.

## Install

With [Tampermonkey](https://www.tampermonkey.net/) or Violentmonkey:

raw install URL (once this repo is pushed):

```
https://raw.githubusercontent.com/FinnyNull/exeygo-helper-fork/main/exeygo-helper-fork.user.js
```

Or paste `exeygo-helper-fork.user.js` into a new userscript.

Matches: `exe.io`, `exey.io`, `exeygo.com` (and subdomains), top frame only,
running at `document-start`.

## How it works

1. **Continue gate** — waits until the ladder actually releases the button
   (no longer held by `data-held-by`/`data-busy-by`, label flipped), then
   clicks it once.
2. **Human check** — follows the page's own captcha state
   (`loading → unsolved → interactive → solved`). A human solves it; the
   script then waits for the site to release the submit button and submits
   exactly once (5s retry spacing, so the single-use token isn't re-POSTed
   while the site's adblock re-check is still in flight).
3. **Destination** — multi-source resolver (query, DOM, forms, meta refresh,
   globals, bounded inline-script scan, UTF-8-safe base64). Mid-flow it only
   trusts an allowlist of file hosts. On the final page (all gates passed)
   it also follows a verified CTA / known file-host anchor — real
   destinations are arbitrary hosts — and merely *offers* any other external
   anchor via the HUD chip / `Alt+G` instead of navigating blindly.
4. **Ad-block wall** — if the site's wall appears, the script stops cleanly,
   restores all hooks, and says so in the HUD/title instead of fighting it.

Optional patches (fast timers, ad-script blocking, bait appeasing) exist but
are **off by default** — each of them can trip the site's gates.

## Controls & diagnostics

- HUD chip (top centre): stage messages; `open` button appears when a
  destination is offered for a manual click.
- `Alt+G`: navigate to the offered destination (also resets the navigation
  latch if a `location.replace()` was silently blocked).
- Console, on any share page:
  - `__EXG.diag()` — stage, ladder state, captcha state, gates, candidates
  - `__EXG.selftest()` — embedded fixture tests (pure + DOM)
  - `__EXG.final()` / `__EXG.offer()` — final-page destination / manual offer
  - `__EXG.go(url)` — manual-trusted navigation
  - `__EXG.config` — tweak flags; add `?exg=debug` to the URL (or
    `localStorage.exgDebug = '1'`) for `[exg]` logs

## Notes

- The human check is solved by a human. This script never fakes visibility,
  timers, or captcha state — the site's own ladder ticks only while the tab
  is visible, by design.
- Verified live against `exeygo.com/ENGa1uRZ` (2026-12): step 1 auto-click,
  step 2 waits for the tick, no premature submits.

## License

MIT — see `LICENSE`.
