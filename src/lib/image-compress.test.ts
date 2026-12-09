import assert from "node:assert/strict";
import { test } from "node:test";
import sharp from "sharp";
import { fitImageToLimits, isCompressibleImageMime } from "./image-compress";

async function grainyImage(width: number, height: number) {
  const raw = Buffer.alloc(width * height * 3);
  // A gradient with light grain: compresses like a real photo/scan.
  for (let i = 0; i < raw.length; i += 1) {
    const pixel = Math.floor(i / 3);
    raw[i] = ((pixel % width) * 255) / width + (((i * 2654435761) >>> 28) & 7);
  }
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 100 })
    .toBuffer();
}

const roomy = { maxBytes: 100 * 1024 * 1024, maxPixels: 100_000_000 };

test("returns the image untouched when it already fits", async () => {
  const input = await grainyImage(50, 50);
  assert.equal(await fitImageToLimits(input, roomy), input);
});

test("re-encodes a too-large file as a JPEG under the byte limit, same size", async () => {
  const input = await grainyImage(1600, 1200);
  const maxBytes = Math.floor(input.byteLength / 2);
  const output = await fitImageToLimits(input, { ...roomy, maxBytes });
  assert.ok(output);
  assert.ok(output.byteLength <= maxBytes);
  const meta = await sharp(output).metadata();
  assert.equal(meta.format, "jpeg");
  assert.equal(meta.width, 1600);
  assert.equal(meta.height, 1200);
});

test("scales an image with too many pixels down to just under the cap", async () => {
  const input = await grainyImage(2000, 1000);
  const output = await fitImageToLimits(input, { ...roomy, maxPixels: 500_000 });
  assert.ok(output);
  const meta = await sharp(output).metadata();
  assert.ok(meta.width! * meta.height! <= 500_000);
  assert.ok(meta.width! * meta.height! > 450_000);
  assert.ok(Math.abs(meta.width! / meta.height! - 2) < 0.01);
});

test("returns null for bytes that aren't an image", async () => {
  assert.equal(await fitImageToLimits(Buffer.alloc(5000, 1), roomy), null);
});

test("only raster image types are compressible", () => {
  assert.equal(isCompressibleImageMime("image/jpeg"), true);
  assert.equal(isCompressibleImageMime("image/png"), true);
  assert.equal(isCompressibleImageMime("image/gif"), false);
  assert.equal(isCompressibleImageMime("application/pdf"), false);
});
