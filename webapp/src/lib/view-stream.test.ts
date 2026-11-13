import { describe, expect, it } from 'vitest';
import { VIEW_FALLBACK_MS, VIEW_MAX_HZ, ViewWatchdog, viewDecimation, viewRateHz } from './view-stream';

describe('viewDecimation and viewRateHz', () => {
    it('leaves rates up to 2000 Hz alone', () => {
        for (const rate of [1, 100, 1000, VIEW_MAX_HZ]) {
            expect(viewDecimation(rate)).toBe(1);
            expect(viewRateHz(rate)).toBe(rate);
        }
        expect(viewDecimation(0)).toBe(1);
        expect(viewDecimation(Number.NaN)).toBe(1);
    });

    it('decimates faster rates to at most 2000 Hz', () => {
        expect(viewDecimation(2001)).toBe(2);
        expect(viewDecimation(2500)).toBe(2);
        expect(viewRateHz(2500)).toBe(1250);
        expect(viewDecimation(4000)).toBe(2);
        expect(viewRateHz(4000)).toBe(2000);
        expect(viewDecimation(5000)).toBe(3);
        expect(viewRateHz(5000)).toBeCloseTo(1666.667, 3);
        expect(viewDecimation(10_000)).toBe(5);
        expect(viewRateHz(10_000)).toBe(2000);
    });
});

describe('ViewWatchdog', () => {
    /** Calls `expired` every 250 ms from `from` to `to` and returns when it first said yes. */
    function poll(dog: ViewWatchdog, from: number, to: number, connected = true): number | null {
        for (let now = from; now <= to; now += 250) if (dog.expired(now, connected)) return now;
        return null;
    }

    it('expires 3 s after live data started when no view data came', () => {
        const dog = new ViewWatchdog();
        expect(poll(dog, 0, 1000)).toBeNull();
        dog.sawLive(1000);
        dog.sawLive(2000); // only the first one counts
        expect(poll(dog, 1250, 10_000)).toBe(1000 + VIEW_FALLBACK_MS);
    });

    it('never expires for a silent device or once view data came', () => {
        const silent = new ViewWatchdog();
        expect(poll(silent, 0, 60_000)).toBeNull();
        const fine = new ViewWatchdog();
        fine.sawLive(0);
        expect(poll(fine, 0, 2000)).toBeNull();
        fine.sawView();
        expect(poll(fine, 2250, 60_000)).toBeNull();
    });

    it('does not count time without a connection or while suspended', () => {
        const dog = new ViewWatchdog();
        dog.sawLive(0);
        expect(poll(dog, 0, 2000)).toBeNull();
        expect(poll(dog, 2250, 20_000, false)).toBeNull();
        expect(poll(dog, 20_250, 40_000)).toBe(20_000 + VIEW_FALLBACK_MS);

        const slept = new ViewWatchdog();
        slept.sawLive(0);
        expect(slept.expired(100)).toBe(false);
        expect(slept.expired(60_000)).toBe(false); // woke up: the wait starts again
        expect(poll(slept, 60_250, 70_000)).toBe(60_000 + VIEW_FALLBACK_MS);
    });
});
