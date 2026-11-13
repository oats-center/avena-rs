/**
 * Pure helpers for drawing a channel trace: value range, visible window, min/max
 * downsampling and splitting at gaps.
 *
 * A `NaN` value marks a missing sample or a gap in the stream (see `stream.ts`). It
 * is never drawn and never bridged: the trace is split into separate segments there.
 *
 * @module
 */
import type { YRange } from './axis';
import { lowerBound, upperBound, type DataPoint } from './stream';

/** One trace of the plot. */
export interface PlotSeries {
    /** LabJack channel number. */
    channel: number;
    /** Name shown in the hover readout. */
    name: string;
    /** Unit of the values. */
    unit: string;
    /** Name of the CSS variable with the trace colour, e.g. `--s0`. */
    colorVar: string;
    /** Samples sorted by time. */
    data: DataPoint[];
    /** Manual Y limits, or `null` to fit the axis to the data. */
    yRange: YRange | null;
}

/**
 * The time axis of the plot: the last `windowSec` seconds ending at the newest sample,
 * or a capture window with 0 at the trigger.
 */
export type PlotAxis =
    | { kind: 'live'; windowSec: number }
    | { kind: 'capture'; triggerTime: number; preWindowSec: number; postWindowSec: number };

/**
 * Returns the smallest and largest finite value in a list of points.
 *
 * @param points - Samples to scan. Non-finite values are skipped.
 * @param from - First index to scan. Default: 0.
 * @param to - Index after the last one to scan. Default: all of `points`.
 * @returns `{ min, max }`, or `null` if there are no finite values.
 */
export function computeValueRange(
    points: DataPoint[],
    from: number = 0,
    to: number = points.length
): { min: number; max: number } | null {
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    for (let i = from; i < to; i++) {
        const value = points[i].value;
        if (!Number.isFinite(value)) continue;
        if (value < min) min = value;
        if (value > max) max = value;
    }
    if (min > max) return null;
    return { min, max };
}

/**
 * Returns the points with `start <= t <= end`, optionally with one neighbor on each
 * side so a line can run to the edge of the plot (the canvas clips it there).
 *
 * @param data - Points sorted by time.
 * @param start - Window start, Unix ms.
 * @param end - Window end, Unix ms.
 * @param withNeighbors - Also keep the closest point outside each edge.
 * @returns A new array.
 */
export function selectTimeWindow(
    data: DataPoint[],
    start: number,
    end: number,
    withNeighbors: boolean = false
): DataPoint[] {
    let from = lowerBound(data, start);
    let to = upperBound(data, end);
    if (withNeighbors) {
        from = Math.max(0, from - 1);
        to = Math.min(data.length, to + 1);
    }
    return data.slice(from, to);
}

/**
 * Reduces a sorted series to at most two points per bucket (the bucket's minimum and
 * maximum, in time order), keeping every gap.
 *
 * Runs of present values are reduced separately; a `NaN` point is kept between runs,
 * so a gap survives downsampling. Series that already fit are returned unchanged.
 *
 * @param data - Points sorted by time.
 * @param bucketCount - Number of buckets, usually the plot width in pixels.
 * @param from - First index to use. Default: 0.
 * @param to - Index after the last one to use. Default: all of `data`.
 * @returns The reduced series, or `data` itself when all of it already fits.
 */
export function downsampleMinMax(
    data: DataPoint[],
    bucketCount: number,
    from: number = 0,
    to: number = data.length
): DataPoint[] {
    const buckets = Math.max(1, Math.floor(bucketCount));
    const count = to - from;
    if (count <= buckets * 2) return from === 0 && to === data.length ? data : data.slice(from, to);

    const bucketSize = Math.ceil(count / buckets);
    const reduced: DataPoint[] = [];

    for (let start = from; start < to; start += bucketSize) {
        const end = Math.min(to, start + bucketSize);
        let minPoint: DataPoint | undefined;
        let maxPoint: DataPoint | undefined;

        for (let i = start; i < end; i++) {
            const point = data[i];
            if (!Number.isFinite(point.value)) {
                pushMinMax(reduced, minPoint, maxPoint);
                minPoint = undefined;
                maxPoint = undefined;
                const last = reduced[reduced.length - 1];
                if (!last || Number.isFinite(last.value)) reduced.push(point);
                continue;
            }
            if (minPoint === undefined || point.value < minPoint.value) minPoint = point;
            if (maxPoint === undefined || point.value > maxPoint.value) maxPoint = point;
        }
        pushMinMax(reduced, minPoint, maxPoint);
    }

    return reduced;
}

