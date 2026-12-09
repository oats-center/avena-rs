import { describe, expect, it } from 'vitest';
import { CATCH_UP_RATE, catchUpRate, FrameGate, liveSeekTarget, MAX_LAG_SECONDS } from './camera';

describe('liveSeekTarget', () => {
    it('keeps playing while inside the buffer and close to its end', () => {
        expect(liveSeekTarget(10, 0, 10 + MAX_LAG_SECONDS)).toBeNull();
        expect(liveSeekTarget(10, 9, 10.2)).toBeNull();
    });

    it('jumps to just before the newest frame when too far behind', () => {
        expect(liveSeekTarget(10, 0, 14)).toBeCloseTo(13.8);
    });

    it('jumps into the buffer when playback is before it', () => {
        expect(liveSeekTarget(0, 2.5, 3)).toBeCloseTo(2.8);
        expect(liveSeekTarget(0, 2.9, 3)).toBeCloseTo(2.9);
    });
});

describe('catchUpRate', () => {
    it('speeds up only when clearly behind', () => {
        expect(catchUpRate(0.1)).toBe(1);
        expect(catchUpRate(0.9)).toBe(CATCH_UP_RATE);
    });
});

describe('FrameGate', () => {
    it('skips fragments the start reply already held', () => {
        const gate = new FrameGate(10);
        expect(gate.accept(9, true)).toBe(false);
        expect(gate.accept(10, false)).toBe(false);
        expect(gate.accept(11, false)).toBe(true);
        expect(gate.accept(12, false)).toBe(true);
    });

    it('waits for a keyframe after a missing fragment', () => {
        const gate = new FrameGate(10);
        expect(gate.accept(12, false)).toBe(false);
        expect(gate.accept(13, false)).toBe(false);
        expect(gate.accept(14, true)).toBe(true);
        expect(gate.accept(15, false)).toBe(true);
    });

    it('takes a keyframe right after a gap', () => {
        const gate = new FrameGate(0);
        expect(gate.accept(5, true)).toBe(true);
        expect(gate.accept(6, false)).toBe(true);
    });
});
