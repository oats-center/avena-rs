import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NatsService } from './nats.svelte';

const connect = vi.hoisted(() => vi.fn());
vi.mock('./nats.svelte', () => ({
    connectWithReason: connect,
    closeQuietly: (service: NatsService | null) => void service?.connection.close()
}));

import { ConfigStore, clearSession, configStore, openSharedConnection, readSession, sharedConnection, writeSession } from './config-store';

type Revision = { key: string; operation: 'PUT' | 'DEL' | 'PURGE'; value: string };

/** Fake bucket: a list of revisions in stream order, and a log of the calls made. */
function fakeStore(revisions: Revision[] = []) {
    const calls: string[] = [];
    const fail = new Set<string>();
    const entry = (r: Revision) => ({ key: r.key, operation: r.operation, string: () => r.value });
    const step = (call: string) => {
        calls.push(call);
        if (fail.has(call.split(' ')[0])) throw new Error(`${call} failed`);
    };
    const kv = {
        async history({ key }: { key: string }) {
            step(`history ${key}`);
            return (async function* () {
                for (const r of revisions) yield entry(r);
            })();
        },
        async get(key: string) {
            step(`get ${key}`);
            const last = revisions.filter((r) => r.key === key).pop();
            return last ? entry(last) : null;
        },
        async put(key: string, value: string) {
            step(`put ${key}`);
            revisions.push({ key, operation: 'PUT', value });
        },
        async delete(key: string) {
            step(`delete ${key}`);
            revisions.push({ key, operation: 'DEL', value: '' });
        }
    };
    const buckets: string[] = [];
    const service = {
        bucket: async (name: string) => {
            buckets.push(name);
            return kv;
        }
    } as unknown as NatsService;
    return { store: new ConfigStore(async () => service), calls, fail, buckets, revisions };
}

const lj2 = { site_id: 'i69', box_id: 'i69-mu1', source_id: 'i69-lj2', labjack_name: 'LJ2', asset_number: 1456 };
const put = (key: string, config: object): Revision => ({ key, operation: 'PUT', value: JSON.stringify(config) });
const KEY = 'i69.i69-mu1.i69-lj2.config';

describe('ConfigStore.list', () => {
    it('reads every config with one consumer and keeps the last entry of each key', async () => {
        const fake = fakeStore([
            put('a.b.old.config', { ...lj2, asset_number: 1 }),
            put(KEY, { ...lj2, labjack_name: 'first' }),
            put('a.b.gone.config', lj2),
            put('a.b.purged.config', lj2),
            { key: 'a.b.gone.config', operation: 'DEL', value: '' },
            put(KEY, { ...lj2, labjack_name: 'second' }),
            { key: 'a.b.purged.config', operation: 'PURGE', value: '' },
            { key: 'a.b.bad.config', operation: 'PUT', value: '{not json' },
            { key: 'a.b.empty.config', operation: 'PUT', value: '' }
        ]);
        const configs = await fake.store.list();
        expect(Array.from(configs.keys())).toEqual(['a.b.old.config', KEY]);
        expect(configs.get(KEY)?.labjack_name).toBe('second');
        expect(fake.calls).toEqual(['history *.*.*.config']);
        expect(fake.buckets).toEqual(['avenabox']);
        expect(fake.store.cached(KEY)?.labjack_name).toBe('second');
    });

    it('keeps a key that was deleted and written again, and returns an empty map for an empty bucket', async () => {
        const fake = fakeStore([put(KEY, lj2), { key: KEY, operation: 'DEL', value: '' }, put(KEY, lj2)]);
        expect((await fake.store.list()).size).toBe(1);
        expect((await fakeStore().store.list()).size).toBe(0);
    });

    it('rejects without a connection', async () => {
        await expect(new ConfigStore(async () => null).list()).rejects.toThrow('No NATS connection');
    });
});

describe('ConfigStore.findByAsset', () => {
    it('uses the preferred key with one read when its asset matches', async () => {
        const fake = fakeStore([put(KEY, lj2)]);
        const found = await fake.store.findByAsset(1456, KEY);
        expect(found?.key).toBe(KEY);
        expect(found?.config.asset_number).toBe(1456);
        expect(fake.calls).toEqual([`get ${KEY}`]);
        expect(fake.store.cached(KEY)).toEqual(found?.config);
    });

    it('lists when the preferred key is missing, unreadable or for another asset', async () => {
        const other = 'i69.i69-mu1.other.config';
        const fake = fakeStore([put(other, { ...lj2, asset_number: 7 }), put(KEY, lj2)]);
        expect((await fake.store.findByAsset(1456, other))?.key).toBe(KEY);
        expect((await fake.store.findByAsset(1456, 'no.such.key.config'))?.key).toBe(KEY);
        fake.fail.add('get');
        expect((await fake.store.findByAsset(1456, KEY))?.key).toBe(KEY);
        expect((await fake.store.findByAsset(1456))?.key).toBe(KEY);
        expect(await fake.store.findByAsset(99)).toBeNull();
    });
});

