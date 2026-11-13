/**
 * A streaming ZIP writer without compression (method STORE).
 *
 * Every entry is written with a data descriptor (general purpose bit 3), so its bytes
 * can be passed on as they arrive, before the size and CRC-32 are known. Names are
 * UTF-8 (bit 11). ZIP64 is not written: an archive, or an entry, that would pass 4 GB
 * (or 65,535 entries) is refused with a {@link ZipTooLargeError}.
 *
 * Layout: for each entry a local header, the bytes and a 16-byte descriptor; then the
 * central directory and the end record. Readers that use the central directory (unzip,
 * Finder, Explorer, 7-Zip, Python) read it; a reader that only streams local headers
 * cannot know where a stored entry ends.
 *
 * @module
 */

/** Largest archive and largest entry, bytes: what fits the 32-bit fields. */
export const ZIP_MAX_BYTES = 0xffffffff;

/** Thrown when the archive would need ZIP64. */
export class ZipTooLargeError extends Error {
    constructor() {
        super('Download is over 4 GB: shorten the range');
        this.name = 'ZipTooLargeError';
    }
}

/** CRC-32 (IEEE 802.3, reflected, polynomial 0xEDB88320) lookup table. */
const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c >>> 0;
    }
    return table;
})();

/**
 * CRC-32 of some bytes, or of more bytes after earlier ones.
 *
 * @param bytes - The bytes.
 * @param crc - CRC of the bytes before these; 0 for none.
 * @returns The CRC as an unsigned 32-bit number.
 */
export function crc32(bytes: Uint8Array, crc: number = 0): number {
    let c = ~crc >>> 0;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return ~c >>> 0;
}

/** One open entry of a {@link ZipWriter}. */
export interface ZipEntryWriter {
    /** Appends bytes to the entry. */
    write(bytes: Uint8Array): Promise<void>;
    /** Ends the entry. Must be called before the next entry or `finish`. */
    close(): Promise<void>;
}

/** What the central directory needs to know about a finished entry. */
interface EntryRecord {
    name: Uint8Array;
    crc: number;
    size: number;
    offset: number;
    time: number;
    date: number;
}

const encoder = new TextEncoder();

/** Bit 3: sizes and CRC follow the data. Bit 11: the name is UTF-8. */
const FLAGS = 0x0808;
/** Version needed to extract: 2.0. */
const VERSION = 20;

/** MS-DOS time and date of a `Date`, in its local time (ZIP has no time zone). */
function dosDateTime(date: Date): { time: number; date: number } {
    const year = Math.min(2107, Math.max(1980, date.getFullYear()));
    return {
        time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
        date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
    };
}

/** Writes a ZIP archive piece by piece to a byte consumer. */
export class ZipWriter {
    /** Bytes handed to `write` so far. */
    bytesWritten = 0;
    private readonly entries: EntryRecord[] = [];
    private open = false;
    private finished = false;

    /**
     * @param write - Receives the archive's bytes in order. Awaited, so a slow consumer
     *   holds the writer back.
     */
    constructor(private readonly write: (bytes: Uint8Array) => Promise<void>) {}

    private async emit(bytes: Uint8Array): Promise<void> {
        if (this.bytesWritten + bytes.length > ZIP_MAX_BYTES) throw new ZipTooLargeError();
        this.bytesWritten += bytes.length;
        await this.write(bytes);
    }

    /**
     * Starts an entry. Entries are written one after the other: close this one before
     * starting the next.
     *
     * @param name - Path inside the archive, with `/` between folders.
     * @param modified - Modification time stored for the entry. Default: now.
     * @returns The entry's writer.
     * @throws If another entry is open or the archive is finished.
     */
    file(name: string, modified: Date = new Date()): ZipEntryWriter {
        if (this.finished) throw new Error('The archive is finished');
        if (this.open) throw new Error('The previous entry is still open');
        if (this.entries.length >= 0xffff) throw new ZipTooLargeError();
        this.open = true;
        const record: EntryRecord = {
            name: encoder.encode(name),
            crc: 0,
            size: 0,
            offset: this.bytesWritten,
            ...dosDateTime(modified)
        };
        let headerSent = false;
        let closed = false;
        const header = async () => {
            if (headerSent) return;
            headerSent = true;
            const bytes = new Uint8Array(30 + record.name.length);
            const view = new DataView(bytes.buffer);
            view.setUint32(0, 0x04034b50, true);
            view.setUint16(4, VERSION, true);
            view.setUint16(6, FLAGS, true);
            view.setUint16(8, 0, true); // STORE
            view.setUint16(10, record.time, true);
            view.setUint16(12, record.date, true);
            // CRC and sizes: zero here, in the descriptor after the data.
            view.setUint16(26, record.name.length, true);
            bytes.set(record.name, 30);
            await this.emit(bytes);
        };
        return {
            write: async (bytes) => {
                if (closed) throw new Error('The entry is closed');
                await header();
                if (bytes.length === 0) return;
                record.crc = crc32(bytes, record.crc);
                record.size += bytes.length;
                await this.emit(bytes);
            },
            close: async () => {
                if (closed) return;
                await header();
                closed = true;
                const bytes = new Uint8Array(16);
                const view = new DataView(bytes.buffer);
                view.setUint32(0, 0x08074b50, true);
                view.setUint32(4, record.crc, true);
                view.setUint32(8, record.size, true);
                view.setUint32(12, record.size, true);
                await this.emit(bytes);
                this.entries.push(record);
                this.open = false;
            }
        };
    }

