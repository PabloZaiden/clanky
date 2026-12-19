const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);

export const E2E_IMAGE_DATA = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
export const IMAGE_RECEIPT = "E2E image received: image/png; PNG signature OK";
export const JPEG_IMAGE_RECEIPT = "E2E image received: image/jpeg; JPEG signature OK";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateImage(mimeType: unknown, data: unknown): string {
  if ((mimeType !== "image/png" && mimeType !== "image/jpeg") || typeof data !== "string") {
    throw new Error("The E2E provider received an invalid image attachment.");
  }
  const bytes = Buffer.from(data, "base64");
  if (bytes.length === 0 || bytes.toString("base64") !== data) {
    throw new Error("The E2E provider received invalid image data.");
  }
  if (mimeType === "image/png") {
    if (!bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
      throw new Error("The E2E provider received invalid PNG data.");
    }
    return IMAGE_RECEIPT;
  }
  if (!bytes.subarray(0, JPEG_SIGNATURE.length).equals(JPEG_SIGNATURE)) {
    throw new Error("The E2E provider received invalid JPEG data.");
  }
  return JPEG_IMAGE_RECEIPT;
}

export function readCodexImageReceipts(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  return input.flatMap((part) => {
    if (!isRecord(part) || part["type"] !== "image") return [];
    const url = part["url"];
    if (typeof url !== "string") {
      throw new Error("Codex image input must use an inline image data URL.");
    }
    for (const mimeType of ["image/png", "image/jpeg"] as const) {
      const prefix = `data:${mimeType};base64,`;
      if (url.startsWith(prefix)) {
        return [validateImage(mimeType, url.slice(prefix.length))];
      }
    }
    throw new Error("Codex image input must use an inline PNG or JPEG data URL.");
  });
}

export function readCopilotImageReceipts(attachments: unknown): string[] {
  if (!Array.isArray(attachments)) return [];
  return attachments.flatMap((attachment) => {
    if (
      !isRecord(attachment)
      || typeof attachment["mimeType"] !== "string"
      || !attachment["mimeType"].startsWith("image/")
    ) {
      return [];
    }
    if (attachment["type"] !== "blob") {
      throw new Error("Copilot image input must use an inline blob attachment.");
    }
    return [validateImage(attachment["mimeType"], attachment["data"])];
  });
}
