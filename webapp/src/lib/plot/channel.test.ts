import { describe, expect, it } from 'vitest';
import {
    channelStatusLabel,
    DEFAULT_TRIGGER_SETTINGS,
    defaultAxisSettings,
    deriveAutoTimeWindowSec,
    isTriggerMode,
    pickInitialPlotChannels,
    requiredBufferPoints,
    snapshotKeepMs,
    snapshotRateHz,
    streamProblemText,
    togglePlotSelection,
    plotChannelLimit
} from './channel';
import type { TriggerCapture } from './trigger';

describe('deriveAutoTimeWindowSec', () => {
    it('shows about 1000 samples, at least 0.05 s', () => {
        expect(deriveAutoTimeWindowSec(1000)).toBe(1);
        expect(deriveAutoTimeWindowSec(2000)).toBe(0.5);
        expect(deriveAutoTimeWindowSec(50000)).toBe(0.05);
    });
    it('falls back to 1 s for a missing or invalid rate', () => {
        expect(deriveAutoTimeWindowSec(0)).toBe(1);
        expect(deriveAutoTimeWindowSec(-5)).toBe(1);
        expect(deriveAutoTimeWindowSec(Number.NaN)).toBe(1);
    });
});

describe('default settings', () => {
    it('starts in auto Y with -1..1 limits and a rising trigger at 0', () => {
        expect(defaultAxisSettings(0.5)).toEqual({ autoY: true, yMin: -1, yMax: 1, xWindowSec: 0.5, invertX: false, invertY: false });
        expect(DEFAULT_TRIGGER_SETTINGS).toEqual({ type: 'rising', level: 0, preTriggerPercent: 40, hysteresis: null });
    });
});

describe('plot selection', () => {
    it('picks the first two enabled channels', () => {
        expect([...pickInitialPlotChannels([3, 1, 2])]).toEqual([3, 1]);
        expect([...pickInitialPlotChannels([])]).toEqual([]);
    });
    it('keeps a previous selection that is still enabled, in config order', () => {
        expect([...pickInitialPlotChannels([0, 1, 2, 3], new Set([3, 2]))]).toEqual([2, 3]);
        expect([...pickInitialPlotChannels([0, 1, 2], new Set([2, 9]))]).toEqual([2, 0]);
    });
    it('refuses a third channel and removes unticked ones', () => {
        expect(togglePlotSelection(new Set([1, 2]), 3, true)).toBeNull();
        expect([...togglePlotSelection(new Set([1]), 3, true)!]).toEqual([1, 3]);
        expect([...togglePlotSelection(new Set([1, 2]), 1, false)!]).toEqual([2]);
    });
    it('allows up to the configured limit and keeps that many across a reload', () => {
        const six = new Set([0, 1, 2, 3, 4, 5]);
        expect(togglePlotSelection(new Set([0, 1, 2, 3, 4]), 5, true, 6)).toEqual(six);
        expect(togglePlotSelection(six, 6, true, 6)).toBeNull();
        expect([...pickInitialPlotChannels([0, 1, 2, 3, 4, 5, 6], six, 6)]).toEqual([0, 1, 2, 3, 4, 5]);
        expect([...pickInitialPlotChannels([0, 1, 2, 3], undefined, 6)]).toEqual([0, 1]);
        expect([...pickInitialPlotChannels([0, 1, 2], new Set([0, 1, 2]), 2)]).toEqual([0, 1]);
    });
    it('reads the limit from the server setting, falling back to two', () => {
        expect(plotChannelLimit('6')).toBe(6);
        expect(plotChannelLimit(undefined)).toBe(2);
        expect(plotChannelLimit('0')).toBe(2);
        expect(plotChannelLimit('2.5')).toBe(2);
        expect(plotChannelLimit('lots')).toBe(2);
    });
});

describe('requiredBufferPoints', () => {
    const axis = defaultAxisSettings(1);
    it('covers twice the auto window with 10 % and one read of headroom', () => {
        expect(requiredBufferPoints(1000, 100, 1, [])).toBe(Math.ceil(1000 * 2 * 1.1) + 100);
        expect(requiredBufferPoints(1000, 0, 1, [])).toBe(Math.ceil(1000 * 2 * 1.1) + 1);
    });
    it('grows with a wider X window, which is also the capture window', () => {
        expect(requiredBufferPoints(1000, 1, 1, [{ axis: { ...axis, xWindowSec: 5 } }])).toBe(Math.ceil(1000 * 10 * 1.1) + 1);
    });
    it('uses at least 0.1 s per channel X window', () => {
        expect(requiredBufferPoints(1000, 1, 0.01, [{ axis: { ...axis, xWindowSec: 0.01 } }]))
            .toBe(Math.ceil(1000 * 0.2 * 1.1) + 1);
    });
});

describe('snapshotKeepMs', () => {
    it('keeps 1.25 X windows, at least 0.25 s', () => {
        expect(snapshotKeepMs(2)).toBe(2500);
        expect(snapshotKeepMs(0.1)).toBe(250);
    });
});

describe('labels', () => {
    it('describes the channel state', () => {
        expect(isTriggerMode('free_run')).toBe(false);
        expect(isTriggerMode('trigger_normal')).toBe(true);
        const capture: TriggerCapture = {
            data: [], triggerTime: 5, startTime: 4, endTime: 6, preWindowSec: 0.001, postWindowSec: 0.001, complete: true
        };
        expect(channelStatusLabel('free_run', { kind: 'running' })).toBe('Running');
        expect(channelStatusLabel('trigger_normal', { kind: 'prebuffering' })).toBe('Pre-buffering');
        expect(channelStatusLabel('trigger_normal', { kind: 'armed' })).toBe('Waiting');
        expect(channelStatusLabel('trigger_single', { kind: 'collecting', capture })).toBe('Collecting');
        // A complete capture: single-shot has stopped, normal is still looking.
        expect(channelStatusLabel('trigger_single', { kind: 'holding', capture })).toBe('Holding');
        expect(channelStatusLabel('trigger_normal', { kind: 'holding', capture })).toBe('Triggered');
    });
    it('computes the snapshot rate', () => {
        expect(snapshotRateHz([])).toBe(0);
        expect(snapshotRateHz([{ timestamp: 0, value: 0 }])).toBe(0);
        expect(snapshotRateHz([{ timestamp: 0, value: 0 }, { timestamp: 1, value: 0 }, { timestamp: 2, value: 0 }])).toBe(1000);
    });
    it('summarises stream problems', () => {
        const none = { dropped: 3, gaps: 0, resets: 0, skipped: 0, decodeErrors: 0 };
        expect(streamProblemText(1, none)).toBeNull();
        expect(streamProblemText(1, undefined)).toBeNull();
        expect(streamProblemText(1, { ...none, gaps: 2 })).toBe('Ch1: 2 gaps');
        expect(streamProblemText(4, { dropped: 0, gaps: 0, resets: 1, skipped: 5, decodeErrors: 2 }))
            .toBe('Ch4: 0 gaps, 1 resets, 5 dup samples, 2 bad msgs');
    });
});
