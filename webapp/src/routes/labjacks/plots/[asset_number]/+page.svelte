<script lang="ts">
    import { onMount, onDestroy, untrack } from "svelte";
    import { replaceState } from "$app/navigation";
    import { page } from "$app/stores";
    import { env } from "$env/dynamic/public";
    import { configStore, readSession, sharedConnection } from "$lib/config-store";
    import type { NatsService } from "$lib/nats.svelte";
    import type { NatsConnection } from "@nats-io/nats-core";
    import { hasNatsCamera } from "$lib/camera";
    import { cameraVideoPrefix } from "$lib/subjects";
    import ExportDialog from "$lib/components/ExportDialog.svelte";
    import ScopePlot from "$lib/components/ScopePlot.svelte";
    import { inputSummary, type LabJackConfig } from "$lib/labjack-config";
    import { parseAssetNumberParam } from "$lib/plot/route";
    import { seedManualYLimits, type YRange } from "$lib/plot/axis";
    import { connectionColorClass, connectionLabel, type LiveConnectionState } from "$lib/plot/connection";
    import {
        WINDOW_PRESETS_SEC,
        isTriggerMode,
        pickInitialPlotChannels,
        plotChannelLimit,
        streamProblemText,
        togglePlotSelection,
        windowSupported,
        type ChannelPlotMode
    } from "$lib/plot/channel";
    import type { ChannelView } from "$lib/plot/channel-view.svelte";
    import { ExportJob } from "$lib/plot/export-job.svelte";
    import { LiveFeed } from "$lib/plot/live-feed.svelte";
    import { viewRateHz } from "$lib/view-stream";
    import {
        DEFLECTION_UNIT,
        captureDipFit,
        deflectionAvailable,
        deflectionTrace
    } from "$lib/plot/quantity";
    import { formatClock, valueStats, type PlotAxis, type PlotSeries } from "$lib/plot/render";
    import type { DipFitResult } from "$lib/dip-fit";
    import { scopeStatusText } from "$lib/plot/scope.svelte";
    import { plotChannels, type PlotChannel } from "$lib/plot/units";
    import { decodePlotState, encodePlotState, type PlotUrlState } from "$lib/plot/url-state";

    /**
     * Decoding time allowed per animation frame, in ms. At least one batch per channel
     * is always decoded; what does not fit stays queued, in order, for the next frame.
     */
    const FRAME_DECODE_BUDGET_MS = 8;
    /** Decoding time allowed per run of the background timer, in ms. */
    const BACKGROUND_DECODE_BUDGET_MS = 50;
    /**
     * Period of the fallback timer that keeps decoding while the browser runs no
     * animation frames (a background tab), in ms.
     */
    const BACKGROUND_PUMP_INTERVAL_MS = 1000;
    /** How long the settings rest before they are written to the URL, in ms. */
    const URL_WRITE_DELAY_MS = 250;
    /** Mode buttons of the toolbar, with their keyboard shortcut. */
    const MODES: { mode: ChannelPlotMode; label: string; key: string }[] = [
        { mode: "free_run", label: "Run", key: "r" },
        { mode: "trigger_normal", label: "Normal", key: "n" },
        { mode: "trigger_single", label: "Single", key: "s" }
    ];

    /**
     * `asset_number` route parameter. Always a non-negative integer: `+page.ts` answers
     * any other value with a 404 before the page loads.
     */
    let assetNumber = $state<number>(0);
    /**
     * Live subscriptions, channel state and connection state of the plotted LabJack
     * (see `LiveFeed`); `null` until its config is loaded. Replaced, never mutated.
     */
    let feed = $state.raw<LiveFeed | null>(null);
    /** Config of the plotted LabJack. */
    const labjackConfig = $derived(feed?.config ?? null);
    let loading = $state<boolean>(true);
    let error = $state<string>("");
    /**
     * What the error banner offers: `retry` (loading again can succeed) or `login` (no
     * login data in this tab). An invalid asset number never gets here: `+page.ts`
     * answers it with a 404.
     */
    let errorAction = $state<"retry" | "login">("retry");
    /** True while {@link reconnect} waits for a new shared connection. */
    let reconnecting = $state<boolean>(false);
    /**
     * Incremented by each {@link loadLabJackConfig} or {@link reconnect} call and in
     * `onDestroy`; older calls see they are stale and change nothing.
     */
    let loadGeneration = 0;
    /**
     * Connection state shown in the header: the feed's
     * once there is one, `connecting` while the page loads or reconnects, and
     * `disconnected` otherwise (no login, no connection, or no config to subscribe to).
     */
    const connectionState = $derived<LiveConnectionState>(
        feed && !reconnecting ? feed.connection : loading || reconnecting ? "connecting" : "disconnected"
    );
    /**
     * The open download dialog: the config it was opened for (kept apart from the
     * feed's, so the dialog and a running export survive a reload of the page's
     * config), the channels ticked at first, the ranges of its presets, and its
     * export. `null` when closed.
     */
    let exportDialog = $state.raw<{
        config: LabJackConfig;
        channels: number[];
        ranges: { screen: { start: number; end: number }; capture: { start: number; end: number } | null; captureLabel?: string };
        initial?: "screen" | "capture";
        job: ExportJob;
    } | null>(null);
    /** Most channels plotted at once: `PUBLIC_MAX_PLOT_CHANNELS`, else no limit. */
    const maxPlotChannels = plotChannelLimit(env.PUBLIC_MAX_PLOT_CHANNELS);
    /** Channels chosen for plotting, at most {@link maxPlotChannels}. Only these are received. */
    let selectedPlotChannels = $state<Set<number>>(new Set());
    /** True when the server relays a camera (`PUBLIC_CAMERA=1`, see `routes/camera`). */
    const serverCamera = env.PUBLIC_CAMERA === "1";
    /** The box's camera over NATS, once its `camera` service has answered. */
    let natsCamera = $state<{ connection: NatsConnection; prefix: string } | null>(null);
    /** True when there is a camera to show: the server's, else the box's. */
    const cameraAvailable = $derived(serverCamera || natsCamera !== null);
    /** Whether the camera is shown; it streams only while shown. */
    let showCamera = $state<boolean>(false);
    /** Stacked rows chosen by the user; channels with different units are always stacked. */
    let stackedChosen = $state<boolean>(false);
    /** The plot, asked for the Y range on screen when autoscale is turned off. */
    let plot = $state<ReturnType<typeof ScopePlot> | undefined>();
    /** Whether the plot shows its two time cursors. */
    let showCursors = $state<boolean>(false);
    /** The Y scale popover, closed by Escape and by a press outside it. */
    let yScale = $state<HTMLDetailsElement | undefined>();

    /** Mode, time window, trigger and capture shared by all channels. */
    const scope = $derived(feed?.scope ?? null);
    /** Every enabled channel, for the rail. */
    const channels = $derived(labjackConfig ? plotChannels(labjackConfig.sensor_settings) : []);
    /** The shown channels with their state, in rail order. */
    const shown = $derived(
        channels.flatMap((channel) => {
            const view = selectedPlotChannels.has(channel.channel) ? feed?.views.get(channel.channel) : undefined;
            return view ? [{ ...channel, view }] : [];
        })
    );
    const triggerMode = $derived(scope !== null && isTriggerMode(scope.mode));
    /** The trigger source and its unit, for the level input. */
    const source = $derived(shown.find((channel) => channel.channel === scope?.source));
    /** The capture on screen: a stored one being viewed, else the acquisition's; `null` for live traces. */
    const frame = $derived(scope?.viewed ?? scope?.frame ?? null);
    /** True while a stored capture is on screen instead of the acquisition. */
    const viewing = $derived(scope?.viewed != null);
    /** The channels on screen: those of the stored capture while one is viewed, else the shown ones. */
    const onScreen = $derived(
        scope?.viewed
            ? channels.flatMap((channel) => {
                  const view = scope.viewed?.data.has(channel.channel) ? feed?.views.get(channel.channel) : undefined;
                  return view ? [{ ...channel, view }] : [];
              })
            : shown
    );
    /** True when the capture on screen is complete: a stored one, or the acquisition's once settled. */
    const complete = $derived(viewing || scope?.status === "triggered" || scope?.status === "held");
    /** Whether the Deflection button can be chosen (see `deflectionAvailable`). */
    const canDeflect = $derived(scope !== null && deflectionAvailable(triggerMode, scope.windowSec));
    /** Whether geophone channels are drawn as deflection where the capture allows it. */
    const deflectionChosen = $derived(scope?.quantity === "deflection" && (canDeflect || viewing));
    /**
     * Fitted deflection of every geophone channel of a complete capture where a dip
     * fits, for the tiles and the plot. Worked out once per capture, one channel per
     * task so the page stays responsive (a fit takes up to a few hundred ms).
     */
    let deflections = $state.raw(new Map<number, DipFitResult>());
    /** What the fits depend on: the capture and the geophone channels on screen. */
    const fitKey = $derived(
        frame && complete ? onScreen.filter((channel) => channel.geophone).map((channel) => channel.channel).join(",") : null
    );
    $effect(() => {
        const key = fitKey;
        const capture = frame;
        deflections = new Map();
        if (key === null || !capture) return;
        const jobs = untrack(() => onScreen.filter((channel) => channel.geophone));
        const result = new Map<number, DipFitResult>();
        let timer = 0;
        const next = (index: number) => {
            const job = jobs[index];
            if (!job) return;
            const { filter, correction } = job.view;
            const fit = correction
                ? captureDipFit(capture.data.get(job.channel) ?? [], correction, filter?.showFiltered ? filter.plan : null)
                : null;
            if (fit) {
                result.set(job.channel, fit);
                deflections = new Map(result);
            }
            timer = window.setTimeout(() => next(index + 1), 0);
        };
        timer = window.setTimeout(() => next(0), 0);
        return () => window.clearTimeout(timer);
    });
    /** The deflection traces the plot draws instead of velocity, by channel. */
    const deflectionTraces = $derived.by(() => {
        const result = new Map<number, PlotSeries["data"]>();
        if (!frame || !deflectionChosen) return result;
        for (const [channel, fit] of deflections) result.set(channel, deflectionTrace(frame.data.get(channel) ?? [], fit.curve));
        return result;
    });
    /** Time axis of the plot: the capture while there is one, else the live window. */
    const axis = $derived<PlotAxis>(
        frame ? { kind: "capture", ...frame } : { kind: "live", windowSec: scope?.windowSec ?? 1 }
    );
    /** Each channel's values as acquired: its part of the capture, else its live snapshot. */
    const acquired = $derived(
        onScreen.map(({ view, ...channel }) => ({
            ...channel,
            data: frame ? (frame.data.get(channel.channel) ?? []) : view.liveData,
            yRange: view.yRange
        }))
    );
    /** The traces: as acquired, or a geophone's deflection (in µm, autoscaled) when chosen. */
    const series = $derived<PlotSeries[]>(
        acquired.map((trace) => {
            const deflected = deflectionTraces.get(trace.channel);
            return deflected ? { ...trace, unit: DEFLECTION_UNIT, data: deflected, yRange: null } : trace;
        })
    );
    /** One row per channel: chosen, or forced because the traces differ in unit. */
    const mixedUnits = $derived(series.some((trace) => trace.unit !== series[0].unit));
    const stacked = $derived(stackedChosen || mixedUnits);
    /**
     * Tile of each channel, from its values as acquired: the peak of the capture in a
     * trigger mode or of a stored capture, the minimum and maximum of the window in
     * free run. A geophone with a complete capture also gets its peak deflection.
     */
    const tiles = $derived(
        acquired.map((trace) => {
            const newest = trace.data[trace.data.length - 1]?.timestamp ?? 0;
            const peaks = triggerMode || viewing;
            const stats =
                axis.kind === "capture"
                    ? valueStats(trace.data, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY)
                    : valueStats(trace.data, newest - axis.windowSec * 1000, newest);
            const text = !stats || (peaks && axis.kind === "live")
                ? "—"
                : peaks
                    ? stats.peak.toFixed(3)
                    : `${stats.min.toFixed(3)} / ${stats.max.toFixed(3)}`;
            const peak = deflections.get(trace.channel)?.peak ?? null;
            const deflection = peak === null ? null : peak >= 100 ? peak.toFixed(0) : peak >= 1 ? peak.toPrecision(3) : peak.toFixed(3);
            return { ...trace, text, peaks, deflection };
        })
    );
    /**
     * What the Y control edits: one entry per row of the plot. In overlay the one
     * entry sets the limits of every shown channel.
     */
    const yTargets = $derived<{ channel: PlotChannel; views: ChannelView[] }[]>(
        stacked
            ? onScreen.map(({ view, ...channel }) => ({ channel, views: [view] }))
            : onScreen.length > 0
                ? [{ channel: onScreen[0], views: onScreen.map((entry) => entry.view) }]
                : []
    );

    /** What decides which config is plotted: the `asset_number` and `key` of the URL. */
    const route = $derived(`${$page.params.asset_number}|${$page.url.searchParams.get("key") ?? ""}`);

    /**
     * Reads `asset_number` and `key` from the URL and loads the config. Runs again when
     * one of the two changes, not when the page writes its settings into the query.
     */
    $effect(() => {
        route;
        untrack(() => {
            assetNumber = parseAssetNumberParam($page.params.asset_number) ?? Number.NaN;
            loadLabJackConfig();
        });
    });

    /**
     * Mirrors the screen's settings into the URL query (see `url-state.ts`), so the
     * address opens the same screen. The entry in the browser history is replaced, once
     * the settings have rested for {@link URL_WRITE_DELAY_MS}; nothing is added to it.
     */
    $effect(() => {
        if (!scope || !feed || loading) return;
        const state: PlotUrlState = {
            channels: shown.map((channel) => channel.channel),
            mode: scope.mode,
            windowSec: scope.windowSec,
            source: scope.source,
            edge: scope.trigger.type,
            level: scope.trigger.level,
            position: scope.trigger.preTriggerPercent,
            stacked: stackedChosen,
            quantity: scope.quantity
        };
        const timer = setTimeout(() => {
            const url = new URL(window.location.href);
            const search = encodePlotState(state, url.searchParams).toString();
            if (search === url.searchParams.toString()) return;
            url.search = search;
            try {
                replaceState(url, $page.state);
            } catch (err) {
                // The router is not ready; the next change writes the URL.
                console.debug("Could not update the URL:", err);
            }
        }, URL_WRITE_DELAY_MS);
        return () => clearTimeout(timer);
    });

    /**
     * Loads the config for {@link assetNumber} and starts the live feed.
     *
     * Uses the session's shared connection. When the config store still holds the
     * `key` query parameter's config from the list page and its `asset_number`
     * matches, the page subscribes from that copy at once and checks it against KV in
     * parallel, starting over only if the stored config differs. Otherwise it waits
     * for `configStore.findByAsset` (the `key` config, else the first config with the
     * asset number), since the subjects depend on the config. Sets `error` on missing
     * login data, connection failure or no match; the promise does not reject.
     *
     * @remarks
     * Also used by the Retry button and when the URL changes. Each call first closes
     * the previous feed. If a newer call starts, or the page is destroyed, while this
     * one is waiting, this one changes nothing.
     */
    async function loadLabJackConfig() {
        const generation = ++loadGeneration;
        const superseded = () => generation !== loadGeneration;
        loading = true;
        reconnecting = false;
        error = "";
        errorAction = "retry";
        feed?.close();
        feed = null;

        if (!readSession()) {
            error = "No NATS connection found. Please login first.";
            errorAction = "login";
            loading = false;
            return;
        }

        try {
            const service = await sharedConnection();
            if (superseded()) return;
            if (!service) {
                error = "Failed to connect to NATS server";
                return;
            }

            const key = $page.url.searchParams.get("key")?.trim() || "";
            const cached = key ? configStore.cached(key) : undefined;
            if (cached?.asset_number === assetNumber) {
                startFeed(service, cached);
                loading = false;
            }

            const found = await configStore.findByAsset(assetNumber, key);
            if (superseded()) return;
            // `startFeed` above may have set the feed; TypeScript cannot see that.
            const started = feed as LiveFeed | null;
            if (!found) {
                started?.close();
                feed = null;
                error = `LabJack with asset number ${assetNumber} not found`;
            } else if (JSON.stringify(found.config) !== JSON.stringify(started?.config)) {
                startFeed(service, found.config);
            }
        } catch (err) {
            if (superseded()) return;
            console.error("Error loading LabJack config:", err);
            // A feed started from the cached config keeps running; only the check failed.
            if (!feed) error = "Failed to load LabJack configuration";
        } finally {
            if (!superseded()) loading = false;
        }
    }

    /**
     * Replaces the feed with one for `config` on `service` and subscribes the plot
     * selection, which is kept where the config still enables its channels (see
     * `pickInitialPlotChannels`). Sets `error` if subscribing throws.
     *
     * A feed with default settings (no `keep`) takes whatever valid settings the URL
     * query holds: shown channels, mode, window, trigger, layout and quantity (see
     * `decodePlotState`).
     *
     * @param service - The shared connection.
     * @param config - Config to plot.
     * @param keep - Feed whose channel views and scope (mode, window, trigger and
     *   display settings) the new one takes over; omit to start with default settings.
     */
    function startFeed(service: NatsService, config: LabJackConfig, keep?: LiveFeed) {
        feed?.close();
        const settings = config.sensor_settings;
        const saved = keep
            ? {}
            : decodePlotState(new URLSearchParams(window.location.search), {
                  enabled: settings.channels_enabled,
                  maxChannels: maxPlotChannels,
                  scanRateHz: viewRateHz(settings.scan_rate_hz)
              });
        selectedPlotChannels = saved.channels
            ? new Set(saved.channels)
            : pickInitialPlotChannels(settings.channels_enabled, selectedPlotChannels, maxPlotChannels);
        const next = new LiveFeed(service, config, keep);
        if (!serverCamera) void findBoxCamera(service, config);
        const restored = next.scope;
        if (saved.windowSec !== undefined) restored.setWindow(saved.windowSec);
        if (saved.edge !== undefined) restored.setEdge(saved.edge);
        if (saved.level !== undefined) restored.setLevel(saved.level);
        if (saved.position !== undefined) restored.setPosition(saved.position);
        if (saved.source !== undefined) restored.setSource(saved.source);
        if (saved.quantity !== undefined) restored.quantity = saved.quantity;
        if (saved.stacked !== undefined) stackedChosen = saved.stacked;
        feed = next;
        try {
            next.select(selectedPlotChannels);
            // After the channels, so the trigger is armed on the restored source.
            if (saved.mode !== undefined) restored.setMode(saved.mode);
        } catch (err) {
            console.error("Error starting data subscription:", err);
            error = "Failed to start data subscription";
        }
    }

    /**
     * Shows the camera button when the device's box answers on its camera subjects.
     * A later answer for another box or connection is ignored.
     */
    async function findBoxCamera(service: NatsService, config: LabJackConfig) {
        const prefix = cameraVideoPrefix(config);
        if (natsCamera?.prefix === prefix && natsCamera.connection === service.connection) return;
        const found = await hasNatsCamera(service.connection, prefix);
        if (feed?.config !== config) return;
        natsCamera = found ? { connection: service.connection, prefix } : null;
        if (!found) showCamera = false;
    }

    /**
     * Subscribes again after the connection closed, on a new shared connection, from
     * the config already in memory: no KV read, and the screen keeps its settings.
     * If no connection can be opened the header stays Offline.
     */
    async function reconnect() {
        const lost = feed;
        if (!lost) return loadLabJackConfig();
        const generation = ++loadGeneration;
        reconnecting = true;
        const service = await sharedConnection();
        if (generation !== loadGeneration) return;
        reconnecting = false;
        if (service) startFeed(service, lost.config, lost);
    }

    /**
     * Adds or removes a channel from the plot selection; the feed subscribes or
     * unsubscribes its live subject and starts its trace afresh.
     *
     * Adding is ignored when {@link maxPlotChannels} are already selected.
     *
     * @param channel - LabJack channel number.
     * @param checked - New checkbox state.
     */
    function togglePlotChannel(channel: number, checked: boolean) {
        const next = togglePlotSelection(selectedPlotChannels, channel, checked, maxPlotChannels);
        if (!next) return;
        selectedPlotChannels = next;
        try {
            feed?.select(next);
        } catch (err) {
            console.error(`Error updating the subscription of channel ${channel}:`, err);
        }
    }

    /**
     * Opens the download dialog with the shown channels (all enabled channels if none
     * is shown) ticked, and the range the plot shows: the capture on screen, else the
     * time window ending at the newest sample. "Last capture" is the newest finished
     * capture (see `Scope.captureInterval`), else one still being collected.
     *
     * @param captureIndex - Place of a capture in `scope.history` (the download button
     *   beside its chip): the dialog then opens with that capture's interval chosen.
     */
    function openExportModal(captureIndex?: number) {
        if (!labjackConfig || !scope) return;
        const record = captureIndex === undefined ? undefined : scope.history[captureIndex];
        const newest = Math.max(0, ...shown.map((channel) => channel.view.liveData.at(-1)?.timestamp ?? 0)) || Date.now();
        const last = scope.lastCapture;
        exportDialog = {
            config: labjackConfig,
            channels: (onScreen.length > 0 ? onScreen : channels).map((channel) => channel.channel),
            ranges: {
                screen: frame
                    ? { start: frame.startTime, end: frame.endTime }
                    : { start: newest - scope.windowSec * 1000, end: newest },
                capture: scope.captureInterval(captureIndex ?? 0) ?? (last && { start: last.startTime, end: last.endTime }),
                ...(record && captureIndex ? { captureLabel: `Capture ${formatClock(record.triggerTime)}` } : {})
            },
            ...(record ? { initial: "capture" as const } : {}),
            job: new ExportJob()
        };
    }

    /** Closes the download dialog, cancelling a running download first; nothing is saved. */
    function closeExportModal() {
        exportDialog?.job.cancel();
        exportDialog = null;
    }

    /**
     * Runs a change of the shared settings and asks for fresh snapshots, so the plot
     * follows at once even when no data arrives.
     *
     * @param change - The change, on the feed's scope.
     */
    function act(change: () => void) {
        change();
        feed?.invalidate();
    }

    /**
     * Turns autoscale of one row of the plot on or off. Turning it off starts the
     * limits from the range on screen (see `seedManualYLimits`), so the plot does not jump.
     *
     * @param target - Entry of {@link yTargets}.
     * @param auto - New checkbox state.
     */
    function setAutoY(target: (typeof yTargets)[number], auto: boolean) {
        const range: YRange | null = auto
            ? null
            : seedManualYLimits(plot?.getDisplayedYRange(target.channel.channel) ?? null, { min: -1, max: 1 });
        for (const view of target.views) view.yRange = range;
    }

    /**
     * Applies a typed Y limit to one row of the plot; a rejected value is put back
     * into the input.
     *
     * @param target - Entry of {@link yTargets}.
     * @param field - Limit being edited.
     * @param input - The input element.
     */
    function commitYLimit(target: (typeof yTargets)[number], field: keyof YRange, input: HTMLInputElement) {
        const [first, ...rest] = target.views;
        const restore = first.commitYLimit(field, input.value);
        if (restore !== null) input.value = restore;
        else for (const view of rest) view.yRange = first.yRange;
    }

    /**
     * Keyboard shortcuts of the page: R, N and S choose the mode, A arms, C shows or
     * hides the cursors, and the digits 1 to 9 tick or untick the channel at that
     * place in the rail. Ignored while typing in a field, with a modifier key, and
     * while the dialog is open. Escape closes the Y scale popover, from a field too.
     *
     * @param event - `keydown` on the window.
     */
    function onKey(event: KeyboardEvent) {
        if (!scope || exportDialog || event.ctrlKey || event.metaKey || event.altKey) return;
        if (event.key === "Escape" && yScale?.open) {
            yScale.open = false;
            return;
        }
        if (event.target instanceof Element && event.target.closest("input:not([type=checkbox]), select, textarea, [contenteditable]")) return;
        const key = event.key.toLowerCase();
        const mode = MODES.find((entry) => entry.key === key)?.mode;
        const channel = /^[1-9]$/.test(key) ? channels[Number(key) - 1] : undefined;
        if (mode) act(() => scope.setMode(mode));
        else if (key === "a" && scope.mode === "trigger_single") act(() => scope.arm());
        else if (key === "c") showCursors = !showCursors;
        else if (channel) togglePlotChannel(channel.channel, !selectedPlotChannels.has(channel.channel));
    }

    /**
     * Closes the Y scale popover on a press anywhere outside it.
     *
     * @param event - `pointerdown` on the window.
     */
    function onPress(event: PointerEvent) {
        if (yScale?.open && event.target instanceof Node && !yScale.contains(event.target)) yScale.open = false;
    }

    // Decoding and redraws run on animation frames. Browsers pause animation frames in
    // background tabs, so a slow timer keeps decoding there and the queue does not fill.
    onMount(() => {
        let lastPumpAt = 0;
        const pump = (budgetMs: number) => {
            lastPumpAt = performance.now();
            feed?.pump(budgetMs);
        };
        let frameHandle = requestAnimationFrame(function onFrame() {
            pump(FRAME_DECODE_BUDGET_MS);
            frameHandle = requestAnimationFrame(onFrame);
        });
        const backgroundTimer = setInterval(() => {
            if (performance.now() - lastPumpAt > BACKGROUND_PUMP_INTERVAL_MS / 2) pump(BACKGROUND_DECODE_BUDGET_MS);
        }, BACKGROUND_PUMP_INTERVAL_MS);
        return () => {
            cancelAnimationFrame(frameHandle);
            clearInterval(backgroundTimer);
        };
    });

    // Leaving the page unsubscribes and cancels a running export; the shared connection
    // stays open. A load still in progress sees the new generation and changes nothing.
    onDestroy(() => {
        loadGeneration++;
        exportDialog?.job.cancel();
        feed?.close();
    });
