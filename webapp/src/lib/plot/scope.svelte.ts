/**
 * The acquisition shared by every channel on the live plot page: one mode, one time
 * window and one trigger for the screen, and the capture they produce.
 *
 * The trigger watches one channel, the source. When it fires at `t0`, the capture
 * window `[t0 - pre, t0 + post]` is cut out of every shown channel, so all traces
 * share one time axis with 0 at the trigger. The source's samples come from the
 * trigger logic in `trigger.ts`; every other channel gives the samples its live buffer
 * holds for that window.
 *
 * Channels arrive in separate messages, so when the source fires the others may not
 * have the end of the window yet. A channel's part of the capture is fixed once its
 * buffer has reached the window end. The capture is settled when every shown channel
 * is fixed, or {@link LATE_CHANNEL_TIMEOUT_MS} after the source finished, when the
 * channels still missing are fixed with what they have.
 *
 * Every settled capture also goes into {@link Scope.history}, the last
 * {@link HISTORY_LIMIT} of them, so an earlier one can be put back on screen
 * ({@link Scope.view}) while the acquisition carries on underneath.
 *
 * @module
 */
import { parseFiniteInput } from './axis';
import { DEFAULT_TRIGGER_SETTINGS, isTriggerMode, type ChannelPlotMode } from './channel';
import type { ChannelView } from './channel-view.svelte';
import type { Quantity } from './quantity';
import { computeValueRange, formatClock } from './render';
import { lowerBound, upperBound, type DataPoint } from './stream';
import {
    FRESH_EDGE,
    RUNNING,
    advanceTrigger,
    triggerRule,
    waitingState,
    type Acquisition,
    type EdgeState,
    type TriggerCapture,
    type TriggerRule,
    type TriggerSettings
} from './trigger';

/**
 * How long a finished capture waits for channels whose data has not reached the
 * window end, in ms.
 */
export const LATE_CHANNEL_TIMEOUT_MS = 1000;

/**
 * What the screen is doing: `running` in free run; in a trigger mode `waiting` for a
 * crossing, `collecting` a capture, then `triggered` (normal: shown, still looking)
 * or `held` (single: stopped until armed).
 */
export type ScopeStatus = 'running' | 'waiting' | 'collecting' | 'triggered' | 'held';

/** The capture as the plot draws it. */
export interface CaptureFrame {
    /** Time of the sample that fired the trigger, Unix ms: 0 on the time axis. */
    triggerTime: number;
    /** Start of the capture window, Unix ms. */
    startTime: number;
    /** End of the capture window, Unix ms. */
    endTime: number;
    /** Window before the trigger, seconds. */
    preWindowSec: number;
    /** Window after the trigger, seconds. */
    postWindowSec: number;
    /** Samples in the window of every shown channel, sorted by time. */
    data: ReadonlyMap<number, DataPoint[]>;
}

/** Most captures kept in {@link Scope.history}. */
export const HISTORY_LIMIT = 20;
/** Bytes one stored sample takes: its time and its value as 64-bit floats. */
export const HISTORY_BYTES_PER_SAMPLE = 16;
/**
 * Largest stored slice of one channel, bytes (131,072 samples). A capture with a
 * larger one keeps its summary only.
 */
export const HISTORY_MAX_SLICE_BYTES = 2 * 1024 * 1024;
/** Most bytes of samples the history holds; beyond it the oldest captures are dropped. */
export const HISTORY_MAX_BYTES = 64 * 1024 * 1024;

/** The samples of one channel in a stored capture. */
export interface CaptureSlice {
    /** Sample times, Unix ms, ascending. */
    times: Float64Array;
    /** Values as drawn when the capture was taken; `NaN` for a gap or a missing sample. */
    values: Float64Array;
}

