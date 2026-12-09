import { describe, expect, it } from 'vitest';
import {
    ALL_CONTENTS,
    BundleBuilder,
    bundleFileName,
    estimateSamples,
    isZip,
    needsData,
    needsProcessing,
    RAW_ONLY,
    rawFile,
    tooLongMessage,
    type BundleContents,
    type CameraSource
} from './bundle';
import { newVwireConfig } from '../labjack-config';
import { TooManySamplesError } from './csv-reader';
import { readReportPayload, REPORT_MAX_POINTS } from './report';
import { awkwardChunks, config, env, nodeModule, expectedVelocity, FS, G2_SHARE, pulsePeaks, SECONDS, START_MS, syntheticCsv } from './test-helpers';
import { crc32, readZip } from './zip';

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const startIso = new Date(START_MS).toISOString();
const endIso = new Date(START_MS + SECONDS * 1000).toISOString();

/** Runs a CSV through a builder in awkward chunks and returns the archive. */
async function build(csv: string, contents: BundleContents, extra: { signal?: AbortSignal; maxSamples?: number; camera?: CameraSource } = {}) {
    const parts: Uint8Array[] = [];
    const builder = new BundleBuilder({
        config,
        channels: [0, 1, 2],
        startIso,
        endIso,
        contents,
        write: async (bytes) => void parts.push(bytes.slice()),
        timeZone: 'America/Indiana/Indianapolis',
        build: { version: '0.0.1', commit: 'abc1234' },
        ...extra
    });
    for (const chunk of awkwardChunks(new TextEncoder().encode(csv))) await builder.push(chunk);
    const result = await builder.finish();
    const archive = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let at = 0;
    for (const part of parts) {
        archive.set(part, at);
        at += part.length;
    }
    return { result, archive };
}

/** Writes files into the directory named by BUNDLE_OUT, when set, to look at in a browser. */
async function save(files: Record<string, string | Uint8Array>) {
    const out = env('BUNDLE_OUT');
    if (!out) return;
    const fs = await nodeModule('node:fs');
    const path = await nodeModule('node:path');
    fs.mkdirSync(out, { recursive: true });
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(out, name), content);
}

describe('bundle helpers', () => {
    it('names the archive after the device and the range', () => {
        expect(bundleFileName('APT box 1', startIso, endIso)).toBe('APT_box_1_20261112T172712Z_20261112T172802Z.zip');
        expect(bundleFileName(' ../a:b ', startIso, 'nonsense')).toBe('a_b_20261112T172712Z_unknown.zip');
        expect(bundleFileName('', startIso, endIso)).toMatch(/^labjack_/);
    });

    it('knows what each choice needs', () => {
        expect([isZip(RAW_ONLY), needsProcessing(RAW_ONLY), needsData(RAW_ONLY)]).toEqual([false, false, true]);
        expect([isZip(ALL_CONTENTS), needsProcessing(ALL_CONTENTS)]).toEqual([true, true]);
        const calibrationOnly = { ...RAW_ONLY, raw: false, calibration: true };
        expect([isZip(calibrationOnly), needsProcessing(calibrationOnly), needsData(calibrationOnly)]).toEqual([true, false, false]);
    });

    it('estimates samples and words the limit', () => {
        expect(estimateSamples(2000, 60, 6)).toBe(720_000);
        expect(tooLongMessage(12_000_000, 2000, 6, false)).toBe('Range too long for a report: shorten to under 16 min');
        expect(tooLongMessage(2_000_000, 10000, 6, true)).toBe('Range too long for a report in this browser: shorten to under 33 s');
    });
});