</script>

<!--
@component
Live plot page for one LabJack, with a dialog to download archived data as CSV.

URL: `/labjacks/plots/[asset_number]?key=<kv key>`, plus the screen's settings (`ch`,
`mode`, `win`, `src`, `edge`, `level`, `pos`, `layout`, `q`; see `$lib/plot/url-state`),
which the page keeps up to date and restores on load.
- `asset_number`: the config's `asset_number`. If it is not a non-negative integer,
  `+page.ts` answers 404 and SvelteKit shows the shared error page.
- `key` (optional): KV key of the config in bucket `avenabox`, such as
  `<site>.<box>.<source>.config`. It is used only when that config's `asset_number`
  matches. Otherwise the page reads every `*.*.*.config` key and takes the first config
  with a matching `asset_number`. When the list page already loaded the `key` config,
  the page starts from that copy and checks it against KV meanwhile. The page writes
  nothing to KV.

Layout: a header (back, name, scan rate and input range, the connection as one word,
camera, Download), a rail with one row per enabled channel (tick, colour, name, latest
value), one toolbar, one plot (`ScopePlot`) and a tile per shown channel.

Uses the session's shared connection to central NATS (`sharedConnection` in
`$lib/config-store`) and never closes it; leaving the page only unsubscribes. If the
connection closes, the header reads Offline and Reconnect opens a new one and
subscribes again from the config in memory, keeping the screen's settings.

