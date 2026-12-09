/**
 * Whether a LabJack's data is flowing, and a few seconds of it, for a device card.
 *
 * A card subscribes (core NATS, on the session's shared connection) to the device's
 * live subjects, the FlatBuffer `Scan` messages the streamer publishes per channel, or
 * above 2000 Hz to its view subjects, a decimated copy (see `view-stream.ts`).
 * From their arrival it derives a {@link LiveState}; from their samples it keeps a
 * min/max-decimated trace per channel ({@link SparkTrace}) for a sparkline.
 *
 * Bandwidth decides how much a card subscribes to. A sample is 8 bytes on the wire, so
 * 20 kS/s is about 160 kB/s, close to all of the ~0.2 MB/s link to a site. The cards of
 * one page therefore share {@link SPARK_BUDGET_SAMPLES_PER_SEC} ({@link planSparklines}):
 * - A device inside the budget subscribes to its first {@link SPARK_MAX_CHANNELS}
 *   enabled channels and draws them.
 * - Any other device (and one whose acquisition is off) draws nothing and only probes:
 *   every {@link PROBE_INTERVAL_MS} it subscribes to its first channel for one message
 *   (`max: 1`, so the server stops after that message).
 *
 * A device's cost is counted at the rate it is received at: six channels at 10 kHz are
 * 12 kS/s of view data and fit. Only when the streamer turns out to publish no view
 * stream ({@link DeviceWatch} reports it) does the device count at its full rate,
 * 60 kS/s, and get a probe, which costs a few kB/s.
 *
 * @module
 */
import type { NatsConnection, Subscription } from "@nats-io/nats-core";
import { applyCalibration, type CalibrationSpec } from "./calibration";
import { FlatBufferParser } from "./flatbuffer-parser";
import { channelsOf, inputName, type LabJackConfig, type SensorSettings } from "./labjack-config";
import { liveLabJackChannelSubject, viewLabJackChannelSubject } from "./subjects";
import { ViewWatchdog, viewDecimation, viewRateHz } from "./view-stream";

/** Shortest time without a message after which a device counts as silent, in ms. */
export const LIVE_STALE_MS = 5000;
/** Time span a sparkline shows, in ms. */
export const SPARK_WINDOW_MS = 5000;
/** Min/max pairs per sparkline: 120 points over {@link SPARK_WINDOW_MS}. */
export const SPARK_BUCKETS = 60;
/** Most channels a card subscribes to and draws. */
export const SPARK_MAX_CHANNELS = 6;
/**
 * Samples per second (received rate × subscribed channels) all sparklines of one page may
 * receive together: 20 kS/s, for example one device with 6 channels at 2 kHz plus one
 * with 4 channels at 2 kHz. About 160 kB/s of samples.
 */
export const SPARK_BUDGET_SAMPLES_PER_SEC = 20_000;
/** Time between two one-message probes of a device without sparklines, in ms. */
export const PROBE_INTERVAL_MS = 2000;
/** Time between two updates of a card: 4 per second. */
export const REFRESH_MS = 250;

/**
 * What a card says about a device.
 * - `recording`: a message arrived within the stale time.
 * - `no-data`: acquisition is enabled, but no message arrived for the stale time.
 * - `stopped`: acquisition is disabled and nothing arrives.
 * - `pending`: acquisition is enabled and the card has watched for less than the
 *   stale time without a message yet.
 */
export type LiveState = "pending" | "recording" | "no-data" | "stopped";

/**
 * Time without a message after which a device counts as silent.
 *
 * @param sensor - The device's configured rate and scans per read (samples per
 *   message). A view message covers the same time as a live one, so the configured
 *   values give the message period of either stream.
 * @returns {@link LIVE_STALE_MS}, or 2.5 message periods when messages are that slow
 *   (10 scans per read at 1 Hz is one message every 10 s), in ms.
 */
export function staleAfterMs(sensor: Pick<SensorSettings, "scan_rate_hz" | "scans_per_read">): number {
    const periodMs = (sensor.scans_per_read / sensor.scan_rate_hz) * 1000;
    return Number.isFinite(periodMs) ? Math.max(LIVE_STALE_MS, 2.5 * periodMs) : LIVE_STALE_MS;
}

