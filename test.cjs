// The plugin's own harness: loads init.js in a VM with a fake host, then checks the paths that
// matter (cache, retries, popover, fallback, alerts, settings). Run: node test.cjs
const fs = require("fs");
const vm = require("vm");
const path = require("path");

const source = fs.readFileSync(path.join(__dirname, "init.js"), "utf8");

const good = { ok: true, status: 200, json: { output: { at: Date.now(), go: {
  rolling: { status: "ok", percent: 1, resetsAt: new Date(Date.now() + 3600e3).toISOString() },
  weekly: { status: "ok", percent: 60, resetsAt: new Date(Date.now() + 12 * 3600e3).toISOString() },
  monthly: { status: "ok", percent: 30, resetsAt: new Date(Date.now() + 22 * 86400e3).toISOString() },
}, zen: { balance: 0, available: 0 } } } };
const high = { ok: true, status: 200, json: { output: { at: Date.now(), go: {
  rolling: { status: "ok", percent: 2, resetsAt: new Date(Date.now() + 3600e3).toISOString() },
  weekly: { status: "ok", percent: 91, resetsAt: new Date(Date.now() + 12 * 3600e3).toISOString() },
  monthly: { status: "ok", percent: 31, resetsAt: new Date(Date.now() + 22 * 86400e3).toISOString() },
} } } };
const limitsFixture = {
  data: {
    workspace: { usageURL: "https://opencode.ai/console/org_test/activity/overview" },
    go: {
      rolling: { percent: 2, limited: false, resetsAt: Date.now() + 3600e3 },
      weekly: { percent: 63, limited: false, resetsAt: Date.now() + 12 * 3600e3 },
      monthly: { percent: 31, limited: false, resetsAt: Date.now() + 22 * 86400e3 },
    },
    budgets: [],
  },
};
const statsFixture = {
  data: {
    range: { from: 0, to: Date.now() },
    sessions: 43,
    subagents: 3,
    prompts: 4107,
    steps: 10113,
    tokens: { input: 1000, output: 2000, reasoning: 500, cache: { read: 6000000000, write: 0 } },
    cost: 1.5,
    tools: { mode: "none" },
    activeDays: 4,
    streak: 2,
    activity: [
      { date: "2026-12-10", steps: 120 },
      { date: "2026-12-11", steps: 800 },
      { date: "2026-12-12", steps: 2400 },
      { date: "2026-12-13", steps: 500 },
    ],
    models: [
      { model: { id: "deepseek-v4.1-flash", providerID: "opencode-go" }, steps: 9000, tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 5400000000, write: 0 } }, cost: 0 },
      { model: { id: "subq-savant-1.4-free", providerID: "opencode-go" }, steps: 500, tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 300000000, write: 0 } }, cost: 0 },
      { model: { id: "mimo-v2.6-pro", providerID: "opencode-go" }, steps: 300, tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 240000000, write: 0 } }, cost: 0 },
    ],
  },
};
const sessionsFixture = {
  data: [
    { id: "ses_1", time: { created: Date.now() - 3600e3, updated: Date.now() - 1800e3 } },
    { id: "ses_2", time: { created: Date.now() - 26 * 3600e3, updated: Date.now() - 25 * 3600e3 } },
  ],
};
const walletError = { ok: true, status: 200, json: { output: { at: Date.now(), go: { error: "ECONNREFUSED: Unable to connect" } } } };
const absent = { ok: true, status: 200, json: { output: { at: Date.now() } } };

let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? "ok   " : "FAIL ") + name + (detail ? " — " + detail : ""));
  if (!ok) failures += 1;
}
const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

function makeStore(initial = {}) {
  const data = { ...initial };
  const versions = {};
  return {
    data,
    Value(name, fallback) {
      if (!(name in data)) data[name] = fallback;
      versions[name] = 0;
      let value = data[name];
      return {
        Get: () => value,
        Set: (next) => { value = next; data[name] = next; versions[name] += 1; },
        Version: () => versions[name],
        Changed: { Connect: () => ({}) },
      };
    },
  };
}

