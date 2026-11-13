<script lang="ts">
    import { onMount, onDestroy, untrack } from "svelte";
    import { page } from "$app/stores";
    import { env } from "$env/dynamic/public";
    import { configStore, readSession, sharedConnection } from "$lib/config-store";
    import type { LabJackConfig } from "$lib/labjack-config";
    import type { NatsService } from "$lib/nats.svelte";
    import ChannelCard from "$lib/components/ChannelCard.svelte";
    import ConnectionBanner from "$lib/components/ConnectionBanner.svelte";
    import ExportDialog from "$lib/components/ExportDialog.svelte";
    import StatsPanel from "$lib/components/StatsPanel.svelte";
    import { parseAssetNumberParam } from "$lib/plot/route";
    import { connectionDotClass, connectionLabel, type LiveConnectionState } from "$lib/plot/connection";
    import { pickInitialPlotChannels, plotChannelLimit, togglePlotSelection } from "$lib/plot/channel";
    import { ExportJob } from "$lib/plot/export-job.svelte";
    import { LiveFeed } from "$lib/plot/live-feed.svelte";
    import { channelUnitInfo } from "$lib/plot/units";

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
     * Connection state shown in the header, banner and Data Statistics: the feed's
     * once there is one, `connecting` while the page loads or reconnects, and
     * `disconnected` otherwise (no login, no connection, or no config to subscribe to).
     */
    const connectionState = $derived<LiveConnectionState>(
        feed && !reconnecting ? feed.connection : loading || reconnecting ? "connecting" : "disconnected"
    );
    /**
     * The open export dialog: the config it was opened for (kept apart from the feed's,
     * so the dialog and a running export survive a reload of the page's config), the
     * channels ticked at first, and its export. `null` when closed.
     */
    let exportDialog = $state.raw<{ config: LabJackConfig; channels: number[]; job: ExportJob } | null>(null);
    /** Most channels plotted at once: `PUBLIC_MAX_PLOT_CHANNELS`, else 2. */
    const maxPlotChannels = plotChannelLimit(env.PUBLIC_MAX_PLOT_CHANNELS);
    /** Channels chosen for plotting, at most {@link maxPlotChannels}. Only these are received. */
    let selectedPlotChannels = $state<Set<number>>(new Set());
    /** True when the server relays a camera (`PUBLIC_CAMERA=1`, see `routes/camera`). */
    const cameraAvailable = env.PUBLIC_CAMERA === "1";
    /** Whether the camera column is shown; it streams only while shown. */
    let showCamera = $state<boolean>(false);
    /** Selected channels in config order: the plot cards. */
    const renderableChannels = $derived(
        labjackConfig?.sensor_settings.channels_enabled.filter((channel) => selectedPlotChannels.has(channel)) ?? []
    );

    /**
     * Reads `asset_number` and `key` from the URL and loads the config. Runs again when
     * the page store changes.
     */
    $effect(() => {
        assetNumber = parseAssetNumberParam($page.params.asset_number) ?? Number.NaN;
        untrack(() => loadLabJackConfig());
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
            if (!found) {
                feed?.close();
                feed = null;
                error = `LabJack with asset number ${assetNumber} not found`;
            } else if (JSON.stringify(found.config) !== JSON.stringify(feed?.config)) {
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
     * @param service - The shared connection.
     * @param config - Config to plot.
     * @param keep - Feed whose channel views (mode, axis and trigger settings) the new
     *   one takes over; omit to start every channel with default settings.
     */
    function startFeed(service: NatsService, config: LabJackConfig, keep?: LiveFeed) {
        feed?.close();
        selectedPlotChannels = pickInitialPlotChannels(
            config.sensor_settings.channels_enabled,
            selectedPlotChannels,
            maxPlotChannels
        );
        const next = new LiveFeed(service, config, keep?.views);
        feed = next;
        try {
            next.select(selectedPlotChannels);
        } catch (err) {
            console.error("Error starting data subscription:", err);
            error = "Failed to start data subscription";
        }
    }

    /**
     * Subscribes again after the connection closed, on a new shared connection, from
     * the config already in memory: no KV read, and every channel keeps its settings.
     * If no connection can be opened the banner stays.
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
     * Opens the export form with the plotted channels (all enabled channels if none is
     * plotted) ticked.
     */
    function openExportModal() {
        if (!labjackConfig) return;
        exportDialog = {
            config: labjackConfig,
            channels: renderableChannels.length > 0 ? renderableChannels : labjackConfig.sensor_settings.channels_enabled,
            job: new ExportJob()
        };
    }

    /** Closes the export form, cancelling a running download first; nothing is saved. */
    function closeExportModal() {
        exportDialog?.job.cancel();
        exportDialog = null;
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
Live plot page for one LabJack, with a form to download archived data as CSV.

URL: `/labjacks/plots/[asset_number]?key=<kv key>`
- `asset_number`: the config's `asset_number`. If it is not a non-negative integer,
  `+page.ts` answers 404 and SvelteKit shows the shared error page.
- `key` (optional): KV key of the config in bucket `avenabox`, such as
  `<site>.<box>.<source>.config`. It is used only when that config's `asset_number`
  matches. Otherwise the page reads every `*.*.*.config` key and takes the first config
  with a matching `asset_number`. When the list page already loaded the `key` config,
  the page starts from that copy and checks it against KV meanwhile. The page writes
  nothing to KV.

Uses the session's shared connection to central NATS (`sharedConnection` in
`$lib/config-store`) and never closes it; leaving the page only unsubscribes. Shows an
error without login data. If the connection closes, the banner's Reconnect opens a new
one and subscribes again from the config in memory, keeping every channel's settings.

Live data (`LiveFeed` in `$lib/plot/live-feed.svelte`): subscribes only to the channels selected for plotting (two at first, at most
`PUBLIC_MAX_PLOT_CHANNELS` or two), one
subject each, built by `liveLabJackChannelSubject`:
`avenars.<site>.<box>.<source>.live.chNN` for structured configs or
`<root>.<asset>.data.chNN` for legacy ones. Selecting a channel subscribes it and
starts a fresh trace; deselecting unsubscribes it and drops its buffer. Each message
is a FlatBuffer `Scan`. Every message is queued
(bounded; overflow drops the oldest and is shown in Data Statistics). On each
animation frame the feed decodes queued messages in order, within a time budget
(what does not fit waits, in order, for the next frame; a 1 s timer takes over in
background tabs), applies the channel's calibration and, when the config has noise
filters for the channel, runs the causal filters (`$lib/plot/live-filter`; the
channel card switches between filtered and raw values), appends
to a rolling buffer sorted by sample time (NaN and missing time become gaps; duplicates
are skipped), runs the trigger logic and, at most about 30 times a second, copies the buffers into
reactive state. Each channel can run in Free Run, Trigger Normal or Trigger Single.

Camera: when the server sets `PUBLIC_CAMERA=1`, a camera chip follows the channel chips.
Turning it on shows `CameraView` (loaded on demand) in a column beside the plots that
stays in view while scrolling, above them on narrow screens, or centred on its own when
no channel is selected; it streams `/camera`
only while shown and the tab is visible.
Hands off to one `RealTimePlot` per selected channel, passing the live snapshot, the
frozen trigger capture, axis settings and trigger state.

Export: `ExportDialog` holds the form and an `ExportJob` (`$lib/plot/export-job.svelte`)
runs the export on a connection of its own: it sends an `ExportRequestPayload` to
`<root>.<site>.<box>.<source>.export.request`, and `downloadExportViaNats` streams the
CSV in chunks and acknowledges each one. Each chunk is written to the file chosen in
the save dialog before it is acknowledged, or, without a save dialog, the result is
saved through a temporary download link. The form defaults to
the plotted channels and the last two minutes, takes times to the second in the
browser's time zone (shown in the form, with the UTC range sent), and Cancel Download
aborts a running export: no more chunks are read or acknowledged, the reply
subscription is released and nothing is saved. When the exporter found no samples for
some channels, the dialog stays open after the download and names them.
-->
<svelte:head>
    <title>Real-time Plots - LabJack {assetNumber} - Avena-RS</title>
</svelte:head>

<div class="min-h-screen bg-base-300">
    <!-- Header -->
    <div class="navbar bg-base-100 shadow-xl border-b border-base-200">
        <div class="flex-1">
            <div class="flex items-center">
                <a
                    href="/labjacks"
                    class="btn btn-ghost btn-circle mr-4"
                    title="Back to LabJacks"
                    aria-label="Back to LabJacks"
                >
                    <svg class="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 19l-7-7 7-7"/>
                    </svg>
                </a>
                <div class="avatar placeholder mr-4">
                    <div class="flex items-center justify-center">
                        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" class="w-12 h-12">
                            <path stroke-linecap="round" stroke-linejoin="round" d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z"/>
                        </svg>
                    </div>
                </div>
                <div>
                    <h1 class="text-2xl font-bold text-base-content">Real-time Plots</h1>
                    <p class="text-base-content/70 text-sm">
                        {#if labjackConfig}
                            {labjackConfig.labjack_name} (Asset #{labjackConfig.asset_number})
                        {:else if loading}
                            Loading...
                        {:else}
                            No LabJack loaded
                        {/if}
                    </p>
                </div>
            </div>
        </div>
        <div class="flex-none">
            <!-- Connection status, following the NATS client's status events. -->
            <div class="flex items-center mr-4">
                <div class="w-2 h-2 rounded-full mr-2 {connectionDotClass(connectionState)}"></div>
                <span class="text-base-content text-sm">
                    {connectionLabel(connectionState)}
                </span>
            </div>
        </div>
    </div>

    <!-- Main Content -->
    <div class="{showCamera ? 'max-w-screen-2xl' : 'max-w-7xl'} mx-auto px-4 sm:px-6 lg:px-8 py-8">
        <!-- Error Message -->
        {#if error}
            <div class="alert alert-error mb-6">
                <svg class="w-5 h-5" fill="currentColor" viewBox="0 0 20 20">
                    <path fill-rule="evenodd" d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7 4a1 1 0 11-2 0 1 1 0 012 0zm-1-9a1 1 0 00-1 1v4a1 1 0 102 0V6a1 1 0 00-1-1z" clip-rule="evenodd"/>
                </svg>
                <span>{error}</span>
                {#if errorAction === "retry"}
                    <div>
                        <button
                            onclick={loadLabJackConfig}
                            class="btn btn-sm btn-error"
                        >
                            Retry
                        </button>
                    </div>
                {:else}
                    <div>
                        <a href="/" class="btn btn-sm btn-error">Log in</a>
                    </div>
                {/if}
            </div>
        {/if}

        <!-- Lost connection banner -->
        {#if labjackConfig && !loading && (connectionState === "reconnecting" || (connectionState === "disconnected" && !error))}
            <ConnectionBanner state={connectionState} reason={feed?.lostReason ?? ""} onreconnect={reconnect} />
        {/if}

        <!-- Loading State -->
        {#if loading}
            <div class="flex justify-center items-center py-12">
                <span class="loading loading-spinner loading-lg text-warning"></span>
                <span class="ml-4 text-lg text-base-content">Loading LabJack configuration...</span>
            </div>
        {:else if feed && labjackConfig}
            <div class="card bg-base-100 shadow-xl mb-6">
                <div class="card-body gap-4 md:flex-row md:items-start">
                    <div class="flex min-w-0 flex-1 flex-wrap gap-3">
                        {#each labjackConfig.sensor_settings.channels_enabled as channel}
                            {@const isSelected = selectedPlotChannels.has(channel)}
                            {@const disableUnchecked = !isSelected && selectedPlotChannels.size >= maxPlotChannels}
                            <label class="label cursor-pointer gap-2 border border-base-300 rounded-lg px-3 py-2">
                                <input
                                    type="checkbox"
                                    class="checkbox checkbox-primary checkbox-sm"
                                    checked={isSelected}
                                    disabled={disableUnchecked}
                                    onchange={(e) => {
                                        if (e.target instanceof HTMLInputElement) {
                                            togglePlotChannel(channel, e.target.checked);
                                        }
                                    }}
                                />
                                <span class="label-text">Channel {channel}</span>
                            </label>
                        {/each}
                        {#if cameraAvailable}
                            <label class="label cursor-pointer gap-2 border border-base-300 rounded-lg px-3 py-2" title="Camera">
                                <input
                                    type="checkbox"
                                    class="checkbox checkbox-primary checkbox-sm"
                                    aria-label="Camera"
                                    bind:checked={showCamera}
                                />
                                <svg class="w-5 h-5" fill="none" stroke="currentColor" stroke-width="1.5" viewBox="0 0 24 24" aria-hidden="true">
                                    <path stroke-linecap="round" stroke-linejoin="round" d="M15.75 10.5l4.72-4.72a.75.75 0 011.28.53v11.38a.75.75 0 01-1.28.53l-4.72-4.72M4.5 18.75h9a2.25 2.25 0 002.25-2.25v-9a2.25 2.25 0 00-2.25-2.25h-9A2.25 2.25 0 002.25 7.5v9a2.25 2.25 0 002.25 2.25z"/>
                                </svg>
                            </label>
                        {/if}
                    </div>
                    <button
                        class="btn btn-warning shrink-0 self-start"
                        onclick={openExportModal}
                        disabled={connectionState !== "connected"}
                    >
                        Download Historical Data
                    </button>
                </div>
            </div>


            <div class={showCamera && renderableChannels.length ? "grid items-start gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]" : ""}>
                <!-- Channel cards: controls and plot for each selected channel -->
                <div class="space-y-6">
                    {#each renderableChannels as channel (channel)}
                        {@const view = feed.views.get(channel)}
                        {#if view}
                            <ChannelCard
                                {view}
                                dataFormat={labjackConfig.sensor_settings.data_formats[labjackConfig.sensor_settings.channels_enabled.indexOf(channel)]}
                                unitInfo={channelUnitInfo(labjackConfig.sensor_settings, channel)}
                                onchange={() => feed?.invalidate()}
                            />
                        {/if}
                    {/each}
                </div>
                {#if showCamera}
                    <div class={renderableChannels.length ? "order-first lg:order-none lg:sticky lg:top-6" : "mx-auto max-w-4xl"}>
                        {#await import("$lib/components/CameraView.svelte") then { default: CameraView }}
                            <CameraView src="/camera" />
                        {/await}
                    </div>
                {/if}
            </div>

            <div class="mt-6">
                <StatsPanel
                    config={labjackConfig}
                    {assetNumber}
                    channels={renderableChannels}
                    views={feed.views}
                    {connectionState}
                />
            </div>
        {/if}
    </div>

    <!--
        Outside the loading and config blocks, so a reload of the config does not close
        the dialog or hide a running export.
    -->
    {#if exportDialog}
        <ExportDialog {...exportDialog} onclose={closeExportModal} />
    {/if}
</div>
