import { z, ZodError } from "zod";
import type { ErrorResponse } from "@/contracts";

export type ValidationResult<T> =
  | { success: true; data: T }
  | { success: false; response: Response };

export interface ParseAndValidateOptions {
  allowEmptyBody?: boolean;
  maxBodyBytes?: number;
}

export function validateRequest<T>(
  schema: z.ZodType<T>,
  body: unknown
): ValidationResult<T> {
  const result = schema.safeParse(body);
  if (!result.success) {
    return { success: false, response: validationErrorResponse(result.error) };
  }
  return { success: true, data: result.data };
}

function formatZodError(error: ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.join(".");
      if (path) {
        return `${path}: ${issue.message}`;
      }
      return issue.message;
    })
    .join("; ");
}

function validationErrorResponse(error: ZodError): Response {
  const body: ErrorResponse = {
    error: "validation_error",
    message: formatZodError(error),
  };
  return Response.json(body, { status: 400 });
}

function invalidJsonResponse(): Response {
  const body: ErrorResponse = {
    error: "invalid_json",
    message: "Request body must be valid JSON",
  };
  return Response.json(body, { status: 400 });
}

function requestBodyTooLargeResponse(): Response {
  const body: ErrorResponse = {
    error: "request_body_too_large",
    message: "Request body exceeds the supported size limit.",
  };
  return Response.json(body, { status: 413 });
}

async function readRequestBody(req: Request, maxBodyBytes?: number): Promise<string | Response> {
  if (maxBodyBytes === undefined) return await req.text();
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 0) {
    throw new Error("maxBodyBytes must be a non-negative safe integer.");
  }
  const contentLength = req.headers.get("content-length");
  if (contentLength !== null) {
    const declaredBytes = Number(contentLength);
    if (Number.isSafeInteger(declaredBytes) && declaredBytes > maxBodyBytes) {
      return requestBodyTooLargeResponse();
    }
  }

  const reader = req.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      byteLength += value.byteLength;
      if (byteLength > maxBodyBytes) {
        await reader.cancel();
        return requestBodyTooLargeResponse();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

export async function parseAndValidate<T>(
  schema: z.ZodType<T>,
  req: Request,
  options?: ParseAndValidateOptions,
): Promise<ValidationResult<T>> {
  let rawBody: string;
  try {
    const read = await readRequestBody(req, options?.maxBodyBytes);
    if (read instanceof Response) return { success: false, response: read };
    rawBody = read;
  } catch {
    return { success: false, response: invalidJsonResponse() };
  }

  if (rawBody.trim() === "") {
    if (!options?.allowEmptyBody) {
      return { success: false, response: invalidJsonResponse() };
    }
    return validateRequest(schema, {});
  }

  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return { success: false, response: invalidJsonResponse() };
  }

  return validateRequest(schema, body);
}
