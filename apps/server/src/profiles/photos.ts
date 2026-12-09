import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { ApiFailure } from '../util.js';

export const maxPhotoBytes = 4 * 1024 * 1024;
const maxSide = 8192;
export const photoMime = /^image\/(?:jpeg|png|webp|gif)$/i;

function rasterFormat(bytes: Buffer) {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png';
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  const gif = bytes.toString('latin1', 0, 6);
  if (gif === 'GIF87a' || gif === 'GIF89a') return 'gif';
}

export async function encodePhoto(bytes: Buffer, mime: string) {
  if (!Buffer.isBuffer(bytes)) throw new ApiFailure(422, 'invalid-image');
  if (bytes.length > maxPhotoBytes) throw new ApiFailure(413, 'image-too-large');
  const format = rasterFormat(bytes);
  if (!format) throw new ApiFailure(422, 'invalid-image');
  if (mime !== 'image/' + format) throw new ApiFailure(415, 'unsupported-image');

  try {
    const image = sharp(bytes, { page: 0, pages: 1, limitInputPixels: maxSide ** 2, failOn: 'warning' });
    const metadata = await image.metadata();
    if (metadata.format !== format) throw new ApiFailure(422, 'invalid-image');
    if (metadata.width > maxSide || metadata.height > maxSide) throw new ApiFailure(413, 'image-too-large');
    // The default output strips all input metadata after applying the orientation.
    const data = await image.autoOrient().resize(256, 256, { fit: 'cover' }).webp({ quality: 82 }).toBuffer();
    return { data, hash: createHash('sha256').update(data).digest('hex').slice(0, 16) };
  } catch (error) {
    if (error instanceof ApiFailure) throw error;
    if (error instanceof Error && /exceeds pixel limit/i.test(error.message)) throw new ApiFailure(413, 'image-too-large');
    throw new ApiFailure(422, 'invalid-image');
  }
}