/** One finished capture in {@link Scope.history}. */
export interface CaptureRecord {
    /** Number of the capture, counted from 1 for this scope. */
    id: number;
    /** Time of the sample that fired the trigger, Unix ms. */
    triggerTime: number;
    /** Start of the capture window, Unix ms. */
    startTime: number;
    /** End of the capture window, Unix ms. */
    endTime: number;
    /** Window before the trigger, seconds. */
    preWindowSec: number;
    /** Window after the trigger, seconds. */
    postWindowSec: number;
    /** Channels shown when the capture settled, in rail order. */
    channels: number[];
    /** Largest absolute value of each channel; `null` for a channel with no sample. */
    peaks: ReadonlyMap<number, number | null>;
    /**
     * The samples of each channel, or `null` when a channel's slice is above
     * {@link HISTORY_MAX_SLICE_BYTES}: such a capture cannot be viewed again.
     */
    slices: ReadonlyMap<number, CaptureSlice> | null;
}

/** Bytes of samples a stored capture holds. */
const historyBytes = (record: CaptureRecord): number => {
    let samples = 0;
    for (const slice of record.slices?.values() ?? []) samples += slice.times.length;
    return samples * HISTORY_BYTES_PER_SAMPLE;
};

/** The capture of an acquisition, or `null`. */
const captureOf = (acquisition: Acquisition): TriggerCapture | null =>
    'capture' in acquisition ? acquisition.capture : null;

/** The samples of `buffer` inside a capture's window. */
const windowOf = (buffer: DataPoint[], capture: TriggerCapture): DataPoint[] =>
    buffer.slice(lowerBound(buffer, capture.startTime), upperBound(buffer, capture.endTime));

/**
 * Text of the one status shown in the toolbar.
 *
 * @param status - The scope's status.
 * @param triggerTime - Trigger time of the capture on screen, Unix ms.
 * @param viewedTime - Trigger time of the stored capture on screen instead, Unix ms.
 * @returns `Viewing hh:mm:ss.mmm` for a stored capture; else `Waiting`, `Collecting`,
 *   `Triggered hh:mm:ss.mmm` or `Held hh:mm:ss.mmm`; `""` in free run.
 */
export function scopeStatusText(status: ScopeStatus, triggerTime: number | undefined, viewedTime?: number): string {
    if (viewedTime !== undefined) return `Viewing ${formatClock(viewedTime)}`;
    switch (status) {
        case 'running':
            return '';
        case 'waiting':
            return 'Waiting';
        case 'collecting':
            return 'Collecting';
        default: {
            const word = status === 'held' ? 'Held' : 'Triggered';
            return triggerTime === undefined ? word : `${word} ${formatClock(triggerTime)}`;
        }
    }
}

/** Mode, time window, trigger and capture of the plot page. */
export class Scope {
    /** Plot mode. Change it with {@link Scope.setMode}. */
    mode = $state<ChannelPlotMode>('free_run');
    /** Time window in seconds: the width of the live plot and of a capture. */
    windowSec = $state(1);
    /** Trigger settings. Replaced, never changed in place. */
    trigger = $state.raw<TriggerSettings>(DEFAULT_TRIGGER_SETTINGS);
    /** Shown channels, in rail order. Set by {@link Scope.setShown}. */
    shown = $state.raw<number[]>([]);
    /** Source channel chosen by the user; used while it is shown. */
    private chosenSource = $state<number | null>(null);
    /**
     * Where the source channel is in its acquisition (see `trigger.ts`): `running` in
     * free run, else the trigger state with its capture, if any.
     */
    acquisition = $state.raw<Acquisition>(RUNNING);
    /** True once every shown channel's part of the capture is fixed. */
    private settled = $state(false);
    /** The capture the plot draws, or `null` for the live traces. Set by {@link Scope.publish}. */
    frame = $state.raw<CaptureFrame | null>(null);
    /** Window of the newest capture, kept after arming, for the download dialog. */
    lastCapture = $state.raw<{ startTime: number; endTime: number } | null>(null);
    /** Whether channels with noise filters show filtered values. Not saved. */
    showFiltered = $state(true);
    /** What geophone channels show; deflection needs a settled capture (see `quantity.ts`). */
    quantity = $state<Quantity>('velocity');
    /** The last {@link HISTORY_LIMIT} settled captures, newest first. Replaced, never changed in place. */
    history = $state.raw<CaptureRecord[]>([]);
    /**
     * A stored capture put on screen by {@link Scope.view}, with its `id`; `null` for
     * the live screen. The acquisition is not affected by it.
     */
    viewed = $state.raw<(CaptureFrame & { id: number }) | null>(null);
    /** Number of the next capture. */
    private nextId = 1;