describe('ConfigStore.save', () => {
    it('saves an edit that keeps the identity under the key it was loaded from', async () => {
        const fake = fakeStore([put('legacy-key.x.y.config', lj2)]);
        await fake.store.list();
        const result = await fake.store.save({ ...(await fake.store.list()).get('legacy-key.x.y.config')!, labjack_name: 'renamed' }, { key: 'legacy-key.x.y.config' });
        expect(result).toEqual({ ok: true, key: 'legacy-key.x.y.config' });
        expect(fake.calls.slice(-1)).toEqual(['put legacy-key.x.y.config']);
        expect(fake.store.cached('legacy-key.x.y.config')?.labjack_name).toBe('renamed');
    });

    it('moves an edit whose site, box or source changed: new key first, then the old key', async () => {
        const fake = fakeStore([put(KEY, lj2)]);
        const loaded = (await fake.store.list()).get(KEY)!;
        const asked: string[][] = [];
        const result = await fake.store.save({ ...loaded, box_id: 'i69-mu2' }, { key: KEY }, (oldKey, newKey) => {
            asked.push([oldKey, newKey]);
            return true;
        });
        const moved = 'i69.i69-mu2.i69-lj2.config';
        expect(result).toEqual({ ok: true, key: moved });
        expect(asked).toEqual([[KEY, moved]]);
        expect(fake.calls.slice(-2)).toEqual([`put ${moved}`, `delete ${KEY}`]);
        expect(Array.from(fake.store.configs().keys())).toEqual([moved]);
    });

    it('writes nothing when the move is declined', async () => {
        const fake = fakeStore([put(KEY, lj2)]);
        const loaded = (await fake.store.list()).get(KEY)!;
        const result = await fake.store.save({ ...loaded, box_id: 'i69-mu2' }, { key: KEY }, () => false);
        expect(result).toEqual({ ok: false, reason: 'declined', message: '' });
        expect(fake.calls).toEqual(['history *.*.*.config']);
    });

    it('refuses a move or a new config onto a key that is already used', async () => {
        const fake = fakeStore([put(KEY, lj2), put('i69.i69-mu2.i69-lj2.config', { ...lj2, box_id: 'i69-mu2' })]);
        const loaded = (await fake.store.list()).get(KEY)!;
        const move = await fake.store.save({ ...loaded, box_id: 'i69-mu2' }, { key: KEY });
        const add = await fake.store.save(loaded, null);
        expect(move).toMatchObject({ ok: false, reason: 'conflict' });
        expect(add).toMatchObject({ ok: false, reason: 'conflict' });
        expect(add.ok ? '' : add.message).toContain(`"${KEY}"`);
        expect(fake.calls).toEqual(['history *.*.*.config']);
    });

    it('keys a new config by its identity, falling back to the asset number', async () => {
        const fake = fakeStore();
        const loaded = (await fakeStore([put(KEY, lj2)]).store.list()).get(KEY)!;
        expect(await fake.store.save(loaded, null)).toEqual({ ok: true, key: KEY });
        const unnamed = { ...loaded, source_id: '', labjack_name: '', asset_number: 7 };
        expect(await fake.store.save(unnamed, null)).toEqual({ ok: true, key: 'i69.i69-mu1.asset007.config' });
        // Stored normalized, as two-space JSON.
        expect(fake.revisions[0].value).toBe(JSON.stringify(fake.store.cached(KEY), null, 2));
    });

    it('does not move a config saved under the old unknown-source key', async () => {
        const legacy = 'i69.i69-mu1.unknown-source.config';
        const fake = fakeStore([put(legacy, { ...lj2, source_id: '', labjack_name: '', asset_number: 7 })]);
        const loaded = (await fake.store.list()).get(legacy)!;
        expect(await fake.store.save({ ...loaded }, { key: legacy })).toEqual({ ok: true, key: legacy });
    });

    it('reports a failed write and leaves the old key alone', async () => {
        const fake = fakeStore([put(KEY, lj2)]);
        const loaded = (await fake.store.list()).get(KEY)!;
        fake.fail.add('put');
        const result = await fake.store.save({ ...loaded, box_id: 'i69-mu2' }, { key: KEY });
        expect(result).toEqual({ ok: false, reason: 'write', message: 'Failed to save LabJack configuration' });
        expect(fake.calls.some((call) => call.startsWith('delete'))).toBe(false);
        expect(Array.from(fake.store.configs().keys())).toEqual([KEY]);
    });

    it('reports an old key that could not be deleted, with both keys kept', async () => {
        const fake = fakeStore([put(KEY, lj2)]);
        const loaded = (await fake.store.list()).get(KEY)!;
        fake.fail.add('delete');
        const result = await fake.store.save({ ...loaded, box_id: 'i69-mu2' }, { key: KEY });
        expect(result).toMatchObject({ ok: false, reason: 'old-key-left', key: 'i69.i69-mu2.i69-lj2.config' });
        expect(Array.from(fake.store.configs().keys())).toEqual([KEY, 'i69.i69-mu2.i69-lj2.config']);
    });
});

