/**
 * The download bundle: one `.zip` with the raw CSV as the exporter sends it, the
 * calibrated values, the deflection of each event, the calibration and a report page.
 *
 * {@link BundleBuilder} takes the exporter's CSV chunks as they arrive. Each chunk goes
 * straight into the archive's raw CSV (never held whole) and, when processed
 * files are wanted, through the CSV reader into per-channel arrays. `finish` then
 * processes the channels and writes the other files. The archive's bytes go to one
 * `write` function: a file on disk, or a list of parts for a Blob.
 *
 * Processing keeps three 64-bit numbers per sample (time, raw volts, value) and needs
 * about two more per sample of one channel while it works. So it is offered only up to
 * {@link PROCESS_CAP_SAMPLES} samples; where the archive itself has to be built in
 * memory (no save dialog: Firefox, Safari) only up to {@link MEMORY_CAP_SAMPLES}.
 *
 * @module
 */
import { channelsOf, inputSummary, isVwire, rawUnit, type LabJackConfig } from '../labjack-config';
import { channelName } from '../plot/units';
import { buildCalibrationInfo, type BuildInfo } from './calibration-info';
import { CsvReader, formatTimestamp } from './csv-reader';
import { detects, eventsOf, processChannel, resolveRate, type Processed, type ProcessedChannel } from './process';
import { buildReportPayload, renderReport, valueUnit } from './report';
import { ZipWriter, type ZipEntryWriter } from './zip';

/** What the user ticked in the download dialog. */
export interface BundleContents {
    /** `report.html`. */
    report: boolean;
    /** `calibrated.csv` and `deflection.csv`. */
    calibrated: boolean;
    /** The raw CSV ({@link rawFile}); alone, the download is the plain `.csv`. */
    raw: boolean;
    /** `calibration.json`. */
    calibration: boolean;
    /** `camera/`: the recorded camera segments of the range and their frame times. */
    camera?: boolean;
}

/** One recorded camera segment, as `/camera/recordings` lists it. */
export interface CameraSegment {
    /** File name, e.g. `20261123T162500Z.mp4`. */
    name: string;
    /** Start and end, Unix ms. */
    start: number;
    end: number;
    /** Size, bytes. */
    bytes: number;
}

/** Where the bundle gets camera recordings from (the webapp's `/camera/recordings`). */
export interface CameraSource {
    /** The segments that overlap the range. */
    list(startIso: string, endIso: string, signal?: AbortSignal): Promise<CameraSegment[]>;
    /** A segment's MP4 bytes. */
    video(name: string, signal?: AbortSignal): Promise<ReadableStream<Uint8Array>>;
    /** A segment's frame times: `pts_s,capture_unix_s` per frame. */
    frames(name: string, signal?: AbortSignal): Promise<string>;
}

/** Only the raw CSV: the download as it was before the bundle. */
export const RAW_ONLY: Readonly<BundleContents> = Object.freeze({ report: false, calibrated: false, raw: true, calibration: false });
/** Everything. */
export const ALL_CONTENTS: Readonly<BundleContents> = Object.freeze({ report: true, calibrated: true, raw: true, calibration: true });

/**
 * Most samples (rate × seconds × channels) that are processed: 12 million, about
 * 290 MB of arrays plus up to 100 MB while one channel is worked on. 16 minutes of six
 * channels at 2 kHz.
 */
export const PROCESS_CAP_SAMPLES = 12_000_000;
/**
 * Most samples processed where the archive is built in memory: 2 million. The raw and
 * calibrated CSV take about 115 bytes a sample, so the Blob stays near 230 MB.
 */
export const MEMORY_CAP_SAMPLES = 2_000_000;

/** Names of the files in the archive; the raw CSV's is {@link rawFile}. */
export const BUNDLE_FILES = {
    calibrated: 'calibrated.csv',
    deflection: 'deflection.csv',
    calibration: 'calibration.json',
    report: 'report.html'
} as const;

/** Name of the raw CSV: `raw_volts.csv` for a LabJack, `raw.csv` for a vibrating-wire device (Hz and °C). */
export const rawFile = (config: LabJackConfig): string => (isVwire(config.sensor_settings) ? 'raw.csv' : 'raw_volts.csv');

