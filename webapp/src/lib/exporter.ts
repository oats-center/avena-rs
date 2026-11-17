/**
 * Browser client for the archive exporter's NATS worker protocol.
 *
 * The exporter runs on each edge box and listens on
 * `avenars.<site>.<box>.<source>.export.request`. The dashboard publishes one JSON
 * request there over its existing WebSocket connection to central NATS, with a reply
 * inbox. The exporter answers on that inbox with a sequence of frames, each named by
 * the `Avena-Export-Frame` header: `meta`, one or more `chunk` frames of raw CSV
 * bytes, `summary`, and `complete`, or an `error` frame instead. Because core NATS
 * has no flow control, the client acknowledges each chunk on a separate ack subject,
 * and the exporter pauses every eight chunks until the acks arrive. To stop an export
 * early the client publishes a `cancel` message on the same ack subject.
 *
 * See `docs/src/reference/export-protocol.md` for the full protocol.
 *
 * @module
 */
import type { ChannelFilterMap } from "./filter-settings";
import { createInbox, headers } from "@nats-io/nats-core";
import type { NatsService } from "./nats.svelte";

/**
 * Export request fields supplied by the caller.
 *
 * {@link downloadExportViaNats} sends these as JSON with `format` forced to `csv` and
 * an `ack_subject` added.
 */
export interface ExportRequestPayload {
  /** Asset number; selects the `asset<NNN>` directory in the edge box's Parquet archive. */
  asset: number;
  /** LabJack channel numbers to export. The exporter sorts them and removes duplicates. */
  channels: number[];
  /** Start of the range, RFC 3339. Inclusive. */
  start: string;
  /** End of the range, RFC 3339. Inclusive; must not be before `start`. */
  end: string;
  /** Export format. Ignored here: {@link downloadExportViaNats} always sends `csv`. */
  format?: "csv";
  /**
   * File name the exporter reports in its `meta` frame. Also used locally when no
   * `meta` frame arrives. The exporter's default is
   * `labjack_asset<NNN>_<start>_<end>.csv`.
   */
  download_name?: string;
  /**
   * Box identifier kept for compatibility with older request shapes. The exporter does
   * not read it; the box is chosen by the request subject.
   */
  box_id?: string;
  /**
   * Noise filters per channel, copied from the config's `sensor_settings.filters`. When
   * set, the CSV gets a `filtered_value` column (see `docs/src/reference/export-protocol.md`).
   */
  filters?: ChannelFilterMap;
}

/**
 * How far the archive held the requested range when the export was read, from the
 * `meta` frame. Before reading, the exporter asks the archiver to close the file it
 * is still writing, so the export normally reaches the end of the range (or the time
 * of the request, for an end in the future).
 */
export interface ExportCoverage {
  /** Every channel with data has it up to the end of the range. */
  complete: boolean;
  /** RFC 3339 time up to which every channel with data has it, or `null` if none has any. */
  coveredUntil: string | null;
  /**
   * What came of asking the archiver to close its open files: `not-needed`,
   * `flushed`, `no-archiver`, `timeout`, `failed` or `unavailable`.
   */
  archiveFlush?: string;
}

/** Finished export assembled from the exporter's reply frames. */
export interface ExportStreamResult {
  /**
   * All CSV chunks joined in arrival order, typed with the `meta` frame's content type
   * or `text/csv`. Empty when the chunks went to {@link ExportStreamOptions.onChunk}
   * instead (see {@link streamed}).
   */
  blob: Blob;
  /**
   * `true` when every chunk was handed to {@link ExportStreamOptions.onChunk} and not
   * kept, so {@link blob} is empty; `false` when {@link blob} holds the CSV.
   */
  streamed: boolean;
  /**
   * File name from the `meta` frame, else the request's `download_name`, else
   * `labjack_export.csv`.
   */
  fileName: string;
  /** Size in bytes: `bytesSent` from the `summary` frame, else the bytes received. */
  size: number;
  /** Requested channels with no rows in the range, from the `summary` frame, else empty. */
  missingChannels: number[];
  /** How far the archive reached, from the `meta` frame; absent from older exporters. */
  coverage?: ExportCoverage;
  /** The exporter's estimate of the CSV size in bytes; absent from older exporters. */
  estimatedBytes?: number;
}

