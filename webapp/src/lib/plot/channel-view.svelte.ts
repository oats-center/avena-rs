/**
 * State of one channel on the live plot page: its settings, acquisition state, the live
 * buffer and the snapshot the plot draws.
 *
 * The page keeps one {@link ChannelView} per enabled channel. Settings and trigger
 * state are reactive; the live buffer is not (it changes on every message) and is
 * copied into {@link ChannelView.liveData} at most about 30 times a second.
 *
 * @module
 */
import { applyAxisLimitInput, parseFiniteInput, type AxisLimits } from './axis';
import {
    DEFAULT_TRIGGER_SETTINGS,
    defaultAxisSettings,
    isTriggerMode,
    type AxisSettings,
    type ChannelPlotMode,
    type ChannelStreamStatus
} from './channel';
import type { CalibrationSpec } from '../calibration';
import { describeFilters, hasActiveFilters, type ChannelFilterSettings } from '../filter-settings';
import { planFilters, type FilterPlan } from '../filters';
import { LiveChannelFilter } from './live-filter';
import { computeValueRange } from './render';
import { createLiveChannel, type DataPoint, type LiveChannel } from './stream';
import {
    FRESH_EDGE,
    RUNNING,
    advanceTrigger,
    triggerRule,
    waitingState,
    type Acquisition,
    type EdgeState,
    type TriggerRule,
    type TriggerSettings
} from './trigger';

/** One channel of the plot page. */
export class ChannelView {
    /** LabJack channel number. */
    readonly channel: number;
    /** Plot mode, chosen in the Plot Mode select. */
    mode = $state<ChannelPlotMode>('free_run');
    /** Axis settings. Replaced, never changed in place. */
    axis = $state.raw<AxisSettings>(defaultAxisSettings(1));
    /** Why the last typed axis limit was rejected, or `""`. */
    axisError = $state('');
    /** Trigger settings. Replaced, never changed in place. */
    trigger = $state.raw<TriggerSettings>(DEFAULT_TRIGGER_SETTINGS);
    /**
     * Where the channel is in its acquisition: `running` in free run, else the trigger
     * state with the capture it shows, if any. Replaced only when it changes.
     */
    acquisition = $state.raw<Acquisition>(RUNNING);
    /** Edge detector state between batches. Not reactive. */
    private edge: EdgeState = FRESH_EDGE;
    /** Copy of the newest part of the live buffer, drawn by the plot. */
    liveData = $state.raw<DataPoint[]>([]);
    /** Stream counters shown in Data Statistics; `null` until the first snapshot. */
    streamStatus = $state.raw<ChannelStreamStatus | null>(null);
    /**
     * Rolling live buffer and stream state. Not reactive: changed in place on every
     * message. Sorted by sample time with no duplicates (see `stream.ts`).
     */
    live: LiveChannel = createLiveChannel();
    /**
     * The channel's noise filters, or `null` when none runs at the configured rate.
     * Not reactive; see `live-filter.ts`.
     */
    filter: LiveChannelFilter | null = null;
    /** What runs at the configured rate, for the filter notes; `null` without filters. */
    filterPlan = $state.raw<FilterPlan | null>(null);
    /** Short description of the configured filters, e.g. `despike, −10 Hz`; `""` for none. */
    filterDescription = $state('');
    /** Filtered / Raw switch of the plot. Not saved. */
    showFiltered = $state(true);

    /**
     * @param channel - LabJack channel number.
     * @param autoTimeWindowSec - Automatic X window; the default X window.
     */
    constructor(channel: number, autoTimeWindowSec: number) {
        this.channel = channel;
        this.axis = defaultAxisSettings(autoTimeWindowSec);
    }

    /**
     * Empties the buffer, stream state, counters and snapshot, so the next data starts
     * a fresh trace, and arms the trigger. A complete capture is kept; one that was
     * still collecting is dropped.
     */
    resetStream() {
        const held = this.acquisition;
        this.live = createLiveChannel();
        this.filter?.reset();
        this.arm();
        if (held.kind === 'holding') this.acquisition = held;
        this.liveData = [];
        this.streamStatus = null;
    }

    /**
     * Sets up the channel's noise filters from its config.
     *
     * @param settings - The channel's `sensor_settings.filters` entry, if any.
     * @param calibration - The channel's calibration.
     * @param scanRateHz - Configured scan rate, used for the notes; the filter itself
     *   follows the rate of the data.
     */
    configureFilter(settings: ChannelFilterSettings | undefined, calibration: CalibrationSpec, scanRateHz: number) {
        this.filter = null;
        this.filterPlan = null;
        this.filterDescription = '';
        if (!settings || !hasActiveFilters(settings)) return;
        const plan = planFilters(settings, scanRateHz);
        this.filterPlan = plan;
        this.filterDescription = describeFilters(settings);
        if (plan.active) {
            this.filter = new LiveChannelFilter(settings, calibration);
            this.filter.showFiltered = this.showFiltered;
        }
    }

