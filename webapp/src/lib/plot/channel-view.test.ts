import { describe, expect, it } from 'vitest';
import { ChannelView } from './channel-view.svelte';

describe('ChannelView', () => {
    it('starts empty with auto Y', () => {
        const view = new ChannelView(3);
        expect(view.channel).toBe(3);
        expect(view.yRange).toBeNull();
        expect(view.latest).toBeNull();
        expect(view.liveData).toEqual([]);
        expect(view.live.buffer).toEqual([]);
    });

    it('rejects bad Y limits and keeps the old value', () => {
        const view = new ChannelView(0);
        expect(view.commitYLimit('min', '5')).toBe('-1');
        expect(view.yRange).toBeNull();
        expect(view.commitYLimit('min', '0')).toBeNull();
        expect(view.yRange).toEqual({ min: 0, max: 1 });
        expect(view.commitYLimit('max', 'x')).toBe('1');
        expect(view.commitYLimit('max', '0')).toBe('1');
    });

    it('a stream reset empties the trace and keeps the display options', () => {
        const view = new ChannelView(0);
        view.yRange = { min: -2, max: 2 };
        const old = view.live;
        view.liveData = [{ timestamp: 1, value: 1 }];
        view.latest = 1;
        view.resetStream();
        expect(view.live).not.toBe(old);
        expect(view.liveData).toEqual([]);
        expect(view.latest).toBeNull();
        expect(view.yRange).toEqual({ min: -2, max: 2 });
    });
});
