import { describe, expect, it } from 'vitest';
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
});
