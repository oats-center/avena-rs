import { describe, expect, it } from 'vitest';
import { nodeModule } from './test-helpers';
import { crc32, readZip, ZIP_MAX_BYTES, ZipTooLargeError, ZipWriter } from './zip';

const text = (value: string) => new TextEncoder().encode(value);

/** Collects what a writer emits. */
function collector() {
    const parts: Uint8Array[] = [];
    return {
        write: async (bytes: Uint8Array) => void parts.push(bytes.slice()),
        bytes: () => {
            const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
            let at = 0;
            for (const part of parts) {
                out.set(part, at);
                at += part.length;
            }
            return out;
        }
    };
}

async function sample() {
    const sink = collector();
    const zip = new ZipWriter(sink.write);
    const first = zip.file('raw_volts.csv', new Date(2026, 10, 12, 12, 27, 12));
    await first.write(text('timestamp,channel\n'));
    await first.write(text('a,b\n'));
    await first.close();
    const second = zip.file('µm/empty.txt');
    await second.close();
    const third = zip.file('report.html');
    await third.write(new Uint8Array(70000).fill(65));
    await third.close();
    await zip.finish();
    return { zip, bytes: sink.bytes() };
}

describe('crc32', () => {
    it('matches the standard check value, also in pieces', () => {
        expect(crc32(text('123456789'))).toBe(0xcbf43926);
        expect(crc32(text('6789'), crc32(text('12345')))).toBe(0xcbf43926);
        expect(crc32(new Uint8Array(0))).toBe(0);
    });
});

describe('ZipWriter', () => {
    it('writes entries that read back with their names, bytes and CRCs', async () => {
        const { zip, bytes } = await sample();
        expect(zip.bytesWritten).toBe(bytes.length);
        const entries = readZip(bytes);
        expect(entries.map((entry) => entry.name)).toEqual(['raw_volts.csv', 'µm/empty.txt', 'report.html']);
        expect(new TextDecoder().decode(entries[0].data)).toBe('timestamp,channel\na,b\n');
        expect(entries[1].data.length).toBe(0);
        expect(entries[2].data.length).toBe(70000);
        for (const entry of entries) expect(entry.crc).toBe(crc32(entry.data));
        // Local header: stored, sizes in the data descriptor, UTF-8 names.
        const view = new DataView(bytes.buffer);
        expect(view.getUint32(0, true)).toBe(0x04034b50);
        expect(view.getUint16(6, true)).toBe(0x0808);
        expect(view.getUint16(8, true)).toBe(0);
        // 12:27:12 on 12 Nov 2026 in DOS form.
        expect(view.getUint16(10, true)).toBe((12 << 11) | (27 << 5) | 6);
        expect(view.getUint16(12, true)).toBe((46 << 9) | (11 << 5) | 12);
    });

    it('refuses a second open entry, writing after the end and anything past 4 GB', async () => {
        const zip = new ZipWriter(async () => {});
        const entry = zip.file('a');
        expect(() => zip.file('b')).toThrow('still open');
        await expect(zip.finish()).rejects.toThrow('still open');
        await entry.close();
        await expect(entry.write(text('x'))).rejects.toThrow('closed');
        (zip as unknown as { bytesWritten: number }).bytesWritten = ZIP_MAX_BYTES - 40;
        const big = zip.file('c');
        await expect(big.write(new Uint8Array(64))).rejects.toBeInstanceOf(ZipTooLargeError);
    });

    it('makes an archive that unzip tests and extracts', async (context) => {
        const { execFileSync, spawnSync } = await nodeModule('node:child_process');
        const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await nodeModule('node:fs');
        const { tmpdir } = await nodeModule('node:os');
        const { join } = await nodeModule('node:path');
        if (spawnSync('unzip', ['-v']).status !== 0) return context.skip();
        const { bytes } = await sample();
        const dir = mkdtempSync(join(tmpdir(), 'avena-zip-'));
        try {
            const file = join(dir, 'bundle.zip');
            writeFileSync(file, bytes);
            execFileSync('unzip', ['-tq', file]);
            execFileSync('unzip', ['-q', file, '-d', join(dir, 'out')]);
            expect(readFileSync(join(dir, 'out', 'raw_volts.csv'), 'utf8')).toBe('timestamp,channel\na,b\n');
            expect(readFileSync(join(dir, 'out', 'µm', 'empty.txt')).length).toBe(0);
            expect(readFileSync(join(dir, 'out', 'report.html')).length).toBe(70000);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
