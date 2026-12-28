// Storage on the phone (IndexedDB), photo metadata and the 16-bit TIFF writer.

/* ---------- storage ---------- */

let dbp;
function db() {
  return dbp ||= new Promise((ok, no) => {
    const r = indexedDB.open('satin', 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('roll', { keyPath: 'id', autoIncrement: true });
      r.result.createObjectStore('looks', { keyPath: 'id' });
    };
    r.onsuccess = () => ok(r.result);
    r.onerror = () => { dbp = null; no(r.error); };
  });
}
async function run(store, mode, f) {
  const d = await db();
  return new Promise((ok, no) => {
    const t = d.transaction(store, mode), q = f(t.objectStore(store));
    t.oncomplete = () => ok(q?.result);
    t.onerror = t.onabort = () => no(t.error || new Error('Storage is full'));
  });
}
export const store = {
  add: (s, v) => run(s, 'readwrite', o => o.add(v)),
  put: (s, v) => run(s, 'readwrite', o => o.put(v)),
  all: s => run(s, 'readonly', o => o.getAll()),
  del: (s, ids) => run(s, 'readwrite', o => { for (const id of ids) o.delete(id); }),
};

/* ---------- photo metadata ---------- */

const two = n => String(n).padStart(2, '0');
export const exifDate = d => `${d.getFullYear()}:${two(d.getMonth() + 1)}:${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
const zone = d => { const m = -d.getTimezoneOffset(); return (m < 0 ? '-' : '+') + two(Math.floor(Math.abs(m) / 60)) + ':' + two(Math.abs(m) % 60); };
const ascii = s => new TextEncoder().encode(s.normalize('NFKD').replace(/[^\x20-\x7e]/g, '') + '\0');

// Builds a TIFF directory. entries: [tag, type, values|bytes]; type 2 text, 3 short, 4 long, 5 rational.
function ifd(entries, at) {
  entries.sort((a, b) => a[0] - b[0]);
  const size = { 2: 1, 3: 2, 4: 4, 5: 8 }, head = 2 + entries.length * 12 + 4;
  let extra = 0;
  const items = entries.map(([tag, type, v]) => {
    const n = v.length, bytes = n * size[type], off = bytes > 4 ? extra : -1;
    if (bytes > 4) extra += bytes + (bytes & 1);
    return { tag, type, v, n, off };
  });
  const buf = new DataView(new ArrayBuffer(head + extra));
  buf.setUint16(0, items.length, true);
  items.forEach((e, i) => {
    const p = 2 + i * 12;
    buf.setUint16(p, e.tag, true);
    buf.setUint16(p + 2, e.type, true);
    buf.setUint32(p + 4, e.n, true);
    let q = p + 8;
    if (e.off >= 0) { buf.setUint32(p + 8, at + head + e.off, true); q = head + e.off; }
    for (const x of e.v) {
      if (e.type === 2) buf.setUint8(q++, x);
      else if (e.type === 3) { buf.setUint16(q, x, true); q += 2; }
      else if (e.type === 4) { buf.setUint32(q, x, true); q += 4; }
      else { buf.setUint32(q, x[0], true); buf.setUint32(q + 4, x[1], true); q += 8; }
    }
  });
  return new Uint8Array(buf.buffer);
}
const HEADER = new Uint8Array([0x49, 0x49, 42, 0, 8, 0, 0, 0]);

function metaEntries(m) {
  const main = [
    [0x010e, 2, ascii(m.note)], [0x0131, 2, ascii('Satin')], [0x0132, 2, ascii(exifDate(m.date))], [0x0112, 3, [1]],
  ];
  const sub = [
    [0x9003, 2, ascii(exifDate(m.date))], [0x9004, 2, ascii(exifDate(m.date))], [0x9010, 2, ascii(zone(m.date))], [0x9011, 2, ascii(zone(m.date))],
  ];
  if (m.seconds) sub.push([0x829a, 5, [[Math.round(m.seconds * 1000), 1000]]]);
  if (m.focal) sub.push([0xa405, 3, [m.focal]]);
  return { main, sub };
}

// Adds capture date, look and lens to a JPEG so Photos files it under the right day.
export async function addExif(blob, m) {
  const { main, sub } = metaEntries(m);
  main.push([0x8769, 4, [0]]);
  const len = ifd(main, 8).length;
  main.find(e => e[0] === 0x8769)[2] = [8 + len];
  const a = ifd(main, 8), b = ifd(sub, 8 + a.length), size = 2 + 6 + 8 + a.length + b.length;
  const app1 = new Uint8Array([0xff, 0xe1, size >> 8, size & 255, 0x45, 0x78, 0x69, 0x66, 0, 0]);
  return new Blob([blob.slice(0, 2), app1, HEADER, a, b, blob.slice(2)], { type: 'image/jpeg' });
}

// 16-bit RGB TIFF from big rows of RGB values.
export function tiff16(rgb, w, h, m) {
  const { main } = metaEntries(m);
  main.push([0x0100, 4, [w]], [0x0101, 4, [h]], [0x0102, 3, [16, 16, 16]], [0x0103, 3, [1]], [0x0106, 3, [2]],
    [0x0111, 4, [0]], [0x0115, 3, [3]], [0x0116, 4, [h]], [0x0117, 4, [rgb.byteLength]], [0x011c, 3, [1]], [0x0153, 3, [1, 1, 1]]);
  const len = ifd(main, 8).length;
  main.find(e => e[0] === 0x0111)[2] = [8 + len];
  return new Blob([HEADER, ifd(main, 8), rgb], { type: 'image/tiff' });
}

/* ---------- handing files to the phone ---------- */

// Returns 'saved', 'cancelled' or throws with a message for the person.
export async function saveFiles(files) {
  const claude = window.claude?.use ? await window.claude.use('downloads').catch(() => null) : null;
  if (claude) {
    try { for (const f of files) await claude.save({ filename: f.name, data: f }); return 'saved'; }
    catch { return 'cancelled'; }
  }
  if (navigator.canShare?.({ files })) {
    try { await navigator.share({ files }); return 'saved'; }
    catch (e) {
      if (e.name === 'AbortError') return 'cancelled';
      throw new Error('The share sheet did not open. Try saving fewer at a time.');
    }
  }
  for (const f of files) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(f);
    a.download = f.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }
  return 'saved';
}