/**
 * Derives a card's state from when messages arrived.
 *
 * A fresh message means `recording` even when the config says acquisition is off: the
 * box has then not applied the config yet.
 *
 * @param enabled - The config's `labjack_on_off`.
 * @param watchedSince - When the card started to watch, ms.
 * @param lastMessageAt - When the newest message arrived, ms; `null` for none yet.
 * @param now - Current time, ms, same clock.
 * @param staleMs - See {@link staleAfterMs}.
 * @returns The state.
 */
export function liveState(
    enabled: boolean,
    watchedSince: number,
    lastMessageAt: number | null,
    now: number,
    staleMs: number = LIVE_STALE_MS
): LiveState {
    if (lastMessageAt !== null && now - lastMessageAt < staleMs) return "recording";
    if (!enabled) return "stopped";
    if (lastMessageAt === null && now - watchedSince < staleMs) return "pending";
    return "no-data";
}

/**
 * Samples per second a device's sparklines would receive.
 *
 * @param sensor - The device's rate and enabled channels.
 * @param fullRate - `true` for a device whose streamer publishes no view stream, which
 *   is received at the configured rate whatever that is.
 * @returns Received rate × enabled channels, counting at most {@link SPARK_MAX_CHANNELS}.
 *   The received rate is `viewRateHz` of the scan rate: the scan rate itself up to
 *   2000 Hz, the view rate above.
 */
export function sparkCost(sensor: Pick<SensorSettings, "scan_rate_hz" | "channels_enabled">, fullRate: boolean = false): number {
    const rate = fullRate ? sensor.scan_rate_hz : viewRateHz(sensor.scan_rate_hz);
    return rate * Math.min(sensor.channels_enabled.length, SPARK_MAX_CHANNELS);
}

/**
 * Decides which devices of a page draw sparklines.
 *
 * Goes through the devices in order and gives each one sparklines if acquisition is
 * enabled, it has a channel, and its {@link sparkCost} still fits in what is left of
 * the budget. A device that does not fit is skipped, and later, smaller ones may
 * still fit.
 *
 * @param sensors - `sensor_settings` of the devices, in card order.
 * @param budget - Samples per second for all of them together.
 * @param fullRate - Per device, `true` when it has no view stream (see
 *   {@link sparkCost}). Default: none.
 * @returns One flag per device: `true` for sparklines, `false` for a probe only.
 */
export function planSparklines(
    sensors: Pick<SensorSettings, "scan_rate_hz" | "channels_enabled" | "labjack_on_off">[],
    budget: number = SPARK_BUDGET_SAMPLES_PER_SEC,
    fullRate: readonly boolean[] = []
): boolean[] {
    let left = budget;
    return sensors.map((sensor, index) => {
        const cost = sparkCost(sensor, fullRate[index] ?? false);
        if (!sensor.labjack_on_off || !(cost > 0) || cost > left) return false;
        left -= cost;
        return true;
    });
}

/** One column of a sparkline: the lowest and highest value of its time bucket. */
export interface SparkPoint {
    /** Column, 0 (oldest) to {@link SPARK_BUCKETS} − 1 (newest). */
    x: number;
    /** Lowest value in the bucket. */
    min: number;
    /** Highest value in the bucket. */
    max: number;
}

/**
 * The newest {@link SPARK_WINDOW_MS} of one channel, decimated as it arrives: samples
 * fall into fixed time buckets by their own (device) time, and each bucket keeps only
 * its minimum and maximum. Memory does not grow with the scan rate.
 */
export class SparkTrace {
    private readonly bucketMs: number;
    /** Bucket number held by each slot (`bucket % buckets`), or −1 for an empty slot. */
    private readonly held: Float64Array;
    private readonly mins: Float64Array;
    private readonly maxs: Float64Array;
    /** Newest bucket number seen. */
    private newest = -1;
    private latestAt = -Infinity;
    /** Value of the sample with the newest time, or `null` before the first one. */
    latest: number | null = null;

