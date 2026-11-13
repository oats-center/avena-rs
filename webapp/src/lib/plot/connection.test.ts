import { describe, expect, it } from 'vitest';
import { nextConnectionState } from './connection';

describe('nextConnectionState', () => {
    it('follows a lost and restored connection', () => {
        let state = nextConnectionState('connected', 'disconnect');
        expect(state).toBe('reconnecting');
        state = nextConnectionState(state, 'reconnecting');
        expect(state).toBe('reconnecting');
        state = nextConnectionState(state, 'reconnect');
        expect(state).toBe('connected');
    });

    it('ends in disconnected when the client closes', () => {
        expect(nextConnectionState('reconnecting', 'close')).toBe('disconnected');
        expect(nextConnectionState('connected', 'close')).toBe('disconnected');
        expect(nextConnectionState('disconnected', 'reconnecting')).toBe('disconnected');
    });

    it('ignores unrelated events', () => {
        expect(nextConnectionState('connected', 'ping')).toBe('connected');
        expect(nextConnectionState('connected', 'update')).toBe('connected');
        expect(nextConnectionState('connecting', 'reconnect')).toBe('connecting');
    });
});

describe('connection labels', () => {
    it('names each state with one word and colors it', async () => {
        const { connectionLabel, connectionColorClass } = await import('./connection');
        expect(connectionLabel('connected')).toBe('Live');
        expect(connectionLabel('connecting')).toBe('Connecting');
        expect(connectionLabel('reconnecting')).toBe('Reconnecting');
        expect(connectionLabel('disconnected')).toBe('Offline');
        expect(connectionColorClass('connected')).toBe('text-success');
        expect(connectionColorClass('disconnected')).toBe('text-error');
        expect(connectionColorClass('connecting')).toBe('text-warning');
    });
});

describe('lag', () => {
    it('measures delay above the smallest age seen, so a clock difference cancels', async () => {
        const { LagTracker, connectionLabel, connectionColorClass } = await import('./connection');
        const lag = new LagTracker();
        expect(lag.update(-400)).toBe(0); // recorder clock ahead of the browser
        expect(lag.update(-350)).toBe(50);
        expect(lag.update(11_600)).toBe(12_000);
        expect(lag.update(NaN)).toBe(0);
        lag.reset();
        expect(lag.update(11_600)).toBe(0);
        expect(connectionLabel('connected', 900)).toBe('Live');
        expect(connectionLabel('connected', 2_300)).toBe('Behind 2.3 s');
        expect(connectionLabel('connected', 12_000)).toBe('Behind 12 s');
        expect(connectionLabel('reconnecting', 12_000)).toBe('Reconnecting');
        expect(connectionColorClass('connected', 12_000)).toBe('text-warning');
        expect(connectionColorClass('connected', 0)).toBe('text-success');
    });
});