    /** Edge detector state between batches. */
    private edge: EdgeState = FRESH_EDGE;
    /** Channel the capture was triggered on. */
    private captureSource: number | null = null;
    /** Fixed parts of the capture, by channel. */
    private pieces = new Map<number, DataPoint[]>();
    /** When {@link Scope.settle} first saw the source finished with channels missing. */
    private sourceDoneAt: number | null = null;
    /** True when {@link Scope.frame} no longer matches the capture. */
    private stale = false;

    /**
     * @param views - State of every enabled channel, by channel number.
     * @param windowSec - Time window to start with, seconds.
     */
    constructor(
        private views: ReadonlyMap<number, ChannelView>,
        windowSec: number = 1
    ) {
        this.windowSec = windowSec;
    }

    /**
     * Points the scope at another set of channel views, after a reconnect.
     *
     * @param views - State of every enabled channel, by channel number.
     */
    attach(views: ReadonlyMap<number, ChannelView>): void {
        this.views = views;
    }

    /** The trigger source: the chosen channel while it is shown, else the first shown one. */
    get source(): number | null {
        const chosen = this.chosenSource;
        return chosen !== null && this.shown.includes(chosen) ? chosen : (this.shown[0] ?? null);
    }

    /** What the screen is doing; see {@link ScopeStatus}. */
    get status(): ScopeStatus {
        if (!isTriggerMode(this.mode)) return 'running';
        if (!('capture' in this.acquisition)) return 'waiting';
        if (!this.settled) return 'collecting';
        return this.mode === 'trigger_single' ? 'held' : 'triggered';
    }

    /**
     * The trigger rule for the current settings: the time window as the capture
     * window, and for the automatic hysteresis the source's manual Y range, or else
     * the span of its live buffer. Samples more than 2.5 intervals apart count as a gap.
     */
    private rule(view: ChannelView | undefined): TriggerRule {
        const range = view?.yRange ?? (view ? computeValueRange(view.live.buffer) : null);
        const intervalMs = view?.live.stream?.lastIntervalMs ?? Number.POSITIVE_INFINITY;
        return triggerRule(this.trigger, this.windowSec, range ? range.max - range.min : 0, 2.5 * intervalMs);
    }

    /** Forgets the capture's parts, for a new capture or none. */
    private dropPieces(): void {
        this.pieces.clear();
        this.settled = false;
        this.sourceDoneAt = null;
        this.stale = true;
    }

    /**
     * Arms the trigger from scratch: drops the capture and the detector state, so a
     * signal already past the level has to cross it again. In free run it only clears.
     */
    arm(): void {
        const view = this.source === null ? undefined : this.views.get(this.source);
        this.edge = FRESH_EDGE;
        this.dropPieces();
        this.frame = null;
        this.acquisition = isTriggerMode(this.mode) ? waitingState(view?.live.buffer ?? [], this.rule(view)) : RUNNING;
    }

    /**
     * Changes the plot mode.
     *
     * Going from single to normal keeps the capture and carries on. Every other change
     * arms from scratch, so entering single never starts out holding.
     *
     * @param next - Mode chosen in the toolbar.
     */
    setMode(next: ChannelPlotMode): void {
        const current = this.mode;
        if (current === next) return;
        this.mode = next;
        if (!(current === 'trigger_single' && next === 'trigger_normal')) this.arm();
    }

    /**
     * Sets the time window. A capture on screen keeps the window it was taken with.
     *
     * @param seconds - New window, above 0.
     */
    setWindow(seconds: number): void {
        if (seconds > 0) this.windowSec = seconds;
    }

