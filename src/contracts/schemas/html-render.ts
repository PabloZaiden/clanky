import { z } from "zod";
import { HTML_MAX_FIT_HEIGHT } from "@/shared/html-render";

const source = {
  html: z.string().min(1).max(128_000).nullable().describe(
    "Complete self-contained HTML document starting with <!doctype html> or <html>. Pass null when using path; supply exactly one of html or path.",
  ),
  path: z.string().min(1).max(16_384).nullable().describe(
    "Path to an .html or .htm file on the current chat's execution host (relative paths resolve from the chat working directory). Pass null when using html; supply exactly one of html or path.",
  ),
};
export const HtmlRenderInputSchema = z.object({
  ...source,
  title: z.string().trim().min(1).max(200).describe("Short accessible title shown for this HTML artifact (1 to 200 characters)."),
  height: z.number().int().min(80).max(HTML_MAX_FIT_HEIGHT).describe(
    "Estimated initial frame height in CSS pixels (integer from 80 to 20000). The viewer measures and adjusts the live height after render.",
  ),
}).strict();
export type HtmlSource = { html: string | null; path: string | null };
