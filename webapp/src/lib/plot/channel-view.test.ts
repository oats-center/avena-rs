import { describe, expect, it } from 'vitest';
import { channelStatusLabel } from './channel';
import { ChannelView } from './channel-view.svelte';

/** The view's capture, or `null`. */
const captureOf = (view: ChannelView) => ('capture' in view.acquisition ? view.acquisition.capture : null);

/**
 * Appends samples 1 ms apart to a view's live buffer and runs its trigger, as the page
 * does for each decoded message. Returns the time of the batch's first sample.
 */
function feed(view: ChannelView, values: number[]): number {
    const buffer = view.live.buffer;
    const first = buffer.length > 0 ? buffer[buffer.length - 1].timestamp + 1 : 1000;
    const chunk = values.map((value, i) => ({ timestamp: first + i, value }));
    buffer.push(...chunk);
    view.onChunk(buffer.length - chunk.length, false, chunk);
    return first;
}

const low = (n: number) => new Array<number>(n).fill(-1);
const high = (n: number) => new Array<number>(n).fill(1);

/** A view with a 100 ms window (40 ms before the trigger, 60 ms after) in `mode`. */
function viewIn(mode: 'trigger_normal' | 'trigger_single'): ChannelView {
    const view = new ChannelView(0, 0.1);
    view.setMode(mode);
    return view;
}