    /**
     * Runs after the source may have changed: the detector state belonged to the old
     * channel, and a capture that was still filling can no longer be finished. A
     * finished capture stays on screen.
     *
     * @param before - Source before the change.
     */
    private sourceMayHaveChanged(before: number | null): void {
        if (this.source === before) return;
        this.edge = FRESH_EDGE;
        if (isTriggerMode(this.mode) && this.acquisition.kind !== 'holding') this.arm();
    }

    /**
     * Runs after a channel's buffer was emptied for a fresh trace: if it is the
     * source, the detector starts over and a capture that was still filling is dropped.
     *
     * @param channel - LabJack channel number.
     */
    restarted(channel: number): void {
        if (channel !== this.source) return;
        this.edge = FRESH_EDGE;
        if (isTriggerMode(this.mode) && this.acquisition.kind !== 'holding') this.arm();
    }

    /**
     * Chooses the trigger source. While that channel is not shown, the first shown
     * channel is the source.
     *
     * @param channel - LabJack channel number.
     */
    setSource(channel: number): void {
        const before = this.source;
        this.chosenSource = channel;
        this.sourceMayHaveChanged(before);
    }

    /**
     * Sets the shown channels. A channel no longer shown loses its part of the
     * capture; one newly shown gets what its buffer holds for the capture window. If
     * the source is no longer shown, the first shown channel becomes the source.
     *
     * @param channels - Shown channels, in rail order.
     */
    setShown(channels: number[]): void {
        const before = this.source;
        for (const channel of this.shown) {
            if (!channels.includes(channel)) this.pieces.delete(channel);
        }
        this.shown = channels;
        this.sourceMayHaveChanged(before);
        if (this.settled) for (const channel of channels) this.fix(channel, true);
        this.stale = true;
    }

    /**
     * Merges changes into the trigger settings and un-primes the edge detector, which
     * was primed against the old level or edge. A capture is not affected.
     */
    private updateTrigger(updates: Partial<TriggerSettings>): void {
        this.trigger = { ...this.trigger, ...updates };
        this.edge = { ...this.edge, primed: false };
    }

    /**
     * Sets the trigger level, in the source channel's unit.
     *
     * @param level - Any finite number; others are ignored.
     */
    setLevel(level: number): void {
        if (Number.isFinite(level)) this.updateTrigger({ level });
    }

    /**
     * Applies a typed trigger level. Any finite number is accepted, including 0.
     *
     * @param text - Text typed in the input.
     * @returns `null` when applied, else the value to put back into the input.
     */
    commitLevel(text: string): string | null {
        const level = parseFiniteInput(text);
        if (level === null) return String(this.trigger.level);
        this.setLevel(level);
        return null;
    }

    /**
     * Sets the trigger edge.
     *
     * @param type - `rising` or `falling`.
     */
    setEdge(type: TriggerSettings['type']): void {
        this.updateTrigger({ type });
    }

    /**
     * Sets the trigger position: the share of the window before the trigger.
     *
     * @param percent - Rounded and clamped to 0 to 95; 0 for anything that is not a number.
     */
    setPosition(percent: number): void {
        const whole = Number.isFinite(percent) ? Math.round(percent) : 0;
        this.updateTrigger({ preTriggerPercent: Math.min(95, Math.max(0, whole)) });
    }

    /**
     * Switches every channel with noise filters between filtered and raw (calibrated)
     * values and arms the trigger again without its capture: the level was crossed by
     * the other trace, and a capture shares its points with the buffers only as far
     * back as they reach.
     *
     * @param show - `true` for filtered.
     */
    setShowFiltered(show: boolean): void {
        if (this.showFiltered === show) return;
        this.showFiltered = show;
        for (const view of this.views.values()) view.setShowFiltered(show);
        this.arm();
    }

