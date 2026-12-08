# pi-deepseek-cost-cny

DeepSeek session cost in the pi footer, in CNY, priced from DeepSeek's official
price list. It **replaces** pi's built-in footer while a DeepSeek model is
active — same footer, but `¥0.0123` where pi would print `$0.001` — and restores
the built-in footer for every other model.

- **Only native DeepSeek**: the status appears only when the active model runs on
  the `deepseek` provider. Other providers and gateways stay untouched.
- **Official CNY prices**: cache-hit input, cache-miss input and output, in yuan
  per 1M tokens, read from the zh-CN pricing page.
- **Peak aware**: DeepSeek bills peak at 2×. Each persisted message is priced at
  the rate of its own timestamp, so a session that spans a peak boundary splits
  exactly. `⚡` in the footer means peak is active right now.
- **Self-updating**: the price table is fetched at most once every
  `deepseekCostCny.refreshHours` (default 24h), cached in
  `~/.pi/agent/deepseek-cost-rates.json`, and reused when a refresh fails — a
  docs redesign can never show a wrong number, it just keeps the last good table.
- **English UI, CNY display**.

## Install

Drop the directory into `~/.pi/agent/extensions/` (global) or
`.pi/extensions/` (project-local). Pi auto-discovers
`extensions/*/package.json` manifests with a `pi.extensions` field, so no
`pi install` entry is needed:

```
cp -r pi-deepseek-cost-cny ~/.pi/agent/extensions/
```

In this dotfiles repo the whole `extensions/` directory is symlinked into
`~/.pi/agent/extensions`, so the extension is live without extra steps. After
changing it, run `/reload` inside Pi (or restart Pi).

## Footer

While a native DeepSeek model is active the built-in footer is swapped for an
identical one that prices the session in yuan:

```
~/Develop (main) • Install plugin
↑40k ↓40k R2.8M CH99.8% ¥0.257 8.1%/1.0M (auto)        (deepseek) deepseek-flash • high
```

- Token counts, cache-hit rate, context percentage, model + thinking level, git
  branch and session name are rendered exactly as pi renders them.
- `¥…` replaces pi's `$…` figure; same adaptive precision as above (`¥0.257`,
  `¥0.0016`).
- `⚡` after the amount means peak pricing is active right now.
- Other extensions' `setStatus()` lines still appear on the third line.
- On any non-DeepSeek model the built-in footer is restored automatically, so
  the USD figure and all stock behaviour return.

Note: pi persists its own USD cost per message (`usage.cost`) and `/session`
still reports those numbers; this extension only changes what the footer shows.
That data is what pi's `/session` and session JSON expose, and rewriting it
would mean patching pi itself (lost on every upgrade).

## Command

| Command | Description |
| --- | --- |
| `/ds-rates` | Show the price table in use, its source and fetch time |
| `/ds-rates refresh` | Force a re-fetch now |

## Configuration

`~/.pi/agent/settings.json` (global) or `.pi/settings.json` (project, overrides):

```json
{
  "deepseekCostCny": {
    "refreshHours": 24,
    "holidays": ["2027-01-01"]
  }
}
```

| Key | Default | Description |
| --- | --- | --- |
| `refreshHours` | `24` | Hours between automatic price refreshes |
| `holidays` | `[]` | Extra off-peak dates (`YYYY-MM-DD`, UTC/Beijing calendar), e.g. Chinese public holidays |

## Pricing basis

Cost is computed from the token counts pi persists on each entry
(`input` = cache-miss, `cacheRead` = cache-hit, `cacheWrite` = billed as
cache-miss, `output`), times the official yuan price for that model and period:

```
cost = (miss × miss_price + hit × hit_price + out × out_price) / 1,000,000
```

Notes:

- Entries are priced per message timestamp; assistant messages name their model,
  tool results (including subagent spend reported by `pi-subagents`) and
  compactions inherit the last known model.
- Peak = Beijing time Mon–Fri, 09:00–12:00 and 14:00–18:00 (01:00–04:00 and
  06:00–10:00 UTC), excluding Chinese public holidays — all other hours,
  including weekends and holidays, are off-peak. Both the windows and the
  weekday rule are parsed from the official page; the holiday list is not
  published in machine-readable form, hence the `holidays` setting.
- Model ids are matched exactly, then via known legacy aliases
  (`deepseek-v4-flash`, `deepseek-chat`, `deepseek-reasoner` → `deepseek-flash`),
  then by a `flash`/`pro` heuristic so a future rename keeps working.
- Unknown models are skipped rather than guessed.
- Cache-write tokens are billed as cache-miss input, matching DeepSeek's billing
  (it does not charge a separate cache-write price).

## Development

```bash
node --test                  # unit tests (parser, peak logic, cost math, footer)
node scripts/check-rates.mjs # live fetch + parse + sample cost
```

Without `@earendil-works/pi-tui` resolvable (a bare checkout), the four footer
rendering tests are skipped; they run inside Pi or with Pi's `node_modules` on
the resolution path.

Layout: `src/deepseek.ts` is plain Node (no pi imports) and holds the parser,
cache, peak logic and cost math; `src/footer.ts` is the footer component;
`src/index.ts` is the thin pi wiring.

## License

MIT