Live data (`LiveFeed` in `$lib/plot/live-feed.svelte`): subscribes only to the ticked
channels (two at first, then any of them, or at most `PUBLIC_MAX_PLOT_CHANNELS`), one subject each,
built by `liveLabJackChannelSubject`; above 2000 Hz the view subjects
(`viewLabJackChannelSubject`, a decimated copy, see `$lib/view-stream`), and the header
then reads e.g. `10000 Hz · view 2000 Hz`. The windows on offer follow the rate of the
plotted data (`feed.liveRateHz`). Ticking a channel subscribes it and starts a
fresh trace; unticking unsubscribes it and drops its buffer. On each animation frame
the feed decodes queued `Scan` messages in order within a time budget (a 1 s timer
takes over in background tabs), applies calibration and the channel's noise filters,
appends to a rolling buffer and runs the shared trigger.

Acquisition (`Scope` in `$lib/plot/scope.svelte`): mode (Run, Normal, Single), time
window and trigger (source channel, edge, level, position) are one setting for the
screen. The trigger fires on the source only and the capture window is cut out of
every shown channel, so all traces share a time axis with 0 at the trigger. The level
and position are also lines on the plot whose tags can be dragged. The last 20
captures stay in memory as chips under the plot; clicking one shows it while the
acquisition carries on, and Live returns.

