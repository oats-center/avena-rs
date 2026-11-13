<script lang="ts">
    import { onMount } from "svelte";
    import { readSession } from "$lib/config-store";
    import type { LabJackConfig } from "$lib/labjack-config";
    import type { ExportJob } from "$lib/plot/export-job.svelte";
    import {
        exportRangeInputs,
        formatBytes,
        missingChannelsWarning,
        recentDataReadyAt,
        shortTimeZone
    } from "$lib/plot/export-form";
    import { plotChannels } from "$lib/plot/units";

    /** A time range in Unix ms. */
    interface Range {
        start: number;
        end: number;
    }

    /** Component props. See the `@component` block below. */
    interface Props {
        /** Config of the source to export; its enabled channels are offered. */
        config: LabJackConfig;
        /** Channels ticked when the dialog opens. */
        channels: Iterable<number>;
        /** What the plot shows, and the window of the last trigger capture, if any. */
        ranges: { screen: Range; capture: Range | null };
        /** The export this dialog starts and shows. */
        job: ExportJob;
        /** Called on Close, Cancel, Escape or a backdrop click while idle. */
        onclose: () => void;
    }

    let { config, channels, ranges, job, onclose }: Props = $props();

    /** Range presets: what the plot shows, the last capture, or a span ending now. */
    const presets = [
        { id: "screen", label: "On screen", range: () => ranges.screen },
        { id: "capture", label: "Last capture", range: () => ranges.capture },
        { id: "5m", label: "5 min", range: () => ({ start: Date.now() - 300_000, end: Date.now() }) },
        { id: "1h", label: "1 h", range: () => ({ start: Date.now() - 3_600_000, end: Date.now() }) }
    ];

    let dialog: HTMLDialogElement;
    const initial = exportRangeInputs(ranges.screen.start, ranges.screen.end);
    /** Start as a `datetime-local` value (`YYYY-MM-DDTHH:mm:ss`, local time). */
    let start = $state(initial.start);
    /** End as a `datetime-local` value. */
    let end = $state(initial.end);
    /** Preset the times came from; `""` once they were typed. */
    let preset = $state("screen");
    /** Ticked channels. */
    let selected = $state.raw(new Set(channels));
    /** True when a channel has noise filters; the filtered-values box then shows, ticked. */
    const hasFilters = Object.keys(config.sensor_settings.filters ?? {}).length > 0;
    let includeFiltered = $state(hasFilters);

    const view = $derived(job.state);
    /** True from the save dialog until the download ends; the form is locked. */
    const exporting = $derived(view.s === "picking" || view.s === "running");
    /** When the end of the range leaves the archive file still being written, if it has not. */
    const readyAt = $derived(recentDataReadyAt(new Date(end).getTime(), Date.now(), config.rotate_secs));
    /** The one line under the form: an error, missing channels, progress, or the archive delay. */
    const note = $derived.by(() => {
        if (view.s === "form" && view.error) return { text: view.error, tone: "text-error" };
        const missing = view.s === "running" ? view.warning : view.s === "done" ? missingChannelsWarning(view.missing) : "";
        if (missing) return { text: missing, tone: "text-warning" };
        if (view.s === "running") return { text: formatBytes(view.received), tone: "text-soft" };
        if (readyAt) return { text: `Recent data appears after ${readyAt}`, tone: "text-muted" };
        return null;
    });

    /**
     * Fills the times from a preset.
     *
     * @param id - Preset id.
     * @param range - Its range, Unix ms.
     */
    function chooseRange(id: string, range: Range) {
        ({ start, end } = exportRangeInputs(range.start, range.end));
        preset = id;
    }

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

    onMount(() => dialog.showModal());
</script>

