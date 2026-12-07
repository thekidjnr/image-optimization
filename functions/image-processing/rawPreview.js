// Lenslyst: previews for camera RAW files. sharp can't read RAW, but nearly every camera stores a
// finished JPEG inside the RAW file (what Lightroom and Photo Mechanic show before they render),
// usually full size. This finds the largest one and makes it upright, so a RAW photo is resized
// like any JPEG: tiles, lightbox, covers, the saved master. No decoding, only reading the file.
//
// The JPEGs are found by their structure, not per format: scan for a JPEG start, walk its
// segments to its frame size and its end. That covers TIFF-based RAWs (CR2, NEF, ARW, DNG, ORF,
// RW2, PEF), Canon CR3, Fuji RAF and the rest alike. Lossless JPEG (the sensor data itself in CR2
// and many DNGs) is skipped: sharp can't read it and it isn't a picture yet.

const RAW_KEY = /\.(cr2|cr3|crw|nef|nrw|arw|srf|sr2|raf|orf|raw|rw2|rwl|dng|pef|x3f|3fr|iiq|erf|mef|mos|kdc|dcr|srw)$/i;

/** Whether this key is a camera RAW file (by its extension, which the server keeps on every key) */
const isRawKey = (key) => RAW_KEY.test(key);

const SOI = Buffer.from([0xff, 0xd8, 0xff]);
const EOI = Buffer.from([0xff, 0xd9]);
// Baseline, extended and progressive: the ones that are finished pictures sharp can read
const PICTURE_FRAMES = new Set([0xc0, 0xc1, 0xc2]);
const isFrame = (m) => m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;
// Smaller than this is a thumbnail, not worth showing large
const MIN_SIDE = 320;
const MAX_SEGMENTS = 200;

/**
 * The JPEG starting at `start`: { start, end, width, height, picture }, or null when the bytes
 * there only look like the start of one. `picture` is false for lossless and the like.
 */
function readJpeg(buf, start) {
  let p = start + 2;
  let frame = null;
  for (let n = 0; n < MAX_SEGMENTS && p + 4 <= buf.length; n++) {
    if (buf[p] !== 0xff) return null;
    let marker = buf[p + 1];
    // Fill bytes before a marker
    while (marker === 0xff && p + 2 < buf.length) marker = buf[++p + 1];
    if (marker === 0xd9) return null; // ended before any image data
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      p += 2;
      continue;
    }
    const length = buf.readUInt16BE(p + 2);
    if (length < 2 || p + 2 + length > buf.length) return null;
    if (isFrame(marker) && length >= 8) {
      frame = {
        marker,
        height: buf.readUInt16BE(p + 5),
        width: buf.readUInt16BE(p + 7),
        components: buf[p + 9],
      };
    }
    if (marker === 0xda) {
      // Image data until the end marker: inside it every 0xFF is followed by 0x00 or a restart
      // marker, and between a progressive JPEG's scans only other markers, never the end one
      if (!frame) return null;
      const end = buf.indexOf(EOI, p + 2 + length);
      if (end === -1) return null;
      const picture =
        PICTURE_FRAMES.has(frame.marker) && (frame.components === 3 || frame.components === 1) && frame.width >= MIN_SIDE && frame.height >= MIN_SIDE;
      return { start, end: end + 2, width: frame.width, height: frame.height, picture };
    }
    p += 2 + length;
  }
  return null;
}

/** Every finished JPEG inside the file, largest first */
function embeddedJpegs(buf) {
  const found = [];
  let i = 0;
  while ((i = buf.indexOf(SOI, i)) !== -1) {
    const jpeg = readJpeg(buf, i);
    if (!jpeg) {
      i += 2;
      continue;
    }
    if (jpeg.picture) found.push(jpeg);
    // Past it: a JPEG's own thumbnail (in its EXIF) is smaller, and its image data is no place
    // to look for another
    i = jpeg.end;
  }
  return found.sort((a, b) => b.width * b.height - a.width * a.height);
}

/** The orientation tag (0x0112) of a TIFF structure starting at `base`, or null */
function tiffOrientation(buf, base) {
  if (base < 0 || base + 8 > buf.length) return null;
  const order = buf.toString("latin1", base, base + 2);
  if (order !== "II" && order !== "MM") return null;
  const le = order === "II";
  const u16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
  const u32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
  const ifd = base + u32(base + 4);
  if (ifd + 2 > buf.length) return null;
  const count = u16(ifd);
  if (count > 1000) return null;
  for (let e = 0; e < count; e++) {
    const entry = ifd + 2 + e * 12;
    if (entry + 12 > buf.length) return null;
    if (u16(entry) === 0x0112) {
      const value = u16(entry + 8);
      return value >= 1 && value <= 8 ? value : null;
    }
  }
  return null;
}

/**
 * How the camera was held, from the RAW itself (the embedded JPEG often carries no EXIF of its
 * own). TIFF-based RAWs keep it in their first directory; Canon CR3 in its CMT1 box. Null when
 * the file doesn't say (Fuji RAF: its JPEG has its own EXIF, which sharp reads).
 */
function rawOrientation(buf) {
  const fromTiff = tiffOrientation(buf, 0);
  if (fromTiff) return fromTiff;
  if (buf.toString("latin1", 4, 8) === "ftyp") {
    const head = buf.subarray(0, Math.min(buf.length, 1024 * 1024));
    const cmt1 = head.indexOf("CMT1", 0, "latin1");
    if (cmt1 !== -1) return tiffOrientation(buf, cmt1 + 4);
  }
  return null;
}

// EXIF orientation as sharp operations (sharp rotates first, then flips, whatever the call order)
const ORIENT_OPS = {
  2: { flop: true },
  3: { angle: 180 },
  4: { flip: true },
  5: { angle: 90, flop: true },
  6: { angle: 90 },
  7: { angle: 270, flop: true },
  8: { angle: 270 },
};

/**
 * The RAW's preview as an upright JPEG (Buffer), or null when it holds none sharp can read.
 * `Sharp` is passed in so this file needs nothing installed to be tested.
 */
async function rawPreview(Sharp, input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const fromRaw = rawOrientation(buf);
  for (const jpeg of embeddedJpegs(buf)) {
    const body = buf.subarray(jpeg.start, jpeg.end);
    let meta;
    try {
      meta = await Sharp(body).metadata();
    } catch {
      continue; // looked like a JPEG, isn't one sharp can read: try the next
    }
    // The RAW's own tag wins: it's what the camera recorded, and what Lightroom goes by
    const orientation = fromRaw ?? meta.orientation ?? 1;
    // Upright and nothing in its EXIF to turn it again: as it is, no re-encoding
    if (orientation === 1 && (meta.orientation ?? 1) === 1) return Buffer.from(body);
    const ops = ORIENT_OPS[orientation] ?? {};
    let image = Sharp(body);
    if (ops.angle) image = image.rotate(ops.angle);
    if (ops.flip) image = image.flip();
    if (ops.flop) image = image.flop();
    // Written without metadata, so its old orientation tag can't turn it a second time
    return image.jpeg({ quality: 92 }).toBuffer();
  }
  return null;
}

module.exports = { isRawKey, rawPreview, embeddedJpegs, rawOrientation };