    /**
     * Fixes a channel's part of the capture: the source's once its capture is
     * complete, another channel's once its buffer has reached the window end.
     *
     * @param channel - LabJack channel number.
     * @param force - Fix a channel that has not reached the window end with what its
     *   buffer holds.
     */
    private fix(channel: number, force = false): void {
        const capture = captureOf(this.acquisition);
        if (!capture || this.pieces.has(channel)) return;
        if (channel === this.captureSource) {
            if (capture.complete) this.pieces.set(channel, capture.data);
            return;
        }
        const buffer = this.views.get(channel)?.live.buffer ?? [];
        const reached = buffer.length > 0 && buffer[buffer.length - 1].timestamp >= capture.endTime;
        if (reached || force) this.pieces.set(channel, windowOf(buffer, capture));
    }

    /**
     * Advances the acquisition after a batch was appended to a channel's live buffer.
     *
     * A batch of the source goes through the trigger logic (see `advanceTrigger`),
     * unless single mode already holds a capture; a new capture drops the parts of the
     * previous one. A batch of any channel that takes its buffer to the window end
     * fixes that channel's part, before the buffer rolls on. Does nothing in free run.
     *
     * @param channel - Channel the batch belongs to.
     * @param chunkStartIndex - Index in its live buffer of the batch's first point.
     * @param reset - The buffer was emptied before this batch (timeline jumped back).
     * @param chunk - Points just appended, oldest first.
     */
    onChunk(channel: number, chunkStartIndex: number, reset: boolean, chunk: DataPoint[]): void {
        if (!isTriggerMode(this.mode)) return;
        const view = this.views.get(channel);
        if (!view) return;
        const singleShot = this.mode === 'trigger_single';
        if (channel === this.source && !(singleShot && this.acquisition.kind === 'holding')) {
            const before = captureOf(this.acquisition);
            const next = advanceTrigger(
                { acquisition: this.acquisition, edge: this.edge },
                singleShot,
                this.rule(view),
                view.live.buffer,
                chunkStartIndex,
                reset,
                chunk
            );
            this.edge = next.edge;
            if (next.acquisition !== this.acquisition) {
                const after = captureOf(next.acquisition);
                this.acquisition = next.acquisition;
                if (after?.triggerTime !== before?.triggerTime || (reset && before && !before.complete)) {
                    this.dropPieces();
                    this.captureSource = channel;
                    if (after) {
                        this.lastCapture = { startTime: after.startTime, endTime: after.endTime };
                        // A channel ahead of the source may already be past the window end.
                        for (const shown of this.shown) this.fix(shown);
                    }
                }
            }
        }
        if (!this.settled && 'capture' in this.acquisition) {
            this.fix(channel);
            this.stale = true;
        }
    }

    /**
     * Settles the capture when it is done: every shown channel fixed, or the source
     * finished {@link LATE_CHANNEL_TIMEOUT_MS} ago. Called on every frame, so the
     * timeout passes even when no data arrives.
     *
     * @param now - Monotonic time, ms (`performance.now()`).
     */
    settle(now: number): void {
        const capture = captureOf(this.acquisition);
        if (!capture || this.settled) return;
        for (const channel of this.shown) this.fix(channel);
        if (!capture.complete) return;
        if (this.shown.some((channel) => !this.pieces.has(channel))) {
            this.sourceDoneAt ??= now;
            if (now - this.sourceDoneAt < LATE_CHANNEL_TIMEOUT_MS) return;
            for (const channel of this.shown) this.fix(channel, true);
        }
        this.settled = true;
        this.stale = true;
        this.remember(capture);
    }

