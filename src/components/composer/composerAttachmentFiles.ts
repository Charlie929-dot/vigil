// Adapted from T3 Code 1c9911bd (MIT, see LICENSE.txt).
import { isSvgAttachment } from './image';
import { isImageFile } from '../GoalAttachments';

function classifyComposerAttachmentFile(file: File): "file" | "image" | "unsupported-image" {
  if (isDngFile(file) || isSvgAttachment({ name: file.name, mimeType: file.type })) return "file";
  return isImageFile(file) ? "image" : "file";
}

function isDngFile(file: Pick<File, "name" | "type">): boolean {
  const mimeType = file.type.split(";", 1)[0]?.trim().toLowerCase();
  return (
    file.name.toLowerCase().endsWith(".dng") ||
    mimeType === "image/dng" ||
    mimeType === "image/x-dng" ||
    mimeType === "image/x-adobe-dng"
  );
}

export function clipboardHtmlImageContent(html: string): "only-image" | "image-and-text" | "none" {
  if (html.length === 0) return "none";
  const body = new DOMParser().parseFromString(html, "text/html").body;
  if (body.querySelector("img") === null) return "none";
  return (body.textContent ?? "").trim().length === 0 ? "only-image" : "image-and-text";
}

function isPastedImageFile(file: File): boolean {
  const classification = classifyComposerAttachmentFile(file);
  return classification === "image" || classification === "unsupported-image";
}

/**
 * macOS Universal Clipboard fetches a photo from the phone on demand, so a first paste can offer
 * only an image Chromium cannot read yet: an item with no file, or an empty file.
 */
export function clipboardImageNotReady(input: {
  readonly types: ReadonlyArray<string>;
  readonly files: ReadonlyArray<File>;
  readonly folders: ReadonlyArray<File>;
  readonly unreadyImages: number;
}): boolean {
  // Text, HTML and links beside the image paste as usual.
  if (input.types.some((type) => type !== "Files") || input.folders.length > 0) return false;
  if (input.files.length === 0) return input.unreadyImages > 0;
  return input.files.every(
    (file) => file.size === 0 && classifyComposerAttachmentFile(file) === "image",
  );
}

/** The images of a message copied with its text: they attach while the text pastes as text. */
export function imagesToAttachBesidePastedText(input: {
  readonly files: ReadonlyArray<File>;
  readonly plainText: string;
  readonly bypassAutoAttachment?: boolean;
  readonly htmlHasImageAndText: boolean;
}): File[] {
  if (input.bypassAutoAttachment || input.plainText.length === 0 || !input.htmlHasImageAndText) {
    return [];
  }
  return input.files.filter(isPastedImageFile);
}

export function shouldHandleComposerAttachmentPaste(input: {
  readonly files: ReadonlyArray<File>;
  readonly plainText: string;
  readonly bypassAutoAttachment?: boolean;
  readonly htmlIsOnlyImage?: boolean;
}): boolean {
  // Paste as Text keeps the text even when the source also put an image of it on the clipboard.
  if (input.bypassAutoAttachment && input.plainText.length > 0) return false;
  if (
    input.files.some(
      (file) => isDngFile(file) || isSvgAttachment({ name: file.name, mimeType: file.type }),
    )
  ) {
    return true;
  }
  const hasImage = input.files.some(isPastedImageFile);
  if (input.plainText.length === 0) {
    return hasImage || input.files.some((file) => classifyComposerAttachmentFile(file) === "file");
  }
  // Rich text sources (Word, Pages) add a picture of the text. Copy Image adds the image URL as
  // text beside an <img>, and a Finder copy adds the file names.
  const lines = input.plainText.split(/\r?\n/).filter((line) => line.length > 0);
  if (lines.length === 0) return hasImage;
  const names = new Set(input.files.map((file) => file.name));
  if (lines.every((line) => names.has(line))) return true;
  return hasImage && input.htmlIsOnlyImage === true;
}