describe('BundleBuilder, end to end', () => {
    it('turns a synthetic export into the full archive', async () => {
        const { csv, rows } = syntheticCsv();
        const { result, archive } = await build(csv, ALL_CONTENTS);
        expect(result.bytes).toBe(archive.length);

        const entries = readZip(archive);
        expect(entries.map((entry) => entry.name)).toEqual(['raw_volts.csv', 'calibrated.csv', 'deflection.csv', 'calibration.json', 'report.html']);
        expect(result.files).toEqual(entries.map((entry) => entry.name));
        for (const entry of entries) expect(entry.crc).toBe(crc32(entry.data));
        const file = (name: string) => decode(entries.find((entry) => entry.name === name)!.data);

        // The raw CSV is the exporter's, byte for byte.
        expect(file('raw_volts.csv')).toBe(csv);

        // One calibrated row per sample, each channel in its unit.
        const calibrated = file('calibrated.csv').trimEnd().split('\n');
        expect(calibrated[0]).toBe('timestamp,channel,name,value,unit');
        expect(calibrated.length - 1).toBe(rows[0] + rows[1] + rows[2]);
        expect(calibrated[1]).toMatch(/^2026-11-12T17:27:12\.000000\+00:00,ch00,G1,-?[\d.e-]+,mm\/s$/);
        expect(calibrated.filter((line) => line.endsWith(',mm/s')).length).toBe(rows[0] + rows[1]);
        expect(calibrated.filter((line) => line.includes(',ch02,Supply,') && line.endsWith(',V')).length).toBe(rows[2]);
        expect(calibrated[rows[0] + rows[1] + 1]).toBe('2026-11-12T17:27:13.000000+00:00,ch02,Supply,2.97552826,V');

        // Peaks against the synthetic truth.
        const truth = pulsePeaks(expectedVelocity());
        const events = result.processed!.events;
        expect(events).toHaveLength(4);

        // Deflection rows: every geophone sample of every event window.
        const deflection = file('deflection.csv').trimEnd().split('\n');
        expect(deflection[0]).toBe('event,timestamp,channel,name,deflection_um');
        const windowRows = events.reduce((sum, event) => sum + event.channels.slice(0, 2).reduce((n, part) => n + part.hi - part.lo, 0), 0);
        expect(deflection.length - 1).toBe(windowRows);
        expect(new Set(deflection.slice(1).map((line) => line.split(',')[0]))).toEqual(new Set(['1', '2', '3', '4']));
        expect(deflection.slice(1).every((line) => /,ch0[01],G[12],-?[\d.e-]+$/.test(line))).toBe(true);
        const peakOfEvent = (n: number, label: string) =>
            Math.max(...deflection.filter((line) => line.startsWith(`${n},`) && line.includes(`,${label},`)).map((line) => Math.abs(Number(line.split(',')[4]))));
        truth.forEach((pulse, k) => {
            expect(peakOfEvent(k + 1, 'ch00') / pulse.deflection).toBeGreaterThan(0.95);
            expect(peakOfEvent(k + 1, 'ch00') / pulse.deflection).toBeLessThan(1.05);
        });

        // calibration.json.
        const info = JSON.parse(file('calibration.json'));
        expect(info.device).toMatchObject({ name: 'APT box 1', asset_number: 1456, box_id: 'apt-box' });
        expect(info).toMatchObject({
            rate_hz: FS,
            rate_measured_hz: FS,
            gain: 1,
            input_range: '±10 V',
            time_range: { start: startIso, end: endIso },
            time_zone: 'America/Indiana/Indianapolis',
            app: { version: '0.0.1', commit: 'abc1234' },
            files: ['raw_volts.csv', 'calibrated.csv', 'deflection.csv', 'calibration.json', 'report.html']
        });
        expect(info.channels.map((channel: { input: string }) => channel.input)).toEqual(['AIN0', 'AIN1', 'AIN2']);
        expect(info.channels[0]).toMatchObject({
            name: 'G1',
            sensor_type: 'geophone',
            unit: 'mm/s',
            calibration: { type: 'linear', b: 0, unit: 'mm/s', f0: 10, damping: 0.7 },
            filters: null,
            filters_applied: '',
            response_correction: { f0_hz: 10, damping: 0.7, floor_hz: 8, floor_damping: 0.7, applied: true },
            samples: rows[0],
            gaps: 0
        });
        expect(info.channels[1]).toMatchObject({ filters: { highpass_hz: 1 }, filters_applied: 'HP 1 Hz', gaps: 1, samples: rows[1] });
        expect(info.channels[2]).toMatchObject({ name: 'Supply', sensor_type: 'voltage', unit: 'V', response_correction: null, calibration: { type: 'identity' } });
        expect(info.events).toHaveLength(4);
        expect(info.processing.events).toMatchObject({ loud_factor: 5, min_channels: 3, join_s: 8, window_before_s: 0.5, window_after_s: 1.5 });
        expect(info.processing.deflection).toMatchObject({ accept_residual: 0.7, judged_below_hz: 50, mains_hz: 60, unit: 'µm' });

        // report.html: self-contained, and its data agrees with the truth.
        const html = file('report.html');
        expect(html).not.toMatch(/https?:\/\//);
        expect(html).not.toMatch(/<link|<img|<iframe|\ssrc=|@import|url\(/);
        const payload = readReportPayload(html);
        expect(payload).toMatchObject({ device: 'APT box 1', rateHz: FS, range: '±10 V', zone: 'EST', overview: null });
        expect(payload.channels).toEqual([
            { name: 'G1', unit: 'mm/s', geophone: true },
            { name: 'G2', unit: 'mm/s', geophone: true },
            { name: 'Supply', unit: 'V', geophone: false }
        ]);
        expect(payload.events).toHaveLength(4);
        payload.events.forEach((event, k) => {
            expect(event.plots.map((plot) => `${plot.title} ${plot.unit}`)).toEqual(['Voltage V', 'Velocity mm/s', 'Deflection µm']);
            expect(event.plots.map((plot) => plot.series.map((series) => series.c))).toEqual([[0, 1, 2], [0, 1], [0, 1]]);
            for (const plot of event.plots) for (const series of plot.series) expect(series.y.length).toBeLessThanOrEqual(REPORT_MAX_POINTS);
            const [g1, g2, supply] = event.peaks;
            expect(g1.v! / truth[k].velocity).toBeGreaterThan(0.98);
            expect(g1.v! / truth[k].velocity).toBeLessThan(1.02);
            expect(g1.d! / truth[k].deflection).toBeGreaterThan(0.95);
            expect(g1.d! / truth[k].deflection).toBeLessThan(1.05);
            expect(g2.v! / (G2_SHARE * truth[k].velocity)).toBeGreaterThan(0.9);
            expect(g2.v! / (G2_SHARE * truth[k].velocity)).toBeLessThan(1.1);
            expect(g2.d! / (G2_SHARE * truth[k].deflection)).toBeGreaterThan(0.85);
            expect(g2.d! / (G2_SHARE * truth[k].deflection)).toBeLessThan(1.15);
            expect(supply).toMatchObject({ d: null });
            // The drawn velocity curve reaches the full-rate peak, and starts 0.5 s before time zero.
            const drawn = event.plots[1].series[0];
            expect(Math.max(...drawn.y.map((y) => Math.abs(y ?? 0)))).toBeCloseTo(g1.v!, 3);
            expect(drawn.t0).toBeCloseTo(-0.5, 2);
        });

        await save({ 'report.html': html, [bundleFileName(config.labjack_name, startIso, endIso)]: archive });
    });

    it('shows the whole range when there are no events', async () => {
        const { archive, result } = await build(syntheticCsv(false).csv, { ...ALL_CONTENTS, raw: false });
        const entries = readZip(archive);
        expect(entries.map((entry) => entry.name)).toEqual(['calibrated.csv', 'deflection.csv', 'calibration.json', 'report.html']);
        expect(result.processed!.events).toEqual([]);
        expect(decode(entries[1].data)).toBe('event,timestamp,channel,name,deflection_um\n');
        const html = decode(entries[3].data);
        expect(html).toContain('No events');
        const payload = readReportPayload(html);
        expect(payload.events).toEqual([]);
        expect(payload.overview!.plots.map((plot) => plot.title)).toEqual(['Voltage', 'Velocity']);
        const supply = payload.overview!.plots[0].series[2];
        expect(supply.y.length).toBeLessThanOrEqual(REPORT_MAX_POINTS);
        expect(supply.t0).toBeCloseTo(1, 1);
        expect(supply.t0 + supply.dt * supply.y.length).toBeCloseTo(48, 1);
        await save({ 'report_no_events.html': html });
    });

    it('names the raw file by what a device measures', () => {
        expect(rawFile(config)).toBe('raw_volts.csv');
        expect(rawFile(newVwireConfig())).toBe('raw.csv');
    });

    it('streams raw data and the calibration alone without reading the samples', async () => {
        const { csv } = syntheticCsv(false);
        const { archive, result } = await build(csv, { report: false, calibrated: false, raw: true, calibration: true });
        const entries = readZip(archive);
        expect(entries.map((entry) => entry.name)).toEqual(['raw_volts.csv', 'calibration.json']);
        expect(decode(entries[0].data)).toBe(csv);
        expect(result.processed).toBeNull();
        expect(JSON.parse(decode(entries[1].data)).channels[0]).toMatchObject({ samples: null, response_correction: { applied: null } });
    });

    it('stops above the sample cap and when cancelled', async () => {
        const { csv } = syntheticCsv(false);
        await expect(build(csv, ALL_CONTENTS, { maxSamples: 1000 })).rejects.toBeInstanceOf(TooManySamplesError);
        const abort = new AbortController();
        const builder = new BundleBuilder({ config, channels: [0, 1, 2], startIso, endIso, contents: ALL_CONTENTS, write: async () => {}, signal: abort.signal });
        await builder.push(new TextEncoder().encode(csv));
        const finishing = builder.finish();
        abort.abort();
        await expect(finishing).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('adds the camera segments of the range and their frame times under camera/', async () => {
        const video = new Uint8Array(200_000).map((_, i) => i % 251);
        const asked: string[] = [];
        const camera: CameraSource = {
            async list(start, end) {
                asked.push(`${start} ${end}`);
                return [{ name: '20261123T162500Z.mp4', start: 0, end: 1, bytes: video.length }];
            },
            async video() {
                return new ReadableStream({ start(c) { c.enqueue(video.slice(0, 70_000)); c.enqueue(video.slice(70_000)); c.close(); } });
            },
            async frames() {
                return 'pts_s,capture_unix_s\n0.0,1795451100.79\n';
            }
        };
        const { csv } = syntheticCsv(false);
        const { result, archive } = await build(csv, { ...RAW_ONLY, calibration: true, camera: true }, { camera });
        const entries = readZip(archive);
        const byName = new Map(entries.map((e) => [e.name, e.data]));
        expect(asked).toEqual([`${startIso} ${endIso}`]);
        expect(byName.get('camera/20261123T162500Z.mp4')).toEqual(video);
        expect(new TextDecoder().decode(byName.get('camera/20261123T162500Z.frames.csv'))).toContain('1795451100.79');
        expect(result.files).toContain('camera/20261123T162500Z.mp4');
        const info = JSON.parse(new TextDecoder().decode(byName.get('calibration.json')));
        expect(info.files).toContain('camera/20261123T162500Z.frames.csv');
        expect(isZip({ ...RAW_ONLY, camera: true })).toBe(true);
    });
});