describe('ConfigStore.remove', () => {
    it('deletes the key and forgets it, or reports the failure', async () => {
        const fake = fakeStore([put(KEY, lj2)]);
        await fake.store.list();
        fake.fail.add('delete');
        expect(await fake.store.remove(KEY)).toBe(false);
        expect(fake.store.cached(KEY)).toBeDefined();
        fake.fail.clear();
        expect(await fake.store.remove(KEY)).toBe(true);
        expect(fake.store.cached(KEY)).toBeUndefined();
    });
});

/** Fake connected service whose `closed()` resolves when the test calls `end()`. */
function fakeConnection() {
    let end!: () => void;
    const closed = new Promise<void>((resolve) => (end = resolve));
    const close = vi.fn(async () => end());
    return { service: { connection: { closed: () => closed, close } } as unknown as NatsService, close, end };
}

describe('session and shared connection', () => {
    const items = new Map<string, string>();
    beforeEach(() => {
        items.clear();
        vi.stubGlobal('sessionStorage', {
            getItem: (key: string) => items.get(key) ?? null,
            setItem: (key: string, value: string) => void items.set(key, value),
            removeItem: (key: string) => void items.delete(key)
        });
        clearSession();
        connect.mockReset();
    });

    it('reads back what the login stored, and nothing when a part is missing', () => {
        expect(readSession()).toBeNull();
        writeSession({ server: 'ws://nats', creds: 'CREDS' });
        expect(items.get('serverName')).toBe('ws://nats');
        expect(items.get('credentialsContent')).toBe('CREDS');
        expect(readSession()).toEqual({ server: 'ws://nats', creds: 'CREDS' });
        items.delete('credentialsContent');
        expect(readSession()).toBeNull();
    });

    it('opens one connection per session and reuses it', async () => {
        const first = fakeConnection();
        connect.mockResolvedValueOnce({ ok: true, service: first.service });
        expect(await sharedConnection()).toBeNull();
        const login = { server: 'ws://nats', creds: 'CREDS' };
        const opening = sharedConnection(login);
        writeSession(login);
        expect(await sharedConnection()).toBe(first.service);
        expect(await opening).toBe(first.service);
        expect(connect).toHaveBeenCalledTimes(1);
        expect(connect).toHaveBeenCalledWith('ws://nats', 'CREDS');
        expect(first.close).not.toHaveBeenCalled();
    });

    it('opens a new connection after the old one closed or failed to open', async () => {
        writeSession({ server: 'ws://nats', creds: 'CREDS' });
        const first = fakeConnection();
        const second = fakeConnection();
        const refused = { ok: false, reason: 'auth', message: 'The server rejected these credentials' };
        connect
            .mockResolvedValueOnce(refused)
            .mockRejectedValueOnce(new Error('boom'))
            .mockResolvedValueOnce({ ok: true, service: first.service })
            .mockResolvedValueOnce({ ok: true, service: second.service });
        vi.spyOn(console, 'error').mockImplementation(() => {});
        expect(await openSharedConnection()).toEqual(refused);
        expect(await openSharedConnection()).toEqual({ ok: false, reason: 'other', message: 'boom' });
        expect(await sharedConnection()).toBe(first.service);
        first.end();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(await sharedConnection()).toBe(second.service);
        expect(connect).toHaveBeenCalledTimes(4);
    });

    it('closes the connection and forgets the configs on logout or another login', async () => {
        writeSession({ server: 'ws://nats', creds: 'CREDS' });
        const first = fakeConnection();
        const second = fakeConnection();
        connect.mockResolvedValueOnce({ ok: true, service: first.service }).mockResolvedValueOnce({ ok: true, service: second.service });
        await sharedConnection();
        const forget = vi.spyOn(configStore, 'forget');
        await sharedConnection({ server: 'ws://nats', creds: 'OTHER' });
        await Promise.resolve();
        expect(first.close).toHaveBeenCalledTimes(1);
        expect(forget).toHaveBeenCalledTimes(1);
        clearSession();
        await Promise.resolve();
        expect(second.close).toHaveBeenCalledTimes(1);
        expect(readSession()).toBeNull();
    });
});
