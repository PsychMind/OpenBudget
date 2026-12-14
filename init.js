// Go budget — a Rune window half. It asks the oc-budget server plugin for its snapshot and puts
// the subscription's three windows in the session header and the model picker's Go meter.
// It never reads a credential: the server half already holds the wallets.
const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const RPC_TIMEOUT = 20;
const FRESH_MS = 60 * 1000;
const STALE_MS = 10 * 60 * 1000;
const FAST_POLL_SECONDS = 60;
const RETRY_BASE_SECONDS = 10;
const RETRY_MAX_SECONDS = 300;
const RETRY_LIMIT = 8;
const HISTORY_DAYS = 7;
const HISTORY_LIMIT = 1000;
const TICK_SECONDS = 30;
const CONSOLE_URL = "https://opencode.ai/console";
const SETTINGS_PAGE = "go-budget";
const BROWSER_TIMEOUT_SECONDS = 3;
const WINDOWS = [
    ["rolling", "5-hour window"],
    ["weekly", "This week"],
    ["monthly", "This month"],
];
const SHORT = { rolling: "5-hour window", weekly: "week", monthly: "month" };
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAY_MS = 24 * 60 * 60 * 1000;
const RANGES = [
    ["all", "All"],
    ["30", "30d"],
    ["7", "7d"],
];
const RANGE_MS = { "30": 30 * DAY_MS, "7": 7 * DAY_MS };
const STATS_TTL_MS = 5 * 60 * 1000;
const LOTR_TOKENS = 576000;
// The ring the pills draw: r 8.5 in a 24 pt box, so its circumference is 2πr.
const RING_CIRCUMFERENCE = 2 * Math.PI * 8.5;

// Set from the saved setting before the first card draws.
let hour12 = false;

const DEFAULTS = Object.freeze({
    refreshMinutes: 5,
    warnPercent: 75,
    criticalPercent: 90,
    marker: "ring",
    composerPill: true,
    titlebar: false,
    modelMeter: true,
    history: true,
    pace: true,
    timeFormat: "24",
});

const REFRESH_OPTIONS = [
    ["1", "Every minute"],
    ["2", "Every 2 minutes"],
    ["5", "Every 5 minutes"],
    ["10", "Every 10 minutes"],
    ["15", "Every 15 minutes"],
    ["30", "Every 30 minutes"],
].map(([value, label]) => ({ value, label }));
const WARN_OPTIONS = ["50", "60", "75", "85"].map((value) => ({ value, label: value + "%" }));
const CRITICAL_OPTIONS = ["85", "90", "95", "100"].map((value) => ({ value, label: value + "%" }));
const MARKER_OPTIONS = [
    { value: "ring", label: "Ring" },
    { value: "dot", label: "Dot" },
];
const TIME_OPTIONS = [
    { value: "24", label: "24-hour" },
    { value: "12", label: "12-hour" },
];

function message(error) {
    return error instanceof Error ? error.message : String(error);
}

function percentOf(window) {
    return window && typeof window.percent === "number"
        ? Math.max(0, Math.min(100, window.percent))
        : 0;
}

function limited(window) {
    return !!window && (window.status === "rate-limited" || percentOf(window) >= 100);
}

function pad(value) {
    return value < 10 ? "0" + value : String(value);
}

function clock(at) {
    const date = new Date(at);
    if (!hour12) return pad(date.getHours()) + ":" + pad(date.getMinutes());
    const suffix = date.getHours() >= 12 ? " PM" : " AM";
    return (date.getHours() % 12 || 12) + ":" + pad(date.getMinutes()) + suffix;
}

function dayOf(at) {
    const date = new Date(at);
    const now = new Date();
    const today =
        date.getFullYear() === now.getFullYear() &&
        date.getMonth() === now.getMonth() &&
        date.getDate() === now.getDate();
    if (today) return "today " + clock(at);
    return MONTHS[date.getMonth()] + " " + date.getDate() + ", " + clock(at);
}

/** A span of milliseconds as words: "under a minute", "8m", "3h 20m", "2d 4h". */
function leftText(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return "now";
    const minutes = Math.max(1, Math.round(ms / 60000));
    if (minutes < 1) return "under a minute";
    if (minutes < 60) return minutes + "m";
    const hours = Math.floor(minutes / 60);
    if (hours < 48) return hours + "h" + (minutes % 60 ? " " + (minutes % 60) + "m" : "");
    const days = Math.floor(hours / 24);
    return days + "d" + (hours % 24 ? " " + (hours % 24) + "h" : "");
}

