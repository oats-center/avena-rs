/**
 * State of one channel on the live plot page: its live buffer, the snapshot the plot
 * draws, and its display options (filtered or raw values, manual Y limits).
 *
 * The page keeps one {@link ChannelView} per enabled channel. Mode, time window and
 * trigger are shared by all channels and live in `Scope` (`scope.svelte.ts`). The live
 * buffer is not reactive (it changes on every message) and is copied into
 * {@link ChannelView.liveData} at most about 30 times a second.
 *
 * @module
 */
import { applyYLimitInput, type YRange } from './axis';
import type { ChannelStreamStatus } from './channel';
import type { CalibrationSpec } from '../calibration';
import { hasActiveFilters, type ChannelFilterSettings } from '../filter-settings';
import { planFilters } from '../filters';
import { LiveChannelFilter } from './live-filter';
import { LiveResponseCorrection, geophoneResponse } from './quantity';
import { createLiveChannel, type DataPoint, type LiveChannel } from './stream';

/** One channel of the plot page. */
export class ChannelView {
    /** LabJack channel number. */
    readonly channel: number;
    /** Manual Y limits, or `null` to fit the axis to the data. Replaced, never changed in place. */
    yRange = $state.raw<YRange | null>(null);
    /** Copy of the newest part of the live buffer, drawn by the plot in free run. */
    liveData = $state.raw<DataPoint[]>([]);
    /** Newest present value, for the channel rail; `null` before data arrives. */
    latest = $state<number | null>(null);
    /** Stream counters; `null` until the first snapshot. */
    streamStatus = $state.raw<ChannelStreamStatus | null>(null);
    /**
     * Rolling live buffer and stream state. Not reactive: changed in place on every
     * message. Sorted by sample time with no duplicates (see `stream.ts`).
     */
    live: LiveChannel = createLiveChannel();
    /**
     * The channel's noise filters, or `null` when none runs at the rate of the live data.
     * Not reactive; see `live-filter.ts`.
     */
    filter: LiveChannelFilter | null = null;
    /**
     * The response correction of a geophone channel, or `null` for any other channel.
     * Not reactive; see `quantity.ts`.
     */
    correction: LiveResponseCorrection | null = null;

    /**
     * @param channel - LabJack channel number.
     */
    constructor(channel: number) {
        this.channel = channel;
    }

    /**
     * Empties the buffer, stream state, counters and snapshot, so the next data starts
     * a fresh trace.
     */
    resetStream() {
        this.live = createLiveChannel();
        this.filter?.reset();
        this.correction?.reset();
        this.liveData = [];
        this.latest = null;
        this.streamStatus = null;
    }

    /**
     * Sets up the channel's noise filters from its config.
     *
     * A filter the channel already has is kept (with its filtered/raw choice) when
     * filters still run at the rate, so this can be called again when the rate of the
     * live data turns out different.
     *
     * @param settings - The channel's `sensor_settings.filters` entry, if any.
     * @param calibration - The channel's calibration.
     * @param liveRateHz - Sample rate of the data the channel receives (the view
     *   rate for a fast device, see `LiveFeed.liveRateHz`), which decides whether the
     *   filters can run; the filter itself follows the rate of each message.
     */
    configureFilter(settings: ChannelFilterSettings | undefined, calibration: CalibrationSpec, liveRateHz: number) {
        if (!settings || !hasActiveFilters(settings) || !planFilters(settings, liveRateHz).active) {
            this.filter = null;
            return;
        }
        this.filter ??= new LiveChannelFilter(settings, calibration);
    }

    /**
     * Sets up the response correction when the channel is a geophone (see
     * `geophoneResponse`).
     *
     * @param format - The channel's sensor type, its `data_formats` entry.
     * @param calibration - The channel's calibration, with the unit resolved.
     */
    configureCorrection(format: string, calibration: CalibrationSpec) {
        const response = geophoneResponse({ format, calibration });
        this.correction = response && new LiveResponseCorrection(response.f0, response.damping);
    }

    /**
     * Switches the channel between filtered and raw (calibrated) values; the live
     * buffer is switched in place. Does nothing on a channel without filters.
     *
     * @param show - `true` for filtered.
     */
    setShowFiltered(show: boolean) {
        if (this.filter && this.filter.showFiltered !== show) this.filter.setShowFiltered(show, this.live.buffer);
    }

    /**
     * Applies a typed Y limit (see `applyYLimitInput`).
     *
     * @param field - Limit being edited.
     * @param text - Text typed in the input.
     * @returns `null` when applied, else the value to put back into the input.
     */
    commitYLimit(field: keyof YRange, text: string): string | null {
        const current = this.yRange ?? { min: -1, max: 1 };
        const next = applyYLimitInput(current, field, text);
        if (!next) return String(current[field]);
        this.yRange = next;
        return null;
    }
}