    /**
     * Writes the central directory and the end record. Nothing can be added after.
     *
     * @throws If an entry is still open.
     */
    async finish(): Promise<void> {
        if (this.finished) return;
        if (this.open) throw new Error('An entry is still open');
        this.finished = true;
        const start = this.bytesWritten;
        const length = this.entries.reduce((sum, entry) => sum + 46 + entry.name.length, 0);
        const bytes = new Uint8Array(length + 22);
        const view = new DataView(bytes.buffer);
        let at = 0;
        for (const entry of this.entries) {
            view.setUint32(at, 0x02014b50, true);
            // Made on Unix: readers then take the name's bytes as they are (UTF-8).
            view.setUint16(at + 4, (3 << 8) | VERSION, true);
            view.setUint16(at + 6, VERSION, true);
            view.setUint16(at + 8, FLAGS, true);
            view.setUint16(at + 10, 0, true);
            view.setUint16(at + 12, entry.time, true);
            view.setUint16(at + 14, entry.date, true);
            view.setUint32(at + 16, entry.crc, true);
            view.setUint32(at + 20, entry.size, true);
            view.setUint32(at + 24, entry.size, true);
            view.setUint16(at + 28, entry.name.length, true);
            // Extra, comment, disk and internal attributes: zero. A regular file, rw-r--r--.
            view.setUint32(at + 38, (0o100644 << 16) >>> 0, true);
            view.setUint32(at + 42, entry.offset, true);
            bytes.set(entry.name, at + 46);
            at += 46 + entry.name.length;
        }
        view.setUint32(at, 0x06054b50, true);
        view.setUint16(at + 8, this.entries.length, true);
        view.setUint16(at + 10, this.entries.length, true);
        view.setUint32(at + 12, length, true);
        view.setUint32(at + 16, start, true);
        await this.emit(bytes);
    }
}

/** One entry read back by {@link readZip}. */
export interface ZipEntry {
    name: string;
    /** The entry's bytes (a view into the archive). */
    data: Uint8Array;
    /** CRC-32 stored in the central directory. */
    crc: number;
}

/**
 * Reads back an archive written by {@link ZipWriter} (stored entries only), from its
 * central directory. For tests and checks; it does not verify the CRCs.
 *
 * @param archive - The whole archive.
 * @returns The entries in directory order.
 * @throws If the end record or a header is missing, or an entry is compressed.
 */
export function readZip(archive: Uint8Array): ZipEntry[] {
    const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
    let end = archive.length - 22;
    while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end--;
    if (end < 0) throw new Error('No end of central directory record');
    const count = view.getUint16(end + 10, true);
    let at = view.getUint32(end + 16, true);
    const decoder = new TextDecoder();
    const entries: ZipEntry[] = [];
    for (let i = 0; i < count; i++) {
        if (view.getUint32(at, true) !== 0x02014b50) throw new Error('Bad central directory header');
        if (view.getUint16(at + 10, true) !== 0) throw new Error('Compressed entry');
        const crc = view.getUint32(at + 16, true);
        const size = view.getUint32(at + 24, true);
        const nameLength = view.getUint16(at + 28, true);
        const skip = view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
        const offset = view.getUint32(at + 42, true);
        const name = decoder.decode(archive.subarray(at + 46, at + 46 + nameLength));
        if (view.getUint32(offset, true) !== 0x04034b50) throw new Error('Bad local header');
        const dataStart = offset + 30 + view.getUint16(offset + 26, true) + view.getUint16(offset + 28, true);
        entries.push({ name, data: archive.subarray(dataStart, dataStart + size), crc });
        at += 46 + nameLength + skip;
    }
    return entries;
}
