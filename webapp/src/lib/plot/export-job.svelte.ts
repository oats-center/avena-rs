/**
 * One download of the plot page, from the form to the saved file: the exporter's plain
 * CSV, or a `.zip` bundle built around it (see `../bundle/bundle.ts`).
 *
 * An export runs on a NATS connection of its own, not the session's shared one, so
 * megabytes of CSV never queue in front of live data and closing the export never
 * touches the live subscriptions. The connection is closed when the export completes,
 * fails or is cancelled.
 *
 * @module
 */
import {
    BundleBuilder,
    bundleFileName,
    estimateSamples,
    isZip,
    MEMORY_CAP_SAMPLES,
    needsData,
    needsProcessing,
    PROCESS_CAP_SAMPLES,
    RAW_ONLY,
    tooLongMessage,
    type BundleContents,
    type CameraSource
} from '../bundle/bundle';
import { httpCameraSource } from '../bundle/camera-source';
import { downloadExportViaNats, type ExportRequestPayload, type ExportStreamOptions } from '../exporter';
import type { Session } from '../config-store';
import type { LabJackConfig } from '../labjack-config';
import { closeQuietly, connect } from '../nats.svelte';
import { archiveExportRequestSubject } from '../subjects';
import { buildExportRequest, coverageNote, missingChannelsWarning } from './export-form';
import {
    isPickerCancelled,
    pickSaveFile,
    runAndSaveExport,
    saveBlobViaLink,
    suggestedExportFileName,
    type SaveFileWritable
} from './export-sink';

/**
 * Where an export stands.
 *
 * - `form`: nothing runs; `error` says why the last attempt did not finish.
 * - `picking`: the browser's save dialog is open.
 * - `running`: CSV is arriving; `received` bytes so far, `estimated` bytes in all
 *   once the exporter has said (exporters before the estimate never do), and
 *   `warning` once the exporter has named channels without samples.
 * - `building`: the CSV has arrived; the rest of a `.zip` is being worked out and written.
 * - `done`: the file is saved; `missing` lists the requested channels without samples,
 *   and `coverage` is set when the archive did not reach the end of the range
 *   (see `coverageNote`).
 */
export type ExportState =
    | { s: 'form'; error?: string }
    | { s: 'picking' }
    | { s: 'running'; received: number; estimated?: number; warning?: string }
    | { s: 'building' }
    | { s: 'done'; size: number; missing: number[]; coverage?: string };

/** What the export form asks for. */
export interface ExportForm {
    /** Config of the source to export. */
    config: LabJackConfig;
    /** Start as a `datetime-local` value. */
    start: string;
    /** End as a `datetime-local` value. */
    end: string;
    /** Ticked channels. */
    channels: Iterable<number>;
    /** Ask for a `filtered_value` column, computed with the config's filters. */
    includeFiltered: boolean;
    /** What to put in the download. Default: the raw CSV alone. */
    contents?: BundleContents;
}

/** Browser and network functions an {@link ExportJob} uses; tests replace them. */
export interface ExportDeps {
    pick: typeof pickSaveFile;
    connect: typeof connect;
    download: typeof downloadExportViaNats;
    saveBlob: typeof saveBlobViaLink;
    /** Camera recordings for a bundle with `contents.camera`. Default: `/camera/recordings`. */
    camera?: CameraSource;
}

/** One export: its state for the dialog, and how to start and cancel it. */
export class ExportJob {
    /** Current state. Replaced, never changed in place. */
    state = $state.raw<ExportState>({ s: 'form' });
    /** Aborts the running attempt; `null` when none runs. */
    private abort: AbortController | null = null;

    /**
     * @param deps - Replacements for the save dialog, connection, download and
     *   download link. Default: the real ones.
     */
    constructor(private readonly deps: ExportDeps = { pick: pickSaveFile, connect, download: downloadExportViaNats, saveBlob: saveBlobViaLink }) {}

