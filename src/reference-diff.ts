// Concern: GY-5107 — how far a candidate page's screenshot differs from a goal's approved
// reference design. Both are decoded PNGs (what a browser screenshot writes: 8-bit RGB or RGBA, not
// interlaced); each is averaged into 32 px cells and compared cell by cell, so fonts and
// anti-aliasing that differ pixel by pixel are not a difference, while a panel, picture or block
// of another colour is. Pure: no browser and no file.
import { inflateSync } from 'node:zlib';

export interface Raster { width: number; height: number; rgb: Uint8Array }

const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** An 8-bit RGB or RGBA PNG that is not interlaced, as three channels per pixel; anything else is refused. */
export function decodePng(bytes: Uint8Array): Raster {
  if (!signature.every((byte, at) => bytes[at] === byte)) throw new Error('the file is not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, width = 0, height = 0, channels = 0;
  const idat: Uint8Array[] = [];
  while (at + 12 <= bytes.length) {
    const length = view.getUint32(at), type = String.fromCharCode(bytes[at + 4]!, bytes[at + 5]!, bytes[at + 6]!, bytes[at + 7]!);
    const data = bytes.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8); height = view.getUint32(at + 12);
      const depth = data[8], colour = data[9], interlace = data[12];
      if (depth !== 8 || (colour !== 2 && colour !== 6) || interlace !== 0) throw new Error(`the PNG is ${depth}-bit colour type ${colour}${interlace ? ', interlaced' : ''}; a browser screenshot is 8-bit RGB or RGBA`);
      channels = colour === 6 ? 4 : 3;
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    at += 12 + length;
  }
  if (!width || !height || !idat.length) throw new Error('the PNG holds no image');
  const raw = inflateSync(Buffer.concat(idat.map(part => Buffer.from(part.buffer, part.byteOffset, part.byteLength))));
  const bpp = channels, stride = width * bpp, rgb = new Uint8Array(width * height * 3);
  let previous = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const start = y * (stride + 1), filter = raw[start]!;
    const line = raw.subarray(start + 1, start + 1 + stride);
    const row = filter === 0 ? line : new Uint8Array(stride);
    if (filter !== 0) for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? row[i - bpp]! : 0, b = previous[i]!, c = i >= bpp ? previous[i - bpp]! : 0;
      let value = line[i]!;
      if (filter === 1) value += a;
      else if (filter === 2) value += b;
      else if (filter === 3) value += (a + b) >> 1;
      else { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); value += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      row[i] = value & 255;
    }
    for (let x = 0, r = y * width * 3, s = 0; x < width; x++, r += 3, s += bpp) { rgb[r] = row[s]!; rgb[r + 1] = row[s + 1]!; rgb[r + 2] = row[s + 2]!; }
    previous = row;
  }
  return { width, height, rgb };
}

export interface CellDifference {
  /** The share of the reference's cells that differ, from 0 to 1. */
  share: number;
  /** Bands of the reference's height ("20–40%" of the page) where most cells differ. */
  bands: string[];
}

/** The mean colour of the rectangle [x0, x1) × [y0, y1) of a raster. */
function mean(image: Raster, x0: number, y0: number, x1: number, y1: number): [number, number, number] {
  let red = 0, green = 0, blue = 0;
  for (let y = y0; y < y1; y++) for (let at = (y * image.width + x0) * 3, end = (y * image.width + x1) * 3; at < end; at += 3) { red += image.rgb[at]!; green += image.rgb[at + 1]!; blue += image.rgb[at + 2]!; }
  const count = (x1 - x0) * (y1 - y0);
  return [red / count, green / count, blue / count];
}

/**
 * How much of `reference` the `candidate` page does not show. Each 32 px cell of the reference
 * differs when its mean colour is more than `tolerance` off the candidate's at the same place,
 * or when the candidate does not reach it (a shorter page). The reference's extent is what
 * counts: a page that carries more below the reference's end is not different for it.
 */
export function cellDifference(reference: Raster, candidate: Raster, cell = 32, tolerance = 64): CellDifference {
  const columns = Math.ceil(reference.width / cell), rows = Math.ceil(reference.height / cell);
  if (!columns || !rows) return { share: 1, bands: [] };
  const perRow = new Uint16Array(rows);
  for (let row = 0; row < rows; row++) for (let column = 0; column < columns; column++) {
    const x0 = column * cell, y0 = row * cell, x1 = Math.min(x0 + cell, reference.width), y1 = Math.min(y0 + cell, reference.height);
    if (x1 > candidate.width || y1 > candidate.height) { perRow[row]++; continue; }
    const a = mean(reference, x0, y0, x1, y1), b = mean(candidate, x0, y0, x1, y1);
    if (Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2])) > tolerance) perRow[row]++;
  }
  let differing = 0;
  for (const count of perRow) differing += count;
  const bands: string[] = [];
  let open = -1;
  for (let tenth = 0; tenth < 10; tenth++) {
    const from = Math.floor(tenth * rows / 10), to = Math.min(rows, Math.max(from + 1, Math.floor((tenth + 1) * rows / 10)));
    let bandDiffering = 0;
    for (let row = from; row < to; row++) bandDiffering += perRow[row]!;
    const mostly = bandDiffering > (to - from) * columns / 2;
    if (mostly && open < 0) open = tenth;
    if (!mostly && open >= 0) { bands.push(`${open * 10}–${tenth * 10}%`); open = -1; }
  }
  if (open >= 0) bands.push(`${open * 10}–100%`);
  return { share: differing / (columns * rows), bands };
}
