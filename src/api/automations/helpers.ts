import { createLogger } from "@pablozaiden/webapp/server";
import { z } from "zod";
import { OmittedReceiptSchema } from "@/contracts/schemas/control";
import { domainErrorResponse } from "../helpers";
import { parseAndValidate } from "../validation";

const log = createLogger("api:automations");

export const authenticated = { auth: "user", sameOrigin: "mutations" } as const;
export const read = { policy: "read" } as const;
export const start = {
  policy: "confirm", reason: "Runs workspace code or prompts with real effects.", completion: "admission",
  receiptSchema: z.union([
    z.object({ id: z.string(), automationId: z.string(), status: z.string() }),
    OmittedReceiptSchema,
  ]),
} as const;

export async function respond(task: () => Promise<unknown>, status = 200): Promise<Response> {
  try {
    const result = await task();
    return result instanceof Response ? result : Response.json(result, { status });
  } catch (error) {
    const response = domainErrorResponse(error, {
      policy: "automations",
      fallback: { error: "automation_operation_failed", message: "Automation operation failed", status: 500 },
    });
    if (response.status >= 500) log.error("Automation operation failed", { error: String(error) });
    return response;
  }
}

export function withBody<T>(req: Request, schema: z.ZodType<T>, action: (data: T) => Promise<unknown>, status = 200) {
  return respond(async () => {
    const parsed = await parseAndValidate(schema, req, { allowEmptyBody: true });
    return parsed.success ? action(parsed.data) : parsed.response;
  }, status);
}