function nodes(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (typeof node.kind !== "string") return out;
  out.push(node);
  for (const arg of node.args || []) {
    if (Array.isArray(arg)) for (const child of arg) nodes(child, out);
    else nodes(arg, out);
  }
  return out;
}
const byKind = (node, kind) => nodes(node).filter((n) => n.kind === kind);
const buttonText = (node, text) => byKind(node, "button").find((b) => b.args[0] && b.args[0].text === text);
const propsOf = (node) => node.args[0] || {};

function boot(responder, options = {}) {
  const calls = {
    rpc: [], request: [], delays: [], goUsage: [], slots: [], dialogs: [], dialogSpecs: [],
    popovers: [], toggles: [], commands: [], settingsPages: [], pills: [], titlebars: [],
    toasts: [], externals: [], settingsOpens: [], browser: [], refreshes: 0, open: false,
  };
  const store = options.store || makeStore();
  const signals = [];
  const ui = new Proxy({}, { get: (_, name) => name === "hex" ? (c) => c : (...a) => ({ kind: String(name), args: a }) });
  const task = {
    spawn: (fn) => { const p = fn(); if (p && p.catch) p.catch((e) => console.error("task error", e)); return { p }; },
    delay: (seconds, cb) => { const h = { seconds, cb, cancelled: false }; calls.delays.push(h); return h; },
    cancel: (h) => { if (h) h.cancelled = true; },
    wait: async () => 0,
    defer: (f) => f(),
  };
  const ctx = {
    GetService: (name) => {
      if (name === "Server") return {
        RpcAsync: async (id, method, input, opts) => { calls.rpc.push([id, method, input, opts]); return responder("rpc", calls.rpc.length, input); },
        RequestAsync: async (method, pathname, body, opts) => {
          calls.request.push([method, pathname, body, opts]);
          if (String(pathname).startsWith("/api/experimental/usage/limits")) {
            if (!options.limits) return { ok: false, status: 404, text: "" };
            if (options.limits === "noplan") {
              return {
                ok: true,
                status: 200,
                json: {
                  data: {
                    workspace: { usageURL: "https://opencode.ai/console/org_test/activity/overview" },
                    go: null,
                    budgets: [],
                  },
                },
              };
            }
            if (options.limits === "limited") {
              const clone = JSON.parse(JSON.stringify(limitsFixture));
              clone.data.go.monthly = { percent: 20, limited: true, resetsAt: Date.now() + 22 * 86400e3 };
              return { ok: true, status: 200, json: clone };
            }
            return { ok: true, status: 200, json: limitsFixture };
          }
          if (String(pathname).startsWith("/api/experimental/session/stats")) {
            if (options.statsFails) return { ok: false, status: 500, text: "" };
            return { ok: true, status: 200, json: statsFixture };
          }
          if (String(pathname).startsWith("/api/session")) {
            return { ok: true, status: 200, json: sessionsFixture };
          }
          return responder("request", calls.request.length, body);
        },
        Connected: { Connect: () => ({}) },
      };
      if (name === "Models") return { SetGoUsage: (g) => calls.goUsage.push(g) };
      if (name === "Dialog") return {
        Open: (id) => calls.dialogs.push(id),
        Close: () => {},
        IsOpen: () => false,
      };
      if (name === "Layout") return { OpenSettings: (id) => calls.settingsOpens.push(id) };
      if (name === "Browser" && options.browserOpens !== undefined) return {
        OpenAsync: async (spec) => {
          calls.browser.push(spec);
          return options.browserOpens ? { id: "console-tab" } : null;
        },
      };
      if (name === "Composer" && options.composerActive === false) return { Active: () => false };
      if (name === "Browser" && options.browserHangs) return {
        OpenAsync: (spec) => {
          calls.browser.push(spec);
          return new Promise(() => {});
        },
      };
      if (name === "Popover") return {
        Toggle: (spec) => { calls.toggles.push(spec); calls.open = options.popoverOpens !== false; },
        Open: (spec) => { calls.toggles.push(spec); calls.open = options.popoverOpens !== false; },
        IsOpen: () => calls.open,
        Close: () => { calls.open = false; },
      };
      if (name === "Store") return store;
      if (name === "Toast") return { Show: (spec) => calls.toasts.push(spec) };
      if (name === "System") return { OpenExternal: (url) => calls.externals.push(url) };
      throw new Error("unexpected service " + name);
    },
    CreateSignal: () => {
      let version = 0;
      const signal = { Fire: () => { version += 1; }, Version: () => version, Connect: () => ({}) };
      signals.push(signal);
      return signal;
    },
    Disposing: { Connect: () => ({}) },
    AddSlot: (s) => calls.slots.push(s),
    AddDialog: (s) => calls.dialogSpecs.push(s),
    AddCommand: (s) => calls.commands.push(s),
  };
  if (options.addPopover !== false) ctx.AddPopover = (s) => calls.popovers.push(s);
  if (options.addPill !== false) ctx.AddComposerPill = (s) => { calls.pills.push(s); return { Refresh: () => { calls.refreshes += 1; } }; };
  if (options.addTitlebar !== false) ctx.AddTitlebarItem = (s) => { calls.titlebars.push(s); return { Refresh: () => { calls.refreshes += 1; } }; };
  if (options.addSettings !== false) ctx.AddSettingsPage = (s) => calls.settingsPages.push(s);
  const sandbox = {
    module: { exports: {} }, exports: {},
    require: (id) => {
      if (id === "@opencode/plugin") return { defineWindow: (setup) => ({ setup }) };
      if (id === "@opencode/ui") return ui;
      throw new Error("unexpected require " + id);
    },
    task, console, Date, Math, Number, String, Array, Object, Error, JSON, Intl,
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  sandbox.module.exports.setup(ctx);
  const view = { Memo: (k, v, b) => b(), Handler: (f) => f, dark: true };
  const render = () => calls.slots[0].render(view, { sessionId: "ses", directory: "/tmp", compact: false, active: true });
  return { calls, view, render, store };
}

const retryOf = (calls) =>
  calls.delays.find((d) => !d.cancelled && d.seconds !== 30 && d.seconds !== 0.7);
// The pill holds its spinner for 0.7 s; letting that timer run settles it back to the ring.
const settleSpin = (calls) => {
  const spin = calls.delays.find((d) => d.seconds === 0.7 && !d.cancelled);
  if (spin) spin.cb();
};

(async () => {
  // A. a wallet error is retried with backoff, and the forced retry brings the numbers
  let n = 0;
  const a = boot((kind) => { if (kind === "rpc") { n += 1; return n === 1 ? walletError : good; } return { ok: false, status: 500, error: "no fallback" }; });
  await tick();
  const retry = retryOf(a.calls);
  check("A1 wallet error becomes GO !", a.render() && a.render().args[1][1].args[0].text === "GO !");
  check("A1 first retry backs off about 10s", !!retry && retry.seconds >= 8 && retry.seconds <= 13, retry && retry.seconds + "s");
  if (retry) retry.cb();
  await tick();
  check("A2 forced retry shows GO 30%", a.render() && a.render().args[1][1].args[0].text === "GO 30%");
  check("A2 retry asks for force", a.calls.rpc[1] && a.calls.rpc[1][2].force === true);
  check("A2 snapshot cached", !!a.store.data.snapshot && !!a.store.data.snapshot.go);
  check("A2 history recorded", Array.isArray(a.store.data.history) && a.store.data.history.length === 1);

  // B. RpcAsync missing: the plain endpoint answers
  const b = boot((kind) => {
    if (kind === "rpc") throw new Error("RpcAsync unavailable");
    return good;
  });
  await tick();
  check(
    "B falls back to RequestAsync",
    b.calls.request.some(([method, pathname]) => pathname === "/api/rpc/budget/snapshot"),
  );
  check("B still shows GO 30%", b.render() && b.render().args[1][1].args[0].text === "GO 30%");

  // C. no Go plan: no widget, normal cadence
  const c = boot(() => absent);
  await tick();
  check("C no plan hides the header", c.render() === null);

  // D. hard RPC failure: GO ? and a retry timer
  const d = boot(() => ({ ok: false, status: 503, error: "HTTP 503" }));
  await tick();
  check("D hard failure shows GO ?", d.render() && d.render().args[1][1].args[0].text === "GO ?");
  check("D failure schedules a retry", !!retryOf(d.calls));
  if (d.calls.popovers[0]) {
    const card = d.calls.popovers[0].render(d.view, {});
    check("D error card draws", byKind(card, "text").some((t) => String(t.args[0]).includes("HTTP 503")));
  }

  // E. press: anchored popover, card sections, Manage button
  const e = boot(() => good);
  await tick();
  e.render().args[1][1].args[0].onPress();
  await tick();
  check("E press toggles the usage popover", e.calls.toggles[0] && e.calls.toggles[0].anchorKey === "go-budget-badge");
  const card = e.calls.popovers[0].render(e.view, {});
  check("E card has three window blocks", byKind(card, "col").filter((col) => col.args[0] && String(col.args[0].key || "").startsWith("window-")).length === 3);
  const settingsButton = byKind(card, "iconButton").find(
    (button) => propsOf(button).key === "go-budget-settings",
  );
  check("E card has a settings button", !!settingsButton);
  if (settingsButton) settingsButton.args[0].onPress();
  check("E settings button opens the OpenBudget page", e.calls.settingsOpens[0] === "go-budget");
  check("E settings button closes the popover", e.calls.open === false);
  const manage = buttonText(card, "Manage");
  check("E card has Manage", !!manage);
  if (manage) await manage.args[0].onPress();
  check("E Manage opens the console", e.calls.externals[0] === "https://opencode.ai/console");

  // E2. the app's own browser is preferred, with the system browser kept as the fallback
  const e2 = boot(() => good, { browserOpens: true });
  await tick();
  const e2card = e2.calls.popovers[0].render(e2.view, {});
  const e2manage = buttonText(e2card, "Manage");
  if (e2manage) await e2manage.args[0].onPress();
  await tick();
  check(
    "E2 Manage uses the app browser",
    e2.calls.browser[0] && e2.calls.browser[0].url === "https://opencode.ai/console",
  );
  check("E2 no system browser when the app browser opens", e2.calls.externals.length === 0);

  // E3. a side region that never shows its tab falls back instead of hanging forever
  const e3 = boot(() => good, { browserHangs: true });
  await tick();
  const e3card = e3.calls.popovers[0].render(e3.view, {});
  const e3manage = buttonText(e3card, "Manage");
  const e3press = e3manage && e3manage.args[0].onPress();
  await tick();
  const browserTimeout = e3.calls.delays.find((delay) => delay.seconds === 3 && !delay.cancelled);
  check("E3 a hung app browser has a timeout", !!browserTimeout);
  if (browserTimeout) browserTimeout.cb();
  if (e3press) await e3press;
  check("E3 a hung app browser falls back", e3.calls.externals[0] === "https://opencode.ai/console");

  // E4. on a screen without a composer, do not wait for a side region that is not there
  const e4 = boot(() => good, { browserOpens: true, composerActive: false });
  await tick();
  const e4card = e4.calls.popovers[0].render(e4.view, {});
  const e4manage = buttonText(e4card, "Manage");
  if (e4manage) await e4manage.args[0].onPress();
  check("E4 settings goes straight to the system browser", e4.calls.browser.length === 0);
  check("E4 settings still opens the console", e4.calls.externals[0] === "https://opencode.ai/console");
  check("E composer pill shows GO", e.calls.pills[0].show({ sessionId: "ses", directory: "/tmp" }).label === "GO 30%");
  settleSpin(e.calls);
  check("E composer pill carries the usage ring", e.calls.pills[0].show({ sessionId: "ses", directory: "/tmp" }).icon === "ring-30");
  e.calls.pills[0].run({ sessionId: "ses", directory: "/tmp" });
  check("E composer pill opens the dashboard", e.calls.dialogs.includes("dashboard"));

  // F. no popover contribution: the dialog is the fallback
  const f = boot(() => good, { addPopover: false });
  await tick();
  f.render().args[1][1].args[0].onPress();
  await tick();
  check("F no popover falls back to dialog", f.calls.dialogs[0] === "report");

  // G. host ignores the toggle: the delayed check opens the dialog
  const g = boot(() => good, { popoverOpens: false });
  await tick();
  g.render().args[1][1].args[0].onPress();
  await tick();
  const fallback = g.calls.delays.find((x) => x.seconds === 0.25);
  check("G ignored toggle schedules a fallback", !!fallback);
  if (fallback) fallback.cb();
  check("G fallback opens the dialog", g.calls.dialogs[0] === "report");

  // H. warm start: a saved snapshot shows before the first read finishes
  const h = boot(() => new Promise(() => {}), { store: makeStore({ snapshot: { at: Date.now() - 20 * 60e3, go: good.json.output.go, zen: null } }) });
  await tick();
  check(
    "H a read in flight turns the pill's ring into a spinner",
    h.calls.pills[0].show({ sessionId: "ses", directory: "/tmp" }).icon === "spinner",
  );
  const warm = h.render();
  check("H warm start shows the cached GO 30%", warm && warm.args[1][1].args[0].text === "GO 30%");

  // I. a critical window toasts once per reset
  const i = boot(() => high);
  await tick();
  check("I critical window toasts once", i.calls.toasts.length === 1, JSON.stringify(i.calls.toasts[0]));
  const fast = i.calls.delays.find((x) => x.seconds === 60);
  check("I near the limit polls every minute", !!fast);
  if (fast) fast.cb();
  await tick();
  check("I same reset does not toast again", i.calls.toasts.length === 1);
  check("I alert persisted", Array.isArray(i.store.data.alerts) && i.store.data.alerts.length === 1);

  // J. settings page changes the marker, the pill switches and the model meter
  const j = boot(() => good);
  await tick();
  const page = j.calls.settingsPages[0].render(j.view, {});
  const selects = byKind(page, "select");
  const switches = byKind(page, "switch");
  check("J settings page draws selects and switches", selects.length === 5 && switches.length === 4, selects.length + " selects, " + switches.length + " switches");
  check("J pace estimate is on by default", switches[3] && switches[3].args[0].checked === true);
  check(
    "J every select carries an anchor key",
    selects.every((select) => typeof select.args[0].key === "string" && select.args[0].key.startsWith("go-budget.")),
  );
  check(
    "J settings page leaves the retry footnote out",
    !byKind(page, "text").some((text) => String(text.args[0]).includes("failed wallet")),
  );
  if (selects[0]) selects[0].args[0].onChange({ value: "dot" });
  check("J marker setting saved", j.store.data.settings.marker === "dot");
  if (selects[1]) selects[1].args[0].onChange({ value: "12" });
  check("J 12-hour format saved", j.store.data.settings.timeFormat === "12");
  const jcard = j.calls.popovers[0].render(j.view, {});
  check(
    "J 12-hour clock appears",
    byKind(jcard, "text").some((text) => /\b(AM|PM)\b/.test(String(text.args[0]))),
  );
  check("J dot marker drawn", byKind(j.render(), "box").some((box) => propsOf(box).w === 7 && propsOf(box).fill === "status-success"));
  if (switches[0]) switches[0].args[0].onChange({ checked: false });
  check("J composer pill hides", j.calls.pills[0].show({ sessionId: "ses", directory: "/tmp" }) === null);
  if (switches[1]) switches[1].args[0].onChange({ checked: true });
  check("J titlebar pill shows", !!j.calls.titlebars[0].show());
  check("J titlebar pill names the percentage", j.calls.titlebars[0].show().label === "30%");
  settleSpin(j.calls);
  check("J titlebar pill carries the ring", j.calls.titlebars[0].show().icon === "ring-30");
  j.calls.titlebars[0].run();
  check("J titlebar pill opens the dashboard", j.calls.dialogs.includes("dashboard"));

  // K. command keybind and slash name
  const k = boot(() => good);
  await tick();
  check("K command keeps /budget", k.calls.commands[0].slash.name === "budget");
  check("K command has a keybind", k.calls.commands[0].bind === "mod+alt+g");

  // L. a rising history draws sparklines and the pace to the limit
  const now = Date.now();
  const history = [];
  for (let step = 0; step < 13; step += 1) {
    history.push({
      at: now - (12 - step) * 30 * 60e3,
      rolling: 1,
      weekly: 40 + step * 4,
      monthly: 20 + step,
    });
  }
  const l = boot(() => good, { store: makeStore({ history }) });
  await tick();
  const lcard = l.calls.popovers[0].render(l.view, {});
  const columns = byKind(lcard, "col").filter(
    (col) => propsOf(col).grow === 1 && propsOf(col).justify === "end",
  );
  check("L two sparklines draw a column per ten minutes", columns.length === 72, columns.length + " columns");
  check(
    "L every sparkline carries a warning rule",
    byKind(lcard, "box").filter((box) => propsOf(box).pin && propsOf(box).fill === "status-warning").length === 2,
  );
  check(
    "L rising history projects the limit",
    byKind(lcard, "text").some((text) => String(text.args[0]).startsWith("At this rate")),
  );

  const flatHistory = history.map((point) => ({ ...point, weekly: 60 }));
  const flat = boot(() => good, { store: makeStore({ history: flatHistory }) });
  await tick();
  const flatCard = flat.calls.popovers[0].render(flat.view, {});
  check(
    "L flat history says it is holding, not repeating the share",
    byKind(flatCard, "text").some(
      (text) => String(text.args[0]) === "Holding at 60% for 6h",
    ),
  );
  // The last column of each chart should sit at the real share, not a stretched range.
  const charts = byKind(flatCard, "box").filter((box) =>
    String(propsOf(box).label || "").startsWith("Usage over"),
  );
  const shares = charts.map((chart) => {
    const height = propsOf(chart).h;
    const row = nodes(chart).find((node) => node.kind === "row");
    const columnsOf = row ? row.args[1] : [];
    const lastCol = columnsOf[columnsOf.length - 1];
    const total = lastCol ? lastCol.args[1].reduce((sum, box) => sum + (propsOf(box).h || 0), 0) : 0;
    return Math.round((total / height) * 100);
  });
  check(
    "L the chart keeps the absolute share",
    charts.length === 2 && Math.abs(shares[0] - 60) <= 2 && Math.abs(shares[1] - 32) <= 2,
    shares.join("%, ") + "%",
  );
  check(
    "L the chart names the current share",
    charts.some((chart) => String(propsOf(chart).label).includes("now 60%")),
  );
  check(
    "L the chart labels the span it covers",
    byKind(flatCard, "text").some((text) => String(text.args[0]) === "Last 6h"),
  );

  const soon = JSON.parse(JSON.stringify(good));
  soon.json.output.go.weekly.resetsAt = new Date(Date.now() + 2 * 3600e3).toISOString();
  const early = boot(() => soon, { store: makeStore({ history }) });
  await tick();
  const earlyCard = early.calls.popovers[0].render(early.view, {});
  check(
    "L a reset before the limit projects the share",
    byKind(earlyCard, "text").some((text) => /% by reset$/.test(String(text.args[0]))),
  );

  // The pace line can be turned off from settings without losing the history chart.
  const lpage = l.calls.settingsPages[0].render(l.view, {});
  const lpace = byKind(lpage, "switch")[3];
  lpace.args[0].onChange({ checked: false });
  const offCard = l.calls.popovers[0].render(l.view, {});
  check(
    "L pace off hides the estimate",
    !byKind(offCard, "text").some((text) => String(text.args[0]).startsWith("At this rate")),
  );
  check("L pace off keeps the chart", byKind(offCard, "col").some((col) => propsOf(col).grow === 1));
  lpace.args[0].onChange({ checked: true });
  const onCard = l.calls.popovers[0].render(l.view, {});
  check(
    "L pace on restores the estimate",
    byKind(onCard, "text").some((text) => String(text.args[0]).startsWith("At this rate")),
  );

  // M. an old cache is marked stale in the card
  const m = boot(() => new Promise(() => {}), {
    store: makeStore({ snapshot: { at: Date.now() - 20 * 60e3, go: good.json.output.go, zen: null } }),
  });
  const mcard = m.calls.popovers[0].render(m.view, {});
  check("M old cache is marked stale", byKind(mcard, "text").some((text) => String(text.args[0]).startsWith("Stale ·")));

  // N. the full dashboard the composer and titlebar pills open
  const nd = boot(() => good, { store: makeStore({ history }) });
  await tick();
  const spec = nd.calls.dialogSpecs.find((dialog) => dialog.id === "dashboard");
  check("N the dashboard is registered as a large dialog", !!spec && spec.size === "x-large");
  const dashText = (node) => byKind(node, "text").map((text) => String(text.args[0]));
  const empty = spec.render(nd.view, {});
  check(
    "N the dashboard scans before it has figures",
    dashText(empty).includes("Scanning your sessions…"),
  );
  nd.calls.pills[0].run({ sessionId: "ses", directory: "/tmp" });
  await tick();
  check(
    "N opening it reads the app's session stats",
    nd.calls.request.some(([method, pathname]) =>
      String(pathname).startsWith("/api/experimental/session/stats"),
    ),
  );
  const dash = spec.render(nd.view, {});
  const words = dashText(dash);
  check("N the dashboard titles the month", words.includes("Monthly 30% used"));
  check("N the dashboard names the renew date", words.some((t) => t.startsWith("Go usage · Renews")));
  check("N the dashboard forecasts the pace", words.some((t) => t.startsWith("On pace")));
  check(
    "N the chart draws usage over the month",
    byKind(dash, "box").some((box) => {
      const label = String(propsOf(box).label || "");
      return label.startsWith("Monthly usage 30%") && label.includes("forecast");
    }),
  );
  check(
    "N the chart carries the legend",
    ["Measured", "Estimate", "Forecast", "Monthly limit"].every((word) =>
      words.includes(word),
    ),
  );
  check(
    "N the figures are all there",
    [
      "Sessions",
      "Prompts",
      "Total tokens",
      "Active days",
      "Peak session hour",
      "Favorite model",
    ].every((word) => words.includes(word)),
  );
  check(
    "N the figures carry the stats",
    ["40", "4,107", "6.0B", "4"].every((word) => words.includes(word)),
    words.join(" | ").slice(0, 200),
  );
  check(
    "N the figures stamp when they were read",
    words.some((word) => word.startsWith("Session stats as of")),
  );
  check(
    "N the grid explains its scale",
    words.includes("Less") && words.includes("More"),
  );
  check("N the favorite model is named", words.includes("Deepseek V4.1 Flash"));
  const cells = byKind(dash, "box").filter((box) =>
    String(propsOf(box).label || "").includes("steps"),
  );
  check("N the heatmap draws a cell per day", cells.length >= 4, cells.length + " cells");
  check(
    "N the fun fact compares the tokens",
    words.some((t) => t.includes("The Lord of the Rings")),
  );

  // N2. the range chips read a different window
  const weekChip = byKind(dash, "button").find((button) => propsOf(button).text === "7d");
  weekChip.args[0].onPress();
  await tick();
  check(
    "N2 the 7d chip asks for a week",
    nd.calls.request.some(
      ([method, pathname]) =>
        String(pathname).startsWith("/api/experimental/session/stats") &&
        String(pathname).includes("from="),
    ),
  );
  const weekPage = spec.render(nd.view, {});
  check(
    "N2 the 7d chip is selected",
    byKind(weekPage, "button").some(
      (button) => propsOf(button).text === "7d" && propsOf(button).variant === "contrast",
    ),
  );

  // N3. the Models page ranks the models and totals requests
  const modelsChip = byKind(weekPage, "button").find((button) => propsOf(button).text === "Models");
  modelsChip.args[0].onPress();
  const modelsPage = spec.render(nd.view, {});
  const mwords = dashText(modelsPage);
  check("N3 Models names the page", mwords.includes("Models") && mwords.includes("Most used this period"));
  check("N3 Models lists the models", mwords.includes("Deepseek V4.1 Flash"));
  check("N3 Models shows each share", mwords.some((t) => /^\d+%$/.test(t)));
  check(
    "N3 Models totals requests and tokens",
    ["Requests", "10,113", "Tokens", "6.0B"].every((word) => mwords.includes(word)),
  );

  // N4. a critical month reads as critical in the card
  const highMonth = JSON.parse(JSON.stringify(good));
  highMonth.json.output.go.monthly.percent = 93;
  const n4 = boot(() => highMonth);
  await tick();
  n4.calls.pills[0].run({ sessionId: "ses", directory: "/tmp" });
  await tick();
  const n4spec = n4.calls.dialogSpecs.find((dialog) => dialog.id === "dashboard");
  const n4dash = n4spec.render(n4.view, {});
  check(
    "N4 a critical month reads critical",
    dashText(n4dash).some((text) => text === "Critical"),
  );

  // N5. a refused stats read keeps the page usable
  const n5 = boot(() => good, { statsFails: true });
  await tick();
  n5.calls.pills[0].run({ sessionId: "ses", directory: "/tmp" });
  await tick();
  const n5spec = n5.calls.dialogSpecs.find((dialog) => dialog.id === "dashboard");
  const n5dash = n5spec.render(n5.view, {});
  check(
    "N5 a refused read still draws the month",
    dashText(n5dash).includes("Monthly 30% used"),
  );
  check(
    "N5 a refused read says why the figures are missing",
    dashText(n5dash).some((text) => text.startsWith("This build of the app does not expose")),
  );

  // P. the app's own limits endpoint carries the Go windows; no server plugin is needed
  const p = boot(() => {
    throw new Error("the RPC must not be called");
  }, { limits: true });
  await tick();
  check("P shows the app's numbers", p.render() && p.render().args[1][1].args[0].text === "GO 31%");
  check("P never asks the server plugin", p.calls.rpc.length === 0);
  check(
    "P reads the limits endpoint",
    p.calls.request.some(([method, pathname]) => pathname === "/api/experimental/usage/limits"),
  );
  check(
    "P stamps an ISO reset",
    typeof p.store.data.snapshot.go.monthly.resetsAt === "string" &&
      p.store.data.snapshot.go.monthly.resetsAt.endsWith("Z"),
  );
  const pcard = p.calls.popovers[0].render(p.view, {});
  const pmanage = buttonText(pcard, "Manage");
  if (pmanage) await pmanage.args[0].onPress();
  check(
    "P Manage opens the workspace page",
    p.calls.externals[0] === "https://opencode.ai/console/org_test/activity/overview",
  );

  // P2. the app's limited flag wins over the percentage
  const p2 = boot(() => {
    throw new Error("no");
  }, { limits: "limited" });
  await tick();
  check(
    "P2 a limited window turns the marker red",
    byKind(p2.render(), "progressCircle").some(
      (circle) => propsOf(circle).progress === "status-danger",
    ),
  );

  // P3. signed in with no Go plan
  const p3 = boot(() => {
    throw new Error("no");
  }, { limits: "noplan" });
  await tick();
  check("P3 no plan draws no badge", p3.render() === null);

  // Q. Pace estimate off removes the forecast from the dashboard too
  const q = boot(() => good, { store: makeStore({ history }) });
  await tick();
  q.calls.pills[0].run({ sessionId: "ses", directory: "/tmp" });
  await tick();
  const qspec = q.calls.dialogSpecs.find((dialog) => dialog.id === "dashboard");
  const qpage = q.calls.settingsPages[0].render(q.view, {});
  const qpace = byKind(qpage, "switch")[3];
  qpace.args[0].onChange({ checked: false });
  const qdash = qspec.render(q.view, {});
  const qwords = dashText(qdash);
  check("Q pace off drops the pace line", !qwords.some((text) => text.startsWith("On pace")));
  check("Q pace off drops the forecast legend", !qwords.includes("Forecast"));
  check(
    "Q pace off drops the forecast line",
    byKind(qdash, "box").every((box) => propsOf(box).fill !== "status-warning"),
  );
  check(
    "Q pace off keeps the measured chart",
    byKind(qdash, "box").some((box) =>
      String(propsOf(box).label || "").startsWith("Monthly usage"),
    ),
  );

  console.log(failures ? "\n" + failures + " check(s) failed" : "\nall checks passed");
  process.exitCode = failures ? 1 : 0;
})();