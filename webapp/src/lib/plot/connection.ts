/**
 * Connection state shown by the live plot page, driven by the NATS client's status
 * events and its `closed()` promise.
 *
 * @module
 */

/**
 * - `connecting`: the page is opening the connection or subscribing.
 * - `connected`: the live subscriptions exist and the client is connected.
 * - `reconnecting`: the client lost the server and is trying to reconnect; it
 *   resubscribes by itself when it succeeds.
 * - `disconnected`: no connection (never opened, closed, or reconnecting gave up).
 */
export type LiveConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

/**
 * Returns the state after a NATS client status event.
 *
 * `disconnect` and `reconnecting` mean the client is trying to get the server back;
 * `reconnect` means it did. `close` means it gave up or was closed. Other events
 * (`ping`, `update`, `ldm`, `error`, ...) leave the state as it is. Before the page has
 * subscribed (`connecting`) a `reconnect` does not claim `connected`.
 *
 * @param current - State before the event.
 * @param statusType - `type` of the client's `Status` event.
 * @returns The new state.
 */
export function nextConnectionState(current: LiveConnectionState, statusType: string): LiveConnectionState {
    switch (statusType) {
        case 'disconnect':
        case 'reconnecting':
        case 'staleConnection':
        case 'forceReconnect':
            return current === 'disconnected' ? current : 'reconnecting';
        case 'reconnect':
            return current === 'reconnecting' ? 'connected' : current;
        case 'close':
            return 'disconnected';
        default:
            return current;
    }
}

/** Lag below this is not shown: batches arrive up to one batch period apart. */
export const LAG_SHOWN_FROM_MS = 1000;

/**
 * Measures how far the plotted data has fallen behind real time.
 *
 * The age of the newest sample (browser clock minus sample time) mixes real delay with
 * the clock difference between this computer and the recorder. The smallest age seen
 * since the last reset is taken as "caught up", so the lag is the age above that and
 * the clock difference cancels. A feed that is already behind when it starts reads low
 * by that starting delay.
 */
export class LagTracker {
    private baselineMs = Infinity;

    /**
     * @param ageMs - Browser time minus the time of the newest sample, in ms.
     * @returns Lag in ms, 0 or more.
     */
    update(ageMs: number): number {
        if (!Number.isFinite(ageMs)) return 0;
        this.baselineMs = Math.min(this.baselineMs, ageMs);
        return ageMs - this.baselineMs;
    }

    /** Forgets the baseline, for a new connection or a restarted stream. */
    reset(): void {
        this.baselineMs = Infinity;
    }
}

/** True when a connected feed is far enough behind to say so. */
export function isBehind(state: LiveConnectionState, lagMs: number): boolean {
    return state === 'connected' && lagMs >= LAG_SHOWN_FROM_MS;
}

/**
 * The status shown for the connection in the header.
 *
 * @param state - Connection state.
 * @param lagMs - How far the plotted data is behind real time (see {@link LagTracker}).
 * @returns `Live`, `Behind 12 s`, `Connecting`, `Reconnecting` or `Offline`.
 */
export function connectionLabel(state: LiveConnectionState, lagMs = 0): string {
    if (isBehind(state, lagMs)) return `Behind ${lagMs < 9950 ? (lagMs / 1000).toFixed(1) : Math.round(lagMs / 1000)} s`;
    switch (state) {
        case 'connected': return 'Live';
        case 'connecting': return 'Connecting';
        case 'reconnecting': return 'Reconnecting';
        default: return 'Offline';
    }
}

/**
 * Text colour class of the connection word and its dot.
 *
 * @param state - Connection state.
 */
export function connectionColorClass(state: LiveConnectionState, lagMs = 0): string {
    if (state === 'connected') return isBehind(state, lagMs) ? 'text-warning' : 'text-success';
    if (state === 'disconnected') return 'text-error';
    return 'text-warning';
}
