// Deterministic 64-bit difference hash (dHash) for a grayscale frame.
//
// The image is reduced to a 9x8 luminance grid; each of the 8 rows yields 8
// bits comparing adjacent columns. The result is 16 lowercase hex digits and
// is stable across Node and browser environments (no canvas or DOM needed).

export interface FrameImage {
  readonly width: number;
  readonly height: number;
  readonly pixels: readonly number[];
  readonly bytes?: number;
}

function frameFail(message: string): never {
  throw new TypeError(`frame image ${message}`);
}

function checkFrame(image: unknown): FrameImage {
  if (image === null || typeof image !== 'object' || Array.isArray(image)) frameFail('must be an object');
  const record = image as Record<string, unknown>;
  const width = record.width;
  const height = record.height;
  if (!Number.isInteger(width) || (width as number) < 1) frameFail('width must be a positive integer');
  if (!Number.isInteger(height) || (height as number) < 1) frameFail('height must be a positive integer');
  const pixels = record.pixels;
  if (!Array.isArray(pixels)) frameFail('pixels must be an array');
  const expected = (width as number) * (height as number);
  if (pixels.length !== expected) frameFail(`pixels must have ${expected} entries`);
  for (const value of pixels as readonly unknown[]) {
    if (typeof value !== 'number' || !Number.isFinite(value)) frameFail('pixels must be finite numbers');
  }
  if (record.bytes !== undefined && (!Number.isInteger(record.bytes) || (record.bytes as number) < 0)) {
    frameFail('bytes must be a non-negative integer');
  }
  return image as FrameImage;
}

/** Compute a 64-bit dHash over the 9x8 luminance grid, as 16 hex characters. */
export function dhash(image: FrameImage): string {
  const frame = checkFrame(image);
  const grid: number[][] = [];
  for (let row = 0; row < 8; row += 1) {
    const y = frame.height === 1 ? 0 : Math.min(frame.height - 1, Math.round((row * (frame.height - 1)) / 7));
    const values: number[] = [];
    for (let col = 0; col < 9; col += 1) {
      const x = frame.width === 1 ? 0 : Math.min(frame.width - 1, Math.round((col * (frame.width - 1)) / 8));
      values.push(frame.pixels[y * frame.width + x] as number);
    }
    grid.push(values);
  }
  let hex = '';
  for (const row of grid) {
    let byte = 0;
    for (let col = 0; col < 8; col += 1) {
      const bit = (row[col] as number) > (row[col + 1] as number) ? 1 : 0;
      byte = (byte << 1) | bit;
    }
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

/** Hamming distance between two equal-length lowercase hex digests. */
export function hammingDistance(left: string, right: string): number {
  if (typeof left !== 'string' || typeof right !== 'string') {
    throw new TypeError('hamming distance needs two hex strings');
  }
  if (!/^[0-9a-f]+$/.test(left) || !/^[0-9a-f]+$/.test(right) || left.length !== right.length || left.length % 2 !== 0) {
    throw new TypeError('hamming distance needs equal-length even lowercase hex strings');
  }
  let distance = 0;
  for (let index = 0; index < left.length; index += 1) {
    let diff = Number.parseInt(left[index] as string, 16) ^ Number.parseInt(right[index] as string, 16);
    while (diff !== 0) {
      distance += diff & 1;
      diff >>= 1;
    }
  }
  return distance;
}
