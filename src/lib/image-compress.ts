import sharp from "sharp";

const COMPRESSIBLE_IMAGE_MIME = /^image\/(jpeg|jpg|pjpeg|png|webp|tiff|bmp|heic|heif|avif)$/i;

export function isCompressibleImageMime(mimeType: string): boolean {
  return COMPRESSIBLE_IMAGE_MIME.test(mimeType);
}

export type ImageLimits = {
  /** Largest file the account accepts. */
  maxBytes: number;
  /** Largest image (width × height) the account accepts. */
  maxPixels: number;
};

/**
 * Make an image fit the account's limits: re-encode it as JPEG and, when it
 * has more pixels than allowed, scale it down to just under that. Stays as
 * large as the limits allow first (plans and scans must stay readable), then
 * steps down size and quality. Keeps the photo's EXIF orientation.
 *
 * Returns the input untouched when it already fits, and null when even the
 * smallest step doesn't fit or the image can't be read.
 */
export async function fitImageToLimits(
  input: Buffer,
  limits: ImageLimits,
): Promise<Buffer | null> {
  let width: number;
  let height: number;
  try {
    const meta = await sharp(input, { failOn: "none", limitInputPixels: false }).metadata();
    if (!meta.width || !meta.height) return null;
    // EXIF orientations 5–8 rotate by 90°, so the output's sides swap.
    const swapped = (meta.orientation ?? 1) >= 5;
    width = swapped ? meta.height : meta.width;
    height = swapped ? meta.width : meta.height;
  } catch {
    return null;
  }

  const pixels = width * height;
  if (input.byteLength <= limits.maxBytes && pixels <= limits.maxPixels) {
    return input;
  }

  // 0.99: stay a little under the pixel cap after rounding.
  const baseScale = Math.min(1, Math.sqrt((limits.maxPixels * 0.99) / pixels));
  const steps = [
    { scale: 1, quality: 85 },
    { scale: 1, quality: 75 },
    { scale: 0.85, quality: 75 },
    { scale: 0.7, quality: 70 },
    { scale: 0.55, quality: 65 },
    { scale: 0.45, quality: 60 },
  ];

  for (const step of steps) {
    const scale = baseScale * step.scale;
    try {
      let pipeline = sharp(input, { failOn: "none", limitInputPixels: false })
        .rotate()
        // Transparent PNGs would turn black as JPEG.
        .flatten({ background: "#ffffff" });
      if (scale < 1) {
        pipeline = pipeline.resize(
          Math.max(1, Math.floor(width * scale)),
          Math.max(1, Math.floor(height * scale)),
          { fit: "inside", withoutEnlargement: true },
        );
      }
      const output = await pipeline
        .jpeg({ quality: step.quality, mozjpeg: true })
        .toBuffer();
      if (output.byteLength <= limits.maxBytes) return output;
    } catch {
      return null;
    }
  }

  return null;
}