<!--
@component
Download dialog of the plot page: range presets (what the plot shows, the last trigger
capture, the last 5 minutes or hour), start and end to the second in the browser's
time zone, the channels, and whether to include filtered values (shown when a channel
has noise filters). One line under the form shows an error, the channels without
samples, the bytes received while downloading, or when data still in the open archive
file can be exported. The form values live here; the export itself and its state live
in the `ExportJob` passed in. After a download that found no samples for some channels
the dialog stays open and names them. While downloading, only Cancel closes it.
-->
<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
<dialog
    bind:this={dialog}
    class="m-auto w-[calc(100%-2rem)] max-w-3xl rounded-xl border border-line bg-base-300 p-0 text-base-content backdrop:bg-black/60"
    aria-labelledby="export-title"
    oncancel={(event) => {
        event.preventDefault();
        if (!exporting) onclose();
    }}
    onclick={(event) => {
        if (event.target === dialog && !exporting) onclose();
    }}
    onclose={() => {
        // A browser may close the dialog on a repeated Escape whatever `cancel` says.
        if (exporting) dialog.showModal();
        else onclose();
    }}
>
    <form class="flex flex-col gap-5 p-5" onsubmit={submit}>
        <h2 id="export-title" class="text-lg font-semibold">Download · {config.labjack_name}</h2>

        <section class="panel flex flex-wrap items-center justify-between gap-3 p-4">
            <div class="flex flex-wrap gap-2">
                {#each presets as option}
                    {@const range = option.range()}
                    <button
                        type="button"
                        data-preset={option.id}
                        class="btn-line {preset === option.id ? 'bg-secondary font-medium' : 'bg-base-300'}"
                        aria-pressed={preset === option.id}
                        disabled={exporting || !range}
                        onclick={() => range && chooseRange(option.id, range)}
                    >{option.label}</button>
                {/each}
            </div>
            <div class="num flex flex-wrap items-center gap-2 text-sm">
                <input
                    id="export-start"
                    type="datetime-local"
                    class="field"
                    aria-label="Start"
                    step="1"
                    bind:value={start}
                    oninput={() => (preset = "")}
                    max={end || undefined}
                    required
                    disabled={exporting}
                />
                <span class="text-muted">→</span>
                <input
                    id="export-end"
                    type="datetime-local"
                    class="field"
                    aria-label="End"
                    step="1"
                    bind:value={end}
                    oninput={() => (preset = "")}
                    min={start || undefined}
                    required
                    disabled={exporting}
                />
                <span class="text-[13px] text-muted">{shortTimeZone()}</span>
            </div>
        </section>

        <section class="panel flex flex-col px-3 py-2" aria-label="Channels">
            {#each plotChannels(config.sensor_settings) as channel}
                <label class="flex min-h-11 cursor-pointer items-center gap-3 px-1 text-sm">
                    <input
                        type="checkbox"
                        data-channel={channel.channel}
                        class="h-[18px] w-[18px] accent-primary"
                        checked={selected.has(channel.channel)}
                        onchange={(event) => toggle(channel.channel, event.currentTarget.checked)}
                        disabled={exporting}
                    />
                    {channel.name}
                </label>
            {/each}
            {#if hasFilters}
                <label class="flex min-h-11 cursor-pointer items-center gap-3 border-t border-line px-1 text-sm">
                    <input
                        id="export-filtered"
                        type="checkbox"
                        class="h-[18px] w-[18px] accent-primary"
                        bind:checked={includeFiltered}
                        disabled={exporting}
                    />
                    Filtered values
                </label>
            {/if}
        </section>

        <div class="flex flex-wrap items-center justify-end gap-3">
            {#if note}
                <span id="export-note" class="num mr-auto text-sm {note.tone}" role="status">{note.text}</span>
            {/if}
            <button id="export-close" type="button" class="btn-line" onclick={onclose}>
                {exporting ? "Cancel" : "Close"}
            </button>
            <button id="export-download" type="submit" class="btn-main h-12 px-5" disabled={exporting}>
                <svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 3v8M5.5 8L9 11.5 12.5 8M3 14.5h12"/></svg>
                Download .csv
            </button>
        </div>
    </form>
</dialog>
