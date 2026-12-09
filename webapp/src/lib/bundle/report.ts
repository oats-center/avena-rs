/**
 * Builds `report.html` of the download bundle: one self-contained page (styles, a
 * small canvas chart and the data, no external requests) with each event's signal,
 * velocity and deflection, and a table of per-event peaks.
 *
 * The page gets a compact JSON payload. Peaks come from the full-rate data; the
 * curves are cut down to at most {@link REPORT_MAX_POINTS} points a series (fewer when
 * the report has many events, see {@link REPORT_POINT_BUDGET}) by min/max decimation,
 * so a peak is still drawn at its height. Without events the payload holds the whole
 * range, decimated, as one overview.
 *
 * @module
 */
import { ACCEPT_RESIDUAL } from '../dip-fit';
import { DEFLECTION_UNIT } from '../plot/quantity';
import { channelName } from '../plot/units';
import { RAW_UNIT } from '../calibration';
import { correctedDownTo, type DetectedEvent, type Processed, type ProcessedChannel } from './process';
import template from './report-template.html?raw';

/** Most points of one series of one event. */
export const REPORT_MAX_POINTS = 4000;
/** Most points in the whole report, about 10 MB of HTML; series get fewer points to stay under it. */
export const REPORT_POINT_BUDGET = 1_500_000;
/** Fewest points a series is cut down to, whatever the budget. */
export const REPORT_MIN_POINTS = 400;

/** One curve: evenly spaced values, `null` where there is no sample. */
export interface ReportSeries {
    /** Index into {@link ReportPayload.channels}. */
    c: number;
    /** Time of the first value, seconds from the event's time zero. */
    t0: number;
    /** Spacing of the values, seconds. */
    dt: number;
    y: (number | null)[];
}

/** One chart: the curves that share a unit. */
export interface ReportPlot {
    /** Quantity, e.g. `Velocity`; empty when the unit says it all. */
    title: string;
    unit: string;
    series: ReportSeries[];
}

/** One event, or the overview of the whole range. */
export interface ReportEvent {
    /** Number of the event; 0 for the overview. */
    n: number;
    /** Time zero of the curves, Unix ms: the first loud moment, or the start of the data. */
    at: number;
    plots: ReportPlot[];
    /** Per channel: peak absolute value in the channel's unit and peak deflection in µm, from full-rate data. */
    peaks: { v: number | null; d: number | null }[];
}

/** Everything the report page shows. */
export interface ReportPayload {
    device: string;
    startMs: number;
    endMs: number;
    /** IANA time zone the times are shown in. */
    timeZone: string;
    /** Its short name, e.g. `EST`. */
    zone: string;
    rateHz: number;
    /** Input range, e.g. `±10 V`. */
    range: string;
    channels: { name: string; unit: string; geophone: boolean }[];
    events: ReportEvent[];
    /** The whole range when there are no events, else `null`. */
    overview: ReportEvent | null;
    /** Short processing facts for the foot of the page. */
    notes: string[];
}

/** Facts about the export that the samples do not carry. */
export interface ReportMeta {
    device: string;
    startMs: number;
    endMs: number;
    timeZone: string;
    zone: string;
    range: string;
}

const round = (value: number) => Number(value.toPrecision(5));

/**
 * Cuts a stretch of samples down for drawing.
 *
 * A gap-free stretch of at most `maxPoints` samples is kept as it is. Otherwise its
 * time span is cut into `maxPoints / 2` equal buckets and each gives its minimum and
 * maximum, in the order they occur; an empty bucket (a gap) gives two `null`.
 *
 * @param times - Sample times, Unix ms, ascending.
 * @param values - One value per time; non-finite values count as missing.
 * @param originMs - Time zero of the result, Unix ms.
 * @param fs - Sample rate, Hz.
 * @param maxPoints - Most values to return.
 * @returns Evenly spaced values, rounded to five significant digits.
 */
