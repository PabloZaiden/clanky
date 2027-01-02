/**
 * Shared direct intent dispatch through canonical authorized operations.
 */
import { z } from "zod";
import { DomainError } from "../domain/domain-error";
import { ControlNavigationActionSchema } from "@/shared/clanky-control";
import { CommandExecRequestSchema } from "@/contracts/schemas/command-execution";
import { directRecord, ControlToolContext } from "./control-tool-context";
import { isReadRecord } from "../client-sdk/collaboration/resource-read";
import { controlDirectSchemas, type DirectToolName } from "./control-tool-contracts";
import { directCompactList, directList, directOverview, directRead, pendingInteractions } from "./control-direct-reads";
import { directCreateChat, directCreateWorkspace } from "./control-direct-creation";

export const ControlNavigationIntentSchema = z.discriminatedUnion("type", [
  ...ControlNavigationActionSchema.options,
  z.object({
    type: z.literal("open_named").describe("Resolve and open a chat, workspace, or host by exact name or ID."),
    kind: z.enum(["chat", "workspace", "host"]).describe("Entity kind to resolve: 'chat', 'workspace', or 'host'."),
    target: z.string().trim().min(1).max(500).describe("Entity ID, exact name, or 'current'."),
    workspace: z.string().trim().min(1).max(500).nullable().describe("Workspace ID or exact name to disambiguate a chat target. Pass null when not filtering by workspace or when kind is not 'chat'."),
  }).strict().describe("Resolve and open a named chat, workspace, or host."),
]).describe(
  "Navigation or sidebar action object discriminated by 'type': open_named, open_chat, open_workspace, open_workspace_file, open_automation, open_terminal, open_execution_host, open_home, open_settings, or sidebar. Supply every field defined for the chosen type.",
);

export function isDirectToolName(name: string): name is DirectToolName {
  return Object.hasOwn(controlDirectSchemas, name);
}

export async function directUiAction(context: ControlToolContext, action: z.infer<typeof ControlNavigationIntentSchema>): Promise<unknown> {
  if (action.type !== "open_named") return await context.options.actions.uiAction(action, context.options.requestId);
  if (action.kind === "host") {
    const host = await context.host(action.target);
    return await context.options.actions.uiAction({
      type: "open_execution_host", kind: host.ref.kind, id: host.id,
    }, context.options.requestId);
  }
  const target = await context.resolve(action.kind, action.target, action.workspace);
  const id = String(target["id"]);
  const canonical = action.kind === "chat" ? { type: "open_chat" as const, chatId: id }
    : { type: "open_workspace" as const, workspaceId: id };
  return await context.options.actions.uiAction(canonical, context.options.requestId);
}