/** Appends a bucket's minimum and maximum in time order (one point if they coincide). */
function pushMinMax(out: DataPoint[], minPoint: DataPoint | undefined, maxPoint: DataPoint | undefined): void {
    if (!minPoint || !maxPoint) return;
    if (minPoint === maxPoint) out.push(minPoint);
    else if (minPoint.timestamp <= maxPoint.timestamp) out.push(minPoint, maxPoint);
    else out.push(maxPoint, minPoint);
}

/**
 * Splits a sorted series into runs of present values, dropping the `NaN` points that
 * separate them. Each run is drawn as one connected line.
 *
 * @param data - Points sorted by time.
 * @returns Runs, each with at least one point.
 */
export function splitAtGaps(data: DataPoint[]): DataPoint[][] {
    const segments: DataPoint[][] = [];
    let current: DataPoint[] = [];
    for (const point of data) {
        if (!Number.isFinite(point.value) || !Number.isFinite(point.timestamp)) {
            if (current.length > 0) segments.push(current);
            current = [];
            continue;
        }
        current.push(point);
    }
    if (current.length > 0) segments.push(current);
    return segments;
}

/**
 * Returns the newest point with a present value.
 *
 * @param data - Points sorted by time.
 * @returns The point, or `null` if none has a finite value.
 */
export function latestFinitePoint(data: DataPoint[]): DataPoint | null {
    for (let i = data.length - 1; i >= 0; i--) {
        if (Number.isFinite(data[i].value)) return data[i];
    }
    return null;
}

/**
 * Rounds a raw step up to 1, 2 or 5 times a power of ten.
 *
 * @param raw - Raw step, above 0.
 * @returns The rounded step, or 1 for non-finite or non-positive input.
 */
export function niceStepUp(raw: number): number {
    if (!Number.isFinite(raw) || raw <= 0) return 1;
    const exponent = Math.floor(Math.log10(raw));
    const base = Math.pow(10, exponent);
    const fraction = raw / base;
    if (fraction <= 1) return base;
    if (fraction <= 2) return 2 * base;
    if (fraction <= 5) return 5 * base;
    return 10 * base;
}

/** Tick positions and labels for a time axis, from {@link timeAxisTicks}. */
export interface TimeAxisTicks {
    /** Distance between ticks, seconds. */
    step: number;
    /** Tick values in seconds, ascending. Always multiples of `step`, so 0 is a tick when in range. */
    values: number[];
    /** `ms` when the step is below 0.1 s, else `s`. Used for every label on the axis. */
    unit: 'ms' | 's';
}

/**
 * Picks round time ticks for the range `[start, end]` seconds.
 *
 * The step is 1, 2 or 5 times a power of ten, chosen so that at most `maxTicks`
 * ticks fit. Ticks are multiples of the step, so they are anchored at 0 (the newest
 * sample in continuous mode, the trigger in frozen mode) and evenly spaced.
 *
 * @param start - Range start, seconds.
 * @param end - Range end, seconds. Swapped with `start` if smaller.
 * @param maxTicks - Most ticks wanted, at least 2.
 * @returns The ticks. Empty values for an empty or non-finite range.
 */
export function timeAxisTicks(start: number, end: number, maxTicks: number): TimeAxisTicks {
    const low = Math.min(start, end);
    const high = Math.max(start, end);
    const span = high - low;
    if (!Number.isFinite(span) || span <= 0) return { step: 1, values: [], unit: 's' };

    const intervals = Math.max(1, Math.floor(maxTicks) - 1);
    let step = niceStepUp(span / intervals);
    // Floating point can leave one tick too many; widen once if so.
    const count = (s: number) => Math.floor(high / s + 1e-9) - Math.ceil(low / s - 1e-9) + 1;
    if (count(step) > Math.max(2, Math.floor(maxTicks))) step = niceStepUp(step * 1.5);

    const values: number[] = [];
    const first = Math.ceil(low / step - 1e-9);
    const last = Math.floor(high / step + 1e-9);
    for (let i = first; i <= last; i++) {
        // `i * step` avoids accumulating error; `+ 0` turns -0 into 0.
        values.push(Number((i * step).toPrecision(12)) + 0);
    }
    return { step, values, unit: step < 0.1 ? 'ms' : 's' };
}

/**
 * Formats a time tick with just enough decimals for its step, never as `-0`.
 *
 * @param value - Tick value, seconds.
 * @param step - Tick step from {@link timeAxisTicks}, seconds.
 * @param unit - Label unit from {@link timeAxisTicks}.
 * @returns The number without unit, e.g. `-500` (ms) or `1.5` (s).
 */