    /**
     * Switches the plot between filtered and raw (calibrated) values. The live buffer
     * is switched in place and the trigger is armed again without its capture: the
     * level was crossed by the other trace, and the capture shares its points with the
     * buffer only as far back as the buffer reaches.
     *
     * @param show - `true` for filtered.
     */
    setShowFiltered(show: boolean) {
        if (this.showFiltered === show) return;
        this.showFiltered = show;
        this.filter?.setShowFiltered(show, this.live.buffer);
        this.arm();
    }

    /**
     * The trigger rule for the current settings: the X window as the capture window,
     * and for the automatic hysteresis the fixed Y range, or with auto Y the span of
     * the live buffer. Samples more than 2.5 intervals apart count as a gap.
     */
    private rule(): TriggerRule {
        const { autoY, yMin, yMax, xWindowSec } = this.axis;
        const range = autoY ? computeValueRange(this.live.buffer) : { min: yMin, max: yMax };
        const intervalMs = this.live.stream?.lastIntervalMs ?? Number.POSITIVE_INFINITY;
        return triggerRule(this.trigger, xWindowSec, range ? range.max - range.min : 0, 2.5 * intervalMs);
    }

    /**
     * Arms the trigger from scratch: drops the capture and the detector state, so a
     * signal already past the level has to cross it again. In free run it only clears.
     */
    arm() {
        this.edge = FRESH_EDGE;
        this.acquisition = isTriggerMode(this.mode) ? waitingState(this.live.buffer, this.rule()) : RUNNING;
    }

    /**
     * Advances the acquisition after a batch was appended to the live buffer (see
     * `advanceTrigger`). Does nothing in free run, or while single-shot holds a capture.
     *
     * @param chunkStartIndex - Index in the live buffer of the batch's first point.
     * @param reset - The buffer was emptied before this batch (timeline jumped back).
     * @param chunk - Points just appended, oldest first.
     */
    onChunk(chunkStartIndex: number, reset: boolean, chunk: DataPoint[]) {
        const singleShot = this.mode === 'trigger_single';
        if (!isTriggerMode(this.mode) || (singleShot && this.acquisition.kind === 'holding')) return;
        const next = advanceTrigger(
            { acquisition: this.acquisition, edge: this.edge },
            singleShot,
            this.rule(),
            this.live.buffer,
            chunkStartIndex,
            reset,
            chunk
        );
        this.edge = next.edge;
        if (next.acquisition !== this.acquisition) this.acquisition = next.acquisition;
    }

    /**
     * Changes the plot mode.
     *
     * Going from single-shot to normal keeps the capture and carries on. Every other
     * change arms from scratch, so entering single-shot never starts out holding.
     *
     * @param next - Mode chosen in the Plot Mode select.
     * @returns `false` when the mode did not change.
     */
    setMode(next: ChannelPlotMode): boolean {
        const current = this.mode;
        if (current === next) return false;
        this.mode = next;
        if (!(current === 'trigger_single' && next === 'trigger_normal')) this.arm();
        return true;
    }

    /**
     * Merges changes into the axis settings and clears the axis input message, which
     * described an earlier rejected value.
     *
     * @param updates - Fields to change.
     */
    updateAxis(updates: Partial<AxisSettings>) {
        this.axisError = '';
        this.axis = { ...this.axis, ...updates };
    }

    /**
     * Applies a typed Y Min, Y Max or X Window.
     *
     * Any finite number is accepted, including 0, as long as Y Min stays below Y Max
     * and the X window is above 0 (see `applyAxisLimitInput`). Otherwise the reason is
     * kept in {@link axisError}.
     *
     * @param field - Limit being edited.
     * @param text - Text typed in the input.
     * @returns `null` when applied, else the value to put back into the input.
     */
    commitAxisLimit(field: keyof AxisLimits, text: string): string | null {
        const current = this.axis;
        const result = applyAxisLimitInput(current, field, text);
        if (result.ok) {
            this.updateAxis(result.limits);
            return null;
        }
        this.axisError = result.error;
        return String(current[field]);
    }

    /**
     * Merges changes into the trigger settings and un-primes the edge detector, which
     * was primed against the old level or edge. A capture is not affected.
     *
     * @param updates - Fields to change.
     */
    private updateTrigger(updates: Partial<TriggerSettings>) {
        this.trigger = { ...this.trigger, ...updates };
        this.edge = { ...this.edge, primed: false };
    }

    /**
     * Applies a typed trigger level. Any finite number is accepted, including 0.
     *
     * @param text - Text typed in the input.
     * @returns `null` when applied, else the value to put back into the input.
     */
    commitTriggerLevel(text: string): string | null {
        const level = parseFiniteInput(text);
        if (level === null) return String(this.trigger.level);
        this.updateTrigger({ level });
        return null;
    }

    /**
     * Sets the trigger edge.
     *
     * @param type - `rising` or `falling`.
     */
    setTriggerEdge(type: TriggerSettings['type']) {
        this.updateTrigger({ type });
    }

    /**
     * Sets the trigger position from typed text: an integer clamped to 0 to 95, and 0
     * for anything that is not a number.
     *
     * @param text - Text typed in the input.
     */
    setPreTriggerPercent(text: string) {
        const raw = parseInt(text, 10) || 0;
        this.updateTrigger({ preTriggerPercent: Math.min(95, Math.max(0, raw)) });
    }
}
