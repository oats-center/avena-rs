/**
 * Per-channel settings and derived values of the live plot page.
 *
 * Pure TypeScript with no Svelte dependency, so it is unit tested directly. The page
 * keeps one {@link "plot/channel-view.svelte"!ChannelView} per enabled channel; these
 * helpers compute what it shows from that state.
 *
 * @module
 */
import type { DataPoint } from './stream';
import type { Acquisition, TriggerCapture, TriggerSettings } from './trigger';

/**
 * Plot mode of one channel.
 *
 * `free_run` scrolls continuously. `trigger_normal` shows a capture of each level
 * crossing and looks for the next one once the capture window has passed.
 * `trigger_single` keeps the first capture until the user presses Arm.
 */
export type ChannelPlotMode = 'free_run' | 'trigger_normal' | 'trigger_single';

/** Axis settings of one channel, edited in its channel card's toolbar. */
export interface AxisSettings {
    /** When true the plot scales Y to the data and ignores `yMin` and `yMax`. */
    autoY: boolean;
    /** Lower Y limit when `autoY` is false. */
    yMin: number;
    /** Upper Y limit when `autoY` is false. Kept above `yMin` by `applyAxisLimitInput`. */
    yMax: number;
    /** Width of the X axis, and of a trigger capture, in seconds. Above 0. */
    xWindowSec: number;
    /** Mirrors the X axis. */
    invertX: boolean;
    /** Mirrors the Y axis. */
    invertY: boolean;
}

/**
 * Stream counters of one channel shown in Data Statistics: messages dropped because
 * the queue overflowed, gaps (missing time between messages), timeline resets, samples
 * skipped as duplicates, and undecodable payloads.
 */
export interface ChannelStreamStatus {
    dropped: number;
    gaps: number;
    resets: number;
    skipped: number;
    decodeErrors: number;
}

/**
 * Samples the automatic X window aims to show; the window is this count divided by
 * the scan rate.
 */
export const TARGET_SAMPLES_PER_WINDOW = 1000;

/**
 * Live snapshots cover this multiple of the channel's X window, so the plot edge is
 * never empty.
 */
export const SNAPSHOT_OVERSCAN_FACTOR = 1.25;

/** Channels plotted when the page opens. */
export const INITIAL_PLOT_CHANNELS = 2;

/** Most channels plotted at once, unless the server sets `PUBLIC_MAX_PLOT_CHANNELS`. */
export const MAX_PLOT_CHANNELS = 2;

/**
 * Reads the most channels plotted at once from the server's `PUBLIC_MAX_PLOT_CHANNELS`.
 *
 * @param value - The variable's text, or `undefined` when unset.
 * @returns The value when it is a whole number from 1 to 16, else {@link MAX_PLOT_CHANNELS}.
 *
 * @example
 * ```ts
 * plotChannelLimit("6");       // 6
 * plotChannelLimit(undefined); // 2
 * plotChannelLimit("lots");    // 2
 * ```
 */
export function plotChannelLimit(value: string | undefined): number {
    const limit = Number(value);
    return Number.isInteger(limit) && limit >= 1 && limit <= 16 ? limit : MAX_PLOT_CHANNELS;
}

/**
 * Returns the automatic X window for a scan rate.
 *
 * @param scanRateHz - Scans per second per channel.
 * @returns {@link TARGET_SAMPLES_PER_WINDOW} divided by the rate, in seconds, at least
 *   0.05. Returns 1 when the rate is not a positive finite number.
 *
 * @example
 * ```ts
 * deriveAutoTimeWindowSec(1000);  // 1
 * deriveAutoTimeWindowSec(50000); // 0.05 (0.02 raised to the minimum)
 * ```
 */
export function deriveAutoTimeWindowSec(scanRateHz: number): number {
    if (!Number.isFinite(scanRateHz) || scanRateHz <= 0) {
        return 1;
    }
    return Math.max(0.05, TARGET_SAMPLES_PER_WINDOW / scanRateHz);
}

/**
 * Axis settings a channel starts with: auto Y with limits -1 to 1, the automatic X
 * window, no inversion.
 *
 * @param autoTimeWindowSec - Automatic X window, seconds.
 */
export function defaultAxisSettings(autoTimeWindowSec: number): AxisSettings {
    return {
        autoY: true,
        yMin: -1,
        yMax: 1,
        xWindowSec: autoTimeWindowSec,
        invertX: false,
        invertY: false
    };
}

/**
 * Trigger settings a channel starts with: a rising edge at 0, 40 % of the window
 * before the trigger and automatic hysteresis.
 */
export const DEFAULT_TRIGGER_SETTINGS: TriggerSettings = {
    type: 'rising',
    level: 0,
    preTriggerPercent: 40,
    hysteresis: null
};

/**
 * Tells whether a mode uses the trigger.
 *
 * @param mode - Plot mode.
 * @returns `true` for `trigger_normal` and `trigger_single`.
 */
export function isTriggerMode(mode: ChannelPlotMode): boolean {
    return mode === 'trigger_normal' || mode === 'trigger_single';
}

/**
 * Chooses the channels to plot after a config load.
 *
 * Keeps channels from the previous selection that are still enabled (up to `limit`),
 * then, if fewer than {@link INITIAL_PLOT_CHANNELS} remain, fills up to that many from
 * `enabledChannels` in config order.
 *
 * @param enabledChannels - `channels_enabled` from the config.
 * @param existingSelection - Selection before the reload, if any.
 * @param limit - Most channels plotted at once.
 * @returns A new set with at most `limit` channels.
 */