/** True when the download is an archive, false for the plain CSV. */
export const isZip = (contents: BundleContents): boolean =>
    contents.report || contents.calibrated || contents.calibration || !!contents.camera;
/** True when samples have to be held and processed. */
export const needsProcessing = (contents: BundleContents): boolean => contents.report || contents.calibrated;
/** True when the exporter has to be asked for data at all. */
export const needsData = (contents: BundleContents): boolean => contents.raw || needsProcessing(contents);

/**
 * Estimates the samples of a range.
 *
 * @param rateHz - Scans per second.
 * @param seconds - Length of the range.
 * @param channels - Number of channels.
 */
export function estimateSamples(rateHz: number, seconds: number, channels: number): number {
    return Math.max(0, rateHz) * Math.max(0, seconds) * Math.max(0, channels);
}

/**
 * The one line shown when a range is too long to process.
 *
 * @param cap - {@link PROCESS_CAP_SAMPLES} or {@link MEMORY_CAP_SAMPLES}.
 * @param rateHz - Scans per second.
 * @param channels - Number of channels.
 * @param inMemory - True where the browser has no save dialog.
 * @returns E.g. `Range too long for a report: shorten to under 16 min`.
 */
export function tooLongMessage(cap: number, rateHz: number, channels: number, inMemory: boolean): string {
    const seconds = cap / Math.max(1, rateHz * channels);
    const limit = seconds >= 120 ? `${Math.floor(seconds / 60)} min` : `${Math.max(1, Math.floor(seconds))} s`;
    return `Range too long for a report${inMemory ? ' in this browser' : ''}: shorten to under ${limit}`;
}

/**
 * Names the archive: `<device>_<start>_<end>.zip`, with the times as
 * `YYYYMMDDTHHMMSSZ` (UTC) and everything but letters, digits, `.`, `-` and `_` in the
 * device name replaced by `_`.
 *
 * @param device - `labjack_name` of the config.
 * @param startIso - Start of the range, RFC 3339.
 * @param endIso - End of the range, RFC 3339.
 */
export function bundleFileName(device: string, startIso: string, endIso: string): string {
    const stamp = (iso: string) => {
        const date = new Date(iso);
        return isNaN(date.getTime()) ? 'unknown' : `${date.toISOString().slice(0, 19).replace(/[-:]/g, '')}Z`;
    };
    const name = device.trim().replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[_.]+|_+$/g, '') || 'labjack';
    return `${name}_${stamp(startIso)}_${stamp(endIso)}.zip`;
}

declare const __APP_BUILD__: BuildInfo | undefined;

/** Version and commit put in by the build (`vite.config.js`); both `null` without it. */
export function appBuild(): BuildInfo {
    return typeof __APP_BUILD__ !== 'undefined' && __APP_BUILD__ ? __APP_BUILD__ : { version: null, commit: null };
}

/** What a {@link BundleBuilder} is made for. */
export interface BundleOptions {
    config: LabJackConfig;
    /** Channels of the download. */
    channels: number[];
    /** Start of the range, RFC 3339 UTC. */
    startIso: string;
    /** End of the range, RFC 3339 UTC. */
    endIso: string;
    contents: BundleContents;
    /** Receives the archive's bytes in order; awaited. */
    write: (bytes: Uint8Array) => Promise<void>;
    /** Stops the build: `push` and `finish` then reject with the signal's reason. */
    signal?: AbortSignal;
    /** Most samples to process; more makes `push` reject. Default {@link PROCESS_CAP_SAMPLES}. */
    maxSamples?: number;
    /** IANA time zone for the report and `calibration.json`. Default: the browser's. */
    timeZone?: string;
    /** Default: {@link appBuild}. */
    build?: BuildInfo;
    /** Camera recordings, used when `contents.camera` is set. */
    camera?: CameraSource;
}

/** What {@link BundleBuilder.finish} reports. */
export interface BundleResult {
    /** Size of the archive, bytes. */
    bytes: number;
    /** Files in the archive, in order. */
    files: string[];
    /** The processing result; `null` when nothing was processed. */
    processed: Processed | null;
}

const encoder = new TextEncoder();

