import { Clipboard, Picker, type PasteEvent } from "nsh";
import { Workspace } from "nsp-native";
import type { ImageAttachment } from "../pi/types";

export const MAX_IMAGE_ATTACHMENTS = 6;
export const MAX_IMAGE_BYTES = 12 * 1024 * 1024;

const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
let imageSeq = 0;

function nextImageId(): string {
  return `img-${Date.now().toString(36)}-${++imageSeq}`;
}

/** Pure-JS base64 encoder compatible with QuickJS/LLRT without Node `Buffer`. */
export function bytesToBase64(bytes: Uint8Array): string {
  const len = bytes.length;
  if (len === 0) return "";
  const chunks: string[] = [];
  const step = 12_000; // Multiple of 3 bytes for clean chunking
  for (let start = 0; start < len; start += step) {
    const end = Math.min(len, start + step);
    let out = "";
    for (let i = start; i < end; i += 3) {
      const a = bytes[i];
      const b = i + 1 < end ? bytes[i + 1] : 0;
      const c = i + 2 < end ? bytes[i + 2] : 0;
      const triple = (a << 16) | (b << 8) | c;
      out += B64_CHARS[(triple >> 18) & 0x3f];
      out += B64_CHARS[(triple >> 12) & 0x3f];
      out += i + 1 < end ? B64_CHARS[(triple >> 6) & 0x3f] : "=";
      out += i + 2 < end ? B64_CHARS[triple & 0x3f] : "=";
    }
    chunks.push(out);
  }
  return chunks.join("");
}

function sniffMimeFromBytes(bytes: Uint8Array, fallbackType?: string, fileName?: string): string | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (fallbackType && /^image\/(png|jpeg|jpg|gif|webp)$/i.test(fallbackType)) {
    return fallbackType.toLowerCase() === "image/jpg" ? "image/jpeg" : fallbackType.toLowerCase();
  }
  const lower = (fileName || "").toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".webp")) return "image/webp";
  return null;
}

export function isImageUri(uri: string, mimeHint?: string): boolean {
  if (mimeHint && mimeHint.toLowerCase().startsWith("image/")) return true;
  return /\.(png|jpe?g|gif|webp)(?:[?#].*)?$/i.test(uri);
}

/** Converts a browser/NSH `File` (from `onPaste`, `Picker.pickImages`, or `onFileDrop`) to an `ImageAttachment`. */
export async function imageAttachmentFromFile(file: File): Promise<ImageAttachment | null> {
  if (file.size > MAX_IMAGE_BYTES) return null;
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) return null;
  const mimeType = sniffMimeFromBytes(bytes, file.type, file.name);
  if (!mimeType) return null;
  const data = bytesToBase64(bytes);
  const ext = mimeType.split("/")[1] || "png";
  return {
    id: nextImageId(),
    name: file.name?.trim() || `pasted-image.${ext}`,
    mimeType,
    data,
    previewUri: `data:${mimeType};base64,${data}`,
    sizeBytes: bytes.length,
  };
}

/** Reads local `file://` URIs via `Workspace.readImageFile` into `ImageAttachment`s. */
export function imageAttachmentsFromUris(
  uris: string[],
  mimeTypes: string[] = [],
): { added: ImageAttachment[]; errors: string[] } {
  const added: ImageAttachment[] = [];
  const errors: string[] = [];
  for (let i = 0; i < uris.length; i++) {
    const uri = uris[i];
    if (!isImageUri(uri, mimeTypes[i])) continue;
    try {
      const res = Workspace.readImageFile(uri, MAX_IMAGE_BYTES);
      added.push({
        id: nextImageId(),
        name: res.name,
        mimeType: res.mimeType,
        data: res.base64,
        previewUri: `data:${res.mimeType};base64,${res.base64}`,
        sizeBytes: res.sizeBytes,
      });
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  return { added, errors };
}

/** Extracts any pasted image files or image file URIs from `<Input onPaste={...} />`. */
export async function imageAttachmentsFromPaste(
  e: PasteEvent,
): Promise<{ added: ImageAttachment[]; errors: string[] }> {
  const added: ImageAttachment[] = [];
  const errors: string[] = [];

  if (e.tooLarge && e.tooLarge.length > 0) {
    errors.push(`Skipped oversized image: ${e.tooLarge[0].name}`);
  }

  for (const file of e.files ?? []) {
    try {
      const att = await imageAttachmentFromFile(file);
      if (att) added.push(att);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  if (added.length === 0 && e.uris && e.uris.length > 0) {
    const fromUris = imageAttachmentsFromUris(e.uris);
    added.push(...fromUris.added);
    errors.push(...fromUris.errors);
  }

  return { added, errors };
}

/** Extracts dropped image files or local image URIs from `<View onFileDrop={...} />`. */
export async function imageAttachmentsFromDrop(e: {
  uris: string[];
  mimeTypes: string[];
  files: { file: File | null; name: string; type: string; size: number; status: "read" | "tooLarge" }[];
}): Promise<{ added: ImageAttachment[]; errors: string[] }> {
  const added: ImageAttachment[] = [];
  const errors: string[] = [];

  for (const item of e.files ?? []) {
    if (item.status === "tooLarge") {
      errors.push(`Image too large: ${item.name}`);
      continue;
    }
    if (!item.file) continue;
    try {
      const att = await imageAttachmentFromFile(item.file);
      if (att) added.push(att);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  if (e.uris && e.uris.length > 0) {
    const fromUris = imageAttachmentsFromUris(e.uris, e.mimeTypes);
    added.push(...fromUris.added);
    errors.push(...fromUris.errors);
  }

  return { added, errors };
}

/** Opens the OS native image picker (scales large photos smoothly to <=2048px). */
export async function pickImageAttachments(
  remainingSlots = MAX_IMAGE_ATTACHMENTS,
): Promise<{ added: ImageAttachment[]; errors: string[] }> {
  if (remainingSlots <= 0) return { added: [], errors: [] };
  const added: ImageAttachment[] = [];
  const errors: string[] = [];
  try {
    const picked = await Picker.pickImages({
      multiple: remainingSlots > 1,
      limit: remainingSlots,
      maxDimension: 2048,
      quality: 0.9,
      format: "compatible",
    });
    for (const item of picked) {
      const att = await imageAttachmentFromFile(item.file);
      if (att) added.push(att);
    }
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }
  return { added, errors };
}

/** Reads an image directly from the system clipboard if present (fallback helper). */
export async function readClipboardImageAttachment(): Promise<ImageAttachment | null> {
  try {
    const clip = await Clipboard.readImage();
    if (!clip?.url) return null;
    const res = await fetch(clip.url);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) return null;
    const mimeType = sniffMimeFromBytes(bytes, res.headers.get("content-type") ?? undefined) ?? "image/png";
    const data = bytesToBase64(bytes);
    const ext = mimeType.split("/")[1] || "png";
    return {
      id: nextImageId(),
      name: `clipboard.${ext}`,
      mimeType,
      data,
      previewUri: `data:${mimeType};base64,${data}`,
      sizeBytes: bytes.length,
    };
  } catch {
    return null;
  }
}

/** Maps UI `ImageAttachment`s to Pi's canonical RPC `ImageContent[]` schema. */
export function toPiRpcImages(
  images: ImageAttachment[],
): Array<{ type: "image"; data: string; mimeType: string }> {
  return images.map((img) => ({
    type: "image",
    data: img.data,
    mimeType: img.mimeType,
  }));
}

export function formatImageSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