export function formatTimeTick(value: number, step: number, unit: 'ms' | 's'): string {
    const scaled = unit === 'ms' ? value * 1000 : value;
    const scaledStep = unit === 'ms' ? step * 1000 : step;
    const decimals = scaledStep >= 1 ? 0 : Math.min(6, Math.ceil(-Math.log10(scaledStep) - 1e-9));
    const text = scaled.toFixed(decimals);
    return Number(text) === 0 ? (0).toFixed(decimals) : text;
}

/**
 * Picks time ticks for an axis `widthPx` wide.
 *
 * Starts from about one tick per `preferredSpacingPx` and takes ticks away until the
 * labels fit: the first and last label carry the unit and may be drawn inward from
 * their tick, so one of them plus half of the widest other label, plus `gapPx`, must
 * fit between two ticks. When the preferred spacing gives fewer than `minTicks` ticks
 * (a narrow plot, where the 1-2-5 rounding can leave only the two ends), it tries
 * denser steps instead and keeps the densest one that still fits, stopping once
 * `minTicks` is reached.
 *
 * @param start - Range start, seconds.
 * @param end - Range end, seconds.
 * @param widthPx - Width of the axis, CSS pixels.
 * @param measure - Width of a label in CSS pixels, in the tick font.
 * @param options - `preferredSpacingPx` (default 70), `minTicks` (default 4) and
 *   `gapPx`, the least space between two labels (default 12).
 * @returns The ticks, as from {@link timeAxisTicks}.
 */
export function fitTimeTicks(
    start: number,
    end: number,
    widthPx: number,
    measure: (label: string) => number,
    options: { preferredSpacingPx?: number; minTicks?: number; gapPx?: number } = {}
): TimeAxisTicks {
    const preferred = options.preferredSpacingPx ?? 70;
    const minTicks = options.minTicks ?? 4;
    const gap = options.gapPx ?? 12;
    const width = Math.max(0, widthPx);
    const baseMax = Math.max(2, Math.floor(width / preferred) + 1);
    let best = timeAxisTicks(start, end, baseMax);
    const span = Math.abs(end - start);
    if (!(span > 0) || width <= 0) return best;

    // The first and last label carry the unit and are drawn inward from their tick
    // when it is at the edge of the plot, so they need more room than the others.
    const fits = (axis: TimeAxisTicks) => {
        const count = axis.values.length;
        if (count < 2) return true;
        const label = (value: number) => formatTimeTick(value, axis.step, axis.unit);
        const spacing = (width * axis.step) / span;
        const widest = Math.max(...axis.values.map((value) => measure(label(value))));
        const edge = Math.max(
            measure(`${label(axis.values[0])} ${axis.unit}`),
            measure(`${label(axis.values[count - 1])} ${axis.unit}`)
        );
        return (count === 2 ? 2 * edge : edge + widest / 2) + gap <= spacing;
    };
    let maxTicks = baseMax;
    while (maxTicks > 2 && !fits(best)) best = timeAxisTicks(start, end, --maxTicks);
    if (maxTicks < baseMax || best.values.length >= minTicks) return best;

    for (maxTicks = baseMax + 1; maxTicks <= baseMax + 10; maxTicks++) {
        const candidate = timeAxisTicks(start, end, maxTicks);
        if (candidate.values.length <= best.values.length) continue;
        if (!fits(candidate)) break;
        best = candidate;
        if (best.values.length >= minTicks) break;
    }
    return best;
}

/** A value-axis range. */
export interface AxisRange {
    low: number;
    high: number;
}

/** Share of the data span left free above and below the data by {@link fitYRange}. */
export const Y_PADDING = 0.1;

/**
 * Fits a Y range to data extrema: the data span plus {@link Y_PADDING} of it on each
 * side. A flat signal gets a span of 1e-5, or 1e-4 of its value when that is larger,
 * so the axis never collapses.
 *
 * @param extrema - Data minimum and maximum.
 * @returns The `low` and `high` edges of the axis.
 */
export function fitYRange(extrema: { min: number; max: number }): AxisRange {
    const midpoint = (extrema.min + extrema.max) / 2;
    const span = Math.max(extrema.max - extrema.min, 1e-5, Math.abs(midpoint) * 1e-4);
    const half = (span / 2) * (1 + 2 * Y_PADDING);
    return { low: midpoint - half, high: midpoint + half };
}

