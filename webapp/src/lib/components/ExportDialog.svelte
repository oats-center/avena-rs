<script lang="ts">
    import { readSession } from "$lib/config-store";
    import type { LabJackConfig } from "$lib/labjack-config";
    import type { ExportJob } from "$lib/plot/export-job.svelte";
    import {
        defaultExportRange,
        describeLocalTimeZone,
        formatBytes,
        formatUtcPreview,
        missingChannelsWarning
    } from "$lib/plot/export-form";

    /** Component props. See the `@component` block below. */
    interface Props {
        /** Config of the source to export; its enabled channels are offered. */
        config: LabJackConfig;
        /** Channels ticked when the dialog opens. */
        channels: Iterable<number>;
        /** The export this dialog starts and shows. */
        job: ExportJob;
        /** Called on Cancel, Cancel Download, Close or a backdrop click while idle. */
        onclose: () => void;
    }

    let { config, channels, job, onclose }: Props = $props();

    const range = defaultExportRange(new Date());
    /** Start as a `datetime-local` value (`YYYY-MM-DDTHH:mm:ss`, local time). */
    let start = $state(range.start);
    /** End as a `datetime-local` value. */
    let end = $state(range.end);
    /** Ticked channels. */
    let selected = $state.raw(new Set(channels));
    /** Channels with noise filters in the config; the filtered-values box shows when any. */
    const filteredChannels = config.sensor_settings.channels_enabled.filter(
        (ch) => config.sensor_settings.filters?.[String(ch)]
    );
    /** "Include filtered values" box. On by default when a channel has filters. */
    let includeFiltered = $state(Object.keys(config.sensor_settings.filters ?? {}).length > 0);

    const view = $derived(job.state);
    /** True from the save dialog until the download ends; the form is locked. */
    const exporting = $derived(view.s === "picking" || view.s === "running");
    const warning = $derived(
        view.s === "running" ? view.warning ?? "" : view.s === "done" ? missingChannelsWarning(view.missing) : ""
    );

    /**
     * Adds or removes a channel from the selection.
     *
     * @param channel - LabJack channel number.
     * @param checked - New checkbox state.
     */
    function toggle(channel: number, checked: boolean) {
        const next = new Set(selected);
        if (checked) next.add(channel);
        else next.delete(channel);
        selected = next;
    }

    /**
     * Starts the export. `job.start` runs synchronously up to the save dialog, which
     * needs the click. A finished export without missing channels closes the dialog;
     * one with missing channels stays open to show them.
     *
     * @param event - Form `submit` event. Its default action is prevented.
     */
    async function submit(event: Event) {
        event.preventDefault();
        await job.start({ config, start, end, channels: selected, includeFiltered }, readSession());
        if (job.state.s === "done" && job.state.missing.length === 0) onclose();
    }
</script>

<!--
@component
Export Historical Data dialog of the plot page: start and end time (to the second, in
the browser's time zone, with the UTC range shown), the channels, whether to include
filtered values (shown when a channel has noise filters), errors and warnings, and the
bytes received while downloading. The form values live here; the export itself and its
state live in the `ExportJob` passed in. After a download that found no samples for
some channels the dialog stays open and names them.
-->
<div class="modal modal-open">
    <div class="modal-box max-w-2xl">
        <h3 class="font-bold text-lg text-base-content mb-4">Export Historical Data</h3>
        <form class="space-y-5" onsubmit={submit}>
            <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div class="form-control">
                    <label class="label" for="export-start">
                        <span class="label-text">Start Time</span>
                    </label>
                    <input
                        id="export-start"
                        type="datetime-local"
                        class="input input-bordered"
                        step="1"
                        bind:value={start}
                        max={end || undefined}
                        required
                        disabled={exporting}
                    />
                </div>
                <div class="form-control">
                    <label class="label" for="export-end">
                        <span class="label-text">End Time</span>
                    </label>
                    <input
                        id="export-end"
                        type="datetime-local"
                        class="input input-bordered"
                        step="1"
                        bind:value={end}
                        min={start || undefined}
                        required
                        disabled={exporting}
                    />
                </div>
            </div>

            <p class="text-sm text-base-content/70">
                Times are in your browser's time zone, {describeLocalTimeZone()}.
                {#if formatUtcPreview(start) && formatUtcPreview(end)}
                    Requested range: {formatUtcPreview(start)} to {formatUtcPreview(end)}.
                {/if}
            </p>

            <div>
                <h4 class="font-semibold text-base-content mb-2">Channels</h4>
                <div class="grid grid-cols-2 md:grid-cols-3 gap-2">
                    {#each config.sensor_settings.channels_enabled as ch}
                        <label class="flex items-center space-x-2 text-sm">
                            <input
                                type="checkbox"
                                class="checkbox checkbox-warning checkbox-sm"
                                checked={selected.has(ch)}
                                onchange={(event) => toggle(ch, (event.target as HTMLInputElement).checked)}
                                disabled={exporting}
                            />
                            <span>Channel {ch}</span>
                        </label>
                    {/each}
                </div>
            </div>

            {#if filteredChannels.length > 0}
                <label class="flex items-start gap-2 text-sm">
                    <input
                        type="checkbox"
                        class="checkbox checkbox-success checkbox-sm mt-0.5"
                        bind:checked={includeFiltered}
                        disabled={exporting}
                    />
                    <span>
                        Include filtered values
                        <span class="block text-xs text-base-content/60">
                            Adds a <code>filtered_value</code> column computed on the box with the
                            filters of channel{filteredChannels.length > 1 ? "s" : ""} {filteredChannels.join(", ")} (zero phase). Raw and
                            calibrated values are exported as always.
                        </span>
                    </span>
                </label>
            {/if}

            {#if view.s === "form" && view.error}
                <div class="alert alert-error text-sm">
                    <span>{view.error}</span>
                </div>
            {/if}

            {#if warning}
                <div class="alert alert-warning text-sm">
                    <span>{warning}</span>
                </div>
            {/if}

            {#if exporting || view.s === "done"}
                {@const bytes = view.s === "running" ? view.received : view.s === "done" ? view.size : 0}
                <div class="space-y-2">
                    <!-- The exporter does not announce a size, so the bar has no real maximum. -->
                    <progress class="progress progress-warning w-full" value={bytes} max={Math.max(bytes, 1)}></progress>
                    <p class="text-sm text-base-content/70">Downloaded {formatBytes(bytes)}</p>
                </div>
            {/if}

            <div class="modal-action">
                <button
                    type="button"
                    class="btn btn-ghost"
                    onclick={onclose}
                >
                    {exporting ? "Cancel Download" : view.s === "done" ? "Close" : "Cancel"}
                </button>
                <button
                    type="submit"
                    class="btn btn-warning"
                    disabled={exporting}
                >
                    {exporting ? "Downloading..." : "Start Download"}
                </button>
            </div>
        </form>
    </div>
    <div
        class="modal-backdrop bg-black/40"
        role="button"
        tabindex="0"
        onclick={() => {
            // While downloading, only the Cancel Download button stops it.
            if (!exporting) onclose();
        }}
        onkeydown={(event) => {
            if (!exporting && (event.key === "Escape" || event.key === "Enter" || event.key === " ")) {
                event.preventDefault();
                onclose();
            }
        }}
    ></div>
</div>
