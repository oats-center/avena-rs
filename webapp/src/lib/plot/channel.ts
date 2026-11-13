/**
 * Settings and derived values of the live plot page: plot mode, time window presets,
 * buffer sizing, the plot selection and the trigger defaults.
 *
 * Pure TypeScript with no Svelte dependency, so it is unit tested directly.
 *
 * @module
 */
import type { TriggerSettings } from './trigger';

/**
 * Plot mode of the screen, shared by every shown channel.
 *
 * `free_run` scrolls continuously. `trigger_normal` shows a capture of each level
 * crossing and looks for the next one once the capture window has passed.
 * `trigger_single` keeps the first capture until the user presses Arm.
 */
export type ChannelPlotMode = 'free_run' | 'trigger_normal' | 'trigger_single';

/**
 * Stream counters of one channel kept per channel: messages dropped because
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
 * Live snapshots cover this multiple of the time window, so the plot edge is never
 * empty.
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
 * Trigger settings the screen starts with: a rising edge at 0, 40 % of the window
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

/** Time windows offered in the toolbar, seconds. */
export const WINDOW_PRESETS_SEC = [0.1, 1, 5, 30] as const;

/**
 * Most samples kept per channel. A sample is an object of about 100 bytes, so six
 * channels at this cap hold roughly 250 MB. It fits the 30 s window up to 10.6 kHz;
 * above that rate the window is not offered (see {@link windowSupported}).
 */
export const MAX_BUFFER_POINTS = 400_000;

/**
 * Tells whether a time window fits the live buffer at a scan rate: the
 * {@link SNAPSHOT_OVERSCAN_FACTOR} windows the plot needs must stay within
 * {@link MAX_BUFFER_POINTS}.
 *
 * @param scanRateHz - Sample rate of the plotted data (`LiveFeed.liveRateHz`).
 * @param windowSec - Time window, seconds.
 */
export function windowSupported(scanRateHz: number, windowSec: number): boolean {
    return scanRateHz * windowSec * SNAPSHOT_OVERSCAN_FACTOR <= MAX_BUFFER_POINTS;
}

/**
 * Picks the time window the screen starts with: the longest preset that is not longer
 * than the automatic window (see {@link deriveAutoTimeWindowSec}), else the shortest.
 *
 * @param scanRateHz - Sample rate of the plotted data (`LiveFeed.liveRateHz`).
 *
 * @example
 * ```ts
 * defaultWindowSec(500);   // 1
 * defaultWindowSec(10000); // 0.1
 * ```
 */
export function defaultWindowSec(scanRateHz: number): number {
    const auto = deriveAutoTimeWindowSec(scanRateHz);
    let chosen: number = WINDOW_PRESETS_SEC[0];
    for (const preset of WINDOW_PRESETS_SEC) if (preset <= auto) chosen = preset;
    return chosen;
}

/**
 * Returns the number of samples each live buffer keeps.
 *
 * The buffer spans {@link SNAPSHOT_OVERSCAN_FACTOR} time windows, at least twice
 * {@link TARGET_SAMPLES_PER_WINDOW} samples, plus 10 % and two reads of headroom: the
 * actual scan rate can be slightly above the configured one, gap markers take a slot
 * each, and a shared capture must still find its window in the buffer of a channel
 * whose messages arrive a read before or after the trigger channel's. The result never
 * exceeds {@link MAX_BUFFER_POINTS}.
 *
 * @param scanRateHz - Sample rate of the plotted data (`LiveFeed.liveRateHz`).
 * @param scansPerRead - Configured scans per read; values below 1 count as 1.
 * @param windowSec - Time window, seconds.
 */
export function requiredBufferPoints(scanRateHz: number, scansPerRead: number, windowSec: number): number {
    const samples = Math.max(scanRateHz * windowSec * SNAPSHOT_OVERSCAN_FACTOR, 2 * TARGET_SAMPLES_PER_WINDOW);
    const perRead = Math.max(1, scansPerRead || 1);
    return Math.min(MAX_BUFFER_POINTS, Math.ceil(samples * 1.1) + 2 * perRead);
}

/**
 * Returns how much of a channel's live buffer the plot snapshot keeps, in ms: the time
 * window times {@link SNAPSHOT_OVERSCAN_FACTOR}, at least 0.25 s.
 *
 * @param xWindowSec - Time window, seconds.
 */
export function snapshotKeepMs(xWindowSec: number): number {
    return Math.max(0.25, xWindowSec * SNAPSHOT_OVERSCAN_FACTOR) * 1000;
}

/**
 * Converts the config's `gains` setting to the input range of the LabJack.
 *
 * @param gains - 1, 10, 100 or 1000.
 * @returns The range in volts on either side of 0: 10, 1, 0.1 or 0.01.
 */
export function inputRangeVolts(gains: number): number {
    return Number((10 / (gains > 0 ? gains : 1)).toPrecision(6));
}

/**
 * Stream problems of one channel as text, or `null` when there is nothing to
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
