// A ZIP with no compression, written as one Blob made of the files' own Blobs. WAV barely shrinks, and
// this way the browser holds each loop once (JSZip held every loop several times over while it built
// the file). Sizes are 32-bit, so a ZIP stays under 4 GB: a song's loops are far below that, and past
// a limit of the format it throws instead of writing a file nobody can open.

export interface ZipEntry {
  readonly name: Uint8Array<ArrayBuffer>;
  readonly crc: number;
  readonly body: Blob;
}

let table: Uint32Array | null = null;
function crc32(bytes: Uint8Array): number {
  if (!table) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = table[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** Little-endian fields: [value, bytes] pairs. Throws on a value its field cannot hold. */
function record(fields: readonly (readonly [number, 2 | 4])[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(fields.reduce((n, [, size]) => n + size, 0));
  const view = new DataView(out.buffer);
  let at = 0;
  for (const [value, size] of fields) {
    if (value > (size === 2 ? 0xffff : 0xffffffff)) throw new Error(`too big for a ZIP: ${value} in ${size} bytes`);
    if (size === 2) view.setUint16(at, value, true);
    else view.setUint32(at, value, true);
    at += size;
  }
  return out;
}

/** One file. Its bytes are read once, for the checksum, and then let go. */
export async function zipEntry(name: string, body: Blob): Promise<ZipEntry> {
  return { name: new TextEncoder().encode(name), crc: crc32(new Uint8Array(await body.arrayBuffer())), body };
}

export function zipFile(entries: readonly ZipEntry[], now: Date = new Date()): Blob {
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const parts: BlobPart[] = [];
  const directory: Uint8Array<ArrayBuffer>[] = [];
  let at = 0;
  let directorySize = 0;
  for (const e of entries) {
    // version 2.0, UTF-8 names (bit 11), stored, then time, date, checksum, both sizes, name length, no extra field
    const common = [[20, 2], [0x0800, 2], [0, 2], [time, 2], [date, 2], [e.crc, 4], [e.body.size, 4], [e.body.size, 4], [e.name.length, 2], [0, 2]] as const;
    const local = record([[0x04034b50, 4], ...common]);
    parts.push(local, e.name, e.body);
    // made by version 2.0, the same fields, no comment, disk 0, no attributes, where the file starts
    const central = record([[0x02014b50, 4], [20, 2], ...common, [0, 2], [0, 2], [0, 2], [0, 4], [at, 4]]);
    directory.push(central, e.name);
    directorySize += central.length + e.name.length;
    at += local.length + e.name.length + e.body.size;
  }
  const end = record([[0x06054b50, 4], [0, 2], [0, 2], [entries.length, 2], [entries.length, 2], [directorySize, 4], [at, 4], [0, 2]]);
  return new Blob([...parts, ...directory, end], { type: 'application/zip' });
}
