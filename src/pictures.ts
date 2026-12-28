import { guessMimeType } from "./checksum.ts";

const EXTENSION_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/heic": "heic",
};

export function pictureExtensionForData(data: Buffer): string | undefined {
  return EXTENSION_BY_MIME[guessMimeType(data)];
}

/** Send a neutral, language-independent name whose extension matches the detected content. */
export function neutralPictureName(data: Buffer): string {
  const extension = pictureExtensionForData(data);
  return extension ? `Picture.${extension}` : "Picture.png";
}
