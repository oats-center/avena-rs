import { describe, expect, it } from 'vitest';
import { ChannelView } from './channel-view.svelte';
import { LATE_CHANNEL_TIMEOUT_MS, Scope, scopeStatusText } from './scope.svelte';
import { formatClock } from './render';

type Mode = 'trigger_normal' | 'trigger_single';

/**
 * A scope over `channels` with a 100 ms window (40 ms before the trigger, 60 ms
 * after), all shown, the first one the source.
 */
function rig(mode?: Mode, channels: number[] = [0, 1]) {
    const views = new Map(channels.map((channel) => [channel, new ChannelView(channel)]));
    const scope = new Scope(views, 0.1);
    scope.setShown(channels);
    if (mode) scope.setMode(mode);
    /**
     * Appends samples 1 ms apart to a channel's live buffer and tells the scope, as the
     * feed does for each decoded message. Returns the time of the batch's first sample.
     */
    const feed = (channel: number, values: number[]): number => {
        const buffer = views.get(channel)!.live.buffer;
        const first = buffer.length > 0 ? buffer[buffer.length - 1].timestamp + 1 : 1000;
        const chunk = values.map((value, i) => ({ timestamp: first + i, value }));
        buffer.push(...chunk);
        scope.onChunk(channel, buffer.length - chunk.length, false, chunk);
        return first;
    };
    /** Feeds the same batch to every channel, the source first. */
    const feedAll = (values: number[]): number => channels.map((channel) => feed(channel, values))[0];
    /** Settles and publishes at `now`, as one frame of the feed does. */
    const frameAt = (now = 0) => {
        scope.settle(now);
        scope.publish();
        return scope.frame;
    };
    const times = (channel: number) => scope.frame?.data.get(channel)?.map((point) => point.timestamp);
    return { scope, views, feed, feedAll, frameAt, times };
}

const low = (n: number) => new Array<number>(n).fill(-1);
const high = (n: number) => new Array<number>(n).fill(1);