Geophones (`$lib/plot/quantity`, `$lib/derive`, `$lib/dip-fit`): a geophone channel's
velocity is response-corrected as it arrives. While one is shown, a Velocity /
Deflection switch chooses what its trace is. Deflection comes from fitting a dip
through the geophone's response to each pulse of a complete capture, so it needs Normal
or Single and a window of 0.5 s or more; a channel where no dip fits keeps its velocity
trace and has no deflection. Its tile shows peak velocity and, where a dip fits, the
largest fitted depth.

Keyboard: R, N, S choose the mode, A arms in Single, C toggles the cursors, 1 to 9
tick or untick a channel, Escape closes the Y scale popover.

Camera: the header's camera button shows `CameraView` (loaded on demand) beside the
plot, above it on narrow screens. It plays the server's `/camera` when the server sets
`PUBLIC_CAMERA=1`, else the device's box camera over NATS when the box's `camera`
service answers (`findBoxCamera`). Either streams only while shown and the tab is
visible.

Download: `ExportDialog` holds the form and an `ExportJob`
(`$lib/plot/export-job.svelte`) runs the export on a connection of its own. The dialog
opens with the range the plot shows and the shown channels.
-->
<svelte:head>
    <title>{labjackConfig?.labjack_name ?? `LabJack ${assetNumber}`} · Plots</title>
