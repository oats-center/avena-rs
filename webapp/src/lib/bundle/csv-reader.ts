/**
 * Incremental reader of the exporter's CSV (`timestamp,channel,raw_value,…`, see
 * `docs/src/reference/export-protocol.md`): chunks of bytes in, split anywhere, and per
 * channel the sample times and raw volts out.
 *
 * Times are kept as Unix milliseconds with a fraction (a 64-bit float resolves about
 * 0.25 µs at today's dates), and written back by {@link formatTimestamp} to the
 * microsecond.
 *
 * @module
 */

/** The samples of one channel, in the order the exporter sent them. */
export interface ChannelSamples {
    /** LabJack channel number. */
    channel: number;
    /** Sample times, Unix ms with fraction. */
    times: Float64Array;
    /** Raw readings, volts; `NaN` for a sample stored as `NaN`. */
    raw: Float64Array;
}

/** Thrown by {@link CsvReader.push} when the CSV holds more samples than allowed. */
export class TooManySamplesError extends Error {
    constructor() {
        super('Range too long for a report');
        this.name = 'TooManySamplesError';
    }
}

const BLOCK = 1 << 16;

/** A growing list of 64-bit floats, kept in fixed blocks so growing never copies. */
class FloatList {
    private readonly blocks: Float64Array[] = [];
    length = 0;

    push(value: number): void {
        const at = this.length & (BLOCK - 1);
        if (at === 0) this.blocks.push(new Float64Array(BLOCK));
        this.blocks[this.blocks.length - 1][at] = value;
        this.length++;
    }

    /** Joins the blocks into one array and empties the list. */
    take(): Float64Array {
        const out = new Float64Array(this.length);
        let at = 0;
        while (this.blocks.length > 0) {
            const block = this.blocks.shift()!;
            const count = Math.min(BLOCK, this.length - at);
            out.set(count === BLOCK ? block : block.subarray(0, count), at);
            at += count;
        }
        this.length = 0;
        return out;
    }
}

/** Remembers the minute last parsed, since consecutive rows share it. */
let cachedMinute = '';
let cachedZone = '';
let cachedBase = 0;

/**
 * Parses an RFC 3339 time as the exporter writes it
 * (`2026-09-22T12:00:00.008+00:00`, with 0 to 9 fraction digits and `Z` or an offset).
 *
 * @param text - The time.
 * @returns Unix ms with fraction; `NaN` when the text is not such a time.
 */
export function parseTimestampMs(text: string): number {
    if (text.length < 20 || text.charCodeAt(10) !== 84 /* T */) return Number.NaN;
    let zoneAt = text.length - 1;
    if (text.charCodeAt(zoneAt) !== 90 /* Z */) {
        zoneAt = text.length - 6;
        const sign = text.charCodeAt(zoneAt);
        if (sign !== 43 && sign !== 45) return Number.NaN;
    }
    const minute = text.slice(0, 17);
    const zone = text.slice(zoneAt);
    if (minute !== cachedMinute || zone !== cachedZone) {
        const base = Date.parse(`${minute}00${zone}`);
        if (Number.isNaN(base)) return Number.NaN;
        cachedMinute = minute;
        cachedZone = zone;
        cachedBase = base;
    }
    const seconds = Number(text.slice(17, zoneAt));
    return seconds >= 0 && seconds < 61 ? cachedBase + seconds * 1000 : Number.NaN;
}

let cachedSecond = Number.NaN;
let cachedSecondText = '';

/**
 * Formats a time for a CSV, in UTC to the microsecond.
 *
 * @param ms - Unix ms with fraction.
 * @returns E.g. `2026-09-22T12:00:00.008500+00:00`.
 */
export function formatTimestamp(ms: number): string {
    let second = Math.floor(ms / 1000);
    let micros = Math.round((ms - second * 1000) * 1000);
    if (micros >= 1_000_000) {
        micros -= 1_000_000;
        second += 1;
    }
    if (second !== cachedSecond) {
        cachedSecond = second;
        cachedSecondText = new Date(second * 1000).toISOString().slice(0, 19);
    }
    return `${cachedSecondText}.${String(micros).padStart(6, '0')}+00:00`;
}

/** Reads the exporter's CSV chunk by chunk. */
export class CsvReader {
    /** Samples read so far, over all channels. */
    samples = 0;
    /** Lines that were not a header or a readable row. */
    skipped = 0;
    private readonly decoder = new TextDecoder();
    private rest = '';
    private readonly lists = new Map<number, { times: FloatList; raw: FloatList }>();
    /** The channel of the last row and its lists: rows come channel by channel. */
    private lastLabel = '';
    private last: { times: FloatList; raw: FloatList } | null = null;

    /**
     * @param maxSamples - Most samples to accept; one more makes `push` throw a
     *   {@link TooManySamplesError}. Default: no limit.
     */
    constructor(private readonly maxSamples: number = Number.POSITIVE_INFINITY) {}

    private line(line: string): void {
        if (line.length === 0) return;
        const first = line.indexOf(',');
        const second = first < 0 ? -1 : line.indexOf(',', first + 1);
        if (second < 0) {
            this.skipped++;
            return;
        }
        const label = line.slice(first + 1, second);
        if (label === 'channel') return; // header
        const time = parseTimestampMs(line.slice(0, first));
        if (label !== this.lastLabel) {
            const channel = Number(label.startsWith('ch') ? label.slice(2) : label);
            if (!Number.isInteger(channel) || channel < 0) {
                this.skipped++;
                return;
            }
            let lists = this.lists.get(channel);
            if (!lists) this.lists.set(channel, (lists = { times: new FloatList(), raw: new FloatList() }));
            this.lastLabel = label;
            this.last = lists;
        }
        if (Number.isNaN(time)) {
            this.skipped++;
            return;
        }
        const third = line.indexOf(',', second + 1);
        const text = line.slice(second + 1, third < 0 ? undefined : third).trim();
        if (this.samples >= this.maxSamples) throw new TooManySamplesError();
        this.last!.times.push(time);
        this.last!.raw.push(text === '' ? Number.NaN : Number(text));
        this.samples++;
    }

    /**
     * Takes the next chunk of CSV bytes.
     *
     * @param bytes - Any slice of the CSV, in order; it may end mid-line or mid-character.
     * @throws {@link TooManySamplesError} above `maxSamples`.
     */
    push(bytes: Uint8Array): void {
        const text = this.rest + this.decoder.decode(bytes, { stream: true });
        let from = 0;
        for (;;) {
            const to = text.indexOf('\n', from);
            if (to < 0) break;
            const end = to > from && text.charCodeAt(to - 1) === 13 ? to - 1 : to;
            this.line(text.slice(from, end));
            from = to + 1;
        }
        this.rest = text.slice(from);
    }

    /**
     * Ends the CSV and hands over the samples; the reader is empty afterwards.
     *
     * @returns One entry per channel that had rows, sorted by channel.
     */
    finish(): ChannelSamples[] {
        const tail = this.rest + this.decoder.decode();
        this.rest = '';
        this.line(tail.endsWith('\r') ? tail.slice(0, -1) : tail);
        const out: ChannelSamples[] = [];
        for (const channel of [...this.lists.keys()].sort((a, b) => a - b)) {
            const lists = this.lists.get(channel)!;
            this.lists.delete(channel);
            out.push({ channel, times: lists.times.take(), raw: lists.raw.take() });
        }
        this.last = null;
        this.lastLabel = '';
        return out;
    }
}
