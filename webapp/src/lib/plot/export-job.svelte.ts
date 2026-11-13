/**
 * One CSV export of the plot page, from the form to the saved file.
 *
 * An export runs on a NATS connection of its own, not the session's shared one, so
 * megabytes of CSV never queue in front of live data and closing the export never
 * touches the live subscriptions. The connection is closed when the export completes,
 * fails or is cancelled.
 *
 * @module
 */
import { downloadExportViaNats } from '../exporter';
import type { Session } from '../config-store';
import type { LabJackConfig } from '../labjack-config';
import { closeQuietly, connect } from '../nats.svelte';
import { archiveExportRequestSubject } from '../subjects';
import { buildExportRequest, missingChannelsWarning } from './export-form';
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
 * - `running`: CSV is arriving; `received` bytes so far, and `warning` once the
 *   exporter has named channels without samples.
 * - `done`: the file is saved; `missing` lists the requested channels without samples.
 */
export type ExportState =
    | { s: 'form'; error?: string }
    | { s: 'picking' }
    | { s: 'running'; received: number; warning?: string }
    | { s: 'done'; size: number; missing: number[] };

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
}

/** Browser and network functions an {@link ExportJob} uses; tests replace them. */
export interface ExportDeps {
    pick: typeof pickSaveFile;
    connect: typeof connect;
    download: typeof downloadExportViaNats;
    saveBlob: typeof saveBlobViaLink;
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
     * written.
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

        // Before any await: the save dialog needs the user's click.
        let picking: ReturnType<typeof pickSaveFile> = null;
        try {
            picking = this.deps.pick(suggestedExportFileName(request.payload));
        } catch (err) {
            console.error('Save dialog unavailable, falling back to a download link:', err);
        }
        const connecting = this.deps.connect(session.server, session.creds);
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

            let warning: string | undefined;
            const result = await runAndSaveExport(
                writable,
                async (onChunk) => {
                    const service = await connecting;
                    abort.signal.throwIfAborted();
                    if (!service) throw new Error('Failed to connect to NATS server for the export');
                    return this.deps.download(service, archiveExportRequestSubject(config), request.payload, {
                        signal: abort.signal,
                        onProgress: (received) => {
                            this.state = { s: 'running', received, warning };
                        },
                        onSummary: (missing) => {
                            warning = missingChannelsWarning(missing) || undefined;
                            if (this.state.s === 'running') this.state = { ...this.state, warning };
                        },
                        onChunk
                    });
                },
                this.deps.saveBlob
            );
            this.state = { s: 'done', size: result.size, missing: result.missingChannels };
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