/** Optional callbacks and timeout for {@link downloadExportViaNats}. */
export interface ExportStreamOptions {
  /** Called after each chunk is stored and acked, with the total bytes received so far. */
  onProgress?: (received: number) => void;
  /**
   * Receives the bytes of each `chunk` frame, in arrival order, instead of the chunks
   * being collected into the result's Blob. The call is awaited before the chunk is
   * acknowledged, so a slow consumer (a file on a slow disk) slows the exporter down
   * instead of data piling up in memory. The result then has an empty `blob` and
   * `streamed: true`. If it throws or rejects, the export fails with that error and
   * a `cancel` message is sent to the exporter.
   */
  onChunk?: (data: Uint8Array) => void | Promise<void>;
  /**
   * Called on the `meta` frame, before the first chunk, with the exporter's estimate
   * of the CSV size in bytes (`undefined` from exporters that send none) and the
   * archive coverage (`undefined` likewise).
   */
  onMeta?: (estimatedBytes: number | undefined, coverage: ExportCoverage | undefined) => void;
  /** Called on the `summary` frame with its missing channels (empty if absent). */
  onSummary?: (missingChannels: number[]) => void;
  /**
   * Longest wait between two reply messages, in milliseconds. The timer restarts on
   * every message. Default: 600000 (10 minutes).
   */
  idleTimeoutMs?: number;
  /**
   * Cancels the download when aborted: a `cancel` message is published on the ack
   * subject so the exporter stops before its next chunk, no further frames are read
   * or acknowledged, the reply subscription is released, and the call rejects with
   * an error named `AbortError` (see {@link isExportCancelled}). An exporter that
   * predates the cancel message counts it as one ack and stops when its acks time out.
   */
  signal?: AbortSignal;
}

/**
 * Tells whether an error from {@link downloadExportViaNats} means the caller
 * cancelled the download through `signal`.
 *
 * @param err - Rejection value.
 * @returns `true` for the cancellation error.
 */