    /**
     * Puts the settled capture at the front of {@link Scope.history}: its times, each
     * shown channel's peak and, unless one is above {@link HISTORY_MAX_SLICE_BYTES}, a
     * compact copy of each channel's samples. Then drops the oldest captures beyond
     * {@link HISTORY_LIMIT} and {@link HISTORY_MAX_BYTES}.
     */
    private remember(capture: TriggerCapture): void {
        const channels = this.shown.filter((channel) => this.pieces.has(channel));
        const peaks = new Map<number, number | null>();
        let slices: Map<number, CaptureSlice> | null = new Map();
        for (const channel of channels) {
            const piece = this.pieces.get(channel)!;
            const keep = slices !== null && piece.length * HISTORY_BYTES_PER_SAMPLE <= HISTORY_MAX_SLICE_BYTES;
            const slice = keep ? { times: new Float64Array(piece.length), values: new Float64Array(piece.length) } : null;
            let peak: number | null = null;
            for (let i = 0; i < piece.length; i++) {
                const value = piece[i].value;
                if (slice) {
                    slice.times[i] = piece[i].timestamp;
                    slice.values[i] = value;
                }
                if (Number.isFinite(value) && Math.abs(value) > (peak ?? -1)) peak = Math.abs(value);
            }
            peaks.set(channel, peak);
            if (slice) slices!.set(channel, slice);
            else slices = null;
        }
        const record: CaptureRecord = {
            id: this.nextId++,
            triggerTime: capture.triggerTime,
            startTime: capture.startTime,
            endTime: capture.endTime,
            preWindowSec: capture.preWindowSec,
            postWindowSec: capture.postWindowSec,
            channels,
            peaks,
            slices
        };
        const history = [record, ...this.history].slice(0, HISTORY_LIMIT);
        let bytes = history.reduce((sum, entry) => sum + historyBytes(entry), 0);
        while (history.length > 1 && bytes > HISTORY_MAX_BYTES) bytes -= historyBytes(history.pop()!);
        this.history = history;
    }

    /**
     * Puts a stored capture on screen. The acquisition carries on underneath, and
     * {@link Scope.viewLive} returns to it. Does nothing for a capture whose samples
     * were not kept.
     *
     * @param index - Place in {@link Scope.history}, 0 for the newest.
     * @returns `true` when the capture is now on screen.
     */
    view(index: number): boolean {
        const record = this.history[index];
        if (!record?.slices) return false;
        const data = new Map<number, DataPoint[]>();
        for (const [channel, slice] of record.slices) {
            const points = new Array<DataPoint>(slice.times.length);
            for (let i = 0; i < points.length; i++) points[i] = { timestamp: slice.times[i], value: slice.values[i] };
            data.set(channel, points);
        }
        this.viewed = {
            id: record.id,
            triggerTime: record.triggerTime,
            startTime: record.startTime,
            endTime: record.endTime,
            preWindowSec: record.preWindowSec,
            postWindowSec: record.postWindowSec,
            data
        };
        return true;
    }

    /** Returns from a stored capture to the live screen. */
    viewLive(): void {
        this.viewed = null;
    }

    /**
     * Returns the time interval of a stored capture, for a download of it.
     *
     * @param index - Place in {@link Scope.history}, 0 for the newest.
     * @returns Start and end of the capture window, Unix ms; `null` for no such capture.
     */
    captureInterval(index: number): { start: number; end: number } | null {
        const record = this.history[index];
        return record ? { start: record.startTime, end: record.endTime } : null;
    }

    /**
     * Copies the capture into {@link Scope.frame} when it changed since the last call:
     * the fixed part of each shown channel, and for a channel still filling what its
     * buffer holds of the window so far.
     *
     * @returns `true` when the frame was replaced.
     */
    publish(): boolean {
        if (!this.stale) return false;
        this.stale = false;
        const capture = captureOf(this.acquisition);
        if (!capture) {
            if (!this.frame) return false;
            this.frame = null;
            return true;
        }
        const data = new Map<number, DataPoint[]>();
        for (const channel of this.shown) {
            const piece =
                this.pieces.get(channel) ??
                (channel === this.captureSource
                    ? capture.data
                    : windowOf(this.views.get(channel)?.live.buffer ?? [], capture));
            data.set(channel, piece);
        }
        this.frame = {
            triggerTime: capture.triggerTime,
            startTime: capture.startTime,
            endTime: capture.endTime,
            preWindowSec: capture.preWindowSec,
            postWindowSec: capture.postWindowSec,
            data
        };
        return true;
    }
}