export function decimate(
    times: Float64Array,
    values: ArrayLike<number>,
    originMs: number,
    fs: number,
    maxPoints: number
): Omit<ReportSeries, 'c'> {
    const count = times.length;
    if (count === 0) return { t0: 0, dt: 1 / fs, y: [] };
    const periodMs = 1000 / fs;
    const spanMs = times[count - 1] - times[0];
    const even = Math.abs(spanMs - (count - 1) * periodMs) < 0.5 * periodMs;
    if (even && count <= maxPoints) {
        const y = new Array<number | null>(count);
        for (let i = 0; i < count; i++) y[i] = Number.isFinite(values[i]) ? round(values[i]) : null;
        return { t0: (times[0] - originMs) / 1000, dt: 1 / fs, y };
    }
    const buckets = Math.max(1, Math.min(maxPoints >> 1, Math.ceil(spanMs / periodMs / 2)));
    const widthMs = spanMs > 0 ? spanMs / buckets : periodMs;
    const y = new Array<number | null>(buckets * 2).fill(null);
    let at = 0;
    for (let b = 0; b < buckets; b++) {
        const endMs = b === buckets - 1 ? Number.POSITIVE_INFINITY : times[0] + (b + 1) * widthMs;
        let min = Number.POSITIVE_INFINITY;
        let max = Number.NEGATIVE_INFINITY;
        let minAt = -1;
        let maxAt = -1;
        for (; at < count && times[at] < endMs; at++) {
            const value = values[at];
            if (!Number.isFinite(value)) continue;
            if (value < min) {
                min = value;
                minAt = at;
            }
            if (value > max) {
                max = value;
                maxAt = at;
            }
        }
        if (minAt < 0) continue;
        y[2 * b] = round(minAt <= maxAt ? min : max);
        y[2 * b + 1] = round(minAt <= maxAt ? max : min);
    }
    const dt = widthMs / 2000;
    return { t0: (times[0] - originMs) / 1000 + dt / 2, dt, y };
}

/** Title of the chart of calibrated values in a unit. */
function valueTitle(channel: ProcessedChannel): string {
    if (channel.geophone) return 'Velocity';
    return channel.row.calibration.type === 'identity' ? 'Filtered' : '';
}

/** Unit of a channel's processed values. */
export function valueUnit(channel: ProcessedChannel): string {
    return channel.row.unit ?? channel.row.calibration.unit ?? channel.rawUnit ?? RAW_UNIT;
}

/** Title of the chart of raw values in a unit. */
const RAW_TITLES: Record<string, string> = { V: 'Voltage', Hz: 'Frequency', '°C': 'Temperature' };

/** True when a channel's processed values differ from its raw values. */
function hasValues(channel: ProcessedChannel): boolean {
    return channel.row.calibration.type !== 'identity' || channel.plan?.active === true;
}

/** Builds the charts of one window of every channel. */
function plotsOf(
    processed: Processed,
    originMs: number,
    windows: { lo: number; hi: number; deflection: Float64Array | null }[],
    maxPoints: number
): ReportPlot[] {
    const fs = processed.rate.fs;
    const plots: ReportPlot[] = [];
    const deflection: ReportPlot = { title: 'Deflection', unit: DEFLECTION_UNIT, series: [] };
    processed.channels.forEach((channel, c) => {
        const window = windows[c];
        if (!window || window.hi <= window.lo) return;
        const times = channel.times.subarray(window.lo, window.hi);
        const rawUnit = channel.rawUnit ?? RAW_UNIT;
        const rawTitle = RAW_TITLES[rawUnit] ?? 'Raw';
        let raw = plots.find((entry) => entry.title === rawTitle && entry.unit === rawUnit);
        if (!raw) plots.push((raw = { title: rawTitle, unit: rawUnit, series: [] }));
        raw.series.push({ c, ...decimate(times, channel.raw.subarray(window.lo, window.hi), originMs, fs, maxPoints) });
        if (hasValues(channel)) {
            const title = valueTitle(channel);
            const unit = valueUnit(channel);
            let plot = plots.find((entry) => entry.title === title && entry.unit === unit);
            if (!plot) plots.push((plot = { title, unit, series: [] }));
            plot.series.push({ c, ...decimate(times, channel.values.subarray(window.lo, window.hi), originMs, fs, maxPoints) });
        }
        if (window.deflection) deflection.series.push({ c, ...decimate(times, window.deflection, originMs, fs, maxPoints) });
    });
    if (deflection.series.length > 0) plots.push(deflection);
    // Raw values first, velocity right under them, other units after it.
    const isRaw = (plot: ReportPlot) => Object.values(RAW_TITLES).includes(plot.title) || plot.title === 'Raw';
    const rank = (plot: ReportPlot) => (isRaw(plot) ? 0 : plot.title === 'Velocity' ? 1 : plot.title === 'Deflection' ? 3 : 2);
    return plots.filter((plot) => plot.series.length > 0).sort((a, b) => rank(a) - rank(b));
}