/** Short name of a time zone at a time, e.g. `EST`. */
function zoneName(timeZone: string, at: number): string {
    try {
        const parts = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'short' }).formatToParts(new Date(at));
        return parts.find((part) => part.type === 'timeZoneName')?.value ?? timeZone;
    } catch {
        return timeZone;
    }
}

/** A CSV cell: quoted when it holds a comma, a quote or a line break. */
const cell = (text: string) => (/[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text);
/** A value with nine significant digits; empty for a missing one. */
const value = (x: number) => (Number.isFinite(x) ? String(Number(x.toPrecision(9))) : '');
/** Frame-times file of a segment: `20261123T162500Z.mp4` → `20261123T162500Z.frames.csv`. */
export const frameFile = (segment: string) => segment.replace(/\.mp4$/, '.frames.csv');
const channelLabel = (channel: number) => `ch${String(channel).padStart(2, '0')}`;

/** Builds one download bundle. */
export class BundleBuilder {
    private readonly zip: ZipWriter;
    private readonly reader: CsvReader | null;
    private rawEntry: ZipEntryWriter | null = null;
    private readonly files: string[] = [];
    private lastYield = Date.now();

    constructor(private readonly options: BundleOptions) {
        this.zip = new ZipWriter(options.write);
        this.reader = needsProcessing(options.contents) ? new CsvReader(options.maxSamples ?? PROCESS_CAP_SAMPLES) : null;
    }

    /** Stops when cancelled, and lets the page breathe every 40 ms. */
    private async tick(): Promise<void> {
        this.options.signal?.throwIfAborted();
        if (Date.now() - this.lastYield < 40) return;
        await new Promise((resolve) => setTimeout(resolve, 0));
        this.lastYield = Date.now();
        this.options.signal?.throwIfAborted();
    }

    /**
     * Takes the next chunk of the exporter's CSV: into the raw CSV when raw data is
     * wanted, and into the reader when it is processed.
     *
     * @param data - The chunk's bytes.
     * @throws `TooManySamplesError` above the sample cap; the signal's reason when cancelled.
     */
    async push(data: Uint8Array): Promise<void> {
        this.options.signal?.throwIfAborted();
        if (this.options.contents.raw) {
            if (!this.rawEntry) {
                this.rawEntry = this.zip.file(rawFile(this.options.config));
                this.files.push(rawFile(this.options.config));
            }
            await this.rawEntry.write(data);
        }
        this.reader?.push(data);
    }

    /**
     * Opens a text file written in pieces of about 64 KB. `add` returns true when a
     * piece is due; the caller then awaits `flush` (so a row costs no promise).
     */
    private open(name: string) {
        const entry = this.zip.file(name);
        this.files.push(name);
        let parts: string[] = [];
        let size = 0;
        const flush = async () => {
            if (parts.length > 0) await entry.write(encoder.encode(parts.join('')));
            parts = [];
            size = 0;
            await this.tick();
        };
        return {
            add: (line: string): boolean => {
                parts.push(line);
                size += line.length;
                return size >= 65536;
            },
            flush,
            close: async () => {
                await flush();
                await entry.close();
            }
        };
    }

    /**
     * Writes one camera segment: its MP4, streamed, then its frame times.
     *
     * @param segment - The segment, from {@link CameraSource.list}.
     */
    private async cameraSegment(segment: CameraSegment): Promise<void> {
        const camera = this.options.camera!;
        const { signal } = this.options;
        const name = `camera/${segment.name}`;
        const entry = this.zip.file(name);
        this.files.push(name);
        const reader = (await camera.video(segment.name, signal)).getReader();
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                await entry.write(value);
                await this.tick();
            }
        } finally {
            reader.releaseLock();
        }
        await entry.close();
        await this.text(`camera/${frameFile(segment.name)}`, await camera.frames(segment.name, signal));
    }

    /** Writes a whole text as one file. */
    private async text(name: string, text: string): Promise<void> {
        const out = this.open(name);
        out.add(text);
        await out.close();
    }

    private async process(): Promise<Processed> {
        const { config } = this.options;
        const samples = this.reader!.finish();
        const wanted = new Set(this.options.channels);
        const settings = config.sensor_settings;
        // Every later step names a channel by `row.name`, so unnamed ones get their input name here.
        const rows = channelsOf(settings)
            .filter((row) => wanted.has(row.channel) && samples.some((entry) => entry.channel === row.channel))
            .map((row) => ({ ...row, name: channelName(row, settings) }));
        const rate = resolveRate(config.sensor_settings.scan_rate_hz, samples);
        const channels: ProcessedChannel[] = [];
        for (const row of rows) {
            await this.tick();
            const channel = processChannel(samples.find((entry) => entry.channel === row.channel)!, row, rate.fs, detects(row, rows));
            channels.push({ ...channel, rawUnit: rawUnit(settings, row.channel) });
        }
        await this.tick();
        return { rate, channels, events: eventsOf(channels, rate.fs) };
    }

    private async calibrated(processed: Processed): Promise<void> {
        const out = this.open(BUNDLE_FILES.calibrated);
        out.add('timestamp,channel,name,value,unit\n');
        for (const channel of processed.channels) {
            const tail = `,${channelLabel(channel.row.channel)},${cell(channelName(channel.row))},`;
            const unit = `,${cell(valueUnit(channel))}\n`;
            for (let i = 0; i < channel.times.length; i++) {
                if (out.add(formatTimestamp(channel.times[i]) + tail + value(channel.values[i]) + unit)) await out.flush();
            }
        }
        await out.close();
        if (!processed.channels.some((channel) => channel.geophone)) return;

        const deflection = this.open(BUNDLE_FILES.deflection);
        deflection.add('event,timestamp,channel,name,deflection_um\n');
        for (const event of processed.events) {
            for (const part of event.channels) {
                if (!part.deflection) continue;
                const channel = processed.channels.find((entry) => entry.row.channel === part.channel)!;
                const tail = `,${channelLabel(part.channel)},${cell(channelName(channel.row))},`;
                for (let i = 0; i < part.deflection.length; i++) {
                    const line = `${event.n},${formatTimestamp(channel.times[part.lo + i])}${tail}${value(part.deflection[i])}\n`;
                    if (deflection.add(line)) await deflection.flush();
                }
            }
        }
        await deflection.close();
    }

    /**
     * Ends the CSV, processes it and writes the rest of the archive.
     *
     * @returns The archive's size, its files and the processing result.
     * @throws The signal's reason when cancelled; `ZipTooLargeError` above 4 GB.
     */
    async finish(): Promise<BundleResult> {
        const { config, contents, startIso, endIso } = this.options;
        this.options.signal?.throwIfAborted();
        if (contents.raw && !this.rawEntry) {
            this.rawEntry = this.zip.file(rawFile(config));
            this.files.push(rawFile(config));
        }
        await this.rawEntry?.close();

        const processed = this.reader ? await this.process() : null;
        if (processed && contents.calibrated) await this.calibrated(processed);
        const segments = contents.camera && this.options.camera
            ? await this.options.camera.list(startIso, endIso, this.options.signal)
            : [];
        const cameraFiles = segments.flatMap((s) => [`camera/${s.name}`, `camera/${frameFile(s.name)}`]);

        const timeZone = this.options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
        if (contents.calibration) {
            const files = [...this.files, BUNDLE_FILES.calibration, ...(contents.report ? [BUNDLE_FILES.report] : []), ...cameraFiles];
            const info = buildCalibrationInfo({
                config,
                channels: this.options.channels,
                startIso,
                endIso,
                timeZone,
                build: this.options.build ?? appBuild(),
                files,
                processed
            });
            await this.text(BUNDLE_FILES.calibration, `${JSON.stringify(info, null, 2)}\n`);
        }
        if (processed && contents.report) {
            await this.tick();
            const startMs = new Date(startIso).getTime();
            const html = renderReport(
                buildReportPayload(processed, {
                    device: config.labjack_name,
                    startMs,
                    endMs: new Date(endIso).getTime(),
                    timeZone,
                    zone: zoneName(timeZone, startMs),
                    range: inputSummary(config.sensor_settings)
                })
            );
            await this.text(BUNDLE_FILES.report, html);
        }
        for (const segment of segments) await this.cameraSegment(segment);
        await this.zip.finish();
        return { bytes: this.zip.bytesWritten, files: this.files, processed };
    }
}