    /**
     * Validates the form, downloads the CSV and saves it.
     *
     * Must be called synchronously from the submit handler: where the browser has a
     * save dialog (`showSaveFilePicker`) it is opened here before the first `await`,
     * as browsers allow it only during the click. The export's connection is opened
     * right after, so its handshake runs while the user chooses a file; closing the
     * dialog without a file closes that connection and starts no export. Every chunk
     * is then written to the chosen file before it is acknowledged (see
     * `runAndSaveExport`). Without a save dialog (Firefox, Safari) the finished CSV is
     * saved through a download link. A cancelled or failed export discards what was
     * written. With more than the raw data in `form.contents`, the download is a `.zip`
     * (see `bundle` below), refused before it starts when the range holds more
     * samples than can be processed.
     *
     * The request goes to `<root>.<site>.<box>.<source>.export.request`. The outcome
     * is in {@link ExportJob.state}; the promise does not reject. A call while an
     * attempt runs is ignored.
     *
     * @param form - Values of the export form.
     * @param session - Login data for the export's connection, or `null` when the tab
     *   has none.
     */
    async start(form: ExportForm, session: Session | null): Promise<void> {
        if (this.abort) return;
        const { config } = form;
        const contents = form.contents ?? RAW_ONLY;
        if (!needsData(contents) && !contents.calibration && !contents.camera) {
            this.state = { s: 'form', error: 'Choose what to download' };
            return;
        }
        const request = buildExportRequest(
            config,
            form.start,
            form.end,
            form.channels,
            form.includeFiltered ? config.sensor_settings.filters : undefined
        );
        if (!request.ok) {
            this.state = { s: 'form', error: request.error };
            return;
        }
        if (!session) {
            this.state = { s: 'form', error: 'No NATS connection found. Please login first.' };
            return;
        }

        const { payload } = request;
        const zip = isZip(contents);
        const rate = config.sensor_settings.scan_rate_hz;
        const seconds = (Date.parse(payload.end) - Date.parse(payload.start)) / 1000;
        const samples = needsProcessing(contents) ? estimateSamples(rate, seconds, payload.channels.length) : 0;
        if (samples > PROCESS_CAP_SAMPLES) {
            this.state = { s: 'form', error: tooLongMessage(PROCESS_CAP_SAMPLES, rate, payload.channels.length, false) };
            return;
        }
        const fileName = zip ? bundleFileName(config.labjack_name, payload.start, payload.end) : suggestedExportFileName(payload);

        // Before any await: the save dialog needs the user's click.
        let picking: ReturnType<typeof pickSaveFile> = null;
        try {
            picking = this.deps.pick(fileName);
        } catch (err) {
            console.error('Save dialog unavailable, falling back to a download link:', err);
        }
        // Without a file to stream into, the archive is built in memory.
        if (!picking && samples > MEMORY_CAP_SAMPLES) {
            this.state = { s: 'form', error: tooLongMessage(MEMORY_CAP_SAMPLES, rate, payload.channels.length, true) };
            return;
        }
        const connecting = needsData(contents) ? this.deps.connect(session.server, session.creds) : Promise.resolve(null);
        const abort = new AbortController();
        this.abort = abort;
        this.state = picking ? { s: 'picking' } : { s: 'running', received: 0 };

        try {
            let writable: SaveFileWritable | null = null;
            if (picking) {
                const handle = await picking;
                if (abort.signal.aborted) return;
                writable = await handle.createWritable();
                this.state = { s: 'running', received: 0 };
            }

            if (zip) {
                const built = await this.bundle(form, contents, payload, fileName, writable, connecting, abort.signal);
                this.state = { s: 'done', size: built.size, missing: built.missing, coverage: built.coverage };
                return;
            }

            const result = await runAndSaveExport(
                writable,
                async (onChunk) => {
                    const service = await connecting;
                    abort.signal.throwIfAborted();
                    if (!service) throw new Error('Failed to connect to NATS server for the export');
                    return this.deps.download(service, archiveExportRequestSubject(config), request.payload, {
                        ...this.progressCallbacks(),
                        signal: abort.signal,
                        onChunk
                    });
                },
                this.deps.saveBlob
            );
            this.state = { s: 'done', size: result.size, missing: result.missingChannels, coverage: coverageNote(result.coverage) || undefined };
        } catch (err) {
            // Cancelled by the user, here or in the save dialog: nothing to report.
            if (abort.signal.aborted) return;
            if (isPickerCancelled(err)) {
                this.state = { s: 'form' };
                return;
            }
            console.error('Export failed', err);
            this.state = { s: 'form', error: err instanceof Error ? err.message : 'Export failed' };
        } finally {
            connecting.then(closeQuietly);
            if (this.abort === abort) this.abort = null;
        }
    }

