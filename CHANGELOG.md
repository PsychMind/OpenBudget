# Changelog

## 2.6.0

- Renamed to OpenBudget. The plugin's id (`oc-budget-rune`), its settings and its stored data are
  unchanged.
- One download installs it: `openbudget.zip` drops an `OpenBudget` folder into Rune's plugins
  directory. The `@rizal72/oc-budget` server half is no longer part of the install; it stays as a
  quiet fallback if it happens to be present.

## 2.5.1

- Pace estimate now also removes the dashboard forecast: its line, its legend entry and the
  "on pace" sentence. With it off the chart ends at the measured line.
- The model picker meter setting is gone. Rune draws its own Go percentage beside the OpenCode Go
  heading, so the plugin's meter could never be seen or hidden; it no longer ships one.

## 2.5.0

- No second plugin needed: the window half reads the app's own
  `/api/experimental/usage/limits` for the Go windows, and keeps the `budget.snapshot` RPC as a
  fallback for builds without that route or for the Zen credit.
- Manage opens the workspace's own console page when the app reports one.

## 2.4.0

- The dashboard opens from the composer and titlebar pills: an Overview page with the month's
  forecast, six session figures, a contribution grid and the three windows, and a Models page
  ranked by tokens.
- The monthly chart separates measured snapshots from the estimate before them and the forecast
  after them.
- Session stats are re-read on every open and stamped with the time they were taken; sessions
  count roots only, and the peak hour is named as session activity.
- The dashboard's grid has a Less/More scale.

## 2.3.0

- Rings replace the old mark in both pills; the ring shows the month's share and spins while a
  read is in flight.
- The titlebar pill carries the bare percentage.

## 2.2.0

- The compact card's chart keeps the absolute share, fits the span its history covers, and draws
  a warning rule; the pace line says when it is holding instead of repeating today's share.

## 2.1.0

- Settings page, the embedded-browser fallback, 12/24-hour times, the model picker meter,
  history and alerts.

## 2.0.0

- Warm start, retry backoff, countdowns and the dashboard dialog.

## 1.0.0

- First release: the header badge, the popover card and the three windows.
