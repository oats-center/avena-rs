import { describe, expect, it } from 'vitest';
import { decodePlotState, encodePlotState, type PlotUrlState } from './url-state';

const limits = { enabled: [0, 1, 2, 5], maxChannels: 3, scanRateHz: 1000 };
const state: PlotUrlState = {
    channels: [0, 2],
    mode: 'trigger_single',
    windowSec: 5,
    source: 2,
    edge: 'falling',
    level: -0.0125,
    position: 25,
    stacked: true,
    quantity: 'deflection'
};

describe('plot URL state', () => {
    it('writes every setting and keeps the other parameters', () => {
        const before = new URLSearchParams('key=i69.mu1.lj2.config&ch=9');
        const params = encodePlotState(state, before);
        expect(params.toString()).toBe(
            'key=i69.mu1.lj2.config&ch=0%2C2&mode=single&win=5&src=2&edge=falling&level=-0.0125&pos=25&layout=stacked&q=deflection'
        );
        expect(before.get('ch')).toBe('9');
    });

    it('reads back what it wrote', () => {
        expect(decodePlotState(encodePlotState(state), limits)).toEqual(state);
        const run: PlotUrlState = { ...state, mode: 'free_run', windowSec: 0.1, level: 0, position: 0, stacked: false, quantity: 'velocity', edge: 'rising' };
        expect(decodePlotState(encodePlotState(run), limits)).toEqual(run);
    });

    it('drops the source when no channel is shown', () => {
        const params = encodePlotState({ ...state, channels: [], source: null }, new URLSearchParams('src=1'));
        expect(params.has('src')).toBe(false);
        const decoded = decodePlotState(params, limits);
        expect(decoded.channels).toBeUndefined();
        expect(decoded.source).toBeUndefined();
    });

    it('gives nothing for an empty query', () => {
        expect(decodePlotState(new URLSearchParams(''), limits)).toEqual({});
        expect(decodePlotState(new URLSearchParams('key=a.b.c.config'), limits)).toEqual({});
    });

    it('ignores each invalid value on its own', () => {
        const decoded = decodePlotState(
            new URLSearchParams('ch=2,7,x,2,-1,0&mode=fast&win=3&src=1&edge=up&level=abc&pos=96&layout=grid&q=force'),
            limits
        );
        // Channel 7 is not enabled; 1 is enabled but not among the shown ones.
        expect(decoded).toEqual({ channels: [0, 2] });
        expect(decodePlotState(new URLSearchParams('level=&pos=2.5&win=&src='), limits)).toEqual({});
        expect(decodePlotState(new URLSearchParams('pos=95&level=1e-3&mode=normal'), limits)).toEqual({
            position: 95,
            level: 0.001,
            mode: 'trigger_normal'
        });
    });

    it('keeps to the channel limit and to the windows the scan rate supports', () => {
        expect(decodePlotState(new URLSearchParams('ch=5,2,1,0'), limits).channels).toEqual([1, 2, 5]);
        expect(decodePlotState(new URLSearchParams('win=30'), limits).windowSec).toBe(30);
        expect(decodePlotState(new URLSearchParams('win=30'), { ...limits, scanRateHz: 50_000 }).windowSec).toBeUndefined();
    });

    it('takes any enabled channel as the source when the shown ones are not given', () => {
        expect(decodePlotState(new URLSearchParams('src=5'), limits).source).toBe(5);
        expect(decodePlotState(new URLSearchParams('src=4'), limits).source).toBeUndefined();
    });
});
