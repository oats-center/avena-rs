/**
 * The live data of one LabJack on the plot page: one NATS subscription per plotted
 * channel, the queue of received messages, their decoding into each channel's buffer,
 * and the state of the connection they arrive on.
 *
 * Each message is a FlatBuffer `Scan`. Receiving only queues it; {@link LiveFeed.pump},
 * called by the page on every animation frame, decodes queued messages in arrival
 * order within a time budget, applies the channel's calibration, noise filters and,
 * for a geophone, response correction, appends to a rolling buffer sorted by sample time, runs the shared trigger logic
 * (`Scope`) and, at most about 30 times a second, copies the buffers or the capture
 * into the reactive state the plot draws.
 *
 * Above 2000 Hz the feed subscribes to the channels' view subjects, a decimated copy
 * (see `../view-stream.ts`), not the live ones. {@link LiveFeed.liveRateHz} is the
 * sample rate of what it receives and the one rate everything on the live path uses.
 *
 * @module
 */
import type { Msg, QueuedIterator, Status, Subscription } from '@nats-io/nats-core';
import { normalizeCalibration, type CalibrationSpec } from '../calibration';
import { FlatBufferParser } from '../flatbuffer-parser';
import { channelsOf, type LabJackConfig } from '../labjack-config';
import type { NatsService } from '../nats.svelte';
import { liveLabJackChannelSubject, viewLabJackChannelSubject } from '../subjects';
import { ViewWatchdog, viewDecimation, viewRateHz, type LiveSource, type LiveSourceReason } from '../view-stream';
import { WINDOW_PRESETS_SEC, defaultWindowSec, requiredBufferPoints, snapshotKeepMs, windowSupported } from './channel';
import { ChannelView } from './channel-view.svelte';
import { LagTracker, nextConnectionState, type LiveConnectionState } from './connection';
import { latestFinitePoint } from './render';
import { Scope } from './scope.svelte';
import { ScanMessageQueue, drainChannelQueue, snapshotNewest } from './stream';

/**
 * Messages taken from one channel's queue at a time. Channels take turns, so one
 * busy channel cannot starve the other.
 */
const DECODE_BATCH_MESSAGES = 50;
/**
 * Shortest time between two copies of the buffers into reactive state (and so
 * between redraws), in ms: about 30 redraws per second at most.
 */
const MIN_SNAPSHOT_INTERVAL_MS = 33;
/**
 * Points copied per ms of snapshot interval before the interval is stretched: a
 * long window at a high rate (30 s of six 10 kHz channels is over 2 million points)
 * is copied and redrawn less often, so the page stays responsive.
 */
const SNAPSHOT_POINTS_PER_MS = 20_000;
/**
 * Most undecoded messages held per channel between frames. Normally a frame finds at
 * most a few; this is reached only if decoding stalls for a long time (for example a
 * background tab whose timers the browser throttles). Then the oldest are dropped,
 * counted, and appear as a gap in the plot.
 */
const MAX_QUEUED_MESSAGES_PER_CHANNEL = 5000;
/**
 * Largest relative difference between the rate of a message and
 * {@link LiveFeed.liveRateHz} that is left alone: a device's actual rate is within a
 * fraction of a percent of the configured one.
 */
const RATE_TOLERANCE = 0.01;

/** Live subscriptions, decoding and connection state for one config. */
export class LiveFeed {
    /**
     * One state object per enabled channel: live buffer, the snapshot the plot draws
     * and display options (see `ChannelView`).
     */
    readonly views: Map<number, ChannelView>;
    /** Mode, time window, trigger and capture shared by all channels (see `Scope`). */
    readonly scope: Scope;
    #connection = $state<LiveConnectionState>('connecting');
    #lostReason = $state('');
    #lagMs = $state(0);
    #source = $state<LiveSource>('live');
    #sourceReason = $state<LiveSourceReason>('rate');
    #liveRateHz = $state(0);
    /** Decides when to give up on the view subjects; replaced when nothing is subscribed. */
    private watchdog = new ViewWatchdog();
    /** One-message subscription on a live subject while the view stream is unproven. */
    private sentinel: Subscription | null = null;
    private lag = new LagTracker();
    /** One subscription per selected channel. */
    private subscriptions = new Map<number, Subscription>();
    /** Every received, not yet decoded message per selected channel, in arrival order. */
    private queue = new ScanMessageQueue(MAX_QUEUED_MESSAGES_PER_CHANNEL);
    private parser = new FlatBufferParser();
    /** Calibration of every enabled channel. */
    private calibrations = new Map<number, CalibrationSpec>();
    /** Maximum points kept in each live buffer; follows the time window. */
    private maxPoints = 0;
    /** True when buffers changed since the last copy into the snapshots. */
    private dirty = false;
    /** `performance.now()` of the last copy into the snapshots. */
    private lastFlushAt = 0;
    private closed = false;
    /** Ends the status reader started by the constructor. */
    private stopWatching: () => void;

