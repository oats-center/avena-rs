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
 * @module
 */
import type { QueuedIterator, Status, Subscription } from '@nats-io/nats-core';
import { normalizeCalibration, type CalibrationSpec } from '../calibration';
import { FlatBufferParser } from '../flatbuffer-parser';
import { channelsOf, type LabJackConfig } from '../labjack-config';
import type { NatsService } from '../nats.svelte';
import { liveLabJackChannelSubject } from '../subjects';
import { defaultWindowSec, requiredBufferPoints, snapshotKeepMs } from './channel';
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
        const rows = new Map(channelsOf(settings).map((row) => [row.channel, row]));
        for (const channel of settings.channels_enabled) {
            const calibration = normalizeCalibration(settings.calibrations?.[String(channel)]);
            this.calibrations.set(channel, calibration);
            let view = previous?.views.get(channel);
            if (!view) {
                view = new ChannelView(channel);
                view.configureFilter(settings.filters?.[String(channel)], calibration, settings.scan_rate_hz);
                const row = rows.get(channel);
                if (row) view.configureCorrection(row.format, row.calibration);
            }
            this.views.set(channel, view);
        }
        this.scope = previous?.scope ?? new Scope(this.views, defaultWindowSec(settings.scan_rate_hz));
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
     * Makes the subscriptions match the channels to plot, so only those are received.
     *
     * A channel that is new in `channels` is subscribed on its live subject
     * (`liveLabJackChannelSubject`: `avenars.<site>.<box>.<source>.live.chNN`, or
     * `<root>.<asset>.data.chNN` for legacy configs); one no longer in it is
     * unsubscribed. Either way its buffer, stream state, counters and queued messages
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
        const subscription = this.service.connection.subscribe(liveLabJackChannelSubject(this.config, channel));
        this.subscriptions.set(channel, subscription);
        (async () => {
            for await (const msg of subscription) {
                if (this.subscriptions.get(channel) !== subscription) break;
                this.queue.push(channel, { payload: msg.data, receivedAt: Date.now() });
            }
        })().catch((err) => console.error(`Live subscription of channel ${channel} ended with an error:`, err));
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
        this.resizeBuffers();
        const deadline = performance.now() + budgetMs;
        while (this.decodeTurn() && performance.now() < deadline);
        const now = performance.now();
        this.scope.settle(now);
        const settings = this.config.sensor_settings;
        const points = settings.scan_rate_hz * this.scope.windowSec * this.subscriptions.size;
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
     * `requiredBufferPoints`) and, when it changed, drops the oldest points beyond it.
     */
    private resizeBuffers(): void {
        const settings = this.config.sensor_settings;
        const maxPoints = requiredBufferPoints(settings.scan_rate_hz, settings.scans_per_read, this.scope.windowSec);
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
                (payload) => this.parser.parse(payload),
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