export function pickInitialPlotChannels(
    enabledChannels: number[],
    existingSelection?: Set<number>,
    limit: number = MAX_PLOT_CHANNELS
): Set<number> {
    const selected = new Set<number>();

    if (existingSelection) {
        for (const channel of enabledChannels) {
            if (selected.size >= limit) return selected;
            if (existingSelection.has(channel)) selected.add(channel);
        }
    }

    const fill = Math.min(limit, INITIAL_PLOT_CHANNELS);
    for (const channel of enabledChannels) {
        if (selected.size >= fill) break;
        selected.add(channel);
    }

    return selected;
}

/**
 * Returns the selection after ticking or unticking a channel.
 *
 * @param selection - Current selection.
 * @param channel - LabJack channel number.
 * @param checked - New checkbox state.
 * @param limit - Most channels plotted at once.
 * @returns A new set, or `null` when the change is refused (adding past `limit`).
 */
export function togglePlotSelection(
    selection: Set<number>,
    channel: number,
    checked: boolean,
    limit: number = MAX_PLOT_CHANNELS
): Set<number> | null {
    const next = new Set(selection);
    if (checked) {
        if (next.size >= limit) return null;
        next.add(channel);
    } else {
        next.delete(channel);
    }
    return next;
}

/**
 * Returns the number of samples each live buffer keeps.
 *
 * The window is the larger of twice the automatic X window and twice each channel's X
 * window (at least 0.1 s); a trigger capture is one X window long. It is multiplied by
 * the scan rate, plus 10 % and one read of headroom: the actual scan rate can be
 * slightly above the configured one, and gap markers take a slot each.
 *
 * @param scanRateHz - Configured scan rate.
 * @param scansPerRead - Configured scans per read; values below 1 count as 1.
 * @param autoTimeWindowSec - Automatic X window, seconds.
 * @param channels - Axis settings of every channel.
 */
export function requiredBufferPoints(
    scanRateHz: number,
    scansPerRead: number,
    autoTimeWindowSec: number,
    channels: Iterable<{ axis: AxisSettings }>
): number {
    let requiredSeconds = autoTimeWindowSec * 2;
    for (const { axis } of channels) {
        requiredSeconds = Math.max(requiredSeconds, Math.max(0.1, axis.xWindowSec) * 2);
    }
    const perRead = Math.max(1, scansPerRead || 1);
    return Math.ceil(scanRateHz * requiredSeconds * 1.1) + perRead;
}

/**
 * Returns how much of a channel's live buffer the plot snapshot keeps, in ms: the X
 * window times {@link SNAPSHOT_OVERSCAN_FACTOR}, at least 0.25 s.
 *
 * @param xWindowSec - The channel's X window, seconds.
 */
export function snapshotKeepMs(xWindowSec: number): number {
    return Math.max(0.25, xWindowSec * SNAPSHOT_OVERSCAN_FACTOR) * 1000;
}

/**
 * What one channel's `RealTimePlot` draws: the live snapshot scrolling through a
 * window, or a trigger capture with the trigger at 0 s.
 */
export type PlotTrace =
    | { kind: 'live'; data: DataPoint[]; windowSec: number }
    | { kind: 'capture'; capture: TriggerCapture };

/**
 * Text of a channel's status badge.
 *
 * @param mode - The channel's plot mode.
 * @param acquisition - The channel's acquisition state.
 * @returns `Running` in free run. In a trigger mode `Pre-buffering` or `Waiting`
 *   without a capture, `Collecting` while one fills, and for a complete one `Holding`
 *   in single-shot (stopped until armed) or `Triggered` in normal (still looking).
 */
export function channelStatusLabel(mode: ChannelPlotMode, acquisition: Acquisition): string {
    switch (acquisition.kind) {
        case 'running':
            return 'Running';
        case 'prebuffering':
            return 'Pre-buffering';
        case 'armed':
            return 'Waiting';
        case 'collecting':
            return 'Collecting';
        case 'holding':
            return mode === 'trigger_single' ? 'Holding' : 'Triggered';
    }
}

/**
 * Average sample rate of a snapshot: points divided by its time span.
 *
 * @param data - Snapshot, sorted by time.
 * @returns Rounded Hz, or 0 for fewer than two points.
 */
export function snapshotRateHz(data: DataPoint[]): number {
    if (data.length <= 1) return 0;
    const latest = data[data.length - 1];
    return Math.round(1000 * (data.length - 1) / (latest?.timestamp - data[0]?.timestamp));
}

/**
 * Text of the stream-problem badge of one channel, or `null` when there is nothing to
 * report.
 *
 * @param channel - LabJack channel number.
 * @param status - The channel's counters.
 * @returns E.g. `Ch3: 2 gaps, 1 resets, 5 dup samples, 1 bad msgs`.
 */
export function streamProblemText(channel: number, status: ChannelStreamStatus | null | undefined): string | null {
    if (!status || !(status.gaps > 0 || status.resets > 0 || status.skipped > 0 || status.decodeErrors > 0)) {
        return null;
    }
    return `Ch${channel}: ${status.gaps} gaps${status.resets > 0 ? `, ${status.resets} resets` : ''}${status.skipped > 0 ? `, ${status.skipped} dup samples` : ''}${status.decodeErrors > 0 ? `, ${status.decodeErrors} bad msgs` : ''}`;
}
