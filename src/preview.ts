export type FilePreview = {
  path: string;
  content: string;
  size: number;
  kind: "text" | "image" | "audio" | "video" | "unsupported";
  dataUrl?: string;
  message?: string;
  sha256?: string;
};

export const TEXT_PREVIEW_LIMIT = 256 * 1024;
export const MEDIA_PREVIEW_LIMIT = 20 * 1024 * 1024;

const mediaTypes: Record<string, [FilePreview["kind"], string]> = {
  png: ["image", "image/png"], jpg: ["image", "image/jpeg"], jpeg: ["image", "image/jpeg"],
  gif: ["image", "image/gif"], webp: ["image", "image/webp"], avif: ["image", "image/avif"],
  bmp: ["image", "image/bmp"], ico: ["image", "image/x-icon"], svg: ["image", "image/svg+xml"],
  mp3: ["audio", "audio/mpeg"], wav: ["audio", "audio/wav"], ogg: ["audio", "audio/ogg"],
  oga: ["audio", "audio/ogg"], flac: ["audio", "audio/flac"], m4a: ["audio", "audio/mp4"],
  mp4: ["video", "video/mp4"], webm: ["video", "video/webm"], ogv: ["video", "video/ogg"],
  mov: ["video", "video/quicktime"],
};

export function previewLimit(path: string): number {
  return Object.hasOwn(mediaTypes, path.split(".").pop()!.toLowerCase()) ? MEDIA_PREVIEW_LIMIT : TEXT_PREVIEW_LIMIT;
}

export function unavailablePreview(path: string, size: number, message: string): FilePreview {
  return { path, size, content: "", kind: "unsupported", message };
}

export function filePreview(path: string, bytes: Buffer, openingHint = "Скачайте файл для открытия."): FilePreview {
  const extension = path.split(".").pop()!.toLowerCase();
  const media = Object.hasOwn(mediaTypes, extension) ? mediaTypes[extension] : undefined;
  const limit = previewLimit(path);
  if (bytes.length > limit) return unavailablePreview(path, bytes.length, `Файл превышает лимит просмотра (${limit / 1024 / 1024} МБ). ${openingHint}`);
  if (media) return { path, size: bytes.length, kind: media[0], content: "", dataUrl: `data:${media[1]};base64,${bytes.toString("base64")}` };
  if (bytes.includes(0) || /^(pdf|zip|rar|7z|gz|bz2|xz|tar|exe|dll|woff2?|ttf|otf|docx?|xlsx?|pptx?|psd|tiff?|heic)$/.test(extension)) return unavailablePreview(path, bytes.length, `Для этого формата просмотр недоступен. ${openingHint}`);
  try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { return unavailablePreview(path, bytes.length, `Файл использует кодировку, отличную от UTF-8. ${openingHint}`); }
  return { path, size: bytes.length, kind: "text", content: bytes.toString("utf8") };
}