/**
 * Builds the report's payload.
 *
 * @param processed - From `processAll`.
 * @param meta - Device name, range, time zone and input range.
 */
export function buildReportPayload(processed: Processed, meta: ReportMeta): ReportPayload {
    const { channels, events } = processed;
    const windowOf = (event: DetectedEvent) =>
        channels.map((channel) => event.channels.find((part) => part.channel === channel.row.channel) ?? { lo: 0, hi: 0, deflection: null });
    // Up to three curves a channel and event; the budget is shared between them all.
    const seriesCount = Math.max(1, events.length) * channels.length * 3;
    const maxPoints = Math.max(REPORT_MIN_POINTS, Math.min(REPORT_MAX_POINTS, Math.floor(REPORT_POINT_BUDGET / Math.max(1, seriesCount))));

    const reportEvents: ReportEvent[] = events.map((event) => {
        const windows = windowOf(event);
        return {
            n: event.n,
            at: event.loudStartMs,
            plots: plotsOf(processed, event.loudStartMs, windows, maxPoints),
            peaks: channels.map((channel) => {
                const part = event.channels.find((entry) => entry.channel === channel.row.channel);
                return { v: part?.peak == null ? null : round(part.peak), d: part?.peakDeflection == null ? null : round(part.peakDeflection) };
            })
        };
    });

    let overview: ReportEvent | null = null;
    if (events.length === 0 && channels.some((channel) => channel.times.length > 0)) {
        const originMs = Math.min(...channels.filter((channel) => channel.times.length > 0).map((channel) => channel.times[0]));
        overview = {
            n: 0,
            at: originMs,
            plots: plotsOf(processed, originMs, channels.map((channel) => ({ lo: 0, hi: channel.times.length, deflection: null })), maxPoints),
            peaks: channels.map(() => ({ v: null, d: null }))
        };
    }

    const notes: string[] = [];
    const floors = [...new Set(channels.map(correctedDownTo).filter((floor): floor is number => floor !== null))];
    if (floors.length > 0) notes.push(`Velocity response-corrected down to ${floors.join(' / ')} Hz`);
    if (reportEvents.some((event) => event.peaks.some((peak) => peak.d !== null))) {
        notes.push(
            `Deflection: a dip fitted through the geophone's response to each pulse; shown only where the fit explains the pulse (residual ≤ ${ACCEPT_RESIDUAL})`
        );
    }
    if (!processed.rate.agrees && processed.rate.measuredHz !== null) {
        notes.push(`Configured rate ${processed.rate.configHz} Hz, measured ${round(processed.rate.measuredHz)} Hz`);
    }

    return {
        device: meta.device,
        startMs: meta.startMs,
        endMs: meta.endMs,
        timeZone: meta.timeZone,
        zone: meta.zone,
        rateHz: round(processed.rate.fs),
        range: meta.range,
        channels: channels.map((channel) => ({
            name: channelName(channel.row),
            unit: valueUnit(channel),
            geophone: channel.geophone !== null
        })),
        events: reportEvents,
        overview,
        notes
    };
}

const escapeHtml = (text: string) =>
    text.replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]!);

/**
 * Renders the report page.
 *
 * @param payload - From {@link buildReportPayload}.
 * @returns The whole HTML document. The payload sits in
 *   `<script type="application/json" id="data">`, with every `<` escaped.
 */
export function renderReport(payload: ReportPayload): string {
    const data = JSON.stringify(payload).replace(/</g, '\\u003c');
    return template.replace('__TITLE__', () => escapeHtml(payload.device)).replace('__DATA__', () => data);
}

/**
 * Reads the payload back out of a rendered report.
 *
 * @param html - From {@link renderReport}.
 * @throws If the page has no data block.
 */
export function readReportPayload(html: string): ReportPayload {
    const match = /<script type="application\/json" id="data">([\s\S]*?)<\/script>/.exec(html);
    if (!match) throw new Error('No data in the report');
    return JSON.parse(match[1]) as ReportPayload;
}