/**
 * Keeps an automatic Y range steady from frame to frame.
 *
 * The range widens at once to hold the new fit. It never narrows a little: it stays
 * until the fit is narrower than `shrinkBelow` of it, then it becomes the fit. So noise
 * peaks do not make the axis breathe, and it is at most `1 / shrinkBelow` times wider
 * than the fit.
 *
 * @param previous - Range drawn last, or `null` for none.
 * @param fit - Range the data in view asks for, from {@link fitYRange}.
 * @param shrinkBelow - Share of the drawn span below which the range shrinks to the fit.
 * @returns The range to draw; `previous` itself when nothing changes.
 */
export function stableYRange(previous: AxisRange | null, fit: AxisRange, shrinkBelow: number = 0.7): AxisRange {
    if (!previous) return fit;
    const low = Math.min(previous.low, fit.low);
    const high = Math.max(previous.high, fit.high);
    if (fit.high - fit.low < shrinkBelow * (high - low)) return fit;
    return low === previous.low && high === previous.high ? previous : { low, high };
}

/**
 * Picks round value ticks inside `[low, high]`: multiples of 1, 2 or 5 times a power
 * of ten, at most `maxTicks` of them.
 *
 * @param low - Lower edge of the axis.
 * @param high - Upper edge of the axis.
 * @param maxTicks - Most ticks wanted, at least 2.
 * @returns The tick `values`, ascending, and their `step`.
 */
export function valueAxisTicks(low: number, high: number, maxTicks: number): { step: number; values: number[] } {
    const { step, values } = timeAxisTicks(low, high, maxTicks);
    return { step, values };
}

/**
 * Formats a value-axis label with enough decimals to tell neighbouring ticks apart.
 *
 * @param value - Tick value.
 * @param step - Distance between ticks: 1 or more gives no more than 2 decimals,
 *   smaller steps up to 8.
 * @returns The number without unit, with `−` for negative values.
 */
export function formatAxisValue(value: number, step: number): string {
    const decimals = step >= 1 ? (Number.isInteger(step) ? 0 : 2) : Math.min(8, Math.max(2, Math.ceil(-Math.log10(step) - 1e-9)));
    const text = value.toFixed(decimals);
    return (Number(text) === 0 ? (0).toFixed(decimals) : text).replace('-', '−');
}

/**
 * Formats the time between two cursors, with the frequency it is the period of.
 *
 * @param seconds - Time between the cursors, seconds; its sign is ignored.
 * @returns E.g. `Δt 12.4 ms · 80.6 Hz`, or `Δt 2.500 s · 0.4 Hz`; no frequency for 0.
 */
export function formatCursorSpan(seconds: number): string {
    const span = Math.abs(seconds);
    const time = span < 1 ? `${(span * 1000).toFixed(span < 0.1 ? 1 : 0)} ms` : `${span.toFixed(3)} s`;
    if (!(span > 0)) return `Δt ${time}`;
    const hertz = 1 / span;
    return `Δt ${time} · ${hertz >= 100 ? hertz.toFixed(0) : Number(hertz.toPrecision(3))} Hz`;
}

/**
 * Formats a time as a local wall-clock time to the millisecond.
 *
 * @param timestampMs - Unix ms.
 * @returns `hh:mm:ss.mmm`.
 */
export function formatClock(timestampMs: number): string {
    const date = new Date(timestampMs);
    const two = (value: number) => String(value).padStart(2, '0');
    return `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}.${String(date.getMilliseconds()).padStart(3, '0')}`;
}

/**
 * Finds the sample closest in time to `time`.
 *
 * @param data - Points sorted by time.
 * @param time - Unix ms.
 * @returns The point, or `null` for an empty series.
 */
export function nearestPoint(data: DataPoint[], time: number): DataPoint | null {
    if (data.length === 0) return null;
    const index = lowerBound(data, time);
    const after = data[Math.min(index, data.length - 1)];
    const before = data[Math.max(0, index - 1)];
    return Math.abs(after.timestamp - time) < Math.abs(time - before.timestamp) ? after : before;
}

/** What a channel's tile shows, from {@link valueStats}. */
export interface ValueStats {
    min: number;
    max: number;
    /** Largest absolute value. */
    peak: number;
}

/**
 * Minimum, maximum and peak of the samples with `start <= t <= end`.
 *
 * @param data - Points sorted by time.
 * @param start - Window start, Unix ms.
 * @param end - Window end, Unix ms.
 * @returns The values, or `null` when the window has no finite sample.
 */
export function valueStats(data: DataPoint[], start: number, end: number): ValueStats | null {
    const range = computeValueRange(data, lowerBound(data, start), upperBound(data, end));
    return range && { ...range, peak: Math.max(Math.abs(range.min), Math.abs(range.max)) };
}