function countdown(resetsAt) {
    const at = typeof resetsAt === "number" ? resetsAt : Date.parse(resetsAt);
    if (!Number.isFinite(at)) return "";
    const left = at - Date.now();
    if (left <= 0) return "now";
    return leftText(left);
}

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Models = ctx.GetService("Models");
    const Dialog = ctx.GetService("Dialog");
    const Layout = optional("Layout");
    const Browser = optional("Browser");
    const Composer = optional("Composer");
    const Popover = optional("Popover");
    const Store = optional("Store");
    const Images = optional("Images");
    const Toast = optional("Toast");
    const System = optional("System");
    const changed = ctx.CreateSignal();
    const tick = ctx.CreateSignal();

    function optional(name) {
        try {
            return ctx.GetService(name) || null;
        } catch (caught) {
            return null;
        }
    }

    // The store exists since contract 1.14. A host without one still works, just without a cache.
    function memory(initial) {
        let value = initial;
        let version = 0;
        return {
            Get: () => value,
            Set: (next) => {
                value = next;
                version += 1;
            },
            Version: () => version,
            Changed: { Connect: () => ({}) },
        };
    }

    const settingsValue = Store ? Store.Value("settings", {}) : memory({});
    const cacheValue = Store ? Store.Value("snapshot", null) : memory(null);
    const historyValue = Store ? Store.Value("history", []) : memory([]);
    const statsValue = Store ? Store.Value("stats", {}) : memory({});
    const alertsValue = Store ? Store.Value("alerts", []) : memory([]);

    let go = null;          // the server's go wallet, or null while it has no meters to show
    let zen = null;         // the console's Zen credit, when the server reports one
    let error = "";         // the wallet's own reason, or the RPC's
    let rpcError = false;   // the request failed rather than the wallet
    let readAt = 0;
    let snapshotAt = 0;
    let usageURL = "";      // the workspace's own console page, when the app reports one
    let limitsAvailable = true; // false once the app says it has no limits endpoint
    let directory = "";
    let disposed = false;
    let reading = false;
    let timer = null;
    let ticker = null;
    let spinTimer = null;   // holds the spinner open long enough to be seen
    let attempts = 0;
    let forceNext = false;
    let markId;                 // the tile's ring as an image
    let markKey = "";           // the share that ring was made for
    let dashTab = "overview";   // the dashboard's page
    let dashRange = "all";      // the range its analytics cover
    let statsReading = false;
    let statsError = "";        // why the session stats could not be read, if they could not
    const dynamic = [];     // contributions whose show() depends on settings

    ctx.Disposing.Connect(() => {
        disposed = true;
        stop();
        if (ticker) {
            task.cancel(ticker);
            ticker = null;
        }
        if (spinTimer) {
            task.cancel(spinTimer);
            spinTimer = null;
        }
    });

    /** The saved settings, with every field clamped to something the card can draw. */
    function settings() {
        const raw = settingsValue.Get() || {};
        const number = (key, fallback, min, max) => {
            const value = Number(raw[key]);
            if (!Number.isFinite(value)) return fallback;
            return Math.max(min, Math.min(max, Math.round(value)));
        };
        const warnPercent = number("warnPercent", DEFAULTS.warnPercent, 1, 99);
        return {
            refreshMinutes: number("refreshMinutes", DEFAULTS.refreshMinutes, 1, 30),
            warnPercent,
            criticalPercent: Math.max(warnPercent, number("criticalPercent", DEFAULTS.criticalPercent, 1, 100)),
            marker: raw.marker === "dot" ? "dot" : "ring",
            composerPill: raw.composerPill !== false,
            titlebar: raw.titlebar === true,
            modelMeter: raw.modelMeter !== false,
            history: raw.history !== false,
            pace: raw.pace !== false,
            timeFormat: raw.timeFormat === "12" ? "12" : "24",
        };
    }

    function setSetting(patch) {
        const current = settings();
        const next = {};
        for (const key of Object.keys(DEFAULTS)) {
            next[key] = patch[key] !== undefined ? patch[key] : current[key];
        }
        settingsValue.Set(next);
        applySettings();
        publish();
    }

    function applySettings() {
        if (disposed) return;
        hour12 = settings().timeFormat === "12";
        setModels(settings().modelMeter ? (go ? windowsOf(go) : null) : null);
        for (const handle of dynamic) {
            if (handle && typeof handle.Refresh === "function") handle.Refresh();
        }
    }

    // A cold start shows the last good numbers at once; the first read only confirms them.
    function warmStart() {
        const cached = cacheValue.Get();
        const value = cached && cached.go;
        if (!value || (!value.rolling && !value.weekly && !value.monthly)) return;
        go = value;
        zen = cached.zen && typeof cached.zen === "object" ? cached.zen : null;
        snapshotAt = typeof cached.at === "number" ? cached.at : 0;
    }

    function stop() {
        if (timer) {
            task.cancel(timer);
            timer = null;
        }
    }

    function schedule(seconds) {
        stop();
        if (disposed) return;
        timer = task.delay(seconds, () => {
            timer = null;
            if (!disposed) task.spawn(cycle);
        });
    }

    function retryDelay(attempt) {
        const base = Math.min(RETRY_MAX_SECONDS, RETRY_BASE_SECONDS * Math.pow(2, Math.max(0, attempt - 1)));
        const jitter = 0.85 + Math.random() * 0.3;
        return Math.max(2, Math.round(base * jitter));
    }

    function healthySeconds() {
        return settings().refreshMinutes * 60;
    }

    function pollingSeconds() {
        if (!go) return healthySeconds();
        const critical = settings().criticalPercent;
        for (const [key] of WINDOWS) {
            const value = go[key];
            if (value && (limited(value) || percentOf(value) >= critical)) return FAST_POLL_SECONDS;
        }
        return healthySeconds();
    }

    function toneOfPercent(percent, atLimit) {
        const config = settings();
        if (atLimit || percent >= config.criticalPercent) return "status-danger";
        if (percent >= config.warnPercent) return "status-warning";
        return "status-success";
    }

    function toneOf(value) {
        if (!value) return "status-danger";
        return toneOfPercent(percentOf(value), limited(value));
    }

    function tone() {
        return toneOf(go && go.monthly);
    }

    function pillTone() {
        const color = tone();
        return color === "status-danger" ? "danger" : color === "status-warning" ? "warning" : "success";
    }

    function stale() {
        return !snapshotAt || Date.now() - snapshotAt > STALE_MS;
    }

    /** The share as one of the ring icons the plugin ships, in ten-point steps. */
    function ringIcon(percent) {
        const step = Math.max(0, Math.min(100, Math.round(percent / 10) * 10));
        return "ring-" + (step < 10 ? "0" + step : String(step));
    }

    function label() {
        if (go) return "GO " + percentOf(go.monthly) + "%";
        if (rpcError) return "GO ?";
        if (error) return "GO !";
        return "";
    }

    function setModels(value) {
        try {
            Models.SetGoUsage(value);
        } catch (caught) {
            // The picker may not be mounted yet; the next refresh tries again.
        }
    }

    function publish() {
        if (disposed) return;
        changed.Fire();
        for (const handle of dynamic) {
            if (handle && typeof handle.Refresh === "function") handle.Refresh();
        }
    }

    // A popover needs both halves: the host's service and the contribution that gives it content.
    const canPopover = !!(
        Popover &&
        typeof Popover.Toggle === "function" &&
        typeof ctx.AddPopover === "function"
    );

    function refreshNow() {
        forceNext = true;
        attempts = 0;
        if (!reading) task.spawn(cycle);
    }

    function show() {
        if (canPopover) {
            // No triggerKey: the host's own triggers pass only the anchor.
            Popover.Toggle({
                id: "usage",
                anchorKey: "go-budget-badge",
                side: "bottom",
                align: "end",
                gap: 6,
            });
            // A host that ignores the toggle should still show the numbers somewhere.
            if (typeof Popover.IsOpen === "function") {
                task.delay(0.25, () => {
                    if (disposed) return;
                    if (!Popover.IsOpen("usage")) Dialog.Open("report");
                });
            }
        } else {
            Dialog.Open("report");
        }
        // Opening on a fresh snapshot should not rebuild the card a moment later.
        if (!snapshotAt || Date.now() - snapshotAt > FRESH_MS) refreshNow();
    }

    // The app's own browser is the first choice; the system browser is the fallback.
    async function openConsole() {
        closeChrome();
        try {
            let inSession = true;
            if (Composer && typeof Composer.Active === "function") inSession = Composer.Active() !== false;
            const ready =
                inSession &&
                Browser &&
                typeof Browser.OpenAsync === "function" &&
                (typeof Browser.Available !== "function" || Browser.Available());
            if (ready) {
                try {
                    if (typeof Browser.Prepare === "function") Browser.Prepare(6);
                } catch (caught) {
                    // Warming the engine is a bonus, not a requirement.
                }
                // A side region that never shows its tab must not swallow the fallback.
                const timeout = new Promise((resolve) => {
                    task.delay(BROWSER_TIMEOUT_SECONDS, () => resolve(null));
                });
                const target = usageURL || CONSOLE_URL;
                const tab = await Promise.race([
                    Browser.OpenAsync({ url: target }),
                    timeout,
                ]);
                if (tab) return;
            }
        } catch (caught) {
            // An unavailable side region falls through to the system browser.
        }
        if (System && typeof System.OpenExternal === "function") {
            System.OpenExternal(usageURL || CONSOLE_URL);
        }
    }

    function closeChrome() {
        try {
            if (Popover && typeof Popover.IsOpen === "function" && Popover.IsOpen("usage")) {
                Popover.Close();
            }
        } catch (caught) {
            // A host without popovers has nothing to close.
        }
        try {
            if (typeof Dialog.IsOpen === "function") {
                if (Dialog.IsOpen("report")) Dialog.Close();
                if (Dialog.IsOpen("dashboard")) Dialog.Close();
            }
        } catch (caught) {
            // A host without dialog lookup has nothing to close.
        }
    }

    function openSettings() {
        closeChrome();
        if (Layout && typeof Layout.OpenSettings === "function") Layout.OpenSettings(SETTINGS_PAGE);
    }

    function windowOf(key, value = go) {
        const window = value && value[key] ? value[key] : {};
        return {
            percent: percentOf(window),
            limited: limited(window),
            resetsAt: Date.parse(window.resetsAt) || 0,
        };
    }

    function windowsOf(value) {
        const out = {};
        for (const [key] of WINDOWS) out[key] = windowOf(key, value);
        return out;
    }

    function zenCredit() {
        if (!zen || typeof zen !== "object") return 0;
        const value = typeof zen.available === "number" ? zen.available : zen.balance;
        return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
    }

    function money(value) {
        return "$" + value.toFixed(2);
    }

    /** The app reports the Go windows itself; no server plugin is needed for them. */
    async function probeUsage() {
        if (!limitsAvailable) return null;
        try {
            const response = await Server.RequestAsync(
                "GET",
                "/api/experimental/usage/limits",
                undefined,
                { timeout: RPC_TIMEOUT },
            );
            // An old build without the route: stop asking every cycle.
            if (response && response.status === 404) limitsAvailable = false;
            return response;
        } catch (caught) {
            return { ok: false, status: 0, error: message(caught), text: "" };
        }
    }

    function normalizeGo(raw) {
        const next = {};
        for (const key of ["rolling", "weekly", "monthly"]) {
            const value = raw && raw[key];
            if (!value || typeof value.percent !== "number") continue;
            const at =
                typeof value.resetsAt === "number"
                    ? value.resetsAt
                    : Date.parse(value.resetsAt) || 0;
            next[key] = {
                percent: value.percent,
                limited: !!value.limited,
                status: value.limited || value.percent >= 100 ? "rate-limited" : "ok",
                resetsAt: at ? new Date(at).toISOString() : "",
            };
        }
        return next;
    }

    async function request(force) {
        const input = force ? { force: true } : {};
        const options = { timeout: RPC_TIMEOUT };
        if (directory) options.directory = directory;

        let response;
        try {
            response = await Server.RpcAsync("budget", "snapshot", input, options);
        } catch (caught) {
            response = { ok: false, status: 0, error: message(caught), text: "" };
        }
        // The helper exists since contract 1.15; a host or route that does not take it can still
        // be asked the way the endpoint itself expects (POST /api/rpc/budget/snapshot, {input}).
        if (response.ok || (response.status !== 0 && response.status !== 404 && response.status !== 405)) {
            return response;
        }
        try {
            return await Server.RequestAsync(
                "POST",
                "/api/rpc/budget/snapshot",
                { input },
                options,
            );
        } catch (caught) {
            return { ok: false, status: 0, error: message(caught), text: "" };
        }
    }

    function remember() {
        cacheValue.Set({ at: snapshotAt, go, zen });
    }

    function recordHistory() {
        if (!settings().history || !go) return;
        const at = snapshotAt || Date.now();
        const list = Array.isArray(historyValue.Get()) ? historyValue.Get() : [];
        const last = list[list.length - 1];
        if (last && typeof last.at === "number" && at - last.at < 30 * 1000) return;
        list.push({
            at,
            rolling: Math.round(percentOf(go.rolling)),
            weekly: Math.round(percentOf(go.weekly)),
            monthly: Math.round(percentOf(go.monthly)),
        });
        const cutoff = Date.now() - HISTORY_DAYS * 24 * 60 * 60 * 1000;
        historyValue.Set(
            list
                .filter((point) => point && typeof point.at === "number" && point.at >= cutoff)
                .slice(-HISTORY_LIMIT),
        );
    }

    // Crossing the critical threshold, or the limit itself, is worth a toast once per reset:
    // the next request that fails should not be the first the user hears of it.
    function checkAlerts() {
        if (!Toast || typeof Toast.Show !== "function" || !go) return;
        const critical = settings().criticalPercent;
        const now = Date.now();
        const stored = alertsValue.Get();
        const seen = new Set(Array.isArray(stored) ? stored.map(String) : []);
        const keep = [];
        for (const id of seen) {
            const at = Number(String(id).split(":")[1]);
            if (Number.isFinite(at) && at > now) keep.push(id);
        }
        const firing = [];
        for (const [key, name] of WINDOWS) {
            const value = go[key];
            if (!value) continue;
            const percent = percentOf(value);
            const at = Date.parse(value.resetsAt) || 0;
            if (!at || at <= now) continue;
            const level = limited(value) || percent >= 100 ? "limit" : percent >= critical ? "high" : "";
            if (!level) continue;
            const id = key + ":" + at + ":" + level;
            if (seen.has(id)) continue;
            seen.add(id);
            keep.push(id);
            firing.push({ key, name, percent, at, level });
        }
        const next = keep.slice(-24);
        if (JSON.stringify(next) !== JSON.stringify(Array.isArray(stored) ? stored : [])) {
            alertsValue.Set(next);
        }
        for (const alert of firing) {
            const short = SHORT[alert.key] || alert.name;
            try {
                if (alert.level === "limit") {
                    Toast.Show({
                        title: "Go " + short + " limit reached",
                        description: "Resets " + dayOf(alert.at),
                    });
                } else {
                    Toast.Show({
                        title: "Go " + short + " at " + Math.round(alert.percent) + "%",
                        description: "Resets " + dayOf(alert.at),
                        duration: 8,
                    });
                }
            } catch (caught) {
                // A toast is a courtesy; a failed one must not break the read.
            }
        }
    }

    /** Reads the snapshot. `ok` means the answer needs no retry, even when no wallet is connected. */
    async function refresh(force) {
        const local = await probeUsage();
        if (local && local.ok && local.json) {
            const data = local.json.data || local.json;
            if (data && data.go !== undefined) {
                const url =
                    data.workspace && typeof data.workspace.usageURL === "string"
                        ? data.workspace.usageURL
                        : "";
                const next = data.go ? normalizeGo(data.go) : {};
                const windows = next.rolling || next.weekly || next.monthly;
                usageURL = url;
                zen = null;
                snapshotAt = Date.now();
                readAt = snapshotAt;
                error = "";
                rpcError = false;
                if (windows) {
                    go = next;
                    remember();
                    recordHistory();
                    checkAlerts();
                    setModels(settings().modelMeter ? windowsOf(go) : null);
                    publish();
                    return "ok";
                }
                // Signed in, but this workspace has no Go plan.
                go = null;
                cacheValue.Set(null);
                setModels(null);
                publish();
                return "ok";
            }
        }

        const response = await request(force);
        if (!response.ok) {
            const reason = response.error || response.text || "HTTP " + response.status;
            error = String(reason).slice(0, 240);
            rpcError = true;
            publish();
            return "rpc";
        }

        readAt = Date.now();
        const body = response.json || {};
        const snapshot = body.output || body;
        snapshotAt = snapshot && typeof snapshot.at === "number" ? snapshot.at : Date.now();
        zen = snapshot && snapshot.zen && typeof snapshot.zen === "object" ? snapshot.zen : null;
        const next = snapshot && snapshot.go;
        const windows = next && (next.rolling || next.weekly || next.monthly);
        rpcError = false;
        if (windows) {
            go = next;
            error = "";
            remember();
            recordHistory();
            checkAlerts();
            setModels(settings().modelMeter ? windowsOf(go) : null);
            publish();
            return "ok";
        }
        if (next && next.error) {
            // The wallet failed, not the plan: keep the cached numbers and let the card say why.
            error = String(next.error).slice(0, 240);
            publish();
            return "wallet";
        }
        go = null;
        error = "";
        cacheValue.Set(null);
        setModels(null);
        publish();
        return "ok";
    }

    async function cycle() {
        if (disposed || reading) return;
        reading = true;
        // A read often lands in under 200 ms; hold the spinner long enough to read as loading.
        if (spinTimer) task.cancel(spinTimer);
        spinTimer = task.delay(0.7, () => {
            spinTimer = null;
            publish();
        });
        publish();
        let result;
        const force = forceNext || attempts > 0;
        forceNext = false;
        try {
            // A failed read is cached by the server half for five minutes: a retry must ask for a
            // forced snapshot or it gets the same error back.
            result = await refresh(force);
        } catch (caught) {
            error = message(caught);
            rpcError = true;
            publish();
            result = "rpc";
        } finally {
            reading = false;
        }
        if (disposed) return;
        if (forceNext) {
            forceNext = false;
            task.spawn(cycle);
            return;
        }
        if (result === "ok") {
            attempts = 0;
            schedule(pollingSeconds());
            return;
        }
        attempts += 1;
        if (attempts < RETRY_LIMIT) {
            schedule(retryDelay(attempts));
        } else {
            attempts = 0;
            schedule(pollingSeconds());
        }
    }

    function meter(percent, color) {
        return ui.box({ h: 6, w: "full", radius: 3, fill: "surface-3", clip: true }, [
            ui.box({ h: 6, w: percent + "%", radius: 3, fill: color }),
        ]);
    }

    function historyPoints(key) {
        const list = Array.isArray(historyValue.Get()) ? historyValue.Get() : [];
        return list
            .filter(
                (point) =>
                    point &&
                    typeof point.at === "number" &&
                    typeof point[key] === "number" &&
                    Number.isFinite(point[key]),
            )
            .sort((a, b) => a.at - b.at);
    }

    /**
     * The last 24 hours of this window on a fixed axis: one column per half hour, a 1 pt line over
     * a faint fill, and a rule at the warning share. The height is the absolute share, not a
     * normalised range, so a flat day reads as a flat line at its real level.
     */
    /**
     * One window's samples over the last `spanMs`, bucketed about every ten minutes and carried
     * through quiet stretches. The axis fits the span the history actually covers, so a fresh
     * install fills the width instead of drawing one dot at the right edge.
     */
    function series(key, spanMs) {
        const points = historyPoints(key);
        if (points.length < 2) return null;
        const now = Date.now();
        const covered = now - points[0].at;
        if (covered < 20 * 60 * 1000) return null;
        const span = Math.min(spanMs, covered);
        const buckets = Math.max(36, Math.min(240, Math.round(span / (10 * 60 * 1000))));
        const step = span / buckets;
        const start = now - span;
        const values = new Array(buckets).fill(null);
        for (const point of points) {
            if (point.at < start || point.at > now) continue;
            const index = Math.min(buckets - 1, Math.max(0, Math.floor((point.at - start) / step)));
            values[index] = point[key];
        }
        // Carry the last reading through a quiet stretch, but leave the time before the history blank.
        let last = null;
        let seen = false;
        for (let index = 0; index < buckets; index += 1) {
            if (values[index] === null) {
                if (seen) values[index] = last;
            } else {
                seen = true;
                last = values[index];
            }
        }
        if (!seen) return null;
        let current = 0;
        for (let index = buckets - 1; index >= 0; index -= 1) {
            if (values[index] !== null) {
                current = values[index];
                break;
            }
        }
        return { values, buckets, covered, span, start, current };
    }

    /** The area plot itself: a 1 pt line per column over a faint fill, on the absolute share. */
    function chartBody(sample, height) {
        const columns = sample.values.map((value) => {
            if (value === null) return ui.col({ grow: 1, h: "full", justify: "end" });
            const percent = Math.max(0, Math.min(100, value));
            const tone = toneOfPercent(percent, false);
            const level = Math.max(2, Math.round((percent / 100) * height));
            const fill = level - 1;
            // Six bands instead of one block: the area fades from the line down, so a flat
            // window reads as a chart rather than a bar.
            const parts = Math.max(1, Math.min(6, fill));
            const bands = [];
            let left = fill;
            for (let index = 0; index < parts; index += 1) {
                const take = Math.ceil(left / (parts - index));
                left -= take;
                bands.push(
                    ui.box({
                        h: take,
                        w: "full",
                        fill: tone,
                        opacity: 0.26 - index * 0.04,
                    }),
                );
            }
            return ui.col({ grow: 1, h: "full", gap: 0, justify: "end" }, [
                ui.box({ h: 1, w: "full", fill: tone }),
                ...bands,
            ]);
        });
        return {
            columns,
            warnAt: Math.round((settings().warnPercent / 100) * height),
        };
    }

    function sparkline(key) {
        if (!settings().history) return null;
        const sample = series(key, DAY_MS);
        if (!sample) return null;
        const height = 32;
        const body = chartBody(sample, height);
        const spanText =
            sample.covered >= DAY_MS - 30 * 60 * 1000
                ? "Last 24h"
                : "Last " + leftText(sample.span);
        return ui.col({ gap: 3, w: "full" }, [
            ui.box(
                {
                    h: height,
                    w: "full",
                    label:
                        "Usage over the " +
                        spanText.toLowerCase() +
                        ", now " +
                        Math.round(sample.current) +
                        "%",
                },
                [
                    ui.box({
                        h: 1,
                        pin: { left: 0, right: 0, bottom: Math.max(0, body.warnAt - 1) },
                        fill: "status-warning",
                        opacity: 0.35,
                    }),
                    ui.row({ gap: 0, align: "end", h: "full", w: "full" }, body.columns),
                ],
            ),
            ui.box({ h: 1, w: "full", fill: "surface-3" }),
            ui.row({ justify: "between", w: "full" }, [
                ui.text(spanText, { size: 9, color: "text-weaker" }),
                ui.text("now", { size: 9, color: "text-weaker" }),
            ]),
        ]);
    }

    /**
     * The last day's pace, said three ways. A pace that would exhaust the window before it resets
     * gets the time to the limit. A pace that only creeps gets the share it leaves at reset, and
     * one that barely moves says so: repeating the share already on screen says nothing.
     */
    function projection(key) {
        if (!settings().history || !settings().pace || key === "rolling") return "";
        const now = Date.now();
        const recent = historyPoints(key).filter((point) => point.at >= now - DAY_MS);
        if (recent.length < 3) return "";
        const first = recent[0];
        const last = recent[recent.length - 1];
        const hours = (last.at - first.at) / (60 * 60 * 1000);
        if (hours < 0.5) return "";
        const value = go && go[key] ? percentOf(go[key]) : last[key];
        if (value >= 100) return "";
        const rate = (last[key] - first[key]) / hours;
        const resetAt = go && go[key] ? Date.parse(go[key].resetsAt) || 0 : 0;
        const span = leftText(hours * 60 * 60 * 1000);
        // A window that is flat, falling or creeping is not going anywhere by itself.
        if (!(rate >= 0.2)) return "Holding at " + Math.round(value) + "% for " + span;
        if (!resetAt || resetAt <= now) return "";
        const resetHours = (resetAt - now) / (60 * 60 * 1000);
        const left = (100 - value) / rate;
        if (left < resetHours) {
            return "At this rate, " + leftText(left * 60 * 60 * 1000) + " to the limit";
        }
        const atReset = Math.min(99, Math.round(value + rate * resetHours));
        // Under two points of movement reads as "unchanged" anyway.
        if (atReset - value < 2) return "Holding at " + Math.round(value) + "% for " + span;
        return "At this rate, " + atReset + "% by reset";
    }

    function windowBlock(key, name) {
        const value = go && go[key];
        const percent = Math.round(percentOf(value));
        const at = value ? Date.parse(value.resetsAt) : 0;
        const color = toneOf(value);
        const reset = !at
            ? "No reset time"
            : Date.now() >= at
              ? "Resets now"
              : "Resets in " + countdown(at);
        const children = [
            ui.row({ justify: "between", align: "center" }, [
                ui.text(name, { size: 13, weight: "medium", color: "text-strong" }),
                ui.text(percent + "%", {
                    size: 13,
                    weight: "semibold",
                    tabular: true,
                    color,
                }),
            ]),
            meter(percent, color),
            ui.row({ justify: "between", align: "center" }, [
                ui.text(reset, { size: 11, color: "text-weak" }),
                ui.text(at ? dayOf(at) : "", {
                    size: 11,
                    color: "text-weaker",
                    tabular: true,
                }),
            ]),
        ];
        // A 5-hour window resets before a day of history says anything.
        const spark = key === "rolling" ? null : sparkline(key);
        if (spark) children.push(spark);
        const forecast = projection(key);
        if (forecast) children.push(ui.text(forecast, { size: 11, color: "text-weak" }));
        return ui.col({ key: "window-" + key, gap: 6 }, children);
    }

    function report(chrome) {
        const isStale = stale();
        const subtitle = go
            ? "This month · " +
              Math.round(percentOf(go.monthly)) +
              "% used" +
              (zenCredit() ? " · Zen " + money(zenCredit()) : "")
            : "Not connected";
        const headerRight = [];
        if (go) {
            headerRight.push(
                ui.progressCircle({
                    percentage: Math.round(percentOf(go.monthly)),
                    appearance: "indicator",
                    size: 32,
                    strokeWidth: 3,
                    track: "surface-3",
                    progress: toneOf(go.monthly),
                }),
            );
        }
        headerRight.push(
            ui.iconButton({
                key: "go-budget-settings",
                icon: "settings",
                variant: "ghost",
                size: "small",
                label: "Open Go budget settings",
                onPress: openSettings,
            }),
        );
        const children = [
            ui.row({ justify: "between", align: "center", gap: 16 }, [
                ui.col({ gap: 2 }, [
                    ui.text("OpenCode Go", { size: 15, weight: "semibold" }),
                    ui.text(subtitle, { size: 11, color: "text-weak" }),
                ]),
                ui.row({ gap: 6, align: "center" }, headerRight),
            ]),
            ui.divider({}),
        ];

        if (go) {
            for (const [key, name] of WINDOWS) children.push(windowBlock(key, name));
            if (error) {
                children.push(ui.text(error, { size: 11, color: "status-warning", wrap: true }));
            }
        } else {
            if (zenCredit()) {
                children.push(
                    ui.row({ justify: "between", align: "center" }, [
                        ui.text("Zen balance", { size: 13, weight: "medium", color: "text-strong" }),
                        ui.text(money(zenCredit()), {
                            size: 13,
                            weight: "semibold",
                            color: "status-success",
                            tabular: true,
                        }),
                    ]),
                );
            }
            children.push(
                ui.text(error || "No Go plan is connected.", {
                    size: 12,
                    color: error ? "status-warning" : "text-weak",
                    wrap: true,
                }),
            );
        }

        children.push(ui.divider({}));
        children.push(
            ui.row({ justify: "between", align: "center", gap: 8 }, [
                ui.text(
                    snapshotAt
                        ? (isStale ? "Stale · " : "Updated ") +
                              (isStale ? dayOf(snapshotAt) : clock(snapshotAt))
                        : "Never updated",
                    { size: 11, color: isStale ? "status-warning" : "text-faint", tabular: true },
                ),
                ui.row({ gap: 4, align: "center" }, [
                    ui.button({
                        text: "Manage",
                        icon: "external",
                        variant: "ghost",
                        size: "small",
                        label: "Open the OpenCode console on the web",
                        onPress: openConsole,
                    }),
                    ui.button({
                        text: "Refresh",
                        variant: "ghost",
                        size: "small",
                        onPress: refreshNow,
                    }),
                ]),
            ]),
        );
        return ui.col({ gap: 14, pad: 16, ...chrome }, children);
    }

    function safeReport(chrome) {
        try {
            return report(chrome);
        } catch (caught) {
            return ui.col({ gap: 6, pad: 16 }, [
                ui.text("Go budget could not draw its card", {
                    size: 13,
                    weight: "semibold",
                    color: "status-danger",
                }),
                ui.text(message(caught), {
                    size: 11,
                    color: "text-weak",
                    wrap: true,
                }),
            ]);
        }
    }

    /** A share as a ring, drawn in one ink for the dashboard's tile. */
    function ringSvg(percent) {
        const share = Math.max(0, Math.min(100, percent));
        const dash = (RING_CIRCUMFERENCE * share) / 100;
        return (
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none">' +
            '<circle cx="12" cy="12" r="8.5" stroke="#ffffff" stroke-opacity="0.3" stroke-width="2.6"/>' +
            (dash > 0.1
                ? '<circle cx="12" cy="12" r="8.5" stroke="#ffffff" stroke-width="2.6" stroke-linecap="round" stroke-dasharray="' +
                  dash.toFixed(2) +
                  " " +
                  RING_CIRCUMFERENCE.toFixed(2) +
                  '" transform="rotate(-90 12 12)"/>'
                : "") +
            "</svg>"
        );
    }

    /** The tile's ring as an image, reused while the share holds still. */
    function markImage(percent) {
        const key = String(percent);
        if (markId !== undefined && markKey === key) return markId;
        markKey = key;
        markId = null;
        if (Images && typeof Images.FromSvg === "function") {
            try {
                markId = Images.FromSvg(ringSvg(percent));
            } catch (caught) {
                markId = null;
            }
        }
        return markId;
    }

    function markTile(size, percent) {
        const image = markImage(percent);
        const inner = Math.round(size * 0.62);
        return ui.box(
            {
                w: size,
                h: size,
                radius: Math.round(size * 0.28),
                center: true,
                gradient: ["accent-hover", "accent"],
                angle: 135,
                label: "OpenCode Go",
            },
            image
                ? [ui.image({ image, w: inner, h: inner })]
                : [
                      ui.text("GO", {
                          size: Math.round(size * 0.32),
                          weight: "bold",
                          color: "text-on-accent",
                      }),
                  ],
        );
    }

    function dashboardStatus() {
        const config = settings();
        if (!go) {
            return {
                text: "No data",
                hint: "The wallet has not answered yet.",
                tone: "status-warning",
                icon: "circle-alert",
            };
        }
        const percent = Math.round(percentOf(go.monthly));
        if (limited(go.monthly) || percent >= 100) {
            return {
                text: "At the limit",
                hint: "Requests are rate-limited until this month resets.",
                tone: "status-danger",
                icon: "circle-alert",
            };
        }
        if (percent >= config.criticalPercent) {
            return {
                text: "Critical",
                hint: "Almost out of this month's allowance.",
                tone: "status-danger",
                icon: "circle-alert",
            };
        }
        if (percent >= config.warnPercent) {
            return {
                text: "Watch",
                hint: "Running close to this month's limit.",
                tone: "status-warning",
                icon: "circle-alert",
            };
        }
        return {
            text: "On Track",
            hint: "Your usage is within safe limits.",
            tone: "status-success",
            icon: "circle-check",
        };
    }

    /** How fast this window moves, in points per day, from the last week of history. */
    function dailyRate(key) {
        const points = historyPoints(key).filter((point) => point.at >= Date.now() - 7 * DAY_MS);
        if (points.length < 3) return null;
        const first = points[0];
        const last = points[points.length - 1];
        const hours = (last.at - first.at) / (60 * 60 * 1000);
        if (hours < 1) return null;
        const rate = (last[key] - first[key]) / (hours / 24);
        return Number.isFinite(rate) ? rate : null;
    }



    // ---- local usage analytics ------------------------------------------

    function statsFor() {
        const entry = (statsValue.Get() || {})[dashRange];
        return entry && entry.data ? entry : null;
    }

    /** Reads the app's own session statistics once per range and keeps them for a while. */
    function loadStats(force) {
        if (!Server || statsReading || disposed) return;
        const current = statsFor();
        if (!force && current && Date.now() - current.at < STATS_TTL_MS) return;
        statsReading = true;
        const range = dashRange;
        const to = Date.now();
        const from = RANGE_MS[range] ? to - RANGE_MS[range] : 0;
        let zone = "UTC";
        try {
            zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
        } catch (caught) {
            zone = "UTC";
        }
        task.spawn(async () => {
            try {
                const query =
                    "?tools=none&timezone=" +
                    encodeURIComponent(zone) +
                    "&to=" +
                    to +
                    (from ? "&from=" + from : "");
                const [stats, sessions] = await Promise.all([
                    Server.RequestAsync("GET", "/api/experimental/session/stats" + query),
                    Server.RequestAsync("GET", "/api/session?limit=400&parentID=null"),
                ]);
                const data = stats && stats.ok && stats.json ? stats.json.data : null;
                statsError = data
                    ? ""
                    : "This build of the app does not expose its session statistics, so the dashboard's figures stay empty.";
                if (data) {
                    const all = statsValue.Get() || {};
                    all[range] = {
                        at: Date.now(),
                        data,
                        sessions:
                            sessions && sessions.ok && sessions.json
                                ? sessions.json.data || []
                                : [],
                    };
                    statsValue.Set(all);
                }
            } catch (caught) {
                statsError = "The session statistics could not be read: " + message(caught);
            } finally {
                statsReading = false;
                publish();
            }
        });
    }

    function tokenCount(tokens) {
        if (!tokens) return 0;
        const cache = tokens.cache || {};
        return (
            (Number(tokens.input) || 0) +
            (Number(tokens.output) || 0) +
            (Number(tokens.reasoning) || 0) +
            (Number(cache.read) || 0) +
            (Number(cache.write) || 0)
        );
    }

    function compact(value) {
        const n = Number(value) || 0;
        if (n >= 1e9) return (n / 1e9).toFixed(1) + "B";
        if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
        if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
        return String(Math.round(n));
    }

    function grouped(value) {
        return String(Math.round(Number(value) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    }

    function dateOf(at) {
        const date = new Date(at);
        return MONTHS[date.getMonth()] + " " + date.getDate() + ", " + date.getFullYear();
    }

    function shortDate(at) {
        const date = new Date(at);
        return MONTHS[date.getMonth()] + " " + date.getDate();
    }

    function startOfDay(at) {
        const date = new Date(at);
        return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
    }

    function dayKey(at) {
        const date = new Date(at);
        const month = date.getMonth() + 1;
        return (
            date.getFullYear() +
            "-" +
            (month < 10 ? "0" + month : month) +
            "-" +
            (date.getDate() < 10 ? "0" + date.getDate() : date.getDate())
        );
    }

    function hourLabel(hour) {
        if (!hour12) return (hour < 10 ? "0" : "") + hour + ":00";
        const suffix = hour < 12 ? "AM" : "PM";
        const h = hour % 12 === 0 ? 12 : hour % 12;
        return h + " " + suffix;
    }

    /** The hour with the most root sessions touched, or empty when there are none. */
    function peakHour(sessions) {
        const bins = new Array(24).fill(0);
        for (const session of sessions || []) {
            const time = (session && session.time) || {};
            const at = Number(time.updated || time.created) || 0;
            if (at <= 0) continue;
            const hour = new Date(at).getHours();
            if (hour >= 0 && hour < 24) bins[hour] += 1;
        }
        let best = -1;
        let most = 0;
        for (let hour = 0; hour < 24; hour += 1) {
            if (bins[hour] > most) {
                most = bins[hour];
                best = hour;
            }
        }
        return best < 0 ? "" : hourLabel(best);
    }

    function prettyModel(id) {
        return String(id || "")
            .replace(/[-_]/g, " ")
            .replace(/\b\w/g, (letter) => letter.toUpperCase());
    }

    function modelLabel(model) {
        if (!model) return "—";
        let name = "";
        try {
            const info = Models && typeof Models.Get === "function"
                ? Models.Get(model.providerID, model.id)
                : null;
            if (info && info.modelName) name = info.modelName;
        } catch (caught) {
            // The catalog is optional; fall back to the id.
        }
        if (!name) name = prettyModel(model.id);
        const variant = String(model.variant || "");
        // Two variants of one model are two rows; the variant is what tells them apart.
        return variant
            ? name + " · " + variant.charAt(0).toUpperCase() + variant.slice(1)
            : name;
    }

    function providerMark(providerId) {
        const id = String(providerId || "");
        if (id === "opencode-go") return "GO";
        return id.replace(/[^a-z0-9]/gi, "").slice(0, 2).toUpperCase() || "AI";
    }

    /** One recorded series' value at a moment, straight between its neighbouring points. */
    function seriesAt(points, at) {
        if (!points.length) return 0;
        if (at <= points[0].at) return points[0].value;
        for (let index = 1; index < points.length; index += 1) {
            const before = points[index - 1];
            const after = points[index];
            if (at <= after.at) {
                const span = Math.max(1, after.at - before.at);
                return before.value + ((at - before.at) / span) * (after.value - before.value);
            }
        }
        return points[points.length - 1].value;
    }

    /**
     * The month's window: where usage sits, and where this pace would leave it at the reset.
     * The wallet keeps no history, so the only measured points are the snapshots this plugin
     * saved while it ran; everything before the first of them is an estimate, and is drawn as one.
     */
    function monthWindow() {
        const monthly = go && go.monthly;
        const percent = monthly ? percentOf(monthly) : 0;
        const resetAt = monthly ? Date.parse(monthly.resetsAt) || 0 : 0;
        const now = Date.now();
        const start = resetAt ? resetAt - 30 * DAY_MS : now - 30 * DAY_MS;
        const elapsed = Math.max(0.25, (now - start) / DAY_MS);
        const left = resetAt ? Math.max(0, (resetAt - now) / DAY_MS) : 0;
        const average = percent / elapsed;
        const projected = Math.max(percent, Math.min(150, percent + average * left));
        const limitAt =
            average > 0.05 && percent < 100 && resetAt
                ? now + ((100 - percent) / average) * DAY_MS
                : 0;

        const recorded = historyPoints("monthly")
            .filter((point) => point.at >= start && point.at <= now)
            .map((point) => ({ at: point.at, value: point.monthly }));
        // The current reading is a real point too; without it the line would stop at the last save.
        if (recorded.length && now - recorded[recorded.length - 1].at > 60 * 1000) {
            recorded.push({ at: now, value: percent });
        }

        return {
            percent,
            resetAt,
            start,
            now,
            average,
            projected,
            crossing: limitAt && limitAt < resetAt ? limitAt : 0,
            recorded,
            firstReal: recorded.length ? recorded[0].at : 0,
        };
    }

    /** Usage so far in green, the rest of the month at this pace in amber, the limit at 100%. */
    function forecastChart(window) {
        const height = 168;
        const maxShare = 150;
        const columns = 220;
        const y = (share) =>
            Math.round((Math.max(0, Math.min(maxShare, share)) / maxShare) * (height - 1));
        const span = Math.max(1, window.resetAt - window.start);
        const measuredColumns = window.recorded.length
            ? ((window.now - window.firstReal) / span) * (columns - 1)
            : 0;
        const cells = [];
        for (let index = 0; index < columns; index += 1) {
            const at = window.start + (index / (columns - 1)) * span;
            if (at > window.now) {
                // A forecast is dashed: draw two columns, skip three.
                if (index % 4 === 0) {
                    cells.push(ui.col({ grow: 1, h: "full", justify: "end" }));
                    continue;
                }
                const share =
                    window.percent + ((at - window.now) / DAY_MS) * window.average;
                const level = y(share);
                cells.push(
                    ui.col({ grow: 1, h: "full", justify: "end" }, [
                        ui.box({ h: 1, w: "full", fill: "status-warning" }),
                        ui.box({ h: Math.max(0, level - 1), w: "full" }),
                    ]),
                );
                continue;
            }
            const measured = window.recorded.length > 0 && at >= window.firstReal;
            const share = measured
                ? seriesAt(window.recorded, at)
                : window.recorded.length
                  ? (window.recorded[0].value * (at - window.start)) /
                    Math.max(1, window.firstReal - window.start)
                  : (window.percent * (at - window.start)) /
                    Math.max(1, window.now - window.start);
            if (!measured) {
                // An estimate is dashed and unshaded, so it never passes for a measurement.
                if (index % 3 !== 0) {
                    cells.push(ui.col({ grow: 1, h: "full", justify: "end" }));
                    continue;
                }
                const level = y(share);
                cells.push(
                    ui.col({ grow: 1, h: "full", justify: "end" }, [
                        ui.box({ h: 1, w: "full", fill: "text-weaker", opacity: 0.9 }),
                        ui.box({ h: Math.max(0, level - 1), w: "full" }),
                    ]),
                );
                continue;
            }
            const level = y(share);
            cells.push(
                ui.col({ grow: 1, h: "full", justify: "end" }, [
                    ui.box({ h: 1, w: "full", fill: "status-success" }),
                    measuredColumns >= 4
                        ? ui.box({
                              h: Math.max(0, level - 1),
                              w: "full",
                              fill: "status-success",
                              opacity: 0.15,
                          })
                        : ui.box({ h: Math.max(0, level - 1), w: "full" }),
                    // A history shorter than a column still gets a visible reading.
                    measuredColumns < 4
                        ? ui.box({
                              w: 5,
                              h: 5,
                              radius: 3,
                              fill: "status-success",
                              pin: { left: -1, bottom: Math.max(0, level - 2) },
                          })
                        : null,
                ].filter(Boolean)),
            );
        }

        const labels = [];
        let highlight = -1;
        if (window.crossing) {
            highlight = Math.round(
                ((window.crossing - window.start) / span) * 4,
            );
            highlight = Math.max(0, Math.min(4, highlight));
        }
        for (let step = 0; step < 5; step += 1) {
            const at = window.start + (step / 4) * span;
            const text =
                step === highlight && window.crossing
                    ? shortDate(window.crossing).toUpperCase()
                    : shortDate(at).toUpperCase();
            labels.push(
                ui.text(text, {
                    size: 9,
                    weight: step === highlight ? "semibold" : "regular",
                    tabular: true,
                    color: step === highlight ? "status-warning" : "text-weaker",
                }),
            );
        }

        const grid = [0, 50, 100, 150].map((share) =>
            ui.box({
                h: 1,
                w: "full",
                pin: { left: 0, right: 0, bottom: y(share) },
                fill: "surface-3",
                opacity: share === 100 ? 0.9 : 0.45,
            }),
        );

        return ui.col({ gap: 6, w: "full" }, [
            ui.row({ gap: 10, w: "full" }, [
                ui.col({ w: 36, h: height, justify: "between" }, [
                    ui.text("150%", { size: 9, color: "text-weaker", tabular: true, textAlign: "end", w: "full" }),
                    ui.text("100%", { size: 9, color: "text-weaker", tabular: true, textAlign: "end", w: "full" }),
                    ui.text("50%", { size: 9, color: "text-weaker", tabular: true, textAlign: "end", w: "full" }),
                    ui.text("0%", { size: 9, color: "text-weaker", tabular: true, textAlign: "end", w: "full" }),
                ]),
                ui.box(
                    {
                        h: height,
                        grow: 1,
                        label:
                            "Monthly usage " +
                            Math.round(window.percent) +
                            "% " +
                            (window.recorded.length
                                ? "from recorded snapshots"
                                : "from the month average") +
                            ", forecast " +
                            Math.round(window.projected) +
                            "% at the reset",
                    },
                    [...grid, ui.row({ gap: 0, align: "end", h: "full", w: "full" }, cells)],
                ),
            ]),
            ui.row({ justify: "between", w: "full", pl: 46 }, labels),
        ]);
    }

    function legendItem(color, text, opacity) {
        return ui.row({ gap: 6, align: "center" }, [
            ui.box({ w: 3, h: 10, radius: 1.5, fill: color, opacity: opacity || 1 }),
            ui.text(text, { size: 10.5, color: "text-weak" }),
        ]);
    }

    function monthlyCard() {
        const window = monthWindow();
        const renew = window.resetAt ? dateOf(window.resetAt) : "not reported";
        const status = dashboardStatus();
        const pace = window.crossing
            ? "On pace to hit the limit " + shortDate(window.crossing)
            : "On pace to finish at " + Math.round(window.projected) + "%";
        return ui.col(
            {
                gap: 14,
                pad: 18,
                radius: 14,
                fill: "surface-1",
                border: "border-weak",
                w: "full",
            },
            [
                ui.row({ justify: "between", align: "start", gap: 16 }, [
                    ui.col({ gap: 5 }, [
                        ui.row({ gap: 10, align: "center" }, [
                            ui.text(
                                "Monthly " + Math.round(window.percent) + "% used",
                                { size: 22, weight: "semibold", color: "text-strong" },
                            ),
                            ui.row(
                                {
                                    gap: 5,
                                    align: "center",
                                    px: 8,
                                    py: 3,
                                    radius: 999,
                                    fill: "surface-2",
                                },
                                [
                                    ui.box({ w: 6, h: 6, radius: 3, fill: status.tone }),
                                    ui.text(status.text, {
                                        size: 10,
                                        weight: "medium",
                                        color: status.tone,
                                    }),
                                ],
                            ),
                        ]),
                        ui.row({ gap: 0, align: "center", wrap: true }, [
                            ui.text("Go usage · Renews " + renew + " · ", {
                                size: 11.5,
                                color: "text-weak",
                            }),
                            ui.text(pace, {
                                size: 11.5,
                                weight: window.crossing ? "medium" : "regular",
                                color: window.crossing ? "status-warning" : "text-weak",
                            }),
                        ]),
                    ]),
                    ui.button({
                        text: "My usage",
                        icon: "external",
                        variant: "outline",
                        size: "small",
                        label: "Open the OpenCode console on the web",
                        onPress: openConsole,
                    }),
                ]),
                forecastChart(window),
                ui.row({ justify: "between", align: "center", gap: 12, wrap: true }, [
                    ui.text(
                        "Averaging " + window.average.toFixed(1) + "% a day",
                        { size: 11, color: "text-weak", tabular: true },
                    ),
                    ui.row({ gap: 14, align: "center", wrap: true }, [
                        legendItem("status-success", "Measured"),
                        legendItem("text-weaker", "Estimate"),
                        legendItem("status-warning", "Forecast"),
                        legendItem("text-weaker", "Monthly limit"),
                    ]),
                ]),
            ],
        );
    }

    function kpi(name, value, size, color) {
        return ui.col(
            {
                gap: 4,
                pad: 13,
                radius: 12,
                fill: "surface-1",
                border: "border-weak",
                grow: 1,
                minW: 0,
            },
            [
                ui.text(name, { size: 10.5, color: "text-muted", noWrap: true }),
                ui.text(value, {
                    size: size || 19,
                    weight: "semibold",
                    tabular: true,
                    color: color || "text-strong",
                    noWrap: true,
                    truncate: true,
                    w: "full",
                }),
            ],
        );
    }

    function statsSection(stats) {
        if (!stats) {
            return ui.col(
                {
                    gap: 8,
                    pad: 18,
                    radius: 14,
                    fill: "surface-1",
                    border: "border-weak",
                    w: "full",
                },
                [
                    ui.text(statsError || "Scanning your sessions…", {
                        size: 12,
                        weight: "medium",
                        color: statsError ? "status-warning" : "text-strong",
                        wrap: true,
                    }),
                    ui.text(
                        statsError
                            ? "The wallet figures above still work; only the local activity is missing."
                            : "The first read takes a moment; this page fills in by itself.",
                        { size: 11, color: "text-weak", wrap: true },
                    ),
                ],
            );
        }
        const data = stats.data;
        const models = (data.models || [])
            .slice()
            .sort((a, b) => tokenCount(b.tokens) - tokenCount(a.tokens));
        const favorite = models.length ? modelLabel(models[0].model) : "—";
        // Subagent sessions are internal; the count the console shows is the root ones.
        const roots = Math.max(
            0,
            (Number(data.sessions) || 0) - (Number(data.subagents) || 0),
        );
        return ui.col({ gap: 10, w: "full" }, [
            ui.row({ gap: 10, w: "full" }, [
                kpi("Sessions", grouped(roots)),
                kpi("Prompts", grouped(data.prompts)),
                kpi("Total tokens", compact(tokenCount(data.tokens))),
            ]),
            ui.row({ gap: 10, w: "full" }, [
                kpi("Active days", grouped(data.activeDays)),
                kpi("Peak session hour", peakHour(stats.sessions) || "—", 17),
                kpi("Favorite model", favorite, 15),
            ]),
            ui.text(
                statsReading
                    ? "Refreshing session stats…"
                    : "Session stats as of " + clock(stats.at),
                { size: 10, color: "text-weaker", tabular: true },
            ),
        ]);
    }

    /** One cell per day, one column per week, shaded by that day's steps. */
    function heatmap(activity, range) {
        const steps = new Map();
        let earliest = 0;
        for (const entry of activity || []) {
            if (!entry || !entry.date) continue;
            const at = Date.parse(entry.date + "T00:00:00") || 0;
            steps.set(dayKey(at || 0), Number(entry.steps) || 0);
            if (at) {
                if (!earliest) earliest = startOfDay(at);
                else if (startOfDay(at) < earliest) earliest = startOfDay(at);
            }
        }
        const today = startOfDay(Date.now());
        let most = 0;
        for (const value of steps.values()) if (value > most) most = value;
        const levelOf = (value) => (!value || !most ? 0 : Math.min(4, Math.ceil((value / most) * 4)));

        // A week is one row of days, not a grid of weeks.
        if (range === "7") {
            const days = [];
            for (let offset = 6; offset >= 0; offset -= 1) {
                const at = today - offset * DAY_MS;
                const value = steps.get(dayKey(at)) || 0;
                const level = levelOf(value);
                days.push(
                    ui.box({
                        w: 26,
                        h: 26,
                        radius: 4,
                        fill: level ? "status-success" : "surface-3",
                        opacity: level ? 0.22 + level * 0.19 : 0.55,
                        label: dayKey(at) + " · " + grouped(value) + " steps",
                    }),
                );
            }
            return ui.row({ gap: 4, justify: "center", w: "full" }, days);
        }

        let from;
        if (range === "30") from = today - 29 * DAY_MS;
        else from = earliest ? Math.max(earliest, today - 181 * DAY_MS) : today - 181 * DAY_MS;
        // Weeks start on Monday, so the grid's rows read the same everywhere.
        const weekday = (new Date(from).getDay() + 6) % 7;
        from -= weekday * DAY_MS;

        const columns = Math.floor((today - from) / (7 * DAY_MS)) + 1;
        const cell = columns <= 8 ? 16 : columns <= 14 ? 13 : 11;
        const weeks = [];
        for (let week = from; week <= today; week += 7 * DAY_MS) {
            const days = [];
            for (let day = 0; day < 7; day += 1) {
                const at = week + day * DAY_MS;
                if (at > today) {
                    days.push(ui.box({ w: cell, h: cell, radius: 3 }));
                    continue;
                }
                const value = steps.get(dayKey(at)) || 0;
                const level = levelOf(value);
                days.push(
                    ui.box({
                        w: cell,
                        h: cell,
                        radius: 3,
                        fill: level ? "status-success" : "surface-3",
                        opacity: level ? 0.22 + level * 0.19 : 0.55,
                        label: dayKey(at) + " · " + grouped(value) + " steps",
                    }),
                );
            }
            weeks.push(ui.col({ gap: 3 }, days));
        }
        return ui.row({ gap: 3, align: "start", justify: "center", w: "full" }, weeks);
    }

    function heatScale() {
        const steps = [0, 1, 2, 3, 4].map((level) =>
            ui.box({
                w: 9,
                h: 9,
                radius: 2,
                fill: level ? "status-success" : "surface-3",
                opacity: level ? 0.22 + level * 0.19 : 0.55,
            }),
        );
        return ui.row({ gap: 5, align: "center" }, [
            ui.text("Less", { size: 9, color: "text-weaker" }),
            ...steps,
            ui.text("More", { size: 9, color: "text-weaker" }),
        ]);
    }

    function heatmapCard(stats) {
        const data = stats && stats.data;
        const tokens = data ? tokenCount(data.tokens) : 0;
        const books = Math.max(1, Math.round(tokens / LOTR_TOKENS));
        return ui.col(
            {
                gap: 12,
                pad: 16,
                radius: 14,
                fill: "surface-1",
                border: "border-weak",
                w: "full",
            },
            [
                heatmap(data ? data.activity : [], dashRange),
                ui.row({ justify: "end", w: "full" }, [heatScale()]),
                ui.text(
                    data
                        ? "You've used ~" +
                              grouped(books) +
                              "× more tokens than The Lord of the Rings."
                        : "Reading your activity…",
                    { size: 11, color: "text-weak", wrap: true },
                ),
            ],
        );
    }

    function rankBadge(rank) {
        return ui.box(
            {
                w: 22,
                h: 22,
                radius: 11,
                center: true,
                fill: rank === 1 ? "accent" : "surface-3",
            },
            [
                ui.text(String(rank), {
                    size: 10.5,
                    weight: "bold",
                    color: rank === 1 ? "text-on-accent" : "text-weak",
                }),
            ],
        );
    }

    function modelsSection(stats) {
        if (!stats) {
            return statsSection(null);
        }
        const data = stats.data;
        const models = (data.models || [])
            .slice()
            .sort((a, b) => tokenCount(b.tokens) - tokenCount(a.tokens));
        const total = models.reduce((sum, entry) => sum + tokenCount(entry.tokens), 0) || 1;
        const shown = models.slice(0, 6);
        const rows = [];
        shown.forEach((entry, index) => {
            const percent = Math.round((tokenCount(entry.tokens) / total) * 100);
            rows.push(
                ui.row({ gap: 12, align: "center", w: "full", py: 10 }, [
                    rankBadge(index + 1),
                    ui.box(
                        {
                            w: 30,
                            h: 30,
                            radius: 8,
                            center: true,
                            fill: "surface-2",
                            border: "border-weak",
                        },
                        [
                            ui.text(providerMark(entry.model && entry.model.providerID), {
                                size: 9,
                                weight: "bold",
                                color: "text-weak",
                            }),
                        ],
                    ),
                    ui.col({ gap: 2, grow: 1, minW: 0 }, [
                        ui.text(modelLabel(entry.model), {
                            size: 14,
                            weight: "medium",
                            color: "text-strong",
                            truncate: true,
                            w: "full",
                        }),
                        ui.text(
                            grouped(tokenCount(entry.tokens)) +
                                " tokens · " +
                                grouped(entry.steps) +
                                " requests",
                            { size: 10.5, color: "text-weaker", tabular: true },
                        ),
                    ]),
                    ui.text(percent + "%", {
                        size: 14,
                        weight: "semibold",
                        tabular: true,
                        color: "text-strong",
                    }),
                ]),
            );
            if (index < shown.length - 1) rows.push(ui.divider({}));
        });

        return ui.col({ gap: 14, w: "full" }, [
            ui.col(
                {
                    gap: 4,
                    pad: 18,
                    radius: 14,
                    fill: "surface-1",
                    border: "border-weak",
                    w: "full",
                },
                [
                    ui.row({ justify: "between", align: "center" }, [
                        ui.text("Models", { size: 16, weight: "semibold", color: "text-strong" }),
                        ui.text("Most used this period", { size: 11, color: "text-weak" }),
                    ]),
                    ui.col({ gap: 0, w: "full" }, rows),
                ],
            ),
            ui.col(
                {
                    gap: 0,
                    pad: 16,
                    radius: 14,
                    fill: "surface-1",
                    border: "border-weak",
                    w: "full",
                },
                [
                    ui.row({ justify: "between", align: "center", py: 6 }, [
                        ui.text("Requests", { size: 12.5, color: "text-weak" }),
                        ui.text(grouped(data.steps), {
                            size: 14,
                            weight: "semibold",
                            tabular: true,
                            color: "text-strong",
                        }),
                    ]),
                    ui.divider({}),
                    ui.row({ justify: "between", align: "center", py: 6 }, [
                        ui.text("Tokens", { size: 12.5, color: "text-weak" }),
                        ui.text(compact(tokenCount(data.tokens)), {
                            size: 14,
                            weight: "semibold",
                            tabular: true,
                            color: "text-strong",
                        }),
                    ]),
                ],
            ),
        ]);
    }

    function windowTile(key, name) {
        const value = go && go[key];
        const percent = Math.round(percentOf(value));
        const at = value ? Date.parse(value.resetsAt) || 0 : 0;
        const color = toneOf(value);
        return ui.col(
            {
                gap: 6,
                pad: 13,
                radius: 12,
                fill: "surface-1",
                border: "border-weak",
                grow: 1,
                minW: 0,
            },
            [
                ui.text(name, { size: 11, color: "text-muted", noWrap: true }),
                ui.row({ justify: "between", align: "end", gap: 8 }, [
                    ui.text(percent + "%", {
                        size: 18,
                        weight: "semibold",
                        tabular: true,
                        color,
                    }),
                    ui.text(at ? countdown(at) : "—", {
                        size: 10,
                        color: "text-weaker",
                        tabular: true,
                    }),
                ]),
                meter(percent, color),
            ],
        );
    }

    function chipGroup(options, active, onPick) {
        return ui.row({ gap: 2, pad: 2, radius: 9, fill: "surface-2" }, options.map(([value, text]) =>
            ui.button({
                text,
                variant: value === active ? "contrast" : "ghost",
                size: "small",
                onPress: () => onPick(value),
            }),
        ));
    }

    function dashboardTabs() {
        return ui.row({ justify: "between", align: "center", gap: 12, w: "full" }, [
            chipGroup(
                [
                    ["overview", "Overview"],
                    ["models", "Models"],
                ],
                dashTab,
                (tab) => {
                    dashTab = tab;
                    changed.Fire();
                },
            ),
            dashTab === "overview"
                ? chipGroup(RANGES, dashRange, (range) => {
                      dashRange = range;
                      changed.Fire();
                      loadStats();
                  })
                : null,
        ]);
    }

    /** The full panel the composer and titlebar pills open. */
    function dashboard() {
        const isStale = stale();
        const stats = statsFor();
        const percent = go ? Math.round(percentOf(go.monthly)) : 0;
        const minutes = Math.max(1, Math.round(pollingSeconds() / 60));

        const header = ui.row({ justify: "between", align: "center", gap: 16 }, [
            ui.row({ gap: 12, align: "center" }, [
                markTile(38, percent),
                ui.col({ gap: 2 }, [
                    ui.text("OpenCode Go", { size: 18, weight: "semibold", color: "text-strong" }),
                    ui.text(
                        go ? "This month · " + percent + "% used" : "Waiting for the wallet",
                        { size: 12, color: "text-weak" },
                    ),
                ]),
            ]),
            ui.row({ gap: 8, align: "center" }, [
                ui.row(
                    { gap: 6, align: "center", px: 9, py: 5, radius: 999, fill: "surface-2" },
                    [
                        ui.box({
                            w: 6,
                            h: 6,
                            radius: 3,
                            fill: isStale ? "status-warning" : "status-success",
                        }),
                        ui.text(
                            statsReading
                                ? "Scanning sessions"
                                : isStale
                                  ? "Stale snapshot"
                                  : "Auto refresh · " + minutes + "m",
                            { size: 10, color: "text-muted", tabular: true },
                        ),
                    ],
                ),
                ui.iconButton({
                    icon: "refresh",
                    variant: "ghost",
                    size: "small",
                    label: "Refresh usage",
                    onPress: refreshNow,
                }),
                ui.iconButton({
                    icon: "settings",
                    variant: "ghost",
                    size: "small",
                    label: "Open Go budget settings",
                    onPress: openSettings,
                }),
            ]),
        ]);

        const children = [header, dashboardTabs()];
        if (dashTab === "models") {
            children.push(modelsSection(stats));
        } else {
            children.push(monthlyCard());
            children.push(statsSection(stats));
            children.push(heatmapCard(stats));
            children.push(
                ui.row({ gap: 10, w: "full" }, WINDOWS.map(([key, name]) => windowTile(key, name))),
            );
        }

        children.push(
            ui.row({ justify: "between", align: "center", gap: 8 }, [
                ui.text(
                    snapshotAt
                        ? (isStale ? "Stale · " : "Updated ") +
                              (isStale ? dayOf(snapshotAt) : clock(snapshotAt))
                        : "Never updated",
                    { size: 10, color: isStale ? "status-warning" : "text-faint", tabular: true },
                ),
                ui.row({ gap: 4, align: "center" }, [
                    ui.button({
                        text: "Manage plan",
                        icon: "external",
                        variant: "outline",
                        size: "small",
                        label: "Open the OpenCode console on the web",
                        onPress: openConsole,
                    }),
                    ui.button({
                        text: "Refresh",
                        variant: "ghost",
                        size: "small",
                        onPress: refreshNow,
                    }),
                ]),
            ]),
        );

        return ui.col({ gap: 16, pad: 20, h: "full", scrollY: true }, children);
    }

    function safeDashboard() {
        try {
            return dashboard();
        } catch (caught) {
            return ui.col({ gap: 6, pad: 20 }, [
                ui.text("The Go dashboard could not draw", {
                    size: 13,
                    weight: "semibold",
                    color: "status-danger",
                }),
                ui.text(message(caught), { size: 11, color: "text-weak", wrap: true }),
            ]);
        }
    }

    function openDashboard() {
        closeChrome();
        Dialog.Open("dashboard");
        loadStats(true);
        if (!snapshotAt || Date.now() - snapshotAt > FRESH_MS) refreshNow();
    }

    function version() {
        return (
            changed.Version() +
            ":" +
            tick.Version() +
            ":" +
            settingsValue.Version() +
            ":" +
            historyValue.Version() +
            ":" +
            statsValue.Version()
        );
    }

    function startTicker() {
        if (ticker || disposed) return;
        const loop = () => {
            if (disposed) return;
            ticker = task.delay(TICK_SECONDS, () => {
                ticker = null;
                if (disposed) return;
                tick.Fire();
                loop();
            });
        };
        loop();
    }

    function marker() {
        const percent = Math.round(percentOf(go && go.monthly));
        if (go && settings().marker === "ring") {
            return ui.progressCircle({
                percentage: percent,
                appearance: "compact",
                size: 14,
                strokeWidth: 2,
                track: "surface-3",
                progress: toneOf(go.monthly),
                label: "Go " + percent + "% this month",
            });
        }
        return ui.box({
            w: 7,
            h: 7,
            radius: 4,
            fill: tone(),
            label: go ? "Go " + percent + "% this month" : "Go usage unavailable",
        });
    }

    ctx.AddSlot({
        id: "header",
        at: "session.header",
        order: 11,
        render: (view, props) => {
            if (props.directory) directory = props.directory;
            const text = label();
            if (!text) return null;
            return view.Memo("go-budget", text + ":" + tone() + ":" + settings().marker, () =>
                ui.row({ align: "center", gap: 6 }, [
                    // Header slots only take presses on controls, so the button carries the press
                    // and the marker carries the status color.
                    marker(),
                    ui.button({
                        key: "go-budget-badge",
                        text,
                        variant: "outline",
                        size: "small",
                        // Run on mouse-down, as the host's own dropdown triggers do, so the
                        // release does not land on the open popover.
                        menuTrigger: true,
                        label: "OpenCode Go usage: " + text,
                        onPress: show,
                    }),
                ]),
            );
        },
    });

    if (canPopover) {
        ctx.AddPopover({
            id: "usage",
            title: "OpenCode Go usage",
            width: 340,
            render: (view) =>
                view.Memo("go-usage", version(), () =>
                    safeReport({
                        fill: "surface-1",
                        shadow: "floating",
                        radius: 8,
                        pad: 14,
                    }),
                ),
        });
    }

    if (typeof ctx.AddComposerPill === "function") {
        const handle = ctx.AddComposerPill({
            id: "usage",
            order: 20,
            show: (props) => {
                if (props.directory) directory = props.directory;
                if (!go || !settings().composerPill) return null;
                return {
                    label: label(),
                    icon: reading || spinTimer ? "spinner" : ringIcon(percentOf(go.monthly)),
                    tone: pillTone(),
                    title: "OpenCode Go usage: open the dashboard",
                };
            },
            run: () => openDashboard(),
        });
        if (handle) dynamic.push(handle);
    }

    if (typeof ctx.AddTitlebarItem === "function") {
        const handle = ctx.AddTitlebarItem({
            id: "usage",
            show: () => {
                if (!go || !settings().titlebar) return null;
                const percent = Math.round(percentOf(go.monthly));
                return {
                    label: percent + "%",
                    title: "OpenCode Go usage: " + percent + "% this month. Open the dashboard",
                    icon: reading || spinTimer ? "spinner" : ringIcon(percent),
                };
            },
            run: () => openDashboard(),
        });
        if (handle) dynamic.push(handle);
    }

    ctx.AddDialog({
        id: "report",
        title: "OpenCode Go usage",
        size: "normal",
        render: (view) => view.Memo("go-report", version(), () => safeReport()),
    });

    ctx.AddDialog({
        id: "dashboard",
        title: "OpenCode Go",
        size: "x-large",
        render: (view) =>
            view.Memo("go-dashboard", version() + ":" + dashTab + ":" + dashRange, () => safeDashboard()),
    });

    if (typeof ctx.AddSettingsPage === "function") {
        ctx.AddSettingsPage({
            id: SETTINGS_PAGE,
            title: "Go budget",
            description: "The OpenCode Go subscription's windows and where they show.",
            icon: "window-analytics",
            entries: [
                {
                    id: "go-budget.marker",
                    title: "Header marker",
                    description: "Ring or dot beside the Go pill",
                    keywords: "go usage badge ring dot",
                },
                {
                    id: "go-budget.time",
                    title: "Time format",
                    description: "12-hour or 24-hour clock in the card",
                    keywords: "go usage time clock 12 24 hour am pm",
                },
                {
                    id: "go-budget.pill",
                    title: "Composer pill",
                    description: "GO above the composer",
                    keywords: "go usage composer pill",
                },
                {
                    id: "go-budget.titlebar",
                    title: "Titlebar pill",
                    description: "GO at the titlebar's end",
                    keywords: "go usage titlebar",
                },
                {
                    id: "go-budget.meter",
                    title: "Model picker meter",
                    description: "A Go usage meter in the model picker header",
                    keywords: "go usage model picker meter",
                },
                {
                    id: "go-budget.history",
                    title: "Usage history",
                    description: "A week of snapshots and a sparkline per window",
                    keywords: "go usage history sparkline chart",
                },
                {
                    id: "go-budget.pace",
                    title: "Pace estimate",
                    description: "The projected share or time to the limit",
                    keywords: "go usage pace projection estimate trend forecast",
                },
                {
                    id: "go-budget.warn",
                    title: "Warning at",
                    description: "The marker turns yellow",
                    keywords: "go usage warning threshold",
                },
                {
                    id: "go-budget.critical",
                    title: "Critical at",
                    description: "The marker turns red",
                    keywords: "go usage critical threshold",
                },
                {
                    id: "go-budget.refresh",
                    title: "Refresh every",
                    description: "How often the pill checks",
                    keywords: "go usage refresh interval poll",
                },
            ],
            renderActions: (view) =>
                ui.button({
                    text: "Manage plan",
                    icon: "external",
                    variant: "ghost",
                    size: "small",
                    label: "Open the OpenCode console on the web",
                    onPress: openConsole,
                }),
            render: (view) =>
                view.Memo("go-budget-settings", settingsValue.Version(), () => {
                    const config = settings();
                    return ui.col({ gap: 20 }, [
                        ui.settingsList({ title: "Display" }, [
                            ui.settingsRow(
                                {
                                    id: "go-budget.marker",
                                    title: "Header marker",
                                    description:
                                        "The ring shows this month's share; the dot shows only its tone.",
                                },
                                ui.select({
                                    key: "go-budget.marker",
                                    value: config.marker,
                                    options: MARKER_OPTIONS,
                                    onChange: (event) => setSetting({ marker: event.value }),
                                }),
                            ),
                            ui.settingsRow(
                                {
                                    id: "go-budget.time",
                                    title: "Time format",
                                    description:
                                        "Show reset times on a 12-hour clock (6:10 PM) instead of 24-hour (18:10).",
                                },
                                ui.select({
                                    key: "go-budget.time",
                                    value: config.timeFormat,
                                    options: TIME_OPTIONS,
                                    onChange: (event) =>
                                        setSetting({ timeFormat: event.value === "12" ? "12" : "24" }),
                                }),
                            ),
                            ui.settingsRow(
                                {
                                    id: "go-budget.pill",
                                    title: "Composer pill",
                                    description: "Show GO above the composer as well as in the header.",
                                },
                                ui.switch({
                                    checked: config.composerPill,
                                    onChange: (event) =>
                                        setSetting({ composerPill: !!event.checked }),
                                }),
                            ),
                            ui.settingsRow(
                                {
                                    id: "go-budget.titlebar",
                                    title: "Titlebar pill",
                                    description: "Show GO at the titlebar's end in every window.",
                                },
                                ui.switch({
                                    checked: config.titlebar,
                                    onChange: (event) => setSetting({ titlebar: !!event.checked }),
                                }),
                            ),
                            ui.settingsRow(
                                {
                                    id: "go-budget.meter",
                                    title: "Model picker meter",
                                    description:
                                        "Show this month's share beside the OpenCode Go heading in the model picker.",
                                },
                                ui.switch({
                                    checked: config.modelMeter,
                                    onChange: (event) =>
                                        setSetting({ modelMeter: !!event.checked }),
                                }),
                            ),
                            ui.settingsRow(
                                {
                                    id: "go-budget.history",
                                    title: "Usage history",
                                    description:
                                        "Keep a week of snapshots and chart them under This week, This month and the dashboard.",
                                },
                                ui.switch({
                                    checked: config.history,
                                    onChange: (event) => setSetting({ history: !!event.checked }),
                                }),
                            ),
                            ui.settingsRow(
                                {
                                    id: "go-budget.pace",
                                    title: "Pace estimate",
                                    description:
                                        "Project the share, or the time to the limit, under each graph.",
                                },
                                ui.switch({
                                    checked: config.pace,
                                    onChange: (event) => setSetting({ pace: !!event.checked }),
                                }),
                            ),
                        ]),
                        ui.settingsList({ title: "Limits" }, [
                            ui.settingsRow(
                                {
                                    id: "go-budget.warn",
                                    title: "Warning at",
                                    description: "The marker turns yellow at this share.",
                                },
                                ui.select({
                                    key: "go-budget.warn",
                                    value: String(config.warnPercent),
                                    options: WARN_OPTIONS,
                                    onChange: (event) =>
                                        setSetting({ warnPercent: Number(event.value) }),
                                }),
                            ),
                            ui.settingsRow(
                                {
                                    id: "go-budget.critical",
                                    title: "Critical at",
                                    description:
                                        "The marker turns red, and the card warns and toasts, at this share.",
                                },
                                ui.select({
                                    key: "go-budget.critical",
                                    value: String(config.criticalPercent),
                                    options: CRITICAL_OPTIONS,
                                    onChange: (event) =>
                                        setSetting({ criticalPercent: Number(event.value) }),
                                }),
                            ),
                            ui.settingsRow(
                                {
                                    id: "go-budget.refresh",
                                    title: "Refresh every",
                                    description:
                                        "The pill checks again at this interval, and every minute near the limit.",
                                },
                                ui.select({
                                    key: "go-budget.refresh",
                                    value: String(config.refreshMinutes),
                                    options: REFRESH_OPTIONS,
                                    onChange: (event) =>
                                        setSetting({ refreshMinutes: Number(event.value) }),
                                }),
                            ),
                        ]),
                    ]);
                }),
        });
    }

    ctx.AddCommand({
        id: "report",
        title: "Go budget: usage",
        description: "The OpenCode Go subscription's windows",
        keywords: "go usage quota budget limits subscription",
        group: "Go",
        order: 20,
        section: "general",
        bind: "mod+alt+g",
        slash: { name: "budget" },
        run: () => {
            Dialog.Open("report");
            if (!snapshotAt || Date.now() - snapshotAt > FRESH_MS) refreshNow();
        },
    });

    settingsValue.Changed.Connect(() => {
        if (disposed) return;
        applySettings();
        publish();
    });

    // The server is not always up when the window opens; a connection is the first good moment.
    const connected = Server.Connected;
    if (connected && typeof connected.Connect === "function") {
        connected.Connect((up) => {
            if (!up || disposed) return;
            attempts = 0;
            stop();
            task.spawn(cycle);
        });
    }

    // Coming back to the window is when the numbers are most likely to be stale.
    if (ctx.FocusChanged && typeof ctx.FocusChanged.Connect === "function") {
        ctx.FocusChanged.Connect((focused) => {
            if (!focused || disposed) return;
            if (readAt && Date.now() - readAt < 60 * 1000) return;
            attempts = 0;
            task.spawn(cycle);
        });
    }

    warmStart();
    applySettings();
    startTicker();
    task.spawn(cycle);




});