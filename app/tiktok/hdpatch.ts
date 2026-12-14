// Container-only "original quality" patch for TikTok uploads.
//
// The picture and sound are not re-encoded and no frames are added or removed.
// Only the MP4/MOV header is rewritten:
//   1. Bitrate declarations: in every btrt box bufferSizeDB = 0 and
//      maxBitrate = avgBitrate; in every esds DecoderConfigDescriptor
//      maxBitrate = avgBitrate.
//   2. The last 4 audio samples are re-pointed to a small trailing mdat that
//      holds 4 tiny 15-byte AAC frames (an AAC program_config_element), so the
//      last few milliseconds of sound are replaced by silence-like frames.
//   3. Layout: ftyp, then the new moov (fast start), then every original
//      top-level box in order; the old moov stays in place renamed to 'free'.
//      Chunk offsets are rewritten for the new positions.
//
// Only the moov box is read into memory; the media data is passed through as
// Blob slices, so large phone files work.

const TAIL_N = 4;
const RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
const CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "edts", "dinf", "udta", "mvex"]);

const tailFrame = (sfi: number) =>
  Uint8Array.from([0xa0, 0x80 | ((sfi & 15) << 3), 0x00, 0x40, 0x01, 0x28, 0x00, 0x64, 0x00, 0x00, 0x03, 0x50, 0x00, 0x00, 0x38]);

type Node = { type: string; hdr: number; start: number; end: number; kids?: Node[] };
type Top = { type: string; start: number; end: number };

const fourcc = (b: Uint8Array, o: number) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

function cat(parts: Uint8Array[]) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let i = 0;
  for (const p of parts) {
    out.set(p, i);
    i += p.length;
  }
  return out;
}

function box(type: string, ...content: Uint8Array[]) {
  const body = cat(content);
  const out = new Uint8Array(8 + body.length);
  new DataView(out.buffer).setUint32(0, out.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i) & 255;
  out.set(body, 8);
  return out;
}

function u32(n: number) {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n);
  return out;
}

function tree(b: Uint8Array, start: number, end: number): Node[] {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const out: Node[] = [];
  let o = start;
  while (o + 8 <= end) {
    let size = dv.getUint32(o);
    const type = fourcc(b, o + 4);
    let hdr = 8;
    if (size === 1) {
      size = Number(dv.getBigUint64(o + 8));
      hdr = 16;
    } else if (size === 0) size = end - o;
    if (size < hdr || o + size > end) break;
    const n: Node = { type, hdr, start: o, end: o + size };
    if (CONTAINERS.has(type)) n.kids = tree(b, o + hdr, o + size);
    out.push(n);
    o += size;
  }
  return out;
}

const find = (kids: Node[] | undefined, t: string) => (kids ?? []).find((k) => k.type === t);

function emit(b: Uint8Array, n: Node, swap: Map<Node, Uint8Array>): Uint8Array {
  const s = swap.get(n);
  if (s) return s;
  if (!n.kids) return b.subarray(n.start, n.end);
  const parts = n.kids.map((k) => emit(b, k, swap));
  const lastEnd = n.kids.length ? n.kids[n.kids.length - 1].end : n.start + n.hdr;
  if (lastEnd < n.end) parts.push(b.subarray(lastEnd, n.end));
  return box(n.type, ...parts);
}

async function readTop(file: Blob): Promise<Top[]> {
  const tops: Top[] = [];
  let off = 0;
  while (off + 8 <= file.size) {
    const h = new DataView(await file.slice(off, off + 16).arrayBuffer());
    let size = h.getUint32(0);
    const type = String.fromCharCode(h.getUint8(4), h.getUint8(5), h.getUint8(6), h.getUint8(7));
    let hdr = 8;
    if (size === 1) {
      size = Number(h.getBigUint64(8));
      hdr = 16;
    } else if (size === 0) size = file.size - off;
    if (size < hdr || off + size > file.size) throw new Error("TRUNCATED");
    tops.push({ type, start: off, end: off + size });
    off += size;
  }
  return tops;
}

/** Step 1: patch bitrate fields inside the given stsd boxes, in place. Returns the AAC sampling-frequency index if found. */
function patchBitrates(b: Uint8Array, stsds: Node[]): number | undefined {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let sfi: number | undefined;
  for (const s of stsds) {
    for (let o = s.start + 16; o + 8 <= s.end; o++) {
      const t = fourcc(b, o + 4);
      const size = dv.getUint32(o);
      if (t === "btrt" && size === 20 && o + 20 <= s.end) {
        const avg = dv.getUint32(o + 16);
        dv.setUint32(o + 8, 0);
        dv.setUint32(o + 12, avg);
        o += 19;
      } else if (t === "esds" && size >= 20 && o + size <= s.end && b[o + 8] === 0) {
        const end = o + size;
        let p = o + 12;
        const len = () => {
          let n = 0;
          for (let k = 0; k < 4 && p < end; k++) {
            const c = b[p++];
            n = (n << 7) | (c & 127);
            if (!(c & 128)) break;
          }
          return n;
        };
        if (b[p] !== 0x03) continue;
        p++;
        len();
        p += 2;
        const fl = b[p++];
        if (fl & 0x80) p += 2;
        if (fl & 0x40) p += 1 + b[p];
        if (fl & 0x20) p += 2;
        if (b[p] !== 0x04) continue;
        p++;
        len();
        const q = p + 2; // after objectTypeIndication + streamType byte; bufferSizeDB(3), max(4), avg(4)
        if (q + 11 > end) continue;
        dv.setUint32(q + 3, dv.getUint32(q + 7));
        p = q + 11;
        if (b[p] === 0x05) {
          p++;
          len();
          if (p + 1 < end && b[p] >> 3 !== 31) {
            const f = ((b[p] & 7) << 1) | (b[p + 1] >> 7);
            if (f < 13) sfi = f;
          }
        }
        o = end - 1;
      }
    }
  }
  return sfi;
}

type Track = { handler: string; rate: number; stbl: Node; chunk: Node; offs: number[]; stsd?: Node; keep?: number };

/** True if the file already ends with the patch's trailing mdat. */
export async function isHdPatched(file: Blob) {
  if (file.size < 68) return false;
  const t = new Uint8Array(await file.slice(file.size - 68).arrayBuffer());
  return fourcc(t, 4) === "mdat" && new DataView(t.buffer).getUint32(0) === 68 && t[8] === 0xa0 && t[22] === 0x38 && t[23] === 0xa0;
}

export type HdPatchInfo = { audioTail: boolean; sampleRateIndex: number };

export async function hdPatch(file: Blob): Promise<{ blob: Blob; info: HdPatchInfo }> {
  const tops = await readTop(file);
  const moovTop = tops.find((t) => t.type === "moov");
  if (!moovTop) throw new Error("NO_MOOV");
  if (moovTop.end - moovTop.start > 256 * 1024 * 1024) throw new Error("MOOV_TOO_BIG");
  const ftypTop = tops.find((t) => t.type === "ftyp");
  const b = new Uint8Array(await file.slice(moovTop.start, moovTop.end).arrayBuffer());
  const dv = new DataView(b.buffer);
  const moov = tree(b, 0, b.length)[0];

  const tracks: Track[] = [];
  for (const t of moov.kids!.filter((k) => k.type === "trak")) {
    const mdia = find(t.kids, "mdia");
    const minf = find(mdia?.kids, "minf");
    const stbl = find(minf?.kids, "stbl");
    const hdlr = find(mdia?.kids, "hdlr");
    if (!stbl || !hdlr) continue;
    const chunk = find(stbl.kids, "stco") ?? find(stbl.kids, "co64");
    if (!chunk) continue;
    const base = chunk.start + chunk.hdr;
    const cnt = dv.getUint32(base + 4);
    const offs = new Array<number>(cnt);
    for (let i = 0; i < cnt; i++) {
      offs[i] = chunk.type === "stco" ? dv.getUint32(base + 8 + i * 4) : Number(dv.getBigUint64(base + 8 + i * 8));
    }
    const mdhd = find(mdia!.kids, "mdhd");
    const rate = mdhd ? dv.getUint32(mdhd.start + mdhd.hdr + (b[mdhd.start + mdhd.hdr] ? 20 : 12)) : 0;
    tracks.push({ handler: fourcc(b, hdlr.start + hdlr.hdr + 8), rate, stbl, chunk, offs, stsd: find(stbl.kids, "stsd") });
  }
  if (!tracks.some((r) => r.handler === "vide")) throw new Error("NO_VIDEO_TRACK");

  // 1) bitrates (also lands in the old moov that becomes 'free')
  const audio = tracks.find((r) => r.handler === "soun");
  let sfi = patchBitrates(b, tracks.map((r) => r.stsd).filter((s): s is Node => !!s));
  if (sfi === undefined && audio) {
    const i = RATES.indexOf(audio.rate);
    sfi = i < 0 ? 4 : i;
  }
  sfi ??= 4;
  const oldFree = b.slice();
  oldFree.set([0x66, 0x72, 0x65, 0x65], 4); // 'free'

  // 2) last audio samples -> a new chunk in a trailing mdat
  const swap = new Map<Node, Uint8Array>();
  let tail: Uint8Array | null = null;
  if (audio && audio.offs.length) {
    const st = audio.stbl.kids;
    const stszN = find(st, "stsz");
    const stscN = find(st, "stsc");
    if (stszN && stscN) {
      const zb = stszN.start + stszN.hdr;
      const constSize = dv.getUint32(zb + 4);
      const n = dv.getUint32(zb + 8);
      if (n > TAIL_N) {
        const sizes = new Array<number>(n);
        for (let i = 0; i < n; i++) sizes[i] = constSize || dv.getUint32(zb + 12 + i * 4);
        const sb = stscN.start + stscN.hdr;
        const stsc: number[][] = [];
        for (let i = 0, c = dv.getUint32(sb + 4); i < c; i++) {
          stsc.push([dv.getUint32(sb + 8 + i * 12), dv.getUint32(sb + 12 + i * 12), dv.getUint32(sb + 16 + i * 12)]);
        }
        const nc = audio.offs.length;
        const per = new Array<number>(nc).fill(0);
        const sdi = new Array<number>(nc).fill(1);
        for (let e = 0; e < stsc.length; e++) {
          const from = stsc[e][0] - 1;
          const to = e + 1 < stsc.length ? stsc[e + 1][0] - 1 : nc;
          for (let c = from; c < to && c < nc; c++) {
            per[c] = stsc[e][1];
            sdi[c] = stsc[e][2];
          }
        }
        const lastSdi = sdi[nc - 1];
        let left = TAIL_N;
        let c = nc - 1;
        while (left > 0 && c >= 0) {
          const take = Math.min(left, per[c]);
          per[c] -= take;
          left -= take;
          if (per[c] === 0) c--;
        }
        const keep = c < 0 ? 0 : per[c] > 0 ? c + 1 : c;
        const counts = per.slice(0, keep).concat([TAIL_N]);
        const sdis = sdi.slice(0, keep).concat([lastSdi]);
        const rows: number[][] = [];
        for (let i = 0; i < counts.length; i++) {
          const last = rows[rows.length - 1];
          if (!last || last[1] !== counts[i] || last[2] !== sdis[i]) rows.push([i + 1, counts[i], sdis[i]]);
        }
        swap.set(stscN, box("stsc", u32(0), u32(rows.length), ...rows.map((r) => cat(r.map(u32)))));
        const tab = new Uint8Array(n * 4);
        const tv = new DataView(tab.buffer);
        for (let i = 0; i < n; i++) tv.setUint32(i * 4, i >= n - TAIL_N ? 15 : sizes[i]);
        swap.set(stszN, box("stsz", u32(0), u32(0), u32(n), tab));
        audio.keep = keep;
        const fr = tailFrame(sfi);
        tail = cat(Array.from({ length: TAIL_N }, () => fr));
      }
    }
  }

  // 3) layout: ftyp, new moov, then every other top-level box (old moov as 'free'), then the tail mdat
  const others = tops.filter((t) => t !== ftypTop);
  const ftypLen = ftypTop ? ftypTop.end - ftypTop.start : 0;
  const build = (moovLen: number) => {
    let pos = ftypLen + moovLen;
    const map = others.map((t) => {
      const m = { t, at: pos };
      pos += t.end - t.start;
      return m;
    });
    const tailOff = pos + 8;
    const remap = (off: number) => {
      const m = map.find((m) => off >= m.t.start && off < m.t.end);
      if (!m) throw new Error("OFFSET_OUTSIDE_FILE");
      return m.at + (off - m.t.start);
    };
    for (const r of tracks) {
      let list = r.offs;
      if (r === audio && tail) list = list.slice(0, r.keep);
      list = list.map(remap);
      if (r === audio && tail) list.push(tailOff);
      const big = r.chunk.type === "co64" || list.some((o) => o > 0xffffffff);
      const tab = new Uint8Array(list.length * (big ? 8 : 4));
      const tv = new DataView(tab.buffer);
      list.forEach((o, i) => (big ? tv.setBigUint64(i * 8, BigInt(o)) : tv.setUint32(i * 4, o)));
      swap.set(r.chunk, box(big ? "co64" : "stco", u32(0), u32(list.length), tab));
    }
    return emit(b, moov, swap);
  };
  let m = build(b.length);
  for (let k = 0; k < 4; k++) {
    const m2 = build(m.length);
    const done = m2.length === m.length;
    m = m2;
    if (done) break;
  }

  const parts: BlobPart[] = [];
  if (ftypTop) parts.push(file.slice(ftypTop.start, ftypTop.end));
  parts.push(m as Uint8Array<ArrayBuffer>);
  for (const t of others) parts.push(t === moovTop ? (oldFree as Uint8Array<ArrayBuffer>) : file.slice(t.start, t.end));
  if (tail) parts.push(box("mdat", tail) as Uint8Array<ArrayBuffer>);
  return { blob: new Blob(parts, { type: "video/mp4" }), info: { audioTail: !!tail, sampleRateIndex: sfi } };
}

/**
 * "Smooth" mode: divides the movie and every track timescale and duration by
 * `div`, in place. Frames and samples are untouched; players show the clip
 * `div` times longer. Used for 60/120 fps clips (div = round(fps / 30)).
 */
export async function timescalePatch(file: Blob, div: number): Promise<Blob> {
  const tops = await readTop(file);
  const moovTop = tops.find((t) => t.type === "moov");
  if (!moovTop) throw new Error("NO_MOOV");
  const b = new Uint8Array(await file.slice(moovTop.start, moovTop.end).arrayBuffer());
  const dv = new DataView(b.buffer);
  const fix = (n: Node | undefined) => {
    if (!n) return;
    const v = b[n.start + n.hdr];
    const tsOff = n.start + n.hdr + (v === 1 ? 20 : 12);
    dv.setUint32(tsOff, Math.max(1, Math.floor(dv.getUint32(tsOff) / div)));
    if (v === 1) dv.setBigUint64(tsOff + 4, dv.getBigUint64(tsOff + 4) / BigInt(div));
    else dv.setUint32(tsOff + 4, Math.floor(dv.getUint32(tsOff + 4) / div));
  };
  const moov = tree(b, 0, b.length)[0];
  fix(find(moov.kids, "mvhd"));
  for (const t of moov.kids!.filter((k) => k.type === "trak")) fix(find(find(t.kids, "mdia")?.kids, "mdhd"));
  return new Blob([file.slice(0, moovTop.start), b as Uint8Array<ArrayBuffer>, file.slice(moovTop.end)], { type: "video/mp4" });
}
