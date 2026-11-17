import { describe, expect, it } from 'vitest';
import {
    buildExportRequest,
    exportRangeInputs,
    formatBytes,
    missingChannelsWarning,
    coverageNote,
    exportProgress,
    shortTimeZone,
    toLocalInputValue,
    toRfc3339
} from './export-form';

describe('export form helpers', () => {
    it('formats local input values to the second', () => {
        expect(toLocalInputValue(new Date(2026, 0, 2, 3, 4, 5))).toBe('2026-01-02T03:04:05');
        // A 100 ms capture is rounded outward to whole seconds.
        const t = new Date(2026, 0, 2, 3, 4, 5, 400).getTime();
        expect(exportRangeInputs(t, t + 100)).toEqual({ start: '2026-01-02T03:04:05', end: '2026-01-02T03:04:06' });
        expect(shortTimeZone(new Date(t)).length).toBeGreaterThan(0);
    });
    it('converts to UTC', () => {
        const local = toLocalInputValue(new Date(Date.UTC(2026, 8, 28, 12, 0, 5)));
        expect(toRfc3339(local)).toBe('2026-09-28T12:00:05.000Z');
        expect(() => toRfc3339('nonsense')).toThrow();
    });
    it('shows progress against the estimate, never full before the end', () => {
        expect(exportProgress(0, 1000)).toBe(0);
        expect(exportProgress(250, 1000)).toBe(0.25);
        expect(exportProgress(1500, 1000)).toBe(0.99);
        // Older exporters send no estimate: indeterminate.
        expect(exportProgress(250, undefined)).toBeNull();
        expect(exportProgress(250, 0)).toBeNull();
    });
    it('notes only an export that stopped short of its range', () => {
        expect(coverageNote(undefined)).toBe('');
        expect(coverageNote({ complete: true, coveredUntil: '2026-01-02T03:04:05Z' })).toBe('');
        const until = new Date(2026, 0, 2, 12, 31, 7).toISOString();
        expect(coverageNote({ complete: false, coveredUntil: until, archiveFlush: 'flushed' })).toBe('Archived data ends at 12:31:07.');
        expect(coverageNote({ complete: false, coveredUntil: until, archiveFlush: 'timeout' })).toBe(
            'Archived data ends at 12:31:07 (the archiver did not answer; try again shortly).'
        );
        expect(coverageNote({ complete: false, coveredUntil: null })).toBe('No archived data up to the end of the range.');
    });
    it('formats sizes', () => {
        expect(formatBytes(512)).toBe('512 B');
        expect(formatBytes(1536)).toBe('1.5 KB');
        expect(formatBytes(12 * 1024 * 1024)).toBe('12.0 MB');
        expect(formatBytes(3 * 1024 ** 4)).toBe('3072.0 GB');
    });
    it('warns about missing channels', () => {
        expect(missingChannelsWarning([])).toBe('');
        expect(missingChannelsWarning([3, 12])).toBe('No samples found for channels: 03, 12. Continuing with remaining channels.');
    });
});

describe('buildExportRequest', () => {
    const config = { asset_number: 7, box_id: 'i69-mu1', labjack_name: 'LJ 2  north' };
    const start = '2026-09-28T12:00:00';
    const end = '2026-09-28T12:02:00';
    it('validates in order', () => {
        expect(buildExportRequest(null, start, end, [1])).toEqual({ ok: false, error: 'Configuration not loaded' });
        expect(buildExportRequest(config, '', end, [1])).toEqual({ ok: false, error: 'Please select a start and end time' });
        expect(buildExportRequest(config, start, end, [])).toEqual({ ok: false, error: 'Select at least one channel' });
        expect(buildExportRequest(config, 'x', end, [1])).toEqual({ ok: false, error: 'Invalid date/time selection' });
        expect(buildExportRequest(config, end, start, [1])).toEqual({ ok: false, error: 'Start time must be before end time' });
    });
    it('builds the payload', () => {
        const result = buildExportRequest(config, start, end, new Set([9, 2]));
        expect(result).toEqual({
            ok: true,
            payload: {
                asset: 7,
                channels: [2, 9],
                start: toRfc3339(start),
                end: toRfc3339(end),
                box_id: 'i69-mu1',
                download_name: 'LJ_2_north.csv'
            }
        });
        const bare = buildExportRequest({ asset_number: 7, box_id: '', labjack_name: '' }, start, start, [1]);
        expect(bare.ok && bare.payload.box_id).toBeUndefined();
        expect(bare.ok && bare.payload.download_name).toBeUndefined();
    });
});

describe('buildExportRequest filters', () => {
    const config = { asset_number: 1001, box_id: 'i69-mu1', labjack_name: 'i69 lj2' };
    const filters = { '6': { despike: true, highpass_hz: 1 }, '8': { lowpass_hz: 40 }, '9': { despike: false } };

    it('sends the filters of the ticked channels that have any', () => {
        const result = buildExportRequest(config, '2026-09-22T12:00:00', '2026-09-22T12:01:00', [6, 7, 9], filters);
        expect(result.ok && result.payload.filters).toEqual({ '6': { despike: true, highpass_hz: 1 } });
    });

    it('leaves the field out without filters, so the CSV is the plain one', () => {
        const plain = buildExportRequest(config, '2026-09-22T12:00:00', '2026-09-22T12:01:00', [6]);
        expect(plain.ok && 'filters' in plain.payload).toBe(false);
        const none = buildExportRequest(config, '2026-09-22T12:00:00', '2026-09-22T12:01:00', [7, 9], filters);
        expect(none.ok && 'filters' in none.payload).toBe(false);
    });
});
