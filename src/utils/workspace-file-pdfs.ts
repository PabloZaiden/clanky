/**
 * PDF file detection for the file explorer.
 */

export type PdfMimeType = "application/pdf";

export function getPdfMimeType(path: string): PdfMimeType | null {
  return path.toLowerCase().endsWith(".pdf") ? "application/pdf" : null;
}