describe('ChannelView', () => {
    it('starts in free run with the default settings', () => {
        const view = new ChannelView(3, 0.5);
        expect(view.channel).toBe(3);
        expect(view.mode).toBe('free_run');
        expect(view.axis).toEqual({ autoY: true, yMin: -1, yMax: 1, xWindowSec: 0.5, invertX: false, invertY: false });
        expect(view.trigger).toEqual({ type: 'rising', level: 0, preTriggerPercent: 40, hysteresis: null });
        expect(view.acquisition).toEqual({ kind: 'running' });
        expect(view.liveData).toEqual([]);
        expect(view.live.buffer).toEqual([]);
    });

    it('stays running in free run whatever the signal does', () => {
        const view = new ChannelView(0, 0.1);
        feed(view, [...low(60), ...high(80)]);
        expect(view.acquisition.kind).toBe('running');
    });

    it('waits, collects and holds in single-shot, with one status label for each', () => {
        const view = viewIn('trigger_single');
        const label = () => channelStatusLabel(view.mode, view.acquisition);
        expect(label()).toBe('Pre-buffering');
        feed(view, low(60));
        expect(label()).toBe('Waiting');
        const t = feed(view, high(10));
        expect(label()).toBe('Collecting');
        feed(view, high(60));
        expect(label()).toBe('Holding');
        expect(captureOf(view)).toMatchObject({ triggerTime: t, complete: true });
        expect(captureOf(view)!.data.length).toBe(40 + 1 + 60);
        // Later crossings do not replace it.
        feed(view, [...low(60), ...high(80)]);
        expect(captureOf(view)!.triggerTime).toBe(t);
    });

    it('normal mode shows the last capture as Triggered and keeps triggering', () => {
        const view = viewIn('trigger_normal');
        feed(view, low(60));
        expect(channelStatusLabel(view.mode, view.acquisition)).toBe('Waiting');
        feed(view, high(80));
        expect(channelStatusLabel(view.mode, view.acquisition)).toBe('Triggered');
        feed(view, low(60));
        const t = feed(view, high(80));
        expect(captureOf(view)!.triggerTime).toBe(t);
    });

    it('arms from the current buffer when entering a trigger mode', () => {
        const view = new ChannelView(0, 0.1);
        feed(view, low(60));
        expect(view.setMode('trigger_normal')).toBe(true);
        expect(view.acquisition.kind).toBe('armed');
        expect(view.setMode('trigger_normal')).toBe(false);
        view.setMode('free_run');
        expect(view.acquisition.kind).toBe('running');
    });

    it('entering single-shot from normal arms fresh instead of holding the old capture', () => {
        const view = viewIn('trigger_normal');
        feed(view, [...low(60), ...high(80)]);
        expect(view.acquisition.kind).toBe('holding');
        view.setMode('trigger_single');
        expect(view.acquisition.kind).toBe('armed');
        // The signal is still above the level: that is not a crossing.
        feed(view, high(80));
        expect(view.acquisition.kind).toBe('armed');
        const t = feed(view, [...low(5), ...high(80)]) + 5;
        expect(view.acquisition.kind).toBe('holding');
        expect(captureOf(view)!.triggerTime).toBe(t);
    });

    it('going from single-shot to normal keeps the capture and triggers again', () => {
        const view = viewIn('trigger_single');
        feed(view, [...low(60), ...high(80)]);
        const held = view.acquisition;
        view.setMode('trigger_normal');
        expect(view.acquisition).toBe(held);
        expect(channelStatusLabel(view.mode, view.acquisition)).toBe('Triggered');
        const t = feed(view, [...low(60), ...high(80)]) + 60;
        expect(captureOf(view)!.triggerTime).toBe(t);
        view.setMode('free_run');
        expect(captureOf(view)).toBeNull();
    });

    it('Arm drops the capture and needs a new crossing', () => {
        const view = viewIn('trigger_single');
        feed(view, [...low(60), ...high(80)]);
        view.arm();
        expect(view.acquisition.kind).toBe('armed');
        feed(view, high(80));
        expect(view.acquisition.kind).toBe('armed');
        feed(view, [...low(5), ...high(80)]);
        expect(view.acquisition.kind).toBe('holding');
    });

    it.each(['collecting', 'holding'])('changing settings while %s leaves the capture as it is', (kind) => {
        const view = viewIn('trigger_single');
        feed(view, [...low(60), ...high(kind === 'collecting' ? 10 : 80)]);
        expect(view.acquisition.kind).toBe(kind);
        const before = view.acquisition;
        const windows = { pre: captureOf(view)!.preWindowSec, post: captureOf(view)!.postWindowSec };
        view.commitTriggerLevel('0.5');
        view.setTriggerEdge('falling');
        view.setPreTriggerPercent('10');
        view.commitAxisLimit('xWindowSec', '0.5');
        view.updateAxis({ autoY: false, invertX: true });
        expect(view.acquisition).toBe(before);
        // A capture that is still filling keeps the window it started with.
        feed(view, high(80));
        expect(view.acquisition.kind).toBe('holding');
        expect(captureOf(view)).toMatchObject({ preWindowSec: windows.pre, postWindowSec: windows.post });
        expect(captureOf(view)!.data.length).toBe(40 + 1 + 60);
    });

    it('a new level does not fire on a signal that never crossed it', () => {
        const view = viewIn('trigger_normal');
        feed(view, low(60)); // primed below 0
        view.commitTriggerLevel('-5');
        feed(view, low(60));
        expect(view.acquisition.kind).toBe('armed');
    });

    it('ignores noise smaller than 1 % of a fixed Y range', () => {
        const view = viewIn('trigger_normal');
        view.updateAxis({ autoY: false, yMin: -5, yMax: 5 }); // band of 0.1
        feed(view, new Array(60).fill(-0.05));
        feed(view, Array.from({ length: 80 }, (_, i) => (i % 2 ? 0.05 : -0.05)));
        expect(view.acquisition.kind).toBe('armed');
        feed(view, [-0.2, ...new Array(80).fill(0.05)]);
        expect(view.acquisition.kind).toBe('holding');
    });

    it('triggers on a falling edge', () => {
        const view = viewIn('trigger_single');
        view.setTriggerEdge('falling');
        feed(view, [...low(60), ...high(60)]);
        expect(view.acquisition.kind).toBe('armed');
        const t = feed(view, low(80));
        expect(captureOf(view)!.triggerTime).toBe(t);
    });

    it('discards a capture cut short by a timeline reset and arms again', () => {
        const view = viewIn('trigger_single');
        feed(view, [...low(60), ...high(10)]);
        expect(view.acquisition.kind).toBe('collecting');
        // What `drainChannelQueue` does on a backward jump: empty the buffer, then append.
        const chunk = low(10).map((value, i) => ({ timestamp: 10 + i, value }));
        view.live.buffer.length = 0;
        view.live.buffer.push(...chunk);
        view.onChunk(0, true, chunk);
        expect(view.acquisition.kind).toBe('prebuffering');
        feed(view, [...low(50), ...high(80)]);
        expect(view.acquisition.kind).toBe('holding');
        expect(captureOf(view)!.triggerTime).toBe(70);
    });

    it('rejects bad axis limits with a message and keeps the old value', () => {
        const view = new ChannelView(0, 1);
        expect(view.commitAxisLimit('yMin', '5')).toBe('-1');
        expect(view.axisError).toBe('Y Min must be less than Y Max.');
        expect(view.axis.yMin).toBe(-1);
        expect(view.commitAxisLimit('yMin', '0')).toBeNull();
        expect(view.axisError).toBe('');
        expect(view.axis.yMin).toBe(0);
        expect(view.commitAxisLimit('xWindowSec', '0')).toBe('1');
        view.updateAxis({ invertX: true });
        expect(view.axisError).toBe('');
        expect(view.axis.invertX).toBe(true);
    });

    it('checks trigger inputs', () => {
        const view = new ChannelView(0, 1);
        expect(view.commitTriggerLevel('0')).toBeNull();
        expect(view.commitTriggerLevel('-2.5')).toBeNull();
        expect(view.trigger.level).toBe(-2.5);
        expect(view.commitTriggerLevel('x')).toBe('-2.5');
        view.setPreTriggerPercent('120');
        expect(view.trigger.preTriggerPercent).toBe(95);
        view.setPreTriggerPercent('abc');
        expect(view.trigger.preTriggerPercent).toBe(0);
        view.setTriggerEdge('falling');
        expect(view.trigger.type).toBe('falling');
    });

    it('a stream reset (channel unticked and ticked) keeps the mode, the settings and a held capture', () => {
        const view = viewIn('trigger_single');
        view.commitTriggerLevel('0.25');
        feed(view, [...low(60), ...high(80)]);
        const held = view.acquisition;
        const old = view.live;
        view.liveData = [{ timestamp: 1, value: 1 }];
        view.resetStream();
        expect(view.live).not.toBe(old);
        expect(view.liveData).toEqual([]);
        expect(view.mode).toBe('trigger_single');
        expect(view.trigger.level).toBe(0.25);
        expect(view.acquisition).toBe(held);
    });

    it('a stream reset drops a capture that was still collecting', () => {
        const view = viewIn('trigger_single');
        feed(view, [...low(60), ...high(10)]);
        view.resetStream();
        expect(view.acquisition.kind).toBe('prebuffering');
        feed(view, [...low(60), ...high(80)]);
        expect(view.acquisition.kind).toBe('holding');
    });

    it('switching between filtered and raw keeps the mode and settings and waits for a new trigger', () => {
        const view = viewIn('trigger_single');
        view.commitTriggerLevel('0.25');
        feed(view, [...low(60), ...high(80)]);
        view.setShowFiltered(false);
        expect(view.mode).toBe('trigger_single');
        expect(view.trigger.level).toBe(0.25);
        expect(channelStatusLabel(view.mode, view.acquisition)).toBe('Waiting');
        feed(view, high(80));
        expect(view.acquisition.kind).toBe('armed');
    });
});
