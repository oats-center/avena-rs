<script lang="ts">
    import { untrack } from "svelte";
    import {
        DeviceWatch,
        REFRESH_MS,
        SPARK_BUCKETS,
        formatLatest,
        liveState,
        sparkPath,
        staleAfterMs,
        type LiveState,
        type SparkRow
    } from "$lib/device-live";
    import { channelsOf, inputName, inputSummary, sensorLabel, type LabJackConfig } from "$lib/labjack-config";
    import type { NatsService } from "$lib/nats.svelte";

    interface Props {
        /** KV key of the config; goes into the plot link and `data-device`. */
        id: string;
        /** The device. A new object restarts the card's subscriptions. */
        config: LabJackConfig;
        /** The session's shared connection, or `null` while there is none. */
        service: NatsService | null;
        /** `true` to subscribe to the channels and draw them; `false` to probe only. */
        sparklines: boolean;
        /** `true` once the device is known to publish no view stream: use its live subjects. */
        fullRate?: boolean;
        /** Called once when a device above 2000 Hz turns out to publish no view stream. */
        onNoView?: () => void;
        /** Called by the settings button. */
        onEdit: () => void;
        /**
         * Called by the Stop/Start button with the new `labjack_on_off`; resolves once
         * saved. Without it the card has no such button.
         */
        onPower?: (on: boolean) => Promise<void>;
    }

    let { id, config, service, sparklines, fullRate = false, onNoView, onEdit, onPower }: Props = $props();

    /** True while a Stop or Start is being saved. */
    let switching = $state(false);

    /**
     * Stops (after confirming) or starts acquisition. Stopping makes the box close the
     * device, so it can be unplugged or swapped; Start opens whatever is at its address.
     */
    async function togglePower() {
        if (!onPower || switching) return;
        const on = !config.sensor_settings.labjack_on_off;
        if (!on && !confirm(`Stop recording on ${config.labjack_name}?\n\nThe box closes the device, so it can be unplugged or swapped. Press Start to record again.`)) return;
        switching = true;
        try {
            await onPower(on);
        } finally {
            switching = false;
        }
    }

    /** Sparkline box in path units; the SVG stretches it to the row. */
    const SPARK_WIDTH = 120;
    const SPARK_HEIGHT = 20;
    /** Label and colour classes of each state. */
    const STATES: Record<LiveState, { label: string; tone: string }> = {
        recording: { label: "Recording", tone: "text-success" },
        "no-data": { label: "No data", tone: "text-warning" },
        stopped: { label: "Stopped", tone: "text-muted" },
        pending: { label: "Checking", tone: "text-muted" }
    };

    const sensor = $derived(config.sensor_settings);
    let live = $state<LiveState>("pending");
    let rows = $state.raw<SparkRow[]>([]);
    /** Enabled channels that have no sparkline row. */
    const hidden = $derived(Math.max(0, sensor.channels_enabled.length - rows.length));

    // Watch the device while the card is shown; a new config, connection or plan
    // unsubscribes and starts again.
    $effect(() => {
        const watched = config;
        const enabled = watched.sensor_settings.labjack_on_off;
        if (!service) {
            live = enabled ? "pending" : "stopped";
            rows = [];
            return;
        }
        const watch = new DeviceWatch(service.connection, watched, sparklines, Date.now, { fullRate, onNoView: () => onNoView?.() });
        const staleMs = staleAfterMs(watched.sensor_settings);
        const refresh = () => {
            watch.tick();
            live = liveState(enabled, watch.since, watch.lastMessageAt, Date.now(), staleMs);
            rows = watch.rows();
        };
        untrack(refresh);
        const timer = setInterval(refresh, REFRESH_MS);
        return () => {
            clearInterval(timer);
            watch.close();
        };
    });

    /**
     * Groups the channels by sensor type, for a card without sparklines.
     *
     * @returns One entry per sensor type and unit, in channel order: the type's label,
     *   the channel names (the input name for a channel without one) and the unit.
     */
    function channelGroups(): { label: string; names: string[]; unit: string }[] {
        const groups = new Map<string, { label: string; names: string[]; unit: string }>();
        for (const row of channelsOf(sensor)) {
            const unit = row.unit ?? "";
            const key = `${row.format} ${unit}`;
            if (!groups.has(key)) groups.set(key, { label: sensorLabel(row.format), names: [], unit });
            groups.get(key)!.names.push(row.name ?? inputName(sensor, row.channel));
        }
        return [...groups.values()];
    }
</script>