    /**
     * Downloads the CSV into a `.zip` bundle and saves it.
     *
     * Each chunk goes through the builder (into `raw_volts.csv` and the sample arrays)
     * before it is acknowledged. With a file, the archive is written to it as it is
     * made; without one its bytes are collected and saved through a download link at
     * the end. If anything fails or the export is cancelled, the file is aborted, which
     * discards what was written, and nothing is saved.
     *
     * @returns Size of the archive and the channels without samples.
     */
    private async bundle(
        form: ExportForm,
        contents: BundleContents,
        payload: ExportRequestPayload,
        fileName: string,
        writable: SaveFileWritable | null,
        connecting: Promise<Awaited<ReturnType<typeof connect>>>,
        signal: AbortSignal
    ): Promise<{ size: number; missing: number[]; coverage?: string }> {
        const { config } = form;
        // Bytes of the archive when there is no file, folded into Blob parts every 8 MiB.
        const parts: Blob[] = [];
        let pending: Uint8Array[] = [];
        let pendingBytes = 0;
        const collect = async (bytes: Uint8Array) => {
            pending.push(bytes);
            pendingBytes += bytes.byteLength;
            if (pendingBytes < 8 * 1024 * 1024) return;
            parts.push(new Blob(pending as BlobPart[]));
            pending = [];
            pendingBytes = 0;
        };
        const builder = new BundleBuilder({
            config,
            channels: payload.channels,
            startIso: payload.start,
            endIso: payload.end,
            contents,
            write: writable ? (bytes) => writable.write(bytes) : collect,
            signal,
            maxSamples: writable ? PROCESS_CAP_SAMPLES : MEMORY_CAP_SAMPLES,
            camera: this.deps.camera ?? httpCameraSource
        });
        try {
            let missing: number[] = [];
            let coverage: string | undefined;
            if (needsData(contents)) {
                const service = await connecting;
                signal.throwIfAborted();
                if (!service) throw new Error('Failed to connect to NATS server for the export');
                const result = await this.deps.download(service, archiveExportRequestSubject(config), payload, {
                    ...this.progressCallbacks(),
                    signal,
                    onChunk: (data) => builder.push(data)
                });
                missing = result.missingChannels;
                coverage = coverageNote(result.coverage) || undefined;
            }
            signal.throwIfAborted();
            this.state = { s: 'building' };
            const built = await builder.finish();
            signal.throwIfAborted();
            if (writable) await writable.close();
            else this.deps.saveBlob(new Blob([...parts, ...(pending as BlobPart[])], { type: 'application/zip' }), fileName);
            return { size: built.bytes, missing, coverage };
        } catch (err) {
            await writable?.abort(err).catch((abortErr) => console.error('Error discarding the download file:', abortErr));
            throw err;
        }
    }

    /**
     * Callbacks that keep the `running` state up to date: bytes received, the
     * exporter's size estimate from its `meta` frame, and the missing-channels warning.
     */
    private progressCallbacks(): Pick<ExportStreamOptions, 'onProgress' | 'onMeta' | 'onSummary'> {
        let warning: string | undefined;
        let estimated: number | undefined;
        const running = (received: number) => {
            this.state = { s: 'running', received, estimated, warning };
        };
        return {
            onMeta: (bytes) => {
                estimated = bytes;
                if (this.state.s === 'running') running(this.state.received);
            },
            onProgress: running,
            onSummary: (missing) => {
                warning = missingChannelsWarning(missing) || undefined;
                if (this.state.s === 'running') running(this.state.received);
            }
        };
    }

    /**
     * Cancels a running export: the download stops reading frames, tells the exporter
     * to stop, releases its subscription, and nothing is saved. Does nothing when none
     * runs.
     */
    cancel(): void {
        if (!this.abort) return;
        this.abort.abort();
        this.abort = null;
        this.state = { s: 'form' };
    }
}
