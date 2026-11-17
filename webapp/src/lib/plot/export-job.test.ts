import { describe, expect, it } from 'vitest';
import { ALL_CONTENTS } from '../bundle/bundle';
import { readZip } from '../bundle/zip';
import type { ExportStreamOptions, ExportStreamResult } from '../exporter';
import { normalizeLabJackConfig } from '../labjack-config';
import type { NatsService } from '../nats.svelte';
import { ExportJob, type ExportDeps, type ExportForm } from './export-job.svelte';

const config = normalizeLabJackConfig({
    labjack_name: 'LJ2', asset_number: 1456, site_id: 'i69', box_id: 'i69-mu1', source_id: 'i69-lj2',
    sensor_settings: { channels_enabled: [0, 1] }
})!;
const form: ExportForm = { config, start: '2026-01-01T00:00:00', end: '2026-01-01T00:01:00', channels: [0, 1], includeFiltered: false };
const session = { server: 'ws://nats', creds: 'CREDS' };
const result: ExportStreamResult = { blob: new Blob(['abc']), streamed: false, fileName: 'x.csv', size: 3, missingChannels: [] };

/** A promise the test settles by hand. */
function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

/** Fakes for everything a job touches, with a log of what happened in order. */
function harness(options: { picker?: boolean; service?: boolean } = {}) {
    const log: string[] = [];
    const written: Uint8Array[] = [];
    const writable = {
        write: async (data: Uint8Array) => void written.push(data),
        close: async () => void log.push('file closed'),
        abort: async () => void log.push('file discarded')
    };
    const picked = deferred<{ createWritable(): Promise<typeof writable> }>();
    const download = deferred<ExportStreamResult>();
    const service = { connection: { close: async () => void log.push('connection closed') } } as unknown as NatsService;
    const seen: { subject?: string; options?: ExportStreamOptions } = {};
    const deps: ExportDeps = {
        pick: (name) => {
            log.push(`pick ${name}`);
            return options.picker === false ? null : picked.promise;
        },
        connect: async (server, creds) => {
            log.push(`connect ${server} ${creds}`);
            return options.service === false ? null : service;
        },
        download: (nats, subject, _payload, opts) => {
            expect(nats).toBe(service);
            log.push('download');
            seen.subject = subject;
            seen.options = opts;
            opts?.signal?.addEventListener('abort', () => download.reject(Object.assign(new Error('Export cancelled'), { name: 'AbortError' })));
            return download.promise;
        },
        saveBlob: (_blob, fileName) => void log.push(`saved ${fileName}`)
    };
    return { job: new ExportJob(deps), log, written, writable, picked, download, seen };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('ExportJob', () => {
    it('reports an invalid form or a missing login without opening anything', async () => {
        const h = harness();
        await h.job.start({ ...form, channels: [] }, session);
        expect(h.job.state).toEqual({ s: 'form', error: 'Select at least one channel' });
        await h.job.start(form, null);
        expect(h.job.state).toEqual({ s: 'form', error: 'No NATS connection found. Please login first.' });
        expect(h.log).toEqual([]);
    });

    it('opens the save dialog first and connects while it is open, then streams into the file', async () => {
        const h = harness();
        const run = h.job.start(form, session);
        // Synchronously, before any await: the dialog, then the connection.
        expect(h.log).toEqual(['pick LJ2.csv', 'connect ws://nats CREDS']);
        expect(h.job.state).toEqual({ s: 'picking' });

        h.picked.resolve({ createWritable: async () => h.writable });
        await settle();
        expect(h.job.state).toEqual({ s: 'running', received: 0 });
        expect(h.seen.subject).toBe('avenars.i69.i69-mu1.i69-lj2.export.request');

        await h.seen.options!.onChunk!(new Uint8Array([1, 2, 3]));
        h.seen.options!.onProgress!(3);
        expect(h.written).toHaveLength(1);
        expect(h.job.state).toEqual({ s: 'running', received: 3, warning: undefined });
        h.seen.options!.onSummary!([1]);
        expect(h.job.state).toMatchObject({ s: 'running', received: 3, warning: expect.stringContaining('01') });

        h.download.resolve({ ...result, streamed: true, missingChannels: [1] });
        await run;
        expect(h.job.state).toEqual({ s: 'done', size: 3, missing: [1] });
        await settle();
        expect(h.log.slice(2)).toEqual(['download', 'file closed', 'connection closed']);
    });

    it('tracks progress against the exporter estimate, and without one leaves it unknown', async () => {
        const h = harness({ picker: false });
        const run = h.job.start(form, session);
        await settle();
        h.seen.options!.onProgress!(100);
        expect(h.job.state).toEqual({ s: 'running', received: 100 });
        h.seen.options!.onMeta!(1000, { complete: true, coveredUntil: null });
        expect(h.job.state).toEqual({ s: 'running', received: 100, estimated: 1000 });
        h.seen.options!.onProgress!(400);
        expect(h.job.state).toEqual({ s: 'running', received: 400, estimated: 1000 });
        h.download.resolve({ ...result, coverage: { complete: true, coveredUntil: '2026-01-01T00:01:00Z' } });
        await run;
        expect(h.job.state).toEqual({ s: 'done', size: 3, missing: [] });

        // An older exporter: no meta fields, so no estimate and no coverage note.
        const old = harness({ picker: false });
        const oldRun = old.job.start(form, session);
        await settle();
        old.seen.options!.onMeta!(undefined, undefined);
        old.seen.options!.onProgress!(400);
        expect(old.job.state).toEqual({ s: 'running', received: 400 });
        old.download.resolve(result);
        await oldRun;
        expect(old.job.state).toEqual({ s: 'done', size: 3, missing: [] });
    });

    it('says when the archive ended before the range did', async () => {
        const h = harness({ picker: false });
        const run = h.job.start(form, session);
        await settle();
        const until = new Date(2026, 0, 1, 0, 0, 30).toISOString();
        h.download.resolve({ ...result, coverage: { complete: false, coveredUntil: until, archiveFlush: 'timeout' } });
        await run;
        expect(h.job.state).toEqual({
            s: 'done',
            size: 3,
            missing: [],
            coverage: 'Archived data ends at 00:00:30 (the archiver did not answer; try again shortly).'
        });
    });

    it('closes the connection and starts no export when the save dialog is dismissed', async () => {
        const h = harness();
        const run = h.job.start(form, session);
        h.picked.reject(Object.assign(new Error('The user aborted a request.'), { name: 'AbortError' }));
        await run;
        await settle();
        expect(h.job.state).toEqual({ s: 'form' });
        expect(h.log).toEqual(['pick LJ2.csv', 'connect ws://nats CREDS', 'connection closed']);
    });

    it('saves through a download link where there is no save dialog', async () => {
        const h = harness({ picker: false });
        const run = h.job.start(form, session);
        expect(h.job.state).toEqual({ s: 'running', received: 0 });
        await settle();
        expect(h.seen.options!.onChunk).toBeUndefined();
        h.download.resolve(result);
        await run;
        await settle();
        expect(h.job.state).toEqual({ s: 'done', size: 3, missing: [] });
        expect(h.log.slice(2)).toEqual(['download', 'saved x.csv', 'connection closed']);
    });

    it('shows a failed download or connection in the form, discards the file and closes the connection', async () => {
        const h = harness();
        const run = h.job.start(form, session);
        h.picked.resolve({ createWritable: async () => h.writable });
        await settle();
        h.download.reject(new Error('Export server error: boom'));
        await run;
        await settle();
        expect(h.job.state).toEqual({ s: 'form', error: 'Export server error: boom' });
        expect(h.log.slice(3)).toEqual(['file discarded', 'connection closed']);

        const offline = harness({ picker: false, service: false });
        await offline.job.start(form, session);
        expect(offline.job.state).toEqual({ s: 'form', error: 'Failed to connect to NATS server for the export' });
        expect(offline.log).not.toContain('download');
    });

    it('cancels a running download without an error and closes the connection', async () => {
        const h = harness({ picker: false });
        const run = h.job.start(form, session);
        await settle();
        h.job.cancel();
        expect(h.seen.options!.signal!.aborted).toBe(true);
        expect(h.job.state).toEqual({ s: 'form' });
        await run;
        await settle();
        expect(h.job.state).toEqual({ s: 'form' });
        expect(h.log).toContain('connection closed');
        expect(h.log).not.toContain('saved x.csv');
    });

    it('does not download when cancelled while connecting, and ignores a second start', async () => {
        const h = harness({ picker: false });
        const run = h.job.start(form, session);
        const second = h.job.start(form, session);
        h.job.cancel();
        await Promise.all([run, second]);
        await settle();
        expect(h.log).toEqual(['pick LJ2.csv', 'connect ws://nats CREDS', 'connection closed']);
    });

    const csv = new TextEncoder().encode(
        'timestamp,channel,raw_value,calibrated_value,calibration_id\n' +
            '2026-01-01T00:00:00+00:00,ch00,1,1,identity\n2026-01-01T00:00:00.001+00:00,ch00,2,2,identity\n'
    );
    const joined = (parts: Uint8Array[]) => {
        const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
        parts.reduce((at, part) => (out.set(part, at), at + part.length), 0);
        return out;
    };

    it('builds a .zip into the chosen file: chunks go in as they arrive, the rest while building', async () => {
        const h = harness();
        const run = h.job.start({ ...form, contents: ALL_CONTENTS }, session);
        expect(h.log[0]).toMatch(/^pick LJ2_\d{8}T\d{6}Z_\d{8}T\d{6}Z\.zip$/);
        h.picked.resolve({ createWritable: async () => h.writable });
        await settle();
        await h.seen.options!.onChunk!(csv.subarray(0, 70));
        expect(h.written.length).toBeGreaterThan(0);
        await h.seen.options!.onChunk!(csv.subarray(70));
        h.seen.options!.onProgress!(csv.length);
        h.download.resolve({ ...result, streamed: true, missingChannels: [1] });
        await run;
        const entries = readZip(joined(h.written));
        expect(entries.map((entry) => entry.name)).toEqual(['raw_volts.csv', 'calibrated.csv', 'calibration.json', 'report.html']);
        expect(entries[0].data).toEqual(csv);
        expect(h.job.state).toEqual({ s: 'done', size: joined(h.written).length, missing: [1] });
        await settle();
        expect(h.log.slice(2)).toEqual(['download', 'file closed', 'connection closed']);
    });

    it('builds the .zip in memory and saves it through a link where there is no save dialog', async () => {
        const h = harness({ picker: false });
        let saved: Blob | null = null;
        const job = new ExportJob({ ...(h.job as unknown as { deps: ExportDeps }).deps, saveBlob: (blob, name) => void ((saved = blob), h.log.push(`saved ${name}`)) });
        const run = job.start({ ...form, contents: { ...ALL_CONTENTS, report: false } }, session);
        await settle();
        await h.seen.options!.onChunk!(csv);
        h.download.resolve({ ...result, streamed: true });
        await run;
        expect(job.state).toMatchObject({ s: 'done', missing: [] });
        expect(h.log.some((line) => /^saved LJ2_.*\.zip$/.test(line))).toBe(true);
        const entries = readZip(new Uint8Array(await saved!.arrayBuffer()));
        expect(entries.map((entry) => entry.name)).toEqual(['raw_volts.csv', 'calibrated.csv', 'calibration.json']);
    });

    it('discards the file when a .zip is cancelled while downloading or while building', async () => {
        const downloading = harness();
        const first = downloading.job.start({ ...form, contents: ALL_CONTENTS }, session);
        downloading.picked.resolve({ createWritable: async () => downloading.writable });
        await settle();
        await downloading.seen.options!.onChunk!(csv);
        downloading.job.cancel();
        await first;
        await settle();
        expect(downloading.job.state).toEqual({ s: 'form' });
        expect(downloading.log).toContain('file discarded');
        expect(downloading.log).not.toContain('file closed');

        const building = harness();
        // The first write after the download ends cancels the job, as a click on Cancel would.
        let cancelAt = Number.POSITIVE_INFINITY;
        const write = building.writable.write;
        building.writable.write = async (data) => {
            await write(data);
            if (building.written.length >= cancelAt) building.job.cancel();
        };
        const second = building.job.start({ ...form, contents: ALL_CONTENTS }, session);
        building.picked.resolve({ createWritable: async () => building.writable });
        await settle();
        await building.seen.options!.onChunk!(csv);
        cancelAt = building.written.length + 1;
        building.download.resolve({ ...result, streamed: true });
        await second;
        await settle();
        expect(building.job.state).toEqual({ s: 'form' });
        expect(building.log).toContain('file discarded');
        expect(building.log).not.toContain('file closed');
    });

    it('needs no exporter for the calibration alone, and refuses a range too long to process', async () => {
        const h = harness();
        const run = h.job.start({ ...form, contents: { report: false, calibrated: false, raw: false, calibration: true } }, session);
        h.picked.resolve({ createWritable: async () => h.writable });
        await run;
        expect(h.log.filter((line) => !line.startsWith('pick'))).toEqual(['file closed']);
        expect(readZip(joined(h.written)).map((entry) => entry.name)).toEqual(['calibration.json']);

        const long = harness();
        await long.job.start({ ...form, end: '2026-01-03T00:00:00', contents: ALL_CONTENTS }, session);
        expect(long.job.state).toEqual({ s: 'form', error: 'Range too long for a report: shorten to under 100 min' });
        expect(long.log).toEqual([]);
        // 30 minutes of two channels at 1 kHz: fine for a file, too much to build in memory.
        const memory = harness({ picker: false });
        await memory.job.start({ ...form, end: '2026-01-01T00:30:00', contents: ALL_CONTENTS }, session);
        expect(memory.job.state).toEqual({ s: 'form', error: 'Range too long for a report in this browser: shorten to under 16 min' });
        expect(memory.log.some((line) => line.startsWith('connect'))).toBe(false);

        await h.job.start({ ...form, contents: { report: false, calibrated: false, raw: false, calibration: false } }, session);
        expect(h.job.state).toEqual({ s: 'form', error: 'Choose what to download' });
    });
});