    /**
     * @param windowMs - Time span kept.
     * @param buckets - Min/max pairs over that span.
     */
    constructor(windowMs: number = SPARK_WINDOW_MS, private readonly buckets: number = SPARK_BUCKETS) {
        this.bucketMs = windowMs / buckets;
        this.held = new Float64Array(buckets).fill(-1);
        this.mins = new Float64Array(buckets);
        this.maxs = new Float64Array(buckets);
    }

    /** Forgets every sample. */
    clear(): void {
        this.held.fill(-1);
        this.newest = -1;
        this.latestAt = -Infinity;
        this.latest = null;
    }

    /**
     * Adds one batch of samples.
     *
     * Non-finite values (skipped samples) are ignored. Samples older than the window
     * are dropped; a batch that ends more than a window before the newest sample
     * means the device's clock stepped back, and starts the trace again.
     *
     * @param firstMs - Time of `values[0]`, ms.
     * @param intervalMs - Time between consecutive values, ms.
     * @param values - Raw values, in order.
     * @param convert - Applied to each finite value before it is kept (calibration).
     */
    add(firstMs: number, intervalMs: number, values: ArrayLike<number>, convert: (raw: number) => number = (v) => v): void {
        if (values.length === 0 || !Number.isFinite(firstMs) || !Number.isFinite(intervalMs)) return;
        const lastBucket = Math.floor((firstMs + (values.length - 1) * intervalMs) / this.bucketMs);
        if (lastBucket <= this.newest - this.buckets) this.clear();
        for (let i = 0; i < values.length; i++) {
            const raw = values[i];
            if (!Number.isFinite(raw)) continue;
            const value = convert(raw);
            if (!Number.isFinite(value)) continue;
            const at = firstMs + i * intervalMs;
            const bucket = Math.floor(at / this.bucketMs);
            if (bucket < 0 || bucket <= this.newest - this.buckets) continue;
            if (bucket > this.newest) this.newest = bucket;
            const slot = bucket % this.buckets;
            if (this.held[slot] !== bucket) {
                this.held[slot] = bucket;
                this.mins[slot] = value;
                this.maxs[slot] = value;
            } else {
                if (value < this.mins[slot]) this.mins[slot] = value;
                if (value > this.maxs[slot]) this.maxs[slot] = value;
            }
            if (at >= this.latestAt) {
                this.latestAt = at;
                this.latest = value;
            }
        }
    }

    /**
     * Returns the filled buckets of the window that ends at the newest sample.
     *
     * @returns Points by ascending `x`; the newest bucket is at `x = buckets − 1`.
     *   Buckets without a sample are left out.
     */
    points(): SparkPoint[] {
        const points: SparkPoint[] = [];
        const oldest = this.newest - this.buckets + 1;
        for (let bucket = Math.max(0, oldest); bucket <= this.newest; bucket++) {
            const slot = bucket % this.buckets;
            if (this.held[slot] === bucket) points.push({ x: bucket - oldest, min: this.mins[slot], max: this.maxs[slot] });
        }
        return points;
    }
}

/**
 * Draws sparkline points as an SVG path, scaled to fill a box.
 *
 * Each point becomes a vertical stroke from its minimum to its maximum, joined to the
 * next point; after missing buckets the line starts again. The lowest value of all
 * points sits `pad` above the bottom and the highest `pad` below the top; a flat trace
 * runs through the middle.
 *
 * @param points - From {@link SparkTrace.points}.
 * @param width - Box width, in path units.
 * @param height - Box height, in path units.
 * @param buckets - Columns across the width.
 * @param pad - Space kept free above and below, in path units.
 * @returns Path data (`d`), or `""` without points.
 */