export async function executeDirectControlTool(context: ControlToolContext, name: DirectToolName, args: unknown): Promise<unknown> {
  switch (name) {
    case "clanky_recent_work":
      return await directOverview(context, false, controlDirectSchemas[name].parse(args));
    case "clanky_waiting_work":
      return await directOverview(context, true, controlDirectSchemas[name].parse(args));
    case "clanky_list_chats":
      return await directList(context, controlDirectSchemas[name].parse(args));
    case "clanky_read_chat":
      return await directRead(context, controlDirectSchemas[name].parse(args));
    case "clanky_create_chat":
      return await directCreateChat(context, controlDirectSchemas[name].parse(args));
    case "clanky_create_workspace":
      return await directCreateWorkspace(context, controlDirectSchemas[name].parse(args));
    case "clanky_exec_workspace":
    case "clanky_exec_server": {
      const input = controlDirectSchemas[name].parse(args);
      let operationId: string;
      let parameters: Record<string, string>;
      if ("workspace" in input) {
        operationId = "POST /api/workspaces/:id/exec";
        parameters = { id: String((await context.resolve("workspace", input.workspace))["id"]) };
      } else {
        const host = await context.host(input.host);
        operationId = "POST /api/execution-hosts/:kind/:id/exec";
        parameters = { kind: host.ref.kind, id: host.id };
      }
      const body = CommandExecRequestSchema.parse({
        command: input.command,
        args: input.args,
        ...(input.cwd !== null ? { cwd: input.cwd } : {}),
        ...(input.timeoutMs !== null ? { timeoutMs: input.timeoutMs } : {}),
      });
      return await context.execute({
        operationId,
        parameters,
        body,
        confirmationDescription: input.confirmationDescription,
      });
    }
    case "clanky_list_servers":
    case "clanky_list_workspaces": {
      const input = controlDirectSchemas[name].parse(args);
      return await directCompactList(
        context,
        name === "clanky_list_servers" ? "GET /api/execution-hosts" : "GET /api/workspaces",
        input,
      );
    }
    case "clanky_send_chat_message": {
      const input = controlDirectSchemas[name].parse(args);
      const id = String((await context.resolve("chat", input.target, input.workspace))["id"]);
      return await context.execute({
        operationId: "POST /api/chats/:id/messages", parameters: { id },
        body: { message: input.message, attachments: [] },
      });
    }
    case "clanky_steer_queued_chat_message": {
      const input = controlDirectSchemas[name].parse(args);
      const target = await context.resolve("chat", input.target, input.workspace);
      const id = String(target["id"]);
      const chat = directRecord(await context.readExact("GET /api/chats/:id", { id }));
      const state = directRecord(chat["state"]);
      const rawQueued = state["queuedMessages"];
      if (rawQueued !== undefined && !Array.isArray(rawQueued)) {
        throw new DomainError("voice_operation_response", "The chat returned an invalid queued-message list.");
      }
      const queued = (rawQueued ?? []).map((value: unknown) => {
        const message = directRecord(value);
        if (typeof message["id"] !== "string" || typeof message["content"] !== "string") {
          throw new DomainError("voice_operation_response", "The chat returned an invalid queued message.");
        }
        return {
          id: message["id"],
          content: message["content"],
          draft: message["draft"] === true,
          ...(typeof message["createdAt"] === "string" ? { createdAt: message["createdAt"] } : {}),
        };
      });
      if (new Set(queued.map((message: { id: string }) => message.id)).size !== queued.length) {
        throw new DomainError("voice_operation_response", "The chat returned duplicate queued-message IDs.");
      }
      let selected = input.messageId
        ? queued.find((message: { id: string }) => message.id === input.messageId)
        : undefined;
      if (input.messageId && !selected) {
        throw new DomainError("voice_queued_message_not_found", "That queued message is no longer available.");
      }
      if (!input.messageId) {
        const autoQueued = queued.filter((message: { draft: boolean }) => !message.draft);
        if (!autoQueued.length) {
          throw new DomainError("voice_queued_message_not_found", "The chat has no queued message to steer.");
        }
        if (autoQueued.length > 1) {
          const candidates = autoQueued.slice(-8).map((message: { id: string; content: string; createdAt?: string }) => ({
            messageId: message.id,
            content: message.content.slice(0, 160),
            ...(message.createdAt ? { createdAt: message.createdAt } : {}),
          }));
          throw new DomainError("voice_queued_message_ambiguous", "Choose one queued message before steering.", {
            details: { candidates, omitted: Math.max(0, autoQueued.length - candidates.length) },
          });
        }
        selected = autoQueued[0];
      }
      const result = directRecord(await context.execute({
        operationId: "POST /api/chats/:id/queued-messages/:messageId/steer",
        parameters: { id, messageId: selected!.id },
      }));
      if (result["ok"] !== true) {
        const error = result["data"] && typeof result["data"] === "object"
          && !Array.isArray(result["data"]) ? directRecord(result["data"]) : undefined;
        return context.bounded({
          ok: false,
          ...(typeof result["operationId"] === "string" ? { operationId: result["operationId"] } : {}),
          ...(typeof result["completion"] === "string" ? { completion: result["completion"] } : {}),
          ...(typeof result["status"] === "number" ? { status: result["status"] } : {}),
          ...(typeof result["code"] === "string" ? { code: result["code"] }
            : typeof error?.["error"] === "string" ? { code: error["error"] } : {}),
          ...(typeof result["message"] === "string" ? { message: result["message"] }
            : typeof error?.["message"] === "string" ? { message: error["message"] } : {}),
        });
      }
      const responseValue = result["data"];
      const response = isReadRecord(responseValue) ? responseValue : undefined;
      if (response?.["dataAvailable"] === false) {
        return context.bounded({
          ok: true,
          ...(typeof result["operationId"] === "string" ? { operationId: result["operationId"] } : {}),
          ...(typeof result["completion"] === "string" ? { completion: result["completion"] } : {}),
          ...(typeof result["status"] === "number" ? { status: result["status"] } : {}),
          data: {
            chatId: id,
            ...(typeof target["name"] === "string" ? { chatName: target["name"] } : {}),
            messageId: selected!.id,
            resultCode: typeof response["resultCode"] === "string"
              ? response["resultCode"] : "read_result_requires_targeted_read",
            dataAvailable: false,
            message: typeof response["message"] === "string"
              ? response["message"]
              : "The steering operation succeeded, but its receipt was omitted. Inspect the chat; do not repeat the mutation.",
          },
        });
      }
      const receipt = directRecord(responseValue);
      const admission = directRecord(receipt["admission"]);
      if (receipt["success"] !== true || typeof admission["status"] !== "string" || admission["inputId"] !== selected!.id) {
        throw new DomainError("voice_operation_response", "The queued-message steer returned an invalid admission.");
      }
      return context.bounded({
        ok: true,
        ...(typeof result["operationId"] === "string" ? { operationId: result["operationId"] } : {}),
        ...(typeof result["completion"] === "string" ? { completion: result["completion"] } : {}),
        data: {
          chatId: id,
          ...(typeof target["name"] === "string" ? { chatName: target["name"] } : {}),
          messageId: selected!.id,
          admission: {
            status: admission["status"],
            inputId: admission["inputId"],
            ...(typeof admission["code"] === "string" ? { code: admission["code"] } : {}),
          },
        },
      });
    }
    case "clanky_interrupt_chat": {
      const input = controlDirectSchemas[name].parse(args);
      const id = String((await context.resolve("chat", input.target, input.workspace))["id"]);
      return await context.execute({ operationId: "POST /api/chats/:id/interrupt", parameters: { id }, body: {} });
    }
    case "clanky_update_chat_lifecycle": {
      const input = controlDirectSchemas[name].parse(args);
      const target = await context.resolve("chat", input.target, input.workspace);
      const id = String(target["id"]);
      const chat = directRecord(await context.readExact("GET /api/chats/:id", { id }));
      const config = directRecord(chat["config"]);
      if (config["scope"] !== "workspace") {
        throw new DomainError(
          "voice_chat_lifecycle_unsupported",
          "Live voice lifecycle actions are available only for standalone chats; automation chats are not supported.",
        );
      }
      if (input.action === "mark_done") {
        return await context.execute({
          operationId: "POST /api/chats/:id/done",
          parameters: { id },
        });
      }
      return await context.execute({
        operationId: "DELETE /api/chats/:id",
        parameters: { id },
        confirmationDescription: input.confirmationDescription,
      });
    }
    case "clanky_respond_chat_interaction": {
      const input = controlDirectSchemas[name].parse(args);
      const id = String((await context.resolve("chat", input.target, input.workspace))["id"]);
      if (input.kind === "question" ? !input.answers || input.decision !== null : !input.decision || input.answers !== null) {
        throw new DomainError("voice_interaction_invalid", "Supply answers only for a question, or a decision only for a permission.");
      }
      const pending = pendingInteractions(await context.readExact("GET /api/chats/:id", { id }))
        .filter((item) => item["kind"] === input.kind && (!input.requestId || (item["id"] ?? item["requestId"]) === input.requestId));
      if (pending.length !== 1) throw new DomainError("voice_interaction_ambiguous", "Choose one current pending interaction.", {
        details: { candidates: pending.slice(0, 8).map((item) => ({ kind: item["kind"], requestId: item["id"] ?? item["requestId"] })) },
      });
      const requestId = String(pending[0]!["id"] ?? pending[0]!["requestId"]);
      return await context.execute({
        operationId: `POST /api/chats/:id/${input.kind === "question" ? "questions" : "permissions"}/:requestId`,
        parameters: { id, requestId }, body: input.kind === "question" ? { answers: input.answers } : { decision: input.decision },
        confirmationDescription: input.confirmationDescription,
      });
    }
  }
}
