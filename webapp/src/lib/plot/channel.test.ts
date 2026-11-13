import { describe, expect, it } from 'vitest';
import {
    DEFAULT_TRIGGER_SETTINGS,
    MAX_BUFFER_POINTS,
    WINDOW_PRESETS_SEC,
    defaultWindowSec,
    deriveAutoTimeWindowSec,
    inputRangeVolts,
    isTriggerMode,
    pickInitialPlotChannels,
    requiredBufferPoints,
    snapshotKeepMs,
    streamProblemText,
    togglePlotSelection,
    plotChannelLimit,
    windowSupported
} from './channel';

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
    it('starts with a rising trigger at 0, 40 % into the window', () => {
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

describe('time window and buffer', () => {
    it('starts with the longest preset within about 1000 samples', () => {
        expect(defaultWindowSec(100)).toBe(5);
        expect(defaultWindowSec(500)).toBe(1);
        expect(defaultWindowSec(10000)).toBe(0.1);
        expect(defaultWindowSec(50000)).toBe(0.1);
    });
    it('offers every preset from 100 Hz to 10 kHz, and drops the longest above the cap', () => {
        for (const rate of [100, 500, 1000, 10000]) {
            for (const preset of WINDOW_PRESETS_SEC) expect(windowSupported(rate, preset)).toBe(true);
        }
        expect(windowSupported(20000, 30)).toBe(false);
        expect(windowSupported(20000, 5)).toBe(true);
    });
    it('keeps 1.25 windows with 10 % and two reads of headroom', () => {
        expect(requiredBufferPoints(1000, 100, 5)).toBe(Math.ceil(1000 * 5 * 1.25 * 1.1) + 200);
        expect(requiredBufferPoints(1000, 0, 5)).toBe(Math.ceil(1000 * 5 * 1.25 * 1.1) + 2);
    });
    it('keeps at least 2000 samples for a short window', () => {
        expect(requiredBufferPoints(100, 10, 0.1)).toBe(2200 + 20);
    });
    it('never exceeds the memory cap, which still covers every supported window', () => {
        expect(requiredBufferPoints(10000, 1000, 30)).toBe(MAX_BUFFER_POINTS);
        expect(MAX_BUFFER_POINTS).toBeGreaterThanOrEqual(10000 * 30 * 1.25);
    });
});

describe('snapshotKeepMs', () => {
    it('keeps 1.25 X windows, at least 0.25 s', () => {
        expect(snapshotKeepMs(2)).toBe(2500);
        expect(snapshotKeepMs(0.1)).toBe(250);
    });
});

describe('labels', () => {
    it('knows the trigger modes and the input range of each gain', () => {
        expect(isTriggerMode('free_run')).toBe(false);
        expect(isTriggerMode('trigger_normal')).toBe(true);
        expect([1, 10, 100, 1000].map(inputRangeVolts)).toEqual([10, 1, 0.1, 0.01]);
        expect(inputRangeVolts(0)).toBe(10);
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
