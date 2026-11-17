/**
 * Pure helpers for the export dialog of the plot page: time inputs, validation, the
 * request payload and the texts shown while downloading.
 *
 * @module
 */
import type { ExportCoverage, ExportRequestPayload } from '../exporter';
import { normalizeChannelFilters, type ChannelFilterMap } from '../filter-settings';

/** Two-digit zero padding. */
const pad = (value: number) => value.toString().padStart(2, '0');

/**
 * Formats a date for a `datetime-local` input, in local time, to the second.
 *
 * @param date - Date to format.
 * @returns `YYYY-MM-DDTHH:mm:ss`.
 */
export function toLocalInputValue(date: Date): string {
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * Turns a time range into values for the export form's inputs, rounded outward to
 * whole seconds so a short capture is fully inside.
 *
 * @param startMs - Range start, Unix ms.
 * @param endMs - Range end, Unix ms.
 */
export function exportRangeInputs(startMs: number, endMs: number): { start: string; end: string } {
    return {
        start: toLocalInputValue(new Date(Math.floor(startMs / 1000) * 1000)),
        end: toLocalInputValue(new Date(Math.ceil(endMs / 1000) * 1000))
    };
}

/**
 * Short name of the browser's time zone, in which the export times are entered.
 *
 * @param date - Date the name is for (daylight saving changes it). Default: now.
 * @returns E.g. `EST` or `GMT+2`.
 */
export function shortTimeZone(date: Date = new Date()): string {
    const parts = new Intl.DateTimeFormat(undefined, { timeZoneName: 'short' }).formatToParts(date);
    return parts.find((part) => part.type === 'timeZoneName')?.value ?? '';
}

/**
 * Share of an export received so far, for a progress bar.
 *
 * Uses the exporter's size estimate from the `meta` frame. The estimate can be off
 * either way, so the share stops at 99% until the export completes.
 *
 * @param received - CSV bytes received so far.
 * @param estimated - Estimated CSV size in bytes; `undefined` from exporters that
 *   send none.
 * @returns A share from 0 to 0.99, or `null` when there is no usable estimate and
 *   the bar should be indeterminate.
 */
export function exportProgress(received: number, estimated: number | undefined): number | null {
    if (estimated === undefined || !Number.isFinite(estimated) || estimated <= 0) return null;
    return Math.min(Math.max(received / estimated, 0), 0.99);
}

/**
 * Note shown when the archive did not hold the whole range when it was exported.
 *
 * The exporter has the archiver close its open file before reading, so this only
 * shows when that did not work (the archiver did not answer) or when no data exists
 * after some time (the streamer stopped).
 *
 * @param coverage - Coverage from the export result; `undefined` from older exporters.
 * @returns The note, or `""` when the export reached the end of its range or the
 *   exporter does not say.
 */
export function coverageNote(coverage: ExportCoverage | undefined): string {
    if (!coverage || coverage.complete) return '';
    const until = coverage.coveredUntil ? new Date(coverage.coveredUntil) : null;
    const reason =
        coverage.archiveFlush === 'no-archiver' || coverage.archiveFlush === 'timeout' || coverage.archiveFlush === 'failed'
            ? ' (the archiver did not answer; try again shortly)'
            : '';
    if (!until || isNaN(until.getTime())) return `No archived data up to the end of the range${reason}.`;
    const time = `${pad(until.getHours())}:${pad(until.getMinutes())}:${pad(until.getSeconds())}`;
    return `Archived data ends at ${time}${reason}.`;
}

/**
 * Converts a `datetime-local` value, read as local time, to an RFC 3339 UTC string.
 *
 * @param value - Value such as `2025-01-31T14:05` or `2025-01-31T14:05:30`.
 * @returns The time from `Date.toISOString()`, e.g. `2025-01-31T19:05:00.000Z` in UTC-5.
 * @throws Error if the value is not a valid date.
 */
export function toRfc3339(value: string): string {
    const date = new Date(value);
    if (isNaN(date.getTime())) {
        throw new Error('Invalid date/time value');
    }
    return date.toISOString();
}

/**
 * Formats a byte count with 1024-based units.
 *
 * @param value - Size in bytes.
 * @returns E.g. `512 B`, `1.5 KB`, `12.0 MB`. Stops at GB.
 */
export function formatBytes(value: number): string {
    const units = ['B', 'KB', 'MB', 'GB'];
    let size = value;
    let unitIndex = 0;
    while (size >= 1024 && unitIndex < units.length - 1) {
        size /= 1024;
        unitIndex += 1;
    }
    return `${size.toFixed(unitIndex === 0 ? 0 : 1)} ${units[unitIndex]}`;
}

/**
 * Warning shown when the exporter reports channels without samples.
 *
 * @param missing - Channels from the `summary` frame.
 * @returns The warning, or `""` when none are missing.
 */
export function missingChannelsWarning(missing: number[]): string {
    if (missing.length === 0) return '';
    const formatted = missing.map((ch) => ch.toString().padStart(2, '0')).join(', ');
    return `No samples found for channels: ${formatted}. Continuing with remaining channels.`;
}

/** Config fields the export request is built from. */
export interface ExportSource {
    asset_number: number;
    box_id?: string | null;
    labjack_name?: string | null;
}

/** Result of {@link buildExportRequest}. */
export type ExportRequestResult =
    | { ok: true; payload: ExportRequestPayload }
    | { ok: false; error: string };

/**
 * Validates the export form and builds the request.
 *
 * Checks that times and at least one channel are set and that start is not after end.
 * The payload carries the asset, the sorted channels, RFC 3339 start and end,
 * `box_id`, and a file name made from `labjack_name` (spaces become `_`). With
 * `filters`, the ticked channels that have filters on are sent in `filters`, so the
 * exporter adds a `filtered_value` column; without any, the field is left out.
 *
 * @param config - Loaded config, or `null`.
 * @param start - Start `datetime-local` value.
 * @param end - End `datetime-local` value.
 * @param channels - Ticked channels.
 * @param filters - The config's `sensor_settings.filters` when filtered values are
 *   wanted, else `undefined`.
 */
export function buildExportRequest(
    config: ExportSource | null,
    start: string,
    end: string,
    channels: Iterable<number>,
    filters?: ChannelFilterMap
): ExportRequestResult {
    if (!config) return { ok: false, error: 'Configuration not loaded' };
    if (!start || !end) return { ok: false, error: 'Please select a start and end time' };
    const sorted = Array.from(channels).sort((a, b) => a - b);
    if (sorted.length === 0) return { ok: false, error: 'Select at least one channel' };

    let startIso: string;
    let endIso: string;
    try {
        startIso = toRfc3339(start);
        endIso = toRfc3339(end);
    } catch {
        return { ok: false, error: 'Invalid date/time selection' };
    }
    if (new Date(startIso) > new Date(endIso)) {
        return { ok: false, error: 'Start time must be before end time' };
    }

    const requestFilters: ChannelFilterMap = {};
    for (const channel of sorted) {
        const settings = normalizeChannelFilters(filters?.[String(channel)]);
        if (settings) requestFilters[String(channel)] = settings;
    }

    return {
        ok: true,
        payload: {
            asset: config.asset_number,
            channels: sorted,
            start: startIso,
            end: endIso,
            box_id: config.box_id || undefined,
            download_name: config.labjack_name ? `${config.labjack_name.replace(/\s+/g, '_')}.csv` : undefined,
            ...(Object.keys(requestFilters).length > 0 ? { filters: requestFilters } : {})
        }
    };
}
