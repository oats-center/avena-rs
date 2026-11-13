import { describe, expect, it } from 'vitest';
import { CsvReader, formatTimestamp, parseTimestampMs, TooManySamplesError } from './csv-reader';

const encode = (text: string) => new TextEncoder().encode(text);
const base = Date.UTC(2026, 8, 22, 12, 0, 0);

describe('timestamps', () => {
    it('parses what the exporter writes, with any fraction and offset', () => {
        expect(parseTimestampMs('2026-09-22T12:00:00+00:00')).toBe(base);
        expect(parseTimestampMs('2026-09-22T12:00:00.008+00:00')).toBeCloseTo(base + 8, 6);
        expect(parseTimestampMs('2026-09-22T12:00:00.000100+00:00')).toBeCloseTo(base + 0.1, 6);
        expect(parseTimestampMs('2026-09-22T12:00:59.123456789Z')).toBeCloseTo(base + 59123.456789, 5);
        expect(parseTimestampMs('2026-09-22T07:00:00.5-05:00')).toBe(base + 500);
        expect(parseTimestampMs('timestamp')).toBeNaN();
        expect(parseTimestampMs('2026-09-22 12:00:00+00:00')).toBeNaN();
    });

    it('formats to the microsecond in UTC and reads its own output back', () => {
        expect(formatTimestamp(base + 8.5)).toBe('2026-09-22T12:00:00.008500+00:00');
        expect(formatTimestamp(base + 999.9999)).toBe('2026-09-22T12:00:01.000000+00:00');
        expect(parseTimestampMs(formatTimestamp(base + 1234.567))).toBeCloseTo(base + 1234.567, 6);
    });
});

describe('CsvReader', () => {
    const csv =
        'timestamp,channel,raw_value,calibrated_value,calibration_id,filtered_value\n' +
        '2026-09-22T12:00:00+00:00,ch08,3.7219,252.34,tp3505,0.81\n' +
        '2026-09-22T12:00:00.001+00:00,ch08,NaN,,tp3505,\r\n' +
        'garbage\n' +
        '2026-09-22T12:00:00+00:00,ch00,-0.5,-0.5,identity,-0.5\n' +
        '2026-09-22T12:00:00.001+00:00,ch00,1e-3,0.001,identity,0.001';

    it('gives the same samples however the bytes are split, down to single bytes', () => {
        const bytes = encode(csv + '\n2026-09-22T12:00:00.002+00:00,ch00,2,2,µ,2\n');
        for (const size of [1, 2, 7, 64, bytes.length]) {
            const reader = new CsvReader();
            for (let at = 0; at < bytes.length; at += size) reader.push(bytes.subarray(at, at + size));
            const channels = reader.finish();
            expect(channels.map((entry) => entry.channel)).toEqual([0, 8]);
            expect(Array.from(channels[0].raw)).toEqual([-0.5, 0.001, 2]);
            expect(Array.from(channels[0].times)).toEqual([base, base + 1, base + 2]);
            expect(channels[1].raw[0]).toBe(3.7219);
            expect(channels[1].raw[1]).toBeNaN();
            expect(reader.skipped).toBe(1);
        }
    });

    it('reads a last line without a line break and stops above its limit', () => {
        const reader = new CsvReader();
        reader.push(encode(csv));
        expect(reader.finish()[0].raw.length).toBe(2);
        const capped = new CsvReader(3);
        expect(() => capped.push(encode(csv + '\n'))).toThrow(TooManySamplesError);
    });

    it('keeps more samples than one block', () => {
        const reader = new CsvReader();
        const lines: string[] = [];
        for (let i = 0; i < 70000; i++) lines.push(`2026-09-22T12:00:${String(Math.floor(i / 10000)).padStart(2, '0')}.${String(i % 10000).padStart(4, '0')}+00:00,ch01,${i},${i},identity\n`);
        reader.push(encode(lines.join('')));
        const [channel] = reader.finish();
        expect(channel.raw.length).toBe(70000);
        expect(channel.raw[69999]).toBe(69999);
        expect(channel.times[65536] - channel.times[65535]).toBeCloseTo(0.1, 3);
    });
});