export function isExportCancelled(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

/** Builds the error {@link downloadExportViaNats} rejects with when cancelled. */
function cancelledError(): Error {
  const err = new Error("Export cancelled");
  err.name = "AbortError";
  return err;
}

/** Body of a `summary` frame: bytes sent and channels with no rows. */
type SummaryFrame = {
  type: "summary";
  bytesSent?: number;
  missingChannels?: number[];
};

/**
 * Body of a `meta` frame: suggested file name and MIME type, and from newer
 * exporters a size estimate and how far the archive reaches.
 */
type MetaFrame = {
  type: "meta";
  fileName?: string;
  contentType?: string;
  estimatedRows?: number;
  estimatedBytes?: number;
  coverageComplete?: boolean;
  coveredUntil?: string | null;
  archiveFlush?: string;
};

/**
 * Reads the size estimate of a `meta` frame.
 *
 * @param meta - Parsed frame, or `null` if none arrived.
 * @returns The estimate in bytes, or `undefined` when it is missing or not a
 *   positive number.
 */
function metaEstimate(meta: MetaFrame | null): number | undefined {
  const value = meta?.estimatedBytes;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Reads the archive coverage of a `meta` frame.
 *
 * @param meta - Parsed frame, or `null` if none arrived.
 * @returns The coverage, or `undefined` when the exporter sent none.
 */
function metaCoverage(meta: MetaFrame | null): ExportCoverage | undefined {
  if (typeof meta?.coverageComplete !== "boolean") return undefined;
  return {
    complete: meta.coverageComplete,
    coveredUntil: typeof meta.coveredUntil === "string" ? meta.coveredUntil : null,
    ...(typeof meta.archiveFlush === "string" ? { archiveFlush: meta.archiveFlush } : {}),
  };
}

/** Body of an `error` frame: the exporter's error message. */
type ErrorFrame = {
  type: "error";
  message: string;
};

/** Body of a `complete` frame, which marks the end of a successful export. */
type CompleteFrame = {
  type: "complete";
};

/** Any JSON frame body; unknown shapes are allowed and ignored. */
type Frame = SummaryFrame | MetaFrame | ErrorFrame | CompleteFrame | Record<string, unknown>;

/** NATS header whose value names the frame type of each reply message. */
const EXPORT_FRAME_HEADER = "Avena-Export-Frame";

/**
 * Frame name of the cancel message a client publishes on its ack subject. The body
 * repeats it as JSON for tools that cannot set headers.
 */
const EXPORT_FRAME_CANCEL = "cancel";

/**
 * Bytes of received chunks kept as separate arrays before they are folded into one
 * Blob part. Once in a Blob the bytes are held by the browser's Blob storage (which
 * can page large Blobs to disk) instead of the JavaScript heap.
 */
const BLOB_PART_BYTES = 8 * 1024 * 1024;

/** Encodes the request and cancel bodies. Shared, since encoders hold no state. */
const textEncoder = new TextEncoder();

/** Decodes JSON frame bodies. Used only for whole messages, never with `stream`. */
const textDecoder = new TextDecoder();

/**
 * Reports whether a decoded JSON frame is a `meta` frame.
 *
 * @param frame - Parsed frame body.
 * @returns `true` if its `type` field is `meta`.
 */
function isMetaFrame(frame: Frame): frame is MetaFrame {
  return (frame as { type?: unknown }).type === "meta";
}

/**
 * Reports whether a decoded JSON frame is a `summary` frame.
 *
 * @param frame - Parsed frame body.
 * @returns `true` if its `type` field is `summary`.
 */
function isSummaryFrame(frame: Frame): frame is SummaryFrame {
  return (frame as { type?: unknown }).type === "summary";
}

/**
 * Reports whether a decoded JSON frame is an `error` frame.
 *
 * @param frame - Parsed frame body.
 * @returns `true` if its `type` field is `error`.
 */
function isErrorFrame(frame: Frame): frame is ErrorFrame {
  return (frame as { type?: unknown }).type === "error";
}

/**
 * Requests a CSV export from an edge box's exporter and collects the streamed reply.
 *
 * Steps, in order:
 *
 * 1. Creates a reply inbox and an ack inbox, and subscribes to the reply inbox.
 * 2. Publishes `payload` as JSON to `requestSubject`, with `format: "csv"` and
 *    `ack_subject` set to the ack inbox, and flushes.
 * 3. Reads reply messages. A NATS status message with code 503 means no exporter is
 *    subscribed to `requestSubject` (the box is offline or its exporter is not
 *    running), and the call rejects at once instead of waiting for the idle
 *    timeout. Otherwise the `Avena-Export-Frame` header names each frame; a message
 *    without the header counts as a `chunk`. Each chunk is copied and stored (or
 *    passed to `options.onChunk`, which is awaited), and then acknowledged by
 *    publishing an empty message to the ack inbox. `meta` and `summary` frames are
 *    parsed as JSON and kept; the `meta` frame's size estimate and archive coverage
 *    go to `options.onMeta` and into the result. Frames with another name, or whose `type` field does
 *    not match the header, are ignored.
 * 4. On the `complete` frame, joins the stored parts into one Blob (an empty one when
 *    `options.onChunk` took the chunks) and resolves.
 *
 * If the call ends any other way after the request was sent (cancelled through
 * `options.signal`, idle timeout, a bad frame, the subscription ending, or
 * `options.onChunk` failing), it publishes a `cancel` message on the ack subject,
 * with the header `Avena-Export-Frame: cancel` and the body `{"type":"cancel"}`, so
 * the exporter stops instead of waiting for acks.
 * No cancel is sent after an `error` frame or a NATS status reply, since the exporter
 * has already stopped or never started.
 *
 * Chunks are folded into a Blob part every 8 MiB, so at most that much CSV sits in
 * JavaScript memory at a time; the rest is held in the browser's Blob storage until
 * the caller saves the result. With `options.onChunk` nothing is kept at all.
 *
 * @param nats - Connected service from {@link "nats.svelte"!connect}.
 * @param requestSubject - Export request subject, e.g. from
 *   {@link subjects!archiveExportRequestSubject}:
 *   `avenars.<site>.<box>.<source>.export.request`.
 * @param payload - Request fields. `format` is overwritten with `csv`.
 * @param options - Progress callbacks, chunk consumer, idle timeout and abort signal.
 * @returns Resolves to the assembled CSV, its file name, size and missing channels.
 * @throws If publishing fails, no exporter is listening on `requestSubject`, the
 *   server returns another error status, a non-chunk frame is not valid JSON, the
 *   exporter sends an `error` frame, no message arrives within the idle timeout, the reply
 *   subscription ends before a `complete` frame, `options.onChunk` throws (that
 *   error), or `options.signal` is aborted (an error named `AbortError`).
 *
 * @example
 * ```ts
 * const subject = archiveExportRequestSubject(config);
 * const result = await downloadExportViaNats(nats, subject, {
 *   asset: 1001,
 *   channels: [8, 9],
 *   start: "2026-09-22T12:00:00Z",
 *   end: "2026-09-22T12:30:00Z",
 * }, { onProgress: (bytes) => console.log(bytes) });
 * ```
 */
export async function downloadExportViaNats(
  nats: NatsService,
  requestSubject: string,
  payload: ExportRequestPayload,
  options: ExportStreamOptions = {}
): Promise<ExportStreamResult> {
  const signal = options.signal;
  const onChunk = options.onChunk;
  if (signal?.aborted) throw cancelledError();
  const inbox = createInbox();
  const ackSubject = createInbox();
  const sub = nats.connection.subscribe(inbox);
  // Finished Blob parts, plus the chunks received since the last part was made.
  const parts: Blob[] = [];
  let pending: Uint8Array[] = [];
  let pendingBytes = 0;
  let meta: MetaFrame | null = null;
  let summary: SummaryFrame | null = null;
  let totalBytes = 0;
  let timedOut = false;
  // Set once the request is published; no cancel is needed before that.
  let requestSent = false;
  // Set when the exporter has finished on its own (complete or error frame, status).
  let exporterDone = false;
  let cancelSent = false;
  const idleTimeoutMs = options.idleTimeoutMs ?? 10 * 60_000;
  let timeout: ReturnType<typeof setTimeout> | undefined;

  // Starts or restarts the idle timer. When it fires, unsubscribing ends the
  // `for await` loop below, which then throws the timeout error.
  const resetIdleTimeout = () => {
    clearTimeout(timeout);
    timeout = setTimeout(() => {
      timedOut = true;
      try {
        sub.unsubscribe();
      } catch {
        // Subscription may already be closed.
      }
    }, idleTimeoutMs);
  };
  resetIdleTimeout();

  // Tells the exporter to stop. Best effort: the connection may already be closed.
  const sendCancel = () => {
    if (!requestSent || exporterDone || cancelSent) return;
    cancelSent = true;
    try {
      const h = headers();
      h.set(EXPORT_FRAME_HEADER, EXPORT_FRAME_CANCEL);
      nats.connection.publish(
        ackSubject,
        textEncoder.encode(JSON.stringify({ type: EXPORT_FRAME_CANCEL })),
        { headers: h }
      );
      if (typeof nats.connection.flush === "function") {
        nats.connection.flush().catch(() => {});
      }
    } catch {
      // The exporter falls back to its ack timeout.
    }
  };

  // Cancelling tells the exporter to stop and unsubscribes, which ends the
  // `for await` loop below.
  const onAbort = () => {
    sendCancel();
    try {
      sub.unsubscribe();
    } catch {
      // Subscription may already be closed.
    }
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    nats.connection.publish(
      requestSubject,
      textEncoder.encode(
        JSON.stringify({ ...payload, format: "csv" as const, ack_subject: ackSubject })
      ),
      { reply: inbox }
    );
    requestSent = true;
    if (typeof nats.connection.flush === "function") {
      await nats.connection.flush();
    }

    for await (const msg of sub) {
      if (signal?.aborted) throw cancelledError();
      resetIdleTimeout();

      // The server answers a publish with a reply subject by a status-only message
      // (503) when nothing is subscribed to the subject; other status codes are
      // errors too. Exporter frames never carry a status.
      if (msg.headers?.code === 503) {
        exporterDone = true;
        throw new Error(
          `No exporter is listening on ${requestSubject}. The edge box is offline or its exporter is not running.`
        );
      }
      if (msg.headers?.hasError) {
        exporterDone = true;
        const { code, description } = msg.headers;
        throw new Error(`NATS export request failed: ${code}${description ? ` ${description}` : ""}`);
      }

      const frame = msg.headers?.get(EXPORT_FRAME_HEADER) || "chunk";

      if (frame === "chunk") {
        const data = msg.data instanceof Uint8Array ? msg.data : new Uint8Array(msg.data);
        // Copy, since the message may be a view into a buffer the client reuses.
        if (onChunk) {
          // Awaited before the ack, so a slow consumer holds the exporter back.
          await onChunk(data.slice());
        } else {
          pending.push(data.slice());
          pendingBytes += data.byteLength;
          if (pendingBytes >= BLOB_PART_BYTES) {
            parts.push(new Blob(pending as BlobPart[]));
            pending = [];
            pendingBytes = 0;
          }
        }
        totalBytes += data.byteLength;
        // One ack per stored chunk; the exporter waits for these every eight chunks.
        // A cancelled download sends no more acks. The client writes the ack to the
        // socket on its own right after this task; a flush here would only wait one
        // round trip for the server's PONG before the next chunk is handled.
        if (signal?.aborted) throw cancelledError();
        nats.connection.publish(ackSubject);
        options.onProgress?.(totalBytes);
        continue;
      }

      let parsed: Frame;
      try {
        parsed = JSON.parse(textDecoder.decode(msg.data)) as Frame;
      } catch (err) {
        throw new Error(
          err instanceof Error
            ? `Failed to parse export ${frame} frame: ${err.message}`
            : `Failed to parse export ${frame} frame`
        );
      }

      if (frame === "meta" && isMetaFrame(parsed)) {
        meta = parsed;
        options.onMeta?.(metaEstimate(meta), metaCoverage(meta));
        continue;
      }

      if (frame === "summary" && isSummaryFrame(parsed)) {
        summary = parsed;
        options.onSummary?.(parsed.missingChannels ?? []);
        continue;
      }

      if (frame === "error" && isErrorFrame(parsed)) {
        exporterDone = true;
        throw new Error(`Export server error: ${parsed.message}`);
      }

      if (frame === "complete") {
        exporterDone = true;
        const fileName = meta?.fileName ?? payload.download_name ?? "labjack_export.csv";
        const mime = meta?.contentType ?? "text/csv";
        const blob = new Blob([...parts, ...(pending as BlobPart[])], { type: mime });
        return {
          blob,
          streamed: onChunk !== undefined,
          fileName,
          size: summary?.bytesSent ?? totalBytes,
          missingChannels: summary?.missingChannels ?? [],
          coverage: metaCoverage(meta),
          estimatedBytes: metaEstimate(meta),
        };
      }
    }

    if (signal?.aborted) throw cancelledError();
    if (timedOut) {
      throw new Error(`Timed out after ${Math.round(idleTimeoutMs / 1000)} seconds without NATS export data`);
    }
    throw new Error("NATS export response ended before completion");
  } finally {
    signal?.removeEventListener("abort", onAbort);
    sendCancel();
    clearTimeout(timeout);
    try {
      sub.unsubscribe();
    } catch {
      // Subscription may already be closed.
    }
  }
}