export function sparkPath(
    points: SparkPoint[],
    width: number,
    height: number,
    buckets: number = SPARK_BUCKETS,
    pad: number = 1
): string {
    if (points.length === 0) return "";
    let lo = Infinity;
    let hi = -Infinity;
    for (const point of points) {
        if (point.min < lo) lo = point.min;
        if (point.max > hi) hi = point.max;
    }
    const y = (value: number) =>
        (hi === lo ? height / 2 : pad + ((hi - value) / (hi - lo)) * (height - 2 * pad)).toFixed(1);
    let d = "";
    let previous = -2;
    for (const point of points) {
        const x = (((point.x + 0.5) / buckets) * width).toFixed(1);
        d += `${point.x === previous + 1 ? "L" : "M"}${x} ${y(point.min)}`;
        if (point.max !== point.min) d += `L${x} ${y(point.max)}`;
        previous = point.x;
    }
    return d;
}

/**
 * Formats a latest value for a card: about four significant digits.
 *
 * @param value - Calibrated value, or `null` before the first sample.
 * @returns E.g. `1234`, `12.35`, `0.012`, `1.2e-5`; `–` for `null`.
 */
export function formatLatest(value: number | null): string {
    if (value === null || !Number.isFinite(value)) return "–";
    const size = Math.abs(value);
    if (size !== 0 && size < 0.001) return value.toExponential(1);
    return value.toFixed(size >= 1000 ? 0 : size >= 100 ? 1 : size >= 10 ? 2 : 3);
}

/** One sparkline row of a card. */
export interface SparkRow {
    /** Analog input number. */
    channel: number;
    /** Position in the enabled-channel list, which picks the colour (`--s<n>`). */
    index: number;
    /** Channel name; its input name (`AIN<n>`, `VW<n>`, `T<n>`) without one. */
    name: string;
    /** Unit of the calibrated values; `""` when unknown. */
    unit: string;
    /** Calibrated min/max points of the last few seconds. */
    points: SparkPoint[];
    /** Newest calibrated value, or `null` before the first sample. */
    latest: number | null;
}

/**
 * The subscriptions of one device card.
 *
 * With `sparklines` it subscribes to the first {@link SPARK_MAX_CHANNELS} enabled
 * channels and decodes every message into a {@link SparkTrace} per channel, with the
 * channel's calibration applied. Without, it subscribes to nothing until
 * {@link DeviceWatch.tick} probes the first enabled channel for one message at a time.
 * Either way {@link DeviceWatch.lastMessageAt} is when the newest message arrived.
 *
 * Sparklines of a device above 2000 Hz come from its view subjects
 * ({@link DeviceWatch.source}). A streamer older than the view stream publishes none:
 * the watch also takes one message from a live subject, and if live data has arrived
 * for 3 s without any view message (`ViewWatchdog`) it calls `onNoView`, once. The
 * owner then makes a new watch with `fullRate`, after planning the page's budget again
 * with the device at its full rate. Probes always use the live subject.
 *
 * The connection is the session's shared one and is never closed here.
 */
export class DeviceWatch {
    /** When watching started, ms. */
    readonly since: number;
    /** When the newest message arrived, ms; `null` for none yet. */
    lastMessageAt: number | null = null;
    private readonly parser = new FlatBufferParser();
    private readonly rowsInfo: { channel: number; index: number; name: string; unit: string; calibration: CalibrationSpec }[];
    private readonly traces = new Map<number, SparkTrace>();
    private readonly subscriptions: Subscription[] = [];
    /** The probe that has not received its message yet. */
    private probe: Subscription | null = null;
    private probedAt = -Infinity;
    private readonly probeSubject: string | null;
    private closed = false;
    /** Which subjects the sparklines come from. */
    readonly source: "view" | "live";
    /** Set while view subjects are subscribed and `onNoView` has not been called. */
    private watchdog: ViewWatchdog | null = null;
    private readonly onNoView?: () => void;
    private readonly name: string;