describe('Scope', () => {
    it('starts in free run and stays there whatever the signal does', () => {
        const { scope, feedAll, frameAt } = rig();
        expect(scope.mode).toBe('free_run');
        expect(scope.trigger).toEqual({ type: 'rising', level: 0, preTriggerPercent: 40, hysteresis: null });
        expect(scope.source).toBe(0);
        feedAll([...low(60), ...high(80)]);
        expect(scope.status).toBe('running');
        expect(frameAt()).toBeNull();
    });

    it('fires on the source channel only', () => {
        const { scope, feed } = rig('trigger_single');
        feed(0, low(140));
        feed(1, [...low(60), ...high(80)]);
        expect(scope.status).toBe('waiting');
        const t = feed(0, high(10));
        expect(scope.status).toBe('collecting');
        expect(scope.acquisition).toMatchObject({ kind: 'collecting', capture: { triggerTime: t } });
    });

    it('cuts every shown channel on the capture window, with one status for each step', () => {
        const { scope, feedAll, frameAt, times } = rig('trigger_single');
        expect(scope.status).toBe('waiting');
        feedAll(low(60));
        expect(scope.status).toBe('waiting');
        const t = feedAll(high(10));
        expect(scope.status).toBe('collecting');
        feedAll(high(70));
        const frame = frameAt()!;
        expect(scope.status).toBe('held');
        expect(frame).toMatchObject({ triggerTime: t, startTime: t - 40, endTime: t + 60, preWindowSec: expect.closeTo(0.04, 9), postWindowSec: expect.closeTo(0.06, 9) });
        expect(times(0)).toHaveLength(40 + 1 + 60);
        expect(times(1)).toEqual(times(0));
        expect(times(0)![40]).toBe(t);
        expect(scope.lastCapture).toEqual({ startTime: t - 40, endTime: t + 60 });
        expect(scopeStatusText(scope.status, frame.triggerTime)).toBe(`Held ${formatClock(t)}`);
    });

    it('keeps collecting until a channel that arrives later has reached the window end', () => {
        const { scope, feed, frameAt, times } = rig('trigger_single');
        feed(1, low(60));
        const t = feed(0, [...low(60), ...high(80)]) + 60;
        // The source is done; channel 1 has nothing after the trigger yet.
        expect(scope.acquisition.kind).toBe('holding');
        frameAt(0);
        expect(scope.status).toBe('collecting');
        expect(times(0)).toHaveLength(101);
        expect(times(1)).toHaveLength(40);
        feed(1, high(30));
        frameAt(10);
        expect(scope.status).toBe('collecting');
        expect(times(1)).toHaveLength(70);
        feed(1, high(50));
        frameAt(20);
        expect(scope.status).toBe('held');
        expect(times(1)).toEqual(times(0));
        expect(scope.frame!.triggerTime).toBe(t);
        // The buffer rolls on; the capture does not.
        feed(1, low(500));
        frameAt(30);
        expect(times(1)).toEqual(times(0));
    });

    it('fixes a channel that was ahead of the source when the trigger fires', () => {
        const { scope, feed, frameAt, times } = rig('trigger_single');
        feed(1, high(200));
        feed(0, [...low(60), ...high(80)]);
        frameAt(0);
        expect(scope.status).toBe('held');
        expect(times(1)).toEqual(times(0));
    });

    it('settles with what a silent channel has once the timeout has passed', () => {
        const { scope, feed, frameAt, times } = rig('trigger_single');
        feed(1, low(70));
        feed(0, [...low(60), ...high(80)]);
        frameAt(5000);
        frameAt(5000 + LATE_CHANNEL_TIMEOUT_MS - 1);
        expect(scope.status).toBe('collecting');
        frameAt(5000 + LATE_CHANNEL_TIMEOUT_MS);
        expect(scope.status).toBe('held');
        expect(times(0)).toHaveLength(101);
        expect(times(1)).toHaveLength(50);
    });

    it('normal mode shows each capture as Triggered and replaces it on the next crossing', () => {
        const { scope, feedAll, frameAt, times } = rig('trigger_normal');
        const first = feedAll([...low(60), ...high(80)]) + 60;
        expect(frameAt()!.triggerTime).toBe(first);
        expect(scope.status).toBe('triggered');
        expect(scopeStatusText(scope.status, first)).toBe(`Triggered ${formatClock(first)}`);
        const second = feedAll([...low(60), ...high(80)]) + 60;
        expect(frameAt()!.triggerTime).toBe(second);
        expect(times(1)).toEqual(times(0));
        expect(times(1)![0]).toBe(second - 40);
    });

    it('single mode keeps the first capture until armed, then needs a new crossing', () => {
        const { scope, feedAll, frameAt } = rig('trigger_single');
        const t = feedAll([...low(60), ...high(80)]) + 60;
        feedAll([...low(60), ...high(80)]);
        expect(frameAt()!.triggerTime).toBe(t);
        scope.arm();
        expect(scope.status).toBe('waiting');
        expect(scope.frame).toBeNull();
        // The signal is still above the level: that is not a crossing.
        feedAll(high(80));
        expect(scope.status).toBe('waiting');
        const next = feedAll([...low(5), ...high(80)]) + 5;
        expect(frameAt()!.triggerTime).toBe(next);
        expect(scope.status).toBe('held');
    });

    it('discards a capture cut short by a timeline reset of the source and arms again', () => {
        const { scope, views, feed, feedAll, frameAt, times } = rig('trigger_single');
        feedAll([...low(60), ...high(10)]);
        expect(frameAt()).not.toBeNull();
        expect(scope.status).toBe('collecting');
        // What `drainChannelQueue` does on a backward jump: empty the buffer, then append.
        for (const channel of [0, 1]) {
            const buffer = views.get(channel)!.live.buffer;
            const chunk = low(10).map((value, i) => ({ timestamp: 10 + i, value }));
            buffer.length = 0;
            buffer.push(...chunk);
            scope.onChunk(channel, 0, true, chunk);
        }
        expect(scope.status).toBe('waiting');
        expect(frameAt()).toBeNull();
        feed(1, [...low(50), ...high(80)]);
        feed(0, [...low(50), ...high(80)]);
        expect(frameAt()!.triggerTime).toBe(70);
        expect(scope.status).toBe('held');
        expect(times(1)).toEqual(times(0));
    });

    it('entering single from normal arms fresh; single to normal keeps the capture and carries on', () => {
        const { scope, feedAll, frameAt } = rig('trigger_normal');
        feedAll([...low(60), ...high(80)]);
        expect(scope.acquisition.kind).toBe('holding');
        scope.setMode('trigger_single');
        expect(scope.status).toBe('waiting');
        const t = feedAll([...low(5), ...high(80)]) + 5;
        expect(frameAt()!.triggerTime).toBe(t);
        const held = scope.acquisition;
        scope.setMode('trigger_normal');
        expect(scope.acquisition).toBe(held);
        expect(scope.status).toBe('triggered');
        const next = feedAll([...low(60), ...high(80)]) + 60;
        expect(frameAt()!.triggerTime).toBe(next);
        scope.setMode('free_run');
        expect(scope.status).toBe('running');
        expect(scope.frame).toBeNull();
        expect(scope.lastCapture).toEqual({ startTime: next - 40, endTime: next + 60 });
    });

    it.each(['collecting', 'holding'])('changing settings while %s leaves the capture as it is', (kind) => {
        const { scope, feedAll, frameAt, times } = rig('trigger_single');
        feedAll([...low(60), ...high(kind === 'collecting' ? 10 : 80)]);
        expect(scope.acquisition.kind).toBe(kind);
        const before = scope.acquisition;
        scope.commitLevel('0.5');
        scope.setEdge('falling');
        scope.setPosition(10);
        scope.setWindow(5);
        expect(scope.acquisition).toBe(before);
        // A capture that is still filling keeps the window it started with.
        feedAll(high(80));
        expect(frameAt()).toMatchObject({ preWindowSec: expect.closeTo(0.04, 9), postWindowSec: expect.closeTo(0.06, 9) });
        expect(scope.status).toBe('held');
        expect(times(0)).toHaveLength(101);
        expect(times(1)).toHaveLength(101);
    });

    it('a new level does not fire on a signal that never crossed it', () => {
        const { scope, feedAll } = rig('trigger_normal');
        feedAll(low(60)); // primed below 0
        scope.commitLevel('-5');
        feedAll(low(60));
        expect(scope.status).toBe('waiting');
    });

    it('ignores noise smaller than 1 % of the source channel\'s manual Y range', () => {
        const { scope, views, feed } = rig('trigger_normal');
        views.get(0)!.yRange = { min: -5, max: 5 }; // band of 0.1
        feed(0, new Array(60).fill(-0.05));
        feed(0, Array.from({ length: 80 }, (_, i) => (i % 2 ? 0.05 : -0.05)));
        expect(scope.status).toBe('waiting');
        feed(0, [-0.2, ...new Array(80).fill(0.05)]);
        expect(scope.acquisition.kind).toBe('holding');
    });

    it('triggers on a falling edge at the chosen position', () => {
        const { scope, feedAll, frameAt } = rig('trigger_single');
        scope.setEdge('falling');
        scope.setPosition(10);
        feedAll([...low(60), ...high(60)]);
        expect(scope.status).toBe('waiting');
        const t = feedAll(low(100));
        expect(frameAt()).toMatchObject({ triggerTime: t, startTime: t - 10, endTime: t + 90 });
    });

    it('checks trigger inputs', () => {
        const { scope } = rig();
        expect(scope.commitLevel('0')).toBeNull();
        expect(scope.commitLevel('-2.5')).toBeNull();
        expect(scope.trigger.level).toBe(-2.5);
        expect(scope.commitLevel('x')).toBe('-2.5');
        scope.setLevel(Number.NaN);
        expect(scope.trigger.level).toBe(-2.5);
        scope.setPosition(120);
        expect(scope.trigger.preTriggerPercent).toBe(95);
        scope.setPosition(Number.NaN);
        expect(scope.trigger.preTriggerPercent).toBe(0);
        scope.setWindow(0);
        expect(scope.windowSec).toBe(0.1);
    });

    it('uses the first shown channel as source while the chosen one is unticked', () => {
        const { scope, feed, frameAt, times } = rig('trigger_single', [0, 1, 2]);
        scope.setSource(1);
        expect(scope.source).toBe(1);
        feed(1, [...low(60), ...high(10)]);
        expect(scope.status).toBe('collecting');
        // Unticking the source drops the capture it could no longer finish.
        scope.setShown([0, 2]);
        expect(scope.source).toBe(0);
        expect(scope.status).toBe('waiting');
        feed(2, low(60));
        const t = feed(0, [...low(60), ...high(80)]) + 60;
        feed(2, high(80));
        expect(frameAt()!.triggerTime).toBe(t);
        expect(times(2)).toEqual(times(0));
        // The chosen source takes over again when it is ticked.
        scope.setShown([0, 1, 2]);
        expect(scope.source).toBe(1);
    });

    it('keeps a finished capture when its source is unticked, and gives it back when ticked again', () => {
        const { scope, feedAll, frameAt, times } = rig('trigger_single');
        feedAll([...low(60), ...high(80)]);
        frameAt();
        const source = times(0);
        scope.setShown([1]);
        frameAt();
        expect(scope.status).toBe('held');
        expect(Array.from(scope.frame!.data.keys())).toEqual([1]);
        scope.setShown([0, 1]);
        frameAt();
        expect(times(0)).toEqual(source);
    });

    it('a channel ticked after a capture shows what its buffer holds for that window', () => {
        const { scope, views, feed, frameAt, times } = rig('trigger_single', [0, 1]);
        scope.setShown([0]);
        const t = feed(0, [...low(60), ...high(80)]) + 60;
        frameAt();
        expect(scope.status).toBe('held');
        // Ticked: the feed starts its trace afresh, so it has nothing for the window.
        views.get(1)!.resetStream();
        scope.setShown([0, 1]);
        frameAt();
        expect(scope.status).toBe('held');
        expect(times(1)).toEqual([]);
        expect(scope.frame!.triggerTime).toBe(t);
    });

    it('a restart of the source stream keeps a held capture and drops one still collecting', () => {
        const { scope, views, feedAll } = rig('trigger_single');
        feedAll([...low(60), ...high(10)]);
        views.get(0)!.resetStream();
        scope.restarted(0);
        expect(scope.status).toBe('waiting');
        feedAll([...low(60), ...high(80)]);
        const held = scope.acquisition;
        expect(held.kind).toBe('holding');
        views.get(0)!.resetStream();
        scope.restarted(0);
        expect(scope.acquisition).toBe(held);
    });

    it('switching between filtered and raw keeps the settings and waits for a new trigger', () => {
        const { scope, feedAll } = rig('trigger_single');
        scope.commitLevel('0.25');
        feedAll([...low(60), ...high(80)]);
        scope.setShowFiltered(false);
        expect(scope.mode).toBe('trigger_single');
        expect(scope.trigger.level).toBe(0.25);
        expect(scope.status).toBe('waiting');
        feedAll(high(80));
        expect(scope.status).toBe('waiting');
    });

    it('names each status once', () => {
        expect(scopeStatusText('running', undefined)).toBe('');
        expect(scopeStatusText('waiting', undefined)).toBe('Waiting');
        expect(scopeStatusText('collecting', 5)).toBe('Collecting');
    });
});
