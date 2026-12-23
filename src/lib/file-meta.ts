// File names, MIME types and source-URL helpers for imported files.

export type UploadedFile = {
  file_name: string;
  mime_type: string;
  storage_url: string;
};

export function fileNameFromUrl(url: string): string {
  try {
    const pathname = new URL(url).pathname;
    const base = pathname.split("/").pop() || "attachment";
    return decodeURIComponent(base.split("?")[0] || base) || "attachment";
  } catch {
    return "attachment";
  }
}

export function mimeFromContentType(contentType: string | null, fileName: string): string {
  const mime = contentType?.split(";")[0]?.trim().toLowerCase();
  if (mime && mime !== "application/octet-stream") return mime;
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".jpeg") || lower.endsWith(".jpg")) return "image/jpeg";
  if (lower.endsWith(".pdf")) return "application/pdf";
  const extension = lower.match(/\.([a-z0-9]+)$/)?.[1];
  const byExtension = Object.entries(EXTENSION_BY_MIME).find(
    ([, ext]) => ext === `.${extension}`,
  )?.[0];
  if (byExtension) return byExtension;
  if (extension === "csv") return "text/csv";
  if (extension && extension !== "jpg" && extension !== "jpeg") {
    return "application/octet-stream";
  }
  return "image/jpeg";
}

const EXTENSION_BY_MIME: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "image/bmp": ".bmp",
  "image/tiff": ".tiff",
  "image/svg+xml": ".svg",
  "application/pdf": ".pdf",
  "application/msword": ".doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.ms-excel": ".xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.ms-powerpoint": ".ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
  "application/zip": ".zip",
  "text/plain": ".txt",
  "text/csv": ".csv",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
};

/**
 * Give a file name the extension of its real format, so a PDF that the
 * source page only showed as a ".jpg" preview is saved as "name.pdf".
 */
export function fileNameForMime(fileName: string, mimeType: string): string {
  const extension = EXTENSION_BY_MIME[mimeType.trim().toLowerCase()];
  if (!extension) return fileName;
  const current = fileName.match(/\.[a-z0-9]+$/i)?.[0]?.toLowerCase() ?? "";
  if (current === extension) return fileName;
  if (extension === ".jpg" && current === ".jpeg") return fileName;
  if (extension === ".tiff" && current === ".tif") return fileName;
  const base = current ? fileName.slice(0, -current.length) : fileName;
  return `${base || "file"}${extension}`;
}

/**
 * The URL of a Cloudinary image/video asset in its ORIGINAL format.
 *
 * Exports read attachment URLs from preview thumbnails, and Cloudinary serves
 * those as ".jpg" even when the asset is a PDF (or PNG, HEIC…): the extension
 * of a Cloudinary image URL picks the delivered format. Dropping the extension
 * (and any transformation) makes Cloudinary deliver the asset as uploaded.
 * Returns null when the URL is not a Cloudinary image/video delivery URL.
 */
export function originalFormatCloudinaryUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (!/(^|\.)cloudinary\.com$/i.test(parsed.hostname)) return null;
    // Video thumbnails (".../video/upload/c_fill,h_60,w_60/x.jpeg") are
    // also previews: without the extension Cloudinary serves the video.
    const match = parsed.pathname.match(/^(.*\/(?:image|video)\/upload\/)(.+)$/i);
    if (!match) return null;
    const segments = match[2]!.split("/").filter(Boolean);
    // Drop transformation segments (e.g. "c_fill,h_60,w_60") before the
    // version / public id; keep "v123" version segments and folders.
    const isTransformation = (segment: string) =>
      segment
        .split(",")
        .every((part) =>
          /^(a|ac|af|ar|b|bo|br|c|co|cs|d|dl|dn|dpr|du|e|eo|f|fl|fn|fps|g|h|ki|l|o|p|pg|q|r|so|sp|t|u|vc|vs|w|x|y|z)_[^,]+$/i.test(part),
        );
    while (segments.length > 1 && isTransformation(segments[0]!)) {
      segments.shift();
    }
    const last = segments[segments.length - 1]!;
    const withoutExtension = last.replace(/\.[a-z0-9]+$/i, "");
    if (!withoutExtension) return null;
    segments[segments.length - 1] = withoutExtension;
    parsed.pathname = `${match[1]}${segments.join("/")}`;
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return null;
  }
}
