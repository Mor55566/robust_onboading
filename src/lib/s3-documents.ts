import { createHash } from "node:crypto";
import {
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import {
  fileNameForMime,
  fileNameFromUrl,
  mimeFromContentType,
  originalFormatCloudinaryUrl,
} from "@/lib/cloudinary";
import { buildStorageKey } from "@/lib/storage-key";

/**
 * Documents imported by the onboarding tool live ONLY in S3 (private bucket,
 * served by the main app through /api/files). Nothing is written to
 * Cloudinary and nothing is ever deleted from S3 here.
 */

export class S3ConfigError extends Error {
  constructor(message = "S3 storage is not configured") {
    super(message);
    this.name = "S3ConfigError";
  }
}

export class S3UploadError extends Error {
  readonly retryable: boolean;
  constructor(message: string, options?: { retryable?: boolean }) {
    super(message);
    this.name = "S3UploadError";
    this.retryable = options?.retryable ?? true;
  }
}

export type S3UploadedDocument = {
  file_name: string;
  mime_type: string;
  storage_key: string;
  /** What goes in the legacy NOT NULL storage_url column. */
  storage_url: string;
};

export type DocumentUploadTarget = {
  complexId: string;
  ownerId: string;
  /** Key prefix; documents by default, "tasks" for task/mission images. */
  area?: "documents" | "tasks";
};

const DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_DOCUMENT_BYTES = 100 * 1024 * 1024;
const ATTEMPTS = 3;

let client: S3Client | null = null;

function config() {
  const region = process.env.AWS_REGION?.trim();
  const bucket = process.env.S3_BUCKET?.trim();
  if (!region || !bucket) throw new S3ConfigError();
  return { region, bucket };
}

function s3(): { s3: S3Client; bucket: string } {
  const { region, bucket } = config();
  client ??= new S3Client({ region });
  return { s3: client, bucket };
}

/** The same source URL always maps to the same key, so a retry overwrites
 *  (S3 versioning keeps the old bytes) instead of storing a second copy. */
function stableUuid(seed: string): string {
  const h = createHash("sha256").update(seed).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

async function uploadOne(
  url: string,
  target: DocumentUploadTarget,
): Promise<S3UploadedDocument> {
  // Prefer the original format (a PDF stays a PDF), fall back to the URL as given.
  let response: Response | null = null;
  let downloadedUrl = url;
  const originalUrl = originalFormatCloudinaryUrl(url);
  if (originalUrl && originalUrl !== url) {
    try {
      const original = await fetch(originalUrl, {
        redirect: "follow",
        headers: { Accept: "*/*" },
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
      if (original.ok) {
        response = original;
        downloadedUrl = originalUrl;
      }
    } catch {
      // fall through to the URL as given
    }
  }

  let buffer: Buffer;
  try {
    if (!response) {
      response = await fetch(url, {
        redirect: "follow",
        headers: { Accept: "*/*" },
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
    }
    if (!response.ok) {
      throw new S3UploadError(
        `Could not download file (${response.status}): ${url}`,
        {
          retryable:
            response.status >= 500 ||
            response.status === 408 ||
            response.status === 429,
        },
      );
    }
    buffer = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    if (error instanceof S3UploadError) throw error;
    throw new S3UploadError(`Could not download file: ${url}`);
  }

  if (buffer.byteLength === 0) {
    throw new S3UploadError(`Empty file download: ${url}`, { retryable: false });
  }
  if (buffer.byteLength > MAX_DOCUMENT_BYTES) {
    throw new S3UploadError(`File is larger than 100MB: ${url}`, {
      retryable: false,
    });
  }

  const sourceFileName = fileNameFromUrl(url);
  const mimeType = mimeFromContentType(
    response.headers.get("content-type"),
    sourceFileName,
  );
  const fileName = fileNameForMime(sourceFileName, mimeType);
  const key = buildStorageKey({
    area: target.area ?? "documents",
    complexId: target.complexId,
    ownerId: target.ownerId,
    uuid: stableUuid(`${target.complexId}|${downloadedUrl}`),
    fileName,
  });

  const sha256 = createHash("sha256").update(buffer).digest("base64");
  const { s3: s3Client, bucket } = s3();
  try {
    await s3Client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: buffer,
        ContentType: mimeType,
        ChecksumSHA256: sha256,
      }),
    );
    // Verify what S3 stored before the caller records it in the database.
    const head = await s3Client.send(
      new HeadObjectCommand({ Bucket: bucket, Key: key, ChecksumMode: "ENABLED" }),
    );
    if (
      head.ContentLength !== buffer.byteLength ||
      (head.ChecksumSHA256 && head.ChecksumSHA256 !== sha256)
    ) {
      throw new S3UploadError(`S3 verification failed for ${key}`);
    }
  } catch (error) {
    if (error instanceof S3UploadError) throw error;
    throw new S3UploadError(
      error instanceof Error ? error.message : "S3 upload failed",
    );
  }

  return {
    file_name: fileName,
    mime_type: mimeType,
    storage_key: key,
    storage_url: `s3://${key}`,
  };
}

async function uploadWithRetry(url: string, target: DocumentUploadTarget) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await uploadOne(url, target);
    } catch (error) {
      const retryable = !(error instanceof S3UploadError) || error.retryable;
      if (!retryable || attempt >= ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, 2_000 * attempt));
    }
  }
}

/** Copy source URLs into S3. A failure of any URL rejects (callers retry per row). */
export async function uploadDocumentsFromUrlsToS3(
  items: { url: string; target: DocumentUploadTarget }[],
  options?: { concurrency?: number },
): Promise<Map<string, S3UploadedDocument>> {
  config(); // throws S3ConfigError before any download starts
  const result = new Map<string, S3UploadedDocument>();
  const concurrency = Math.max(1, options?.concurrency ?? 8);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const item = items[next++]!;
      result.set(item.url, await uploadWithRetry(item.url, item.target));
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, () => worker()),
  );
  return result;
}

export type SettledS3Upload =
  | { ok: true; file: { file_name: string; mime_type: string; storage_url: string } }
  | { ok: false; error: unknown };

/**
 * Like uploadDocumentsFromUrlsToS3, but one failing URL doesn't stop the rest:
 * every URL gets its own result, in input order. Only a missing S3 config
 * throws. storage_url gets "s3://<key>"; the insert copies the key into
 * task_attachments.storage_key, which the main app serves through
 * /api/files/ta/<id>.
 */
export async function uploadUrlsToS3Settled(
  urls: string[],
  target: DocumentUploadTarget,
  options?: { concurrency?: number },
): Promise<SettledS3Upload[]> {
  config();
  const results: SettledS3Upload[] = new Array(urls.length);
  const concurrency = Math.max(1, options?.concurrency ?? 8);
  let next = 0;
  async function worker() {
    while (next < urls.length) {
      const index = next++;
      try {
        const file = await uploadWithRetry(urls[index]!, target);
        results[index] = {
          ok: true,
          file: {
            file_name: file.file_name,
            mime_type: file.mime_type,
            storage_url: file.storage_url,
          },
        };
      } catch (error) {
        results[index] = { ok: false, error };
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, urls.length) }, () => worker()),
  );
  return results;
}