</svelte:head>

<svelte:window onkeydown={onKey} onpointerdown={onPress} />

<div class="min-h-screen bg-base-300 text-base-content">
    <header class="flex flex-wrap items-center justify-between gap-3 border-b border-line py-2.5 pl-2 pr-4">
        <div class="flex items-center gap-1">
            <a href="/labjacks" class="btn-icon text-muted" aria-label="Back to devices">
                <svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4L6 9l5 5"/></svg>
            </a>
            <h1 class="mr-4 text-lg font-semibold">{labjackConfig?.labjack_name ?? `LabJack ${assetNumber}`}</h1>
            {#if labjackConfig}
                <span class="num text-[13px] text-muted">
                    {labjackConfig.sensor_settings.scan_rate_hz} Hz{feed?.source === "view" ? ` · view ${Number(feed.liveRateHz.toFixed(1))} Hz` : ""} · {inputSummary(labjackConfig.sensor_settings)}
                </span>
            {/if}
        </div>
        <div class="flex flex-wrap items-center gap-2">
            <span id="connection-state" class="mr-2 flex items-center gap-2 text-[13px] {connectionColorClass(connectionState, feed?.lagMs)}" role="status">
                <span class="h-2 w-2 rounded-full bg-current"></span>{connectionLabel(connectionState, feed?.lagMs)}
            </span>
            {#if labjackConfig && !loading && !error && connectionState === "disconnected"}
                <button id="reconnect" type="button" class="btn-line" title={feed?.lostReason} onclick={reconnect}>Reconnect</button>
            {/if}
            {#if cameraAvailable}
                <button
                    id="camera-toggle"
                    type="button"
                    class="btn-icon border border-edge {showCamera ? 'bg-secondary text-base-content' : ''}"
                    aria-label="Camera"
                    aria-pressed={showCamera}
                    onclick={() => (showCamera = !showCamera)}
                >
                    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="10" height="8" rx="1.5"/><path d="M12 8l4-2v6l-4-2"/></svg>
                </button>
            {/if}
            <button id="download-open" type="button" class="btn-main" onclick={() => openExportModal()} disabled={connectionState !== "connected"}>
                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 3v8M5.5 8L9 11.5 12.5 8M3 14.5h12"/></svg>
                Download
            </button>
        </div>
    </header>

    {#if error}
        <p class="flex flex-wrap items-center gap-3 px-5 py-3 text-sm text-error" role="alert">
            {error}
            {#if errorAction === "retry"}
                <button type="button" class="btn-line" onclick={loadLabJackConfig}>Retry</button>
            {:else}
                <a href="/" class="btn-line">Log in</a>
            {/if}
        </p>
    {/if}

    {#if feed && scope && !loading}
        <div class="flex flex-wrap">
            <nav aria-label="Channels" class="flex max-w-full flex-[1_1_220px] flex-col gap-0.5 border-r border-line px-3 py-4">
                {#each channels as channel (channel.channel)}
                    {@const view = feed.views.get(channel.channel)}
                    {@const ticked = selectedPlotChannels.has(channel.channel)}
                    <label
                        class="grid min-h-11 cursor-pointer grid-cols-[20px_10px_minmax(0,1fr)_auto] items-center gap-2.5 rounded-lg px-2 text-sm {ticked ? 'bg-base-100' : 'text-muted'}"
                        title={streamProblemText(channel.channel, view?.streamStatus)}
                    >
                        <input
                            type="checkbox"
                            data-channel={channel.channel}
                            class="h-4 w-4 accent-primary"
                            checked={ticked}
                            disabled={!ticked && selectedPlotChannels.size >= maxPlotChannels}
                            onchange={(event) => togglePlotChannel(channel.channel, event.currentTarget.checked)}
                        />
                        <span
                            class="h-2.5 w-2.5 rounded-full border-[1.5px]"
                            style:border-color="var({channel.colorVar})"
                            style:background={ticked ? `var(${channel.colorVar})` : "transparent"}
                        ></span>
                        <span class="truncate">{channel.name}</span>
                        {#if ticked && view?.latest != null}
                            <span class="num text-[13px] text-soft">{view.latest.toFixed(3)} <span class="text-muted">{channel.unit}</span></span>
                        {/if}
                    </label>
                {/each}
            </nav>

            <main class="flex min-w-0 flex-[999_1_560px] flex-col gap-3.5 px-5 pb-6 pt-4">
                <div class="flex flex-wrap items-center gap-x-5 gap-y-2.5">
                    <div role="group" aria-label="Mode" class="seg">
                        {#each MODES as entry}
                            <button
                                type="button"
                                data-mode={entry.mode}
                                aria-pressed={scope.mode === entry.mode}
                                aria-keyshortcuts={entry.key}
                                onclick={() => act(() => scope.setMode(entry.mode))}
                            >{entry.label}</button>
                        {/each}
                    </div>
                    <div role="group" aria-label="Time window" class="seg num">
                        {#each WINDOW_PRESETS_SEC as seconds}
                            <button
                                type="button"
                                data-window={seconds}
                                aria-pressed={scope.windowSec === seconds}
                                disabled={!windowSupported(feed.liveRateHz, seconds)}
                                class="disabled:opacity-40"
                                onclick={() => act(() => scope.setWindow(seconds))}
                            >{seconds} s</button>
                        {/each}
                    </div>
                    {#if onScreen.some((channel) => channel.geophone)}
                        <div role="group" aria-label="Quantity" class="seg">
                            <button
                                type="button"
                                data-quantity="velocity"
                                aria-pressed={!deflectionChosen}
                                onclick={() => (scope.quantity = "velocity")}
                            >Velocity</button>
                            <button
                                type="button"
                                data-quantity="deflection"
                                aria-pressed={deflectionChosen}
                                disabled={!canDeflect}
                                title={canDeflect ? undefined : "Normal or Single, 1 s or longer"}
                                class="disabled:opacity-40"
                                onclick={() => (scope.quantity = "deflection")}
                            >Deflection</button>
                        </div>
                    {/if}
                    {#if triggerMode}
                        <div class="flex flex-wrap items-center gap-2">
                            <select
                                id="trigger-source"
                                class="field"
                                aria-label="Trigger source"
                                value={scope.source}
                                onchange={(event) => act(() => scope.setSource(Number(event.currentTarget.value)))}
                            >
                                {#each shown as channel}
                                    <option value={channel.channel}>{channel.name}</option>
                                {/each}
                            </select>
                            <button
                                id="trigger-edge"
                                type="button"
                                class="btn-icon border border-edge bg-base-100 text-primary"
                                aria-label="Edge: {scope.trigger.type}"
                                onclick={() => scope.setEdge(scope.trigger.type === "rising" ? "falling" : "rising")}
                            >
                                <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class={scope.trigger.type === "falling" ? "-scale-y-100" : ""}><path d="M3 15h5V5h9"/><path d="M5.5 11.5L8 9l2.5 2.5"/></svg>
                            </button>
                            <label class="field flex items-center gap-1.5 bg-base-100 focus-within:border-primary">
                                <input
                                    id="trigger-level"
                                    type="number"
                                    step="any"
                                    class="num w-[4.5rem] bg-transparent text-right text-primary outline-none"
                                    aria-label="Trigger level in {source?.unit ?? 'V'}"
                                    value={scope.trigger.level}
                                    onchange={(event) => {
                                        const restore = scope.commitLevel(event.currentTarget.value);
                                        if (restore !== null) event.currentTarget.value = restore;
                                    }}
                                />
                                <span class="text-[13px] text-muted">{source?.unit ?? "V"}</span>
                            </label>
                            <label class="field flex items-center gap-1.5 bg-base-100 focus-within:border-primary">
                                <input
                                    id="trigger-position"
                                    type="number"
                                    min="0"
                                    max="95"
                                    step="1"
                                    class="num w-10 bg-transparent text-right outline-none"
                                    aria-label="Trigger position in % of the window"
                                    value={scope.trigger.preTriggerPercent}
                                    onchange={(event) => {
                                        scope.setPosition(Number(event.currentTarget.value));
                                        event.currentTarget.value = String(scope.trigger.preTriggerPercent);
                                    }}
                                />
                                <span class="text-[13px] text-muted">%</span>
                            </label>
                        </div>
                    {/if}
                    {#if triggerMode || viewing}
                        <div class="flex-1"></div>
                        <span id="scope-status" class="num text-[13px] text-soft" role="status">
                            {scopeStatusText(scope.status, scope.frame?.triggerTime, scope.viewed?.triggerTime)}
                        </span>
                        {#if scope.mode === "trigger_single"}
                            <button
                                id="scope-arm"
                                type="button"
                                class="btn-line border-primary font-semibold text-primary"
                                aria-keyshortcuts="a"
                                onclick={() => act(() => scope.arm())}
                            >Arm</button>
                        {/if}
                    {/if}
                </div>

                <div class={showCamera ? "grid items-start gap-3.5 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]" : ""}>
                    {#if series.length > 0}
                        <section class="panel min-w-0 px-3.5 pb-1.5 pt-3" aria-label="Plot">
                            <ScopePlot
                                bind:this={plot}
                                {series}
                                {axis}
                                {stacked}
                                trigger={triggerMode && !viewing && scope.source !== null
                                    ? {
                                          channel: scope.source,
                                          level: deflectionTraces.has(scope.source) ? null : scope.trigger.level,
                                          position: scope.trigger.preTriggerPercent
                                      }
                                    : null}
                                cursors={showCursors}
                                resetKey="{scope.windowSec}|{scope.showFiltered}"
                                onlevel={(level) => scope.setLevel(level)}
                                onposition={(percent) => scope.setPosition(percent)}
                            />
                        </section>
                    {/if}
                    {#if showCamera}
                        <div class="order-first xl:order-none">
                            {#await import("$lib/components/CameraView.svelte") then { default: CameraView }}
                                {#if natsCamera && !serverCamera}
                                    {#key natsCamera}
                                        <CameraView nats={natsCamera} />
                                    {/key}
                                {:else}
                                    <CameraView src="/camera" />
                                {/if}
                            {/await}
                        </div>
                    {/if}
                </div>

                {#if scope.history.length > 0}
                    <div role="group" aria-label="Captures" class="num -mt-1 flex gap-1.5 overflow-x-auto text-[13px]">
                        <button
                            type="button"
                            data-capture="live"
                            aria-pressed={!viewing}
                            class="h-9 shrink-0 rounded-lg border border-edge px-3 font-sans text-muted aria-pressed:bg-secondary aria-pressed:text-base-content"
                            onclick={() => scope.viewLive()}
                        >Live</button>
                        {#each scope.history as record, index (record.id)}
                            <button
                                type="button"
                                data-capture={index}
                                aria-pressed={scope.viewed?.id === record.id}
                                disabled={!record.slices}
                                class="h-9 shrink-0 rounded-lg border border-edge px-3 text-muted disabled:opacity-40 aria-pressed:bg-secondary aria-pressed:text-base-content"
                                onclick={() => scope.view(index)}
                            >{formatClock(record.triggerTime)}</button>
                            <button
                                type="button"
                                data-capture-download={index}
                                aria-label="Download capture {formatClock(record.triggerTime)}"
                                class="-ml-1 grid h-9 w-9 shrink-0 place-items-center rounded-lg border border-edge text-muted hover:text-base-content disabled:opacity-40"
                                disabled={connectionState !== "connected"}
                                onclick={() => openExportModal(index)}
                            ><svg aria-hidden="true" width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 3v8M5.5 8L9 11.5 12.5 8M3 14.5h12"/></svg></button>
                        {/each}
                    </div>
                {/if}

                {#if series.length > 0}
                    <div class="flex flex-wrap items-center justify-between gap-3">
                        <div class="flex flex-wrap items-center gap-3">
                            {#if shown.some((channel) => channel.view.filter)}
                                <div role="group" aria-label="Values" class="seg">
                                    <button type="button" data-values="filtered" aria-pressed={scope.showFiltered} onclick={() => act(() => scope.setShowFiltered(true))}>Filtered</button>
                                    <button type="button" data-values="raw" aria-pressed={!scope.showFiltered} onclick={() => act(() => scope.setShowFiltered(false))}>Raw</button>
                                </div>
                            {/if}
                            <details id="y-scale" class="relative" bind:this={yScale}>
                                <summary class="btn-line cursor-pointer list-none">Y scale</summary>
                                <div class="panel absolute bottom-full left-0 z-20 mb-2 flex w-max max-w-[calc(100vw-2.5rem)] flex-col gap-2 p-3">
                                    {#each yTargets as target (target.channel.channel)}
                                        {@const range = target.views[0].yRange}
                                        {@const label = stacked ? target.channel.name : "Y"}
                                        <div class="flex flex-wrap items-center gap-2 text-sm">
                                            {#if stacked}
                                                <span class="h-2 w-2 rounded-full" style:background="var({target.channel.colorVar})"></span>
                                                <span class="w-16 truncate">{target.channel.name}</span>
                                            {/if}
                                            <label class="flex min-h-11 cursor-pointer items-center gap-2">
                                                <input
                                                    type="checkbox"
                                                    class="h-4 w-4 accent-primary"
                                                    checked={!range}
                                                    onchange={(event) => setAutoY(target, event.currentTarget.checked)}
                                                />
                                                Auto
                                            </label>
                                            {#each ["min", "max"] as const as field}
                                                <input
                                                    type="number"
                                                    step="any"
                                                    data-y={field}
                                                    class="field num w-24 text-right disabled:opacity-40"
                                                    aria-label="{label} {field} in {target.channel.unit}"
                                                    placeholder={field}
                                                    value={range?.[field] ?? ""}
                                                    disabled={!range}
                                                    onchange={(event) => commitYLimit(target, field, event.currentTarget)}
                                                />
                                            {/each}
                                            <span class="text-[13px] text-muted">{target.channel.unit}</span>
                                        </div>
                                    {/each}
                                </div>
                            </details>
                            <button
                                id="cursors-toggle"
                                type="button"
                                class="btn-icon border border-edge {showCursors ? 'bg-secondary text-base-content' : ''}"
                                aria-label="Cursors"
                                aria-pressed={showCursors}
                                aria-keyshortcuts="c"
                                onclick={() => (showCursors = !showCursors)}
                            >
                                <svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 2v14M13 2v14M7.5 9h3"/></svg>
                            </button>
                        </div>
                        <div role="group" aria-label="Layout" class="seg">
                            <button type="button" data-layout="overlay" aria-pressed={!stacked} disabled={mixedUnits} class="disabled:opacity-40" onclick={() => (stackedChosen = false)}>Overlay</button>
                            <button type="button" data-layout="stacked" aria-pressed={stacked} onclick={() => (stackedChosen = true)}>Stacked</button>
                        </div>
                    </div>

                    <div class="grid grid-cols-[repeat(auto-fit,minmax(150px,1fr))] gap-3">
                        {#each tiles as tile (tile.channel)}
                            <div class="panel flex flex-col gap-1.5 px-4 py-3.5" data-tile={tile.channel}>
                                <span class="flex items-center gap-2 text-[13px] text-muted">
                                    <span class="h-2 w-2 rounded-full" style:background="var({tile.colorVar})"></span>
                                    {tile.name} {tile.peaks ? "peak" : "min / max"}
                                </span>
                                <span class="num text-[22px]">{tile.text}<span class="text-[13px] text-muted"> {tile.unit}</span></span>
                                {#if tile.deflection !== null}
                                    <span class="num text-soft" data-deflection={tile.channel}>{tile.deflection}<span class="text-[13px] text-muted"> {DEFLECTION_UNIT}</span></span>
                                {/if}
                            </div>
                        {/each}
                    </div>
                {/if}
            </main>
        </div>
    {/if}

    <!--
        Outside the config block, so a reload of the config does not close the dialog
        or hide a running export.
    -->
    {#if exportDialog}
        <ExportDialog {...exportDialog} onclose={closeExportModal} />
    {/if}
</div>
