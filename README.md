# OpenBudget · a Rune plugin for OpenCode Go

A window plugin for **OpenCode (Rune)** that keeps your Go subscription in sight: a usage ring in
the session header, a compact card on click, and a full dashboard that turns your wallet and your
own sessions into one honest picture.

[![test](https://github.com/PsychMind/OpenBudget/actions/workflows/test.yml/badge.svg)](https://github.com/PsychMind/OpenBudget/actions/workflows/test.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-8be28b.svg)](LICENSE)
[![version](https://img.shields.io/badge/version-2.6.0-a78bfa.svg)](CHANGELOG.md)
[![downloads](https://img.shields.io/github/downloads/PsychMind/OpenBudget/total?color=8be28b)](https://github.com/PsychMind/OpenBudget/releases)

![The dashboard's Overview page](docs/img/dashboard.png)

## What it adds

- **A usage ring in the header.** It fills to this month's share and turns yellow or red at your
  thresholds, with a `GO 32%` button beside it. A press opens a compact card.
- **A composer pill and a titlebar pill.** The same ring and percentage above the composer, and at
  the titlebar's end when the window draws one. Both open the dashboard.
- **The compact card.** The 5-hour, weekly and monthly windows with meters, reset countdowns,
  reset times, a day-long sparkline and a pace line ("At this rate, 68% by reset" or
  "Holding at 32% for 3h").
- **The dashboard.** Two pages:
  - *Overview* — the month's usage with its forecast, six session figures (root sessions, prompts,
    total tokens, active days, peak session hour, favorite model), a contribution grid and the
    three windows.
  - *Models* — the period's models ranked by tokens, each with its share, tokens and requests,
    then the period's totals.
- **Alerts.** One toast per window per reset when you cross your critical threshold or the limit.
- **Settings.** Marker shape, 12/24-hour times, the pills, history, pace, the warning and
  critical thresholds, and the refresh interval.

## Requirements

- **OpenCode (Rune)** with plugin contract **1.15** or newer, signed in to OpenCode Go. The app
  reports the Go windows itself; there is no second plugin to install.
- The dashboard's session figures come from the app's local
  `/api/experimental/session/stats` endpoint. On a build without it the card and the monthly
  forecast still work, and the figures say why they are empty.

## Install

**Download the zip** — [`openbudget.zip`](https://github.com/PsychMind/OpenBudget/releases/latest/download/openbudget.zip)
from the latest release — and unzip it into Rune's plugins folder:

| System | Plugins folder |
| --- | --- |
| macOS | `~/Library/Application Support/rune-opencode/plugins/` |
| Linux | `~/.config/rune-opencode/plugins/` |
| Windows | `%APPDATA%\rune-opencode\plugins\` |

The archive contains an `OpenBudget` folder with `plugin.toml` at its root. Or clone it
instead:

```sh
# macOS
git clone https://github.com/PsychMind/OpenBudget.git \
  "$HOME/Library/Application Support/rune-opencode/plugins/OpenBudget"

# Linux
git clone https://github.com/PsychMind/OpenBudget.git \
  ~/.config/rune-opencode/plugins/OpenBudget

# Windows (PowerShell)
git clone https://github.com/PsychMind/OpenBudget.git "$env:APPDATA\rune-opencode\plugins\OpenBudget"
```

**Or run one command.**

```sh
# macOS
mkdir -p "$HOME/Library/Application Support/rune-opencode/plugins" &&
  curl -L https://github.com/PsychMind/OpenBudget/releases/latest/download/openbudget.zip -o /tmp/openbudget.zip &&
  unzip -o /tmp/openbudget.zip -d "$HOME/Library/Application Support/rune-opencode/plugins"
```

```sh
# Linux
mkdir -p ~/.config/rune-opencode/plugins &&
  curl -L https://github.com/PsychMind/OpenBudget/releases/latest/download/openbudget.zip -o /tmp/openbudget.zip &&
  unzip -o /tmp/openbudget.zip -d ~/.config/rune-opencode/plugins
```

```powershell
# Windows (PowerShell)
$dir = "$env:APPDATA\rune-opencode\plugins"; New-Item -ItemType Directory -Force $dir | Out-Null
Invoke-WebRequest "https://github.com/PsychMind/OpenBudget/releases/latest/download/openbudget.zip" -OutFile "$env:TEMP\openbudget.zip"
Expand-Archive -Force "$env:TEMP\openbudget.zip" $dir
```

With the GitHub CLI: `gh repo clone PsychMind/OpenBudget "<plugins folder>/OpenBudget"`.

**Restart Rune and enable it.** Rune asks **"Enable plugin 'OpenBudget'?"** the first time it
sees the plugin (or after its files change) — choose **Enable**. If the `GO` badge does not
appear, open Settings › Plugins and check that **OpenBudget** is enabled.

### Ask an AI to install it

Paste this into OpenCode, Claude Code, Cursor, or any agent with shell access:

```text
Install the OpenBudget plugin for OpenCode (Rune) on this computer.

1. Download https://github.com/PsychMind/OpenBudget/releases/latest/download/openbudget.zip
2. Unzip it into Rune's plugins directory, creating the folder if it does not exist:
   macOS:   ~/Library/Application Support/rune-opencode/plugins/
   Linux:   ~/.config/rune-opencode/plugins/
   Windows: %APPDATA%\rune-opencode\plugins\
   The result must be .../plugins/OpenBudget/plugin.toml.
3. If the download fails, clone https://github.com/PsychMind/OpenBudget.git into that folder instead.
4. Restart OpenCode (Rune). When it asks "Enable plugin 'OpenBudget'?", choose Enable.

Do not modify any other plugin or configuration file.
```

That is the whole install: the plugin reads the app's own limits and needs nothing else.

### Other ways to install

- **Zip** — `openbudget.zip` from the latest release, unzipped into the plugins folder.
- **One command** — the curl + unzip lines above for macOS, Linux or Windows.
- **Git** — `git clone https://github.com/PsychMind/OpenBudget.git <plugins folder>/OpenBudget`.
- **GitHub CLI** — `gh repo clone PsychMind/OpenBudget <plugins folder>/OpenBudget`.
- **Ask an AI** — paste the prompt above and let the agent do it.

### Updating

```sh
cd "$HOME/Library/Application Support/rune-opencode/plugins/OpenBudget" && git pull
```

Restart Rune; if the envelope changed it asks you to enable the plugin again. A downloaded
copy is updated the same way: replace the folder with the new release's.

## The dashboard

![The Models page](docs/img/models.png)

The Overview opens with the month's card: "Monthly 32% used", the status chip, the renewal date
and where this pace lands ("On pace to hit the limit Dec 29"), then the chart.

The chart has four things in it, and the legend names all four:

| Legend | What it is |
| --- | --- |
| **Measured** | Solid green, from the snapshots this plugin saved while it ran. |
| **Estimate** | Gray dashed, before the first saved snapshot: the month's average from 0% at the period's start to the first reading. |
| **Forecast** | Amber dashed, from the current reading to the reset at this month's average pace. |
| **Monthly limit** | The 100% rule. |

The wallet reports only the current percentage, never a history, so nothing before the first
saved snapshot can be measured. While the history is shorter than one chart column, the current
reading is drawn as a dot.

## Where the numbers come from

- **Wallet** — the app's `/api/experimental/usage/limits` endpoint, polled every 5 minutes, every
  minute near the limit, on window focus and on demand.
- **Local sessions** — `/api/experimental/session/stats` for the selected range (All / 30d / 7d)
  and `/api/session` for session times. Re-read on every open and stamped "Session stats as of
  9:41 PM"; a range change reuses a read under five minutes old. Sessions counts roots only
  (subagents are excluded), and the peak hour is the hour your root sessions were last active.
- **Recorded history** — up to 1,000 snapshots over seven days, kept in the plugin's store, for
  the card's sparklines and the chart's measured line.

Nothing leaves the machine. The plugin makes no outbound request of its own; the only external
link is **Manage plan**, which opens your workspace's console page (or
`https://opencode.ai/console`) in your browser.

## Settings

Settings › Plugins › OpenBudget (or the gear on the card):

| Setting | Values |
| --- | --- |
| Header marker | Ring (this month's share) or dot (only its tone) |
| Time format | 24-hour or 12-hour |
| Composer pill | On, off |
| Titlebar pill | On, off — shown only where the app draws a titlebar |
| Usage history | On, off — the sparklines, the measured chart and the pace line |
| Pace estimate | On, off — the dashboard forecast and the pace line |
| Warning at | 50 / 60 / 75 / 85% |
| Critical at | 85 / 90 / 95 / 100% |
| Refresh interval | 1 to 30 minutes |

## Commands

- `/budget` or `mod+alt+g` opens the compact card as a dialog.
- Clicking the header `GO` button opens the popover; the gear opens this plugin's settings page.

## Development

```sh
node --check init.js
node test.cjs
```

`test.cjs` loads `init.js` in a VM with a fake host and checks the cache, the retry backoff, the
RPC fallback, the popover and dialog paths, the embedded-browser fallback, alerts, history, the
chart scale, the pace wording, the dashboard's figures, ranges, heatmap and models, settings, the
clock format and the commands — 99 checks, no dependencies. CI runs the same two commands.

Files: `init.js` (the window half), `plugin.toml` (manifest), `icons/` (the ring, spinner and
small glyphs), `test.cjs` (the harness), `docs/` (this project's GitHub Pages site).

## Troubleshooting

**No `GO` badge.** The app is not signed in to OpenCode Go, or the plugin is disabled in
Settings › Plugins, or Rune has not restarted since you enabled it.

**`GO ?` or `GO !`.** `?` means the limits request failed, `!` means the wallet read failed.
With a cached snapshot the numbers stay and the card shows the reason. Both retry with backoff.

**The titlebar pill never appears.** Rune draws titlebar items only in windows that have a
titlebar; this layout has none. The composer pill and the header button always work.

**The dashboard says the session statistics are unavailable.** Your Rune build does not expose
`/api/experimental/session/stats`; the wallet card, the forecast and the windows still work.

## License

MIT. If `@rizal72/oc-budget` happens to be installed, its snapshot is used as a quiet fallback;
it is not required. This plugin is unofficial and not affiliated with OpenCode.
