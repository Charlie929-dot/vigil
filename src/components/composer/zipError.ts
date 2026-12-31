// Adapted from T3 Code 1c9911bd, packages/client-runtime/src/zip (MIT, see LICENSE.txt).
const CODES = [
  "file-too-large",
  "archive-too-many-entries",
  "archive-path-too-long",
  "archive-expanded-too-large",
  "password-required",
  "password-incorrect",
  "encryption-unsupported",
  "zip-unreadable",
  "zip64-unsupported",
  "zip64-damaged",
  "zip-directory-damaged",
] as const;

export type ZipErrorCode = (typeof CODES)[number];

export class ZipError extends Error {
  constructor({ code }: { code: ZipErrorCode }) {
    super(code === "password-required" ? "暂不支持加密文档预览。" : "压缩文件损坏或超过预览限制。");
  }
}