    /**
     * Starts following the connection's state. Nothing is subscribed until
     * {@link LiveFeed.select}.
     *
     * Every enabled channel gets a `ChannelView`: the one of `previous` when there is
     * one, else a new one with auto Y, the config's noise filters and, for a geophone,
     * its response correction. With `previous`
     * the feed also takes over its `Scope`, so a reconnect keeps the mode, time
     * window, trigger and display settings; otherwise the screen starts in free run
     * with the window from `defaultWindowSec`.
     *
     * @param service - Connection to subscribe on, normally the session's shared one.
     *   It is never closed here.
     * @param config - Config of the LabJack to plot.
     * @param previous - An earlier feed of the same config, whose settings to keep.
     */
    constructor(
        private readonly service: NatsService,
        readonly config: LabJackConfig,
        previous?: LiveFeed
    ) {
        const settings = config.sensor_settings;
        this.views = new Map();
        this.#source = viewDecimation(settings.scan_rate_hz) > 1 ? 'view' : 'live';
        this.#liveRateHz = viewRateHz(settings.scan_rate_hz);
        const rows = new Map(channelsOf(settings).map((row) => [row.channel, row]));
        for (const channel of settings.channels_enabled) {
            const calibration = normalizeCalibration(settings.calibrations?.[String(channel)]);
            this.calibrations.set(channel, calibration);
            let view = previous?.views.get(channel);
            if (!view) {
                view = new ChannelView(channel);
                view.configureFilter(settings.filters?.[String(channel)], calibration, this.#liveRateHz);
                const row = rows.get(channel);
                if (row) view.configureCorrection(row.format, row.calibration);
            }
            this.views.set(channel, view);
        }
        this.scope = previous?.scope ?? new Scope(this.views, defaultWindowSec(this.#liveRateHz));
        this.scope.attach(this.views);

        // Typed as a plain async iterable, but the client returns a queued iterator;
        // without `stop` the reader would stay registered on the shared connection.
        const statuses = service.connection.status();
        this.stopWatching = () => (statuses as Partial<QueuedIterator<Status>>).stop?.();
        (async () => {
            for await (const status of statuses) {
                if (this.closed) break;
                this.#connection = nextConnectionState(this.#connection, status.type);
            }
        })().catch((err) => console.error('NATS status stream ended with an error:', err));
        service.connection.closed().then((err) => {
            if (this.closed) return;
            this.#connection = 'disconnected';
            this.#lostReason = err instanceof Error ? err.message : 'The server closed the connection.';
        });
    }

    /**
     * State of the connection, from the client's status events and its `closed()`
     * promise: `connecting` until the first {@link LiveFeed.select}. A feed's own
     * {@link LiveFeed.close} is not reported as a lost connection.
     */
    get connection(): LiveConnectionState {
        return this.#connection;
    }

    /** Why the connection closed, for the banner; `""` unless it was lost. */
    get lostReason(): string {
        return this.#lostReason;
    }

    /**
     * Which stream the feed subscribes to: `view` when the configured scan rate is
     * above 2000 Hz, until {@link LiveFeed.sourceReason} says otherwise; else `live`.
     */
    get source(): LiveSource {
        return this.#source;
    }

    /**
     * Why: `rate`, or `no-view-data` after the feed went back to the live subjects
     * because the streamer published live data but no view data for 3 s (a streamer
     * without the view stream).
     */
    get sourceReason(): LiveSourceReason {
        return this.#sourceReason;
    }

    /**
     * Sample rate of the data the feed receives, Hz: the one rate of the live path
     * (buffer length, windows on offer, redraw pacing, whether filters run).
     *
     * It starts as the configured rate, or the view rate (`viewRateHz`) while
     * {@link LiveFeed.source} is `view`, and becomes the configured rate when the feed
     * falls back to the live subjects. Every decoded message is checked against it:
     * a message whose sample interval gives a rate more than 1 % away replaces it
     * (logged), so a streamer with another decimation cannot leave it wrong. The noise
     * filters, response correction, gap detection and deflection take the rate from
     * each message's own interval and times, never from here.
     */
    get liveRateHz(): number {
        return this.#liveRateHz;
    }

    /**
     * Makes the subscriptions match the channels to plot, so only those are received.
     *
     * A channel that is new in `channels` is subscribed on its live subject
     * (`liveLabJackChannelSubject`: `avenars.<site>.<box>.<source>.live.chNN`, or
     * `<root>.<asset>.data.chNN` for legacy configs) or, while {@link LiveFeed.source}
     * is `view`, on its view subject (`viewLabJackChannelSubject`, the same with
     * `view`); one no longer in it is unsubscribed. Either way its buffer, stream state, counters and queued messages
     * are dropped, so a channel selected again starts a fresh trace. The scope is told
     * the new selection (see `Scope.setShown`).
     *
     * @param channels - Channels to plot. Channels the config does not enable are ignored.
     * @throws If subscribing throws (for example on a closed connection).
     */
    select(channels: ReadonlySet<number>): void {
        for (const [channel, subscription] of Array.from(this.subscriptions)) {
            if (channels.has(channel)) continue;
            this.subscriptions.delete(channel);
            this.restart(channel);
            try {
                subscription.unsubscribe();
            } catch (err) {
                console.error('Error unsubscribing:', err);
            }
        }
        for (const channel of this.views.keys()) {
            if (!channels.has(channel) || this.subscriptions.has(channel)) continue;
            this.restart(channel);
            this.subscribe(channel);
        }
        this.scope.setShown(Array.from(this.views.keys()).filter((channel) => this.subscriptions.has(channel)));
        this.watchView();
        if (this.#connection === 'connecting') this.#connection = 'connected';
        this.dirty = true;
    }

    /** Empties a channel's trace and its queued messages. */
    private restart(channel: number): void {
        this.views.get(channel)?.resetStream();
        this.scope.restarted(channel);
        this.queue.clearChannel(channel);
    }

    /**
     * Subscribes to one channel and starts its reader loop, which queues every payload
     * in arrival order; decoding waits for {@link LiveFeed.pump}. The loop ends when
     * the subscription is unsubscribed, and drops what it still holds once it is no
     * longer the channel's current subscription (the channel was deselected and
     * selected again), so an old loop never feeds the channel's fresh stream.
     */
    private subscribe(channel: number): void {
        const view = this.#source === 'view';
        const subject = (view ? viewLabJackChannelSubject : liveLabJackChannelSubject)(this.config, channel);
        const subscription = this.service.connection.subscribe(subject);
        this.subscriptions.set(channel, subscription);
        (async () => {
            for await (const msg of subscription) {
                if (this.subscriptions.get(channel) !== subscription) break;
                if (view) this.watchdog.sawView();
                this.queue.push(channel, { payload: msg.data, receivedAt: Date.now() });
            }
        })().catch((err) => console.error(`Live subscription of channel ${channel} ended with an error:`, err));
    }

    /**
     * Keeps the check for a missing view stream going while view subjects are
     * subscribed and none has delivered yet: one message is taken from the live
     * subject of a plotted channel, as proof that the streamer publishes (see
     * `ViewWatchdog`). With nothing subscribed the check starts over.
     */
    private watchView(): void {
        const needed = this.#source === 'view' && !this.watchdog.viewSeen && this.subscriptions.size > 0;
        if (!needed) {
            this.stopSentinel();
            if (this.subscriptions.size === 0) this.watchdog = new ViewWatchdog();
            return;
        }
        if (this.sentinel) return;
        const [channel] = this.subscriptions.keys();
        const watchdog = this.watchdog;
        this.sentinel = this.service.connection.subscribe(liveLabJackChannelSubject(this.config, channel), {
            max: 1,
            callback: (err: Error | null, _msg: Msg) => {
                if (!err) watchdog.sawLive(Date.now());
            }
        });
    }

    private stopSentinel(): void {
        try {
            this.sentinel?.unsubscribe();
        } catch (err) {
            console.error('Error unsubscribing:', err);
        }
        this.sentinel = null;
    }

    /**
     * Goes back to the live subjects, once, when the streamer turns out to publish no
     * view stream: live data has arrived for 3 s of connected time and no view message
     * on any plotted channel. Every plotted channel starts a fresh trace at the full
     * rate.
     */
    private checkSource(): void {
        if (this.#source !== 'view') return;
        if (this.watchdog.viewSeen) return this.stopSentinel();
        if (!this.watchdog.expired(Date.now(), this.#connection === 'connected')) return;
        console.warn(
            `No view stream from ${this.config.labjack_name} at ${this.config.sensor_settings.scan_rate_hz} Hz; plotting the full-rate live subjects.`
        );
        this.stopSentinel();
        this.#source = 'live';
        this.#sourceReason = 'no-view-data';
        const channels = Array.from(this.subscriptions.keys());
        for (const subscription of this.subscriptions.values()) {
            try {
                subscription.unsubscribe();
            } catch (err) {
                console.error('Error unsubscribing:', err);
            }
        }
        this.subscriptions.clear();
        this.setLiveRate(this.config.sensor_settings.scan_rate_hz);
        for (const channel of channels) {
            this.restart(channel);
            this.subscribe(channel);
        }
        this.lag.reset();
    }

    /**
     * Makes `rateHz` the rate of the live path: whether each channel's filters run is
     * decided again, and a time window the buffer cannot hold at that rate is replaced
     * by the longest one it can.
     */
    private setLiveRate(rateHz: number): void {
        this.#liveRateHz = rateHz;
        const settings = this.config.sensor_settings;
        for (const [channel, view] of this.views) {
            view.configureFilter(settings.filters?.[String(channel)], this.calibrations.get(channel)!, rateHz);
        }
        if (!windowSupported(rateHz, this.scope.windowSec)) {
            const fitting = WINDOW_PRESETS_SEC.filter((seconds) => windowSupported(rateHz, seconds));
            this.scope.setWindow(fitting.length > 0 ? fitting[fitting.length - 1] : WINDOW_PRESETS_SEC[0]);
        }
        this.dirty = true;
    }

    /**
     * Decodes one payload and checks its sample rate (`1e9 / sampleIntervalNs`, the
     * rate the filters use) against {@link LiveFeed.liveRateHz}.
     */
    private decode(payload: ArrayBuffer | Uint8Array) {
        const scan = this.parser.parse(payload);
        if (scan && scan.sampleIntervalNs > 0n) {
            const rateHz = 1e9 / Number(scan.sampleIntervalNs);
            if (Math.abs(rateHz - this.#liveRateHz) > RATE_TOLERANCE * this.#liveRateHz) {
                console.warn(`Live data of ${this.config.labjack_name} is at ${rateHz} Hz, not the expected ${this.#liveRateHz} Hz.`);
                this.setLiveRate(rateHz);
            }
        }
        return scan;
    }

    /** Asks for new snapshots on the next {@link LiveFeed.pump}, after a setting that alters the plot changed. */
    invalidate(): void {
        this.dirty = true;
    }

    /** How far the slowest plotted channel is behind real time, in ms (see `LagTracker`). */
    get lagMs(): number {
        return this.#lagMs;
    }

    /**
     * Updates {@link lagMs} from the newest sample of the slowest plotted channel. It
     * keeps growing while nothing arrives. Rounded to 0.1 s so the header is not
     * redrawn every frame.
     */
    private measureLag(): void {
        let oldest = Infinity;
        for (const channel of this.subscriptions.keys()) {
            const newest = latestFinitePoint(this.views.get(channel)!.live.buffer);
            if (newest) oldest = Math.min(oldest, newest.timestamp);
        }
        const lagMs = Number.isFinite(oldest) ? Math.round(this.lag.update(Date.now() - oldest) / 100) * 100 : 0;
        if (lagMs !== this.#lagMs) this.#lagMs = lagMs;
    }

    /**
     * One pass of the decode and redraw loop.
     *
     * First, a feed on view subjects whose streamer publishes no view stream goes back
     * to the live subjects (see {@link LiveFeed.sourceReason}).
     *
     * Channels take turns decoding {@link DECODE_BATCH_MESSAGES} queued messages each,
     * in arrival order, until the queues are empty or `budgetMs` has passed (at least
     * one turn always runs). Messages not decoded stay queued, in order, for the next
     * call; none are dropped or reordered. Each sample gets the time
     * `firstSampleUnixNs + i * sampleIntervalNs` from its `Scan` and the channel's
     * calibration; missing time becomes a gap marker, repeated or late messages are
     * skipped, and a timeline that jumps backward starts a new buffer (see
     * `drainChannelQueue`). After each message the scope's trigger logic runs on the
     * new points.
     *
     * Then, once the snapshot interval has passed ({@link MIN_SNAPSHOT_INTERVAL_MS},
     * longer for very large windows), the scope publishes its capture and, if data
     * arrived, every plotted channel gets its latest value and stream counters and,
     * while no capture is on screen, a copy of the newest part of its buffer (see
     * `snapshotKeepMs`).
     *
     * @param budgetMs - Decoding time allowed, in ms.
     */
    pump(budgetMs: number): void {
        this.checkSource();
        this.resizeBuffers();
        const deadline = performance.now() + budgetMs;
        while (this.decodeTurn() && performance.now() < deadline);
        const now = performance.now();
        this.scope.settle(now);
        const points = this.#liveRateHz * this.scope.windowSec * this.subscriptions.size;
        if (now - this.lastFlushAt < Math.max(MIN_SNAPSHOT_INTERVAL_MS, points / SNAPSHOT_POINTS_PER_MS)) return;
        this.measureLag();
        const published = this.scope.publish();
        if (!this.dirty && !published) return;
        if (this.dirty) {
            const keepMs = snapshotKeepMs(this.scope.windowSec);
            for (const channel of this.subscriptions.keys()) {
                const view = this.views.get(channel)!;
                if (!this.scope.frame) view.liveData = snapshotNewest(view.live.buffer, keepMs);
                view.latest = latestFinitePoint(view.live.buffer)?.value ?? null;
                const stats = view.live.stats;
                view.streamStatus = {
                    dropped: this.queue.droppedMessages.get(channel) ?? 0,
                    gaps: stats.gaps,
                    resets: stats.resets,
                    skipped: stats.skippedSamples,
                    decodeErrors: stats.decodeErrors
                };
            }
            this.dirty = false;
        }
        this.lastFlushAt = now;
    }

    /**
     * Sets the buffer length to what the time window needs (see
     * `requiredBufferPoints`, at {@link LiveFeed.liveRateHz}; the configured scans per
     * read, an upper bound for a view message, is the headroom) and, when it changed, drops the oldest points beyond it.
     */
    private resizeBuffers(): void {
        const settings = this.config.sensor_settings;
        const maxPoints = requiredBufferPoints(this.#liveRateHz, settings.scans_per_read, this.scope.windowSec);
        if (maxPoints === this.maxPoints) return;
        this.maxPoints = maxPoints;
        for (const view of this.views.values()) {
            const excess = view.live.buffer.length - maxPoints;
            if (excess > 0) view.live.buffer.splice(0, excess);
        }
        this.dirty = true;
    }

    /**
     * Decodes up to {@link DECODE_BATCH_MESSAGES} queued messages of each plotted channel.
     *
     * @returns `true` if some channel still has queued messages.
     */
    private decodeTurn(): boolean {
        let backlog = false;
        for (const channel of this.subscriptions.keys()) {
            if (this.queue.size(channel) === 0) continue;
            const view = this.views.get(channel)!;
            drainChannelQueue(
                this.queue,
                channel,
                view.live,
                (payload) => this.decode(payload),
                this.calibrations.get(channel)!,
                this.maxPoints,
                (chunkStartIndex, reset, chunk) => this.scope.onChunk(channel, chunkStartIndex, reset, chunk),
                DECODE_BATCH_MESSAGES,
                view.filter,
                view.correction
            );
            this.dirty = true;
            if (this.queue.size(channel) > 0) backlog = true;
        }
        return backlog;
    }

    /**
     * Unsubscribes every channel, drops the queued messages and stops following the
     * connection, which stays open. The views keep their settings and last snapshots.
     */
    close(): void {
        this.closed = true;
        this.stopWatching();
        this.stopSentinel();
        for (const subscription of this.subscriptions.values()) {
            try {
                subscription.unsubscribe();
            } catch (err) {
                console.error('Error unsubscribing:', err);
            }
        }
        this.subscriptions.clear();
        this.queue.clear();
    }
}
