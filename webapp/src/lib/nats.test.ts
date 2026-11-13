import { AuthorizationError, ConnectionError, TimeoutError, UserAuthenticationExpiredError, type NatsConnection } from '@nats-io/nats-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyConnectError, connectWithReason as connect, isCredsFile, type Dial } from './nats.svelte';

const CREDS = [
    '-----BEGIN NATS USER JWT-----',
    'eyJ0eXAiOiJKV1QifQ.e30.sig',
    '------END NATS USER JWT------',
    '',
    '-----BEGIN USER NKEY SEED-----',
    'SUACSSL3UAHUDXKFSNVUZRF5UHPMWZ6BFDTJ7M6USDXIEDNPPQYYYCU3VY',
    '------END USER NKEY SEED------',
    ''
].join('\n');

/** A dial that rejects with `error` and records the URLs it was asked for. */
function failing(error: unknown): Dial & { urls: string[] } {
    const urls: string[] = [];
    return Object.assign(
        async (options: Parameters<Dial>[0]) => {
            urls.push(String(options.servers));
            throw error;
        },
        { urls }
    );
}

describe('connectWithReason', () => {
    beforeEach(() => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('returns the service when a candidate connects', async () => {
        const nc = { options: {} } as unknown as NatsConnection;
        const result = await connect('ws://nats:8080', CREDS, async () => nc);
        expect(result.ok && result.service.connection).toBe(nc);
    });

    it('reports an unreachable server with the URL as typed', async () => {
        for (const error of [new ConnectionError('connection refused'), new TimeoutError()]) {
            expect(await connect(' ws://apt-sigma:8080 ', CREDS, failing(error))).toEqual({
                ok: false,
                reason: 'unreachable',
                message: "Can't reach ws://apt-sigma:8080"
            });
        }
    });

    it('reports rejected and expired credentials', async () => {
        expect(await connect('ws://nats', CREDS, failing(new AuthorizationError('Authorization Violation')))).toEqual({
            ok: false,
            reason: 'auth',
            message: 'The server rejected these credentials'
        });
        expect(
            await connect('ws://nats', CREDS, failing(new UserAuthenticationExpiredError('User Authentication Expired')))
        ).toEqual({ ok: false, reason: 'auth', message: 'These credentials have expired' });
        expect((await connect('ws://nats', CREDS, failing(new Error('User Authentication Revoked')))).ok).toBe(false);
        expect(classifyConnectError(new Error('User Authentication Revoked'))).toBe('auth');
    });

    it('refuses text that is not a creds file without dialing', async () => {
        const dial = failing(new Error('unused'));
        expect(await connect('ws://nats', 'hello', dial)).toEqual({
            ok: false,
            reason: 'creds-file',
            message: 'Not a NATS credentials file'
        });
        expect(dial.urls).toEqual([]);
        expect(isCredsFile(CREDS)).toBe(true);
        expect(isCredsFile(CREDS.replace('USER NKEY SEED', 'X'))).toBe(false);
        expect(classifyConnectError(new Error('unable to parse credentials'))).toBe('creds-file');
    });

    it('does not dial ws:// from an https page', async () => {
        vi.stubGlobal('window', { location: { protocol: 'https:' } });
        const dial = failing(new ConnectionError('connection refused'));
        expect(await connect('ws://nats:8080', CREDS, dial)).toEqual({
            ok: false,
            reason: 'mixed-content',
            message: 'This page is https, so the server must be wss://'
        });
        expect(dial.urls).toEqual([]);
        // Without a scheme only wss:// is tried, and its failure is the one reported.
        expect((await connect('nats:8080', CREDS, dial)).ok).toBe(false);
        expect(dial.urls).toEqual(['wss://nats:8080']);
        const security = Object.assign(new Error('insecure'), { name: 'SecurityError' });
        expect(classifyConnectError(security)).toBe('mixed-content');
    });

    it("shows the server's message for anything else", async () => {
        expect(await connect('ws://nats', CREDS, failing(new Error('maximum connections exceeded')))).toEqual({
            ok: false,
            reason: 'other',
            message: 'maximum connections exceeded'
        });
        expect(await connect('  ', CREDS, failing(new Error('unused')))).toEqual({
            ok: false,
            reason: 'other',
            message: 'Enter a server URL'
        });
    });

    it('prefers refused credentials over an unreachable candidate', async () => {
        const urls: string[] = [];
        const dial: Dial = async (options) => {
            urls.push(String(options.servers));
            throw urls.length === 1 ? new ConnectionError('') : new AuthorizationError('Authorization Violation');
        };
        const result = await connect('nats:8080', CREDS, dial);
        expect(urls).toEqual(['ws://nats:8080', 'wss://nats:8080']);
        expect(result).toMatchObject({ ok: false, reason: 'auth' });
    });
});