<!--
@component
One device on the device list: name, live state, rate, channel count, inputs (input range or modules),
its channels, and the settings button. The body links to
`/labjacks/plots/<asset_number>?key=<kv key>`.

The state (`[data-live-state]`) comes from the device's live subjects, not only from the
config: Recording while messages arrive, No data when acquisition is enabled and none
arrived for 5 s (longer for a device that publishes less often), Stopped when
acquisition is disabled, Checking for the first seconds. See `$lib/device-live`.

With `sparklines` the card subscribes (core NATS) to its first 6 enabled channels (above
2000 Hz to their view subjects, unless `fullRate`; `onNoView` reports a streamer that
publishes none) and
shows a row per channel (`li[data-spark]`): name, the last 5 s as a min/max line, latest
calibrated value with unit, updated 4 times a second. Without, it receives one message
every 2 s from one channel, for the state only, and lists its channels by sensor type.
It unsubscribes when it is removed or its config changes.

The footer has Stop/Start (`[data-power]`, with `onPower`): it saves `labjack_on_off`
off (after a confirm) or on. Off, the box's streamer closes the device; on, it opens
whatever LabJack (T4, T7 or T8) answers at the box's address, so a device can be
swapped between Stop and Start.
-->
<article class="panel flex flex-col" data-device={id}>
    <a href={`/labjacks/plots/${config.asset_number}?key=${encodeURIComponent(id)}`} class="flex flex-1 flex-col gap-[18px] p-5 pb-4">
        <div class="flex items-baseline justify-between gap-3">
            <h2 class="min-w-0 break-words text-xl font-semibold">{config.labjack_name}</h2>
            <span class="flex shrink-0 items-center gap-2 text-[13px] {STATES[live].tone}" data-live-state={live} role="status">
                <span class="h-2 w-2 rounded-full bg-current"></span>{STATES[live].label}
            </span>
        </div>
        <div class="num flex gap-5 text-sm text-soft">
            <span>{sensor.scan_rate_hz} Hz</span><span>{sensor.channels_enabled.length} ch</span><span>{inputSummary(sensor)}</span>
        </div>
        {#if rows.length > 0}
            <ul class="flex flex-col gap-1.5 text-[13px]">
                {#each rows as row (row.channel)}
                    <li class="grid grid-cols-[minmax(0,4.5rem)_minmax(0,1fr)_auto] items-center gap-2.5" data-spark={row.channel}>
                        <span class="truncate">{row.name}</span>
                        <svg aria-hidden="true" class="h-5 w-full {live === 'recording' ? '' : 'opacity-40'}" viewBox="0 0 {SPARK_WIDTH} {SPARK_HEIGHT}" preserveAspectRatio="none" fill="none"
                            stroke="var(--s{row.index % 8})" stroke-width="1.2" stroke-linejoin="round">
                            <path d={sparkPath(row.points, SPARK_WIDTH, SPARK_HEIGHT, SPARK_BUCKETS)} vector-effect="non-scaling-stroke" />
                        </svg>
                        <span class="num min-w-[5.5rem] text-right text-soft">{formatLatest(row.latest)}{row.unit ? ` ${row.unit}` : ""}</span>
                    </li>
                {/each}
                {#if hidden > 0}<li class="num text-muted">+{hidden} ch</li>{/if}
            </ul>
        {:else}
            <ul class="flex flex-col gap-1.5 text-[13px]">
                {#each channelGroups() as group}
                    <li class="grid grid-cols-[auto_minmax(0,1fr)_auto] gap-2.5">
                        <span class="text-muted">{group.label}</span>
                        <span class="truncate">{group.names.join(" · ")}</span>
                        <span class="num text-soft">{group.unit}</span>
                    </li>
                {/each}
            </ul>
        {/if}
    </a>
    <div class="flex items-center justify-end gap-1 border-t border-line px-2 py-1">
        {#if onPower}
            <button type="button" class="btn-line" data-power={sensor.labjack_on_off ? "on" : "off"} disabled={switching}
                title={sensor.labjack_on_off ? "Stop recording and release the device" : "Start recording"} onclick={togglePower}>
                {switching ? "Saving…" : sensor.labjack_on_off ? "Stop" : "Start"}
            </button>
        {/if}
        <button type="button" class="btn-icon" aria-label="Device settings" onclick={onEdit}>
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 5h7M14 5h1M3 13h1M8 13h7"/><circle cx="12" cy="5" r="2"/><circle cx="6" cy="13" r="2"/></svg>
        </button>
    </div>
</article>