    /**
     * @param connection - Where to subscribe.
     * @param config - The device.
     * @param sparklines - `true` to receive and keep the channels' samples, `false`
     *   to probe only (see {@link planSparklines}).
     * @param now - Clock, ms. Default: `Date.now`.
     * @param options - `fullRate`: use the live subjects even above 2000 Hz, for a
     *   device known to have no view stream. `onNoView`: called once from
     *   {@link DeviceWatch.tick} when that turns out to be the case.
     */
    constructor(
        private readonly connection: Pick<NatsConnection, "subscribe">,
        config: LabJackConfig,
        readonly sparklines: boolean,
        private readonly now: () => number = Date.now,
        options: { fullRate?: boolean; onNoView?: () => void } = {}
    ) {
        this.since = now();
        this.name = config.labjack_name;
        this.onNoView = options.onNoView;
        const view = !options.fullRate && viewDecimation(config.sensor_settings.scan_rate_hz) > 1;
        this.source = view ? "view" : "live";
        const channels = channelsOf(config.sensor_settings);
        this.rowsInfo = (sparklines ? channels.slice(0, SPARK_MAX_CHANNELS) : []).map((row, index) => ({
            channel: row.channel,
            index,
            name: row.name ?? inputName(config.sensor_settings, row.channel),
            unit: row.unit ?? "",
            calibration: row.calibration
        }));
        this.probeSubject = !sparklines && channels.length > 0 ? liveLabJackChannelSubject(config, channels[0].channel) : null;
        for (const row of this.rowsInfo) {
            const trace = new SparkTrace();
            this.traces.set(row.channel, trace);
            const convert = (raw: number) => applyCalibration(row.calibration, raw);
            this.subscribe((view ? viewLabJackChannelSubject : liveLabJackChannelSubject)(config, row.channel), undefined, (payload) => {
                if (view) this.watchdog?.sawView();
                const scan = this.parser.parse(payload);
                if (!scan) return;
                trace.add(Number(scan.firstSampleUnixNs) / 1e6, Number(scan.sampleIntervalNs) / 1e6, scan.values, convert);
            });
        }
        if (view && this.rowsInfo.length > 0) {
            this.watchdog = new ViewWatchdog();
            this.subscribe(liveLabJackChannelSubject(config, this.rowsInfo[0].channel), 1, () => this.watchdog?.sawLive(this.now()));
        }
    }

    /** Subscribes and returns the subscription, or `null` (logged) if that throws. */
    private subscribe(subject: string, max: number | undefined, onPayload?: (payload: Uint8Array) => void): Subscription | null {
        try {
            const subscription = this.connection.subscribe(subject, {
                max,
                callback: (error, msg) => {
                    if (this.closed) return;
                    if (error) return console.error(`Live subscription on ${subject} failed:`, error);
                    this.lastMessageAt = this.now();
                    if (this.probe === subscription) this.probe = null;
                    onPayload?.(msg.data);
                }
            });
            this.subscriptions.push(subscription);
            return subscription;
        } catch (error) {
            console.error(`Could not subscribe to ${subject}:`, error);
            return null;
        }
    }

    /**
     * Starts the next probe when one is due: no probe is waiting for its message and
     * {@link PROBE_INTERVAL_MS} have passed since the last one started. Does nothing
     * for a watch with sparklines, except to report a missing view stream (see the
     * class). Call it on every refresh.
     */
    tick(): void {
        if (this.closed) return;
        if (this.watchdog?.expired(this.now())) {
            this.watchdog = null;
            console.warn(`No view stream from ${this.name}; its sparklines need the full-rate live subjects.`);
            this.onNoView?.();
        }
        if (!this.probeSubject || this.probe) return;
        const now = this.now();
        if (now - this.probedAt < PROBE_INTERVAL_MS) return;
        this.probedAt = now;
        this.subscriptions.length = 0;
        this.probe = this.subscribe(this.probeSubject, 1);
    }

    /** Returns the sparkline rows with their current points; empty without sparklines. */
    rows(): SparkRow[] {
        return this.rowsInfo.map(({ channel, index, name, unit }) => {
            const trace = this.traces.get(channel)!;
            return { channel, index, name, unit, points: trace.points(), latest: trace.latest };
        });
    }

    /** Unsubscribes everything. */
    close(): void {
        this.closed = true;
        this.probe = null;
        for (const subscription of this.subscriptions.splice(0)) {
            try {
                subscription.unsubscribe();
            } catch (error) {
                console.error("Error unsubscribing:", error);
            }
        }
    }
}
