/**
 * Catalog-backed operation discovery and safe, transport-neutral execution.
 */

import { z } from "zod";
import { findRouteCatalogEntry, resolveRouteOperation, type RouteCatalogEntry, type EffectiveRouteAutomationMetadata } from "@/platform/server";
import { buildCompiledRoutePath, compileRoutePatterns, routeSchemaToJsonSchema, type HttpMethod } from "@pablozaiden/webapp/server";
import { DomainError } from "../domain/domain-error";
import { contentReadPage, readBytes, readRevision, DEFAULT_READ_BYTES } from "../client-sdk/collaboration/resource-read";
import type { ExecuteOperationInput } from "@/contracts/schemas/control";
import { isRestartableAutomaticWorkspace } from "@/shared/workspace";

export const CONTROL_READ_BYTES = DEFAULT_READ_BYTES;
// Leave room for JSON escaping inside the existing Live output envelope.
const OPERATION_INDEX_BYTES = 24_000;

export interface OperationRequest {
  method: HttpMethod;
  path: string;
  body?: unknown;
  headers?: Readonly<Record<string, string>>;
  signal: AbortSignal;
  files?: OperationFiles;
}

export interface OperationFiles {
  body?: unknown;
  headers?: Readonly<Record<string, string>>;
  raw: boolean;
  contentType?: string;
  requestBody: (signal: AbortSignal) => Promise<ReadableStream<Uint8Array> | undefined>;
  responseFile: boolean;
  saveResponse: (body: ReadableStream<Uint8Array> | null, options: {
    ok: boolean; status: number; contentType: string | null; signal: AbortSignal;
  }) => Promise<Omit<OperationResult, "operationId" | "completion">>;
  release: () => Promise<void>;
}

export interface OperationResult {
  ok: boolean;
  operationId: string;
  status?: number;
  completion: "completed" | "admission" | "not_executed" | "outcome_unknown";
  data?: unknown;
  code?: string;
  message?: string;
}

export interface OperationAuthority {
  allows: (entry: RouteCatalogEntry, method: HttpMethod) => boolean;
  request: (request: OperationRequest) => Promise<Omit<OperationResult, "operationId" | "completion">>;
  refresh: (next: OperationAuthority) => void;
  release: () => void;
  validate?: (operation: PreparedOperation, signal: AbortSignal) => Promise<void>;
  automationFor?: (entry: RouteCatalogEntry, method: HttpMethod) => EffectiveRouteAutomationMetadata;
  prepareFiles?: (input: ExecuteOperationInput, automation: EffectiveRouteAutomationMetadata, signal: AbortSignal) => Promise<OperationFiles>;
}

type OperationMetadata = Omit<ReturnType<typeof resolveRouteOperation>, "automation"> & {
  automation: EffectiveRouteAutomationMetadata;
};
export interface PreparedOperation {
  id: string;
  entry: RouteCatalogEntry;
  metadata: OperationMetadata;
  method: HttpMethod;
  path: string;
  body?: unknown;
  parameters: Readonly<Record<string, string>>;
  input: ExecuteOperationInput;
  files?: OperationFiles;
}

function namedValues(values: ExecuteOperationInput["query"]): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  for (const { name, value } of values) {
    if (Object.hasOwn(result, name)) throw new DomainError("voice_operation_invalid", `Duplicate input: ${name}`);
    result[name] = value;
  }
  return result;
}

function executableSchema(schema: unknown): z.ZodType | undefined {
  if (schema === undefined || schema === null) return undefined;
  if (!(schema instanceof z.ZodType)) {
    throw new DomainError("voice_operation_contract", "This operation has no executable input validator.");
  }
  return schema;
}

function assertPublicInputs(schema: z.ZodType | undefined, input: unknown, hidden: readonly string[] = []): void {
  let object: unknown = schema;
  while (object instanceof z.ZodDefault || object instanceof z.ZodOptional) object = object.unwrap();
  if (!(object instanceof z.ZodObject)) {
    if (hidden.length) throw new DomainError("voice_operation_contract", "Hidden inputs require an object contract.");
    return;
  }
  const shape = object.shape;
  if (input && typeof input === "object" && !Array.isArray(input)
    && Object.keys(input).some((name) => hidden.includes(name) || !Object.hasOwn(shape, name))) {
    throw new DomainError("voice_operation_invalid", "Supply only the documented public inputs.");
  }
}

function publicSchema(schema: unknown, hidden: readonly string[] = []): Record<string, unknown> | undefined {
  const validator = executableSchema(schema);
  assertPublicInputs(validator, undefined, hidden);
  const json = routeSchemaToJsonSchema(validator);
  if (!json || json["type"] !== "object") return json;
  const properties = json["properties"];
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) {
    throw new DomainError("voice_operation_contract", "The operation has no object input description.");
  }
  return {
    ...json,
    properties: Object.fromEntries(Object.entries(properties).filter(([name]) => !hidden.includes(name))),
    ...(Array.isArray(json["required"]) ? { required: json["required"].filter((name) => !hidden.includes(name)) } : {}),
    additionalProperties: false,
  };
}

export function executionAutomationFor(entry: RouteCatalogEntry, method: HttpMethod): EffectiveRouteAutomationMetadata {
  const automation = resolveRouteOperation(entry, method).automation;
  const execution = automation.execution;
  return execution && execution.policy !== "excluded"
    ? { ...automation, policy: execution.policy, execution }
    : { ...automation, execution: undefined };
}

function operationContract(entry: RouteCatalogEntry, metadata: OperationMetadata) {
  const { automation, method } = metadata;
  const response = automation.receiptSchema ?? metadata.responseSchema;
  return {
    operationId: `${method} ${entry.path}`,
    description: metadata.description,
    policy: automation.policy,
    completion: automation.completion ?? "completed",
    parameters: compileRoutePatterns(entry.path, entry.cliPath).api.captures.map(({ name }) => name),
    querySchema: publicSchema(metadata.querySchema, automation.hiddenQuery),
    requestSchema: publicSchema(metadata.requestSchema, automation.hiddenInputs),
    ...(response ? { responseSchema: routeSchemaToJsonSchema(executableSchema(response), { io: "output" }) } : {}),
    ...(automation.execution?.requestFormat === "raw" ? { bodyFileRequired: true } : {}),
    ...(automation.execution?.requestHeaders?.length ? { requestHeaders: automation.execution.requestHeaders } : {}),
    ...(automation.execution?.responseFormat === "file" ? { responseFileRequired: true } : {}),
    method,
  };
}

/** Static authoring contracts only. Listing and dispatch still require a live authority. */
export function* executionContracts(catalog: readonly RouteCatalogEntry[]) {
  for (const entry of catalog) {
    for (const method of entry.methods) {
      const automation = executionAutomationFor(entry, method);
      if (automation.policy === "excluded") continue;
      const metadata = resolveRouteOperation(entry, method);
      yield {
        ...operationContract(entry, { ...metadata, automation }),
        path: entry.path,
        bodyOptional: executableSchema(metadata.requestSchema)?.safeParse(undefined).success,
      };
    }
  }
}

export class ClankyOperationService {
  private readonly operations = new Map<string, { entry: RouteCatalogEntry; method: HttpMethod }>();

  constructor(private readonly catalog: readonly RouteCatalogEntry[]) {
    for (const entry of catalog) {
      for (const method of entry.methods) {
        const automation = resolveRouteOperation(entry, method).automation;
        if (automation.policy === "excluded" && !automation.reason) {
          throw new Error(`Declare an automation policy or explicit exclusion reason for ${method} ${entry.path}.`);
        }
        this.operations.set(`${method} ${entry.path}`, { entry, method });
      }
    }
  }

  private requireOperation(id: string, authority: OperationAuthority) {
    const operation = this.operations.get(id);
    if (!operation) {
      throw new DomainError(
        "voice_operation_unavailable",
        `Unknown operation: ${id}. Use clanky_list_operations to inspect available operations.`,
      );
    }
    const metadata = this.metadata(authority, operation.entry, operation.method);
    if (metadata.automation.policy === "excluded") {
      const reason = metadata.automation.reason ? ` ${metadata.automation.reason}` : "";
      throw new DomainError(
        "voice_operation_unavailable",
        `This operation is excluded from this control context.${reason}`,
      );
    }
    if (!authority.allows(operation.entry, operation.method)) {
      throw new DomainError(
        "voice_operation_unavailable",
        "This operation is not authorized for the current control grant.",
      );
    }
    return { ...operation, metadata };
  }

  private metadata(authority: OperationAuthority, entry: RouteCatalogEntry, method: HttpMethod): OperationMetadata {
    const metadata = resolveRouteOperation(entry, method);
    if (authority.automationFor) {
      return { ...metadata, automation: authority.automationFor(entry, method) };
    }
    return { ...metadata, automation: { ...metadata.automation, execution: undefined } };
  }

  private *authorizedOperations(authority: OperationAuthority) {
    for (const [id, { entry, method }] of this.operations) {
      const metadata = this.metadata(authority, entry, method);
      if (metadata.automation.policy !== "excluded" && authority.allows(entry, method)) {
        yield { id, entry, method, metadata };
      }
    }
  }

  list(authority: OperationAuthority) {
    const entries = [...this.authorizedOperations(authority)];
    for (let descriptionLength = 80; descriptionLength >= 10; descriptionLength = Math.floor(descriptionLength / 2)) {
      const result = {
        columns: ["operationId", "policy", "description"],
        operations: entries.map(({ id, entry, metadata }) => {
          const description = metadata.description ?? entry.description ?? id;
          return [id, metadata.automation.policy, description.length > descriptionLength
            ? `${description.slice(0, descriptionLength - 3)}...` : description];
        }),
        total: entries.length,
      };
      if (readBytes(result) <= OPERATION_INDEX_BYTES) return result;
    }
    throw new DomainError("control_operation_index_too_large",
      "The complete operation index exceeds its delivery limit. Use filtered operation discovery.");
  }

  find(authority: OperationAuthority, input: { text: string; domain: string | null; method: HttpMethod | null; cursor: number | null }, maxBytes = CONTROL_READ_BYTES) {
    const words = input.text.toLowerCase().split(/\s+/).filter(Boolean);
    const entries = [...this.authorizedOperations(authority)].flatMap(({ id, entry, method, metadata }) => {
      const policy = metadata.automation.policy;
      if (input.method && method !== input.method
        || input.domain && ![entry.path, ...entry.tags].some((value) => value.includes(input.domain!))) return [];
      const description = metadata.description ?? `${method} ${entry.path}`;
      const searchable = `${entry.path} ${entry.tags.join(" ")} ${description}`.toLowerCase();
      if (!words.every((word) => searchable.includes(word))) return [];
      return [{ operationId: id, description, policy }];
    });
    const offset = input.cursor ?? 0;
    const operations: typeof entries = [];
    for (const entry of entries.slice(offset, offset + 20)) {
      operations.push(entry);
      if (readBytes({ operations, nextCursor: offset + operations.length }) > maxBytes) {
        operations.pop();
        break;
      }
    }
    if (!operations.length && offset < entries.length) {
      operations.push({ ...entries[offset]!, description: "Describe this operation for its complete contract." });
    }
    return { operations, nextCursor: offset + operations.length < entries.length ? offset + operations.length : null };
  }

  describe(authority: OperationAuthority, id: string, options: {
    section?: "overview" | "query" | "body" | "response";
    cursor?: string;
    maxBytes?: number;
  } = {}) {
    const { entry, metadata } = this.requireOperation(id, authority);
    const description = operationContract(entry, metadata);
    const { responseSchema } = description;
    const source = (options.section === "query" ? description.querySchema
      : options.section === "body" ? description.requestSchema
      : options.section === "response" ? description.responseSchema : description) ?? null;
    const maxBytes = options.maxBytes ?? CONTROL_READ_BYTES;
    if (!options.cursor && readBytes(source) <= maxBytes) return source;
    if (!options.section || options.section === "overview") {
      const contractSections = responseSchema ? ["query", "body", "response"] : ["query", "body"];
      return {
        ...description,
        querySchema: undefined,
        requestSchema: undefined,
        responseSchema: undefined,
        contractSections,
        message: "Read the query, body, and response sections separately; follow their nextCursor to read complete contracts.",
      };
    }
    return contentReadPage({
      source: source ?? null, options: { cursor: options.cursor, maxBytes },
      scope: readRevision([id, options.section]),
    });
  }

  async prepareWithFiles(authority: OperationAuthority, input: ExecuteOperationInput, options: {
    signal: AbortSignal; bounded?: boolean; maxBytes?: number;
  }): Promise<PreparedOperation> {
    const { metadata } = this.requireOperation(input.operationId, authority);
    const execution = metadata.automation.execution;
    if (execution?.requestFormat === "raw" && !input.bodyFile) {
      throw new DomainError("control_body_file_required", "This operation requires a bodyFile on the execution host.");
    }
    if (execution?.responseFormat === "file" && !input.responseFile) {
      throw new DomainError("control_response_file_required", "This operation requires a responseFile on the execution host.");
    }
    if (!input.bodyFile && !input.responseFile && !input.headersFile) return this.prepare(authority, input, options);
    if (!authority.prepareFiles) {
      throw new DomainError("control_files_unavailable", "File inputs and outputs require an admitted general-access workspace execution.");
    }
    if (input.bodyFile && input.bodyJson !== null) {
      throw new DomainError("control_body_invalid", "Supply bodyJson or bodyFile, not both.");
    }
    const files = await authority.prepareFiles(input, metadata.automation, options.signal);
    try {
      return this.prepare(authority, input, { ...options, files });
    } catch (error) {
      await files.release();
      throw error;
    }
  }

  prepare(authority: OperationAuthority, input: ExecuteOperationInput, options: {
    bounded?: boolean; maxBytes?: number; files?: OperationFiles;
  } = {}): PreparedOperation {
    const { entry, method, metadata } = this.requireOperation(input.operationId, authority);
    const automation = metadata.automation!;
    if (automation.execution?.requestFormat === "raw" && !options.files?.raw) {
      throw new DomainError("control_body_file_required", "This operation requires a frozen bodyFile.");
    }
    if (automation.execution?.responseFormat === "file" && !options.files?.responseFile) {
      throw new DomainError("control_response_file_required", "This operation requires file delivery.");
    }
    const patterns = compileRoutePatterns(entry.path, entry.cliPath);
    const parameters = namedValues(input.parameters);
    const names = patterns.api.captures.map(({ name }) => name);
    if (Object.keys(parameters).length !== names.length || names.some((name) => !parameters[name])) {
      throw new DomainError("voice_operation_invalid", "Supply exactly the documented path parameters.");
    }
    const path = buildCompiledRoutePath(patterns.api, patterns.api.captures.map(({ name, kind }) => {
      const value = parameters[name]!;
      return { value, segments: kind === "wildcard" ? value.split("/") : [value] };
    }));
    const url = new URL(path, "http://clanky.invalid");
    const match = findRouteCatalogEntry(this.catalog, url.pathname);
    if (match?.entry.path !== entry.path
      || names.some((name) => match.params[name] !== parameters[name])) {
      throw new DomainError("voice_operation_invalid", "The normalized path does not identify the requested operation.");
    }
    const query = namedValues(input.query);
    if (automation.hiddenQuery?.some((name) => Object.hasOwn(query, name))) {
      throw new DomainError("voice_operation_invalid", "This query input is not available for control operations.");
    }
    const querySchema = executableSchema(metadata.querySchema);
    if (options.bounded && querySchema instanceof z.ZodObject && Object.hasOwn(querySchema.shape, "view")) {
      const viewSchema = querySchema.shape["view"];
      query["view"] ??= viewSchema instanceof z.ZodType && viewSchema.safeParse("conversation").success
        ? "conversation" : "compact";
      const maxBytes = options.maxBytes ?? CONTROL_READ_BYTES;
      query["maxBytes"] = String(Math.min(Number(query["maxBytes"] ?? maxBytes), maxBytes));
    }
    if (!querySchema && Object.keys(query).length) throw new DomainError("voice_operation_invalid", "This operation has no query inputs.");
    assertPublicInputs(querySchema, query, automation.hiddenQuery);
    const parsedQuery = querySchema?.parse(query);
    if (parsedQuery && typeof parsedQuery === "object") {
      for (const [name, value] of Object.entries(parsedQuery)) {
        if (value !== undefined && value !== null && !automation.hiddenQuery?.includes(name)) {
          url.searchParams.set(name, String(value));
        }
      }
    }
    let body: unknown;
    if (options.files && input.bodyFile) {
      body = options.files.body;
    } else if (input.bodyJson !== null) {
      body = JSON.parse(input.bodyJson);
    }
    const bodySchema = executableSchema(metadata.requestSchema);
    assertPublicInputs(bodySchema, body, automation.hiddenInputs);
    if (bodySchema) {
      if (body === undefined && bodySchema instanceof z.ZodObject) body = {};
      body = bodySchema.parse(body);
    }
    else if (body !== undefined || input.bodyJson !== null && input.bodyJson !== "{}") {
      throw new DomainError("voice_operation_invalid", "This operation has no request body.");
    }
    if ((input.bodyFile || input.responseFile || input.headersFile) && !options.files) {
      throw new DomainError("control_files_unavailable", "File operations must be prepared by their execution authority.");
    }
    return { id: input.operationId, entry, method, metadata, path: `${url.pathname}${url.search}`, body, parameters, input,
      ...(options.files ? { files: options.files } : {}) };
  }

  async targetRevision(authority: OperationAuthority, prepared: PreparedOperation, signal: AbortSignal): Promise<string | null> {
    if (prepared.id === "POST /api/settings/restart-automatic-workspaces") {
      const { workspaceManager } = await import("./workspace-manager");
      const targets = (await workspaceManager.listWorkspaces())
        .filter(isRestartableAutomaticWorkspace)
        .map((workspace) => ({
          id: workspace.id,
          binding: workspace.provisioningHostBinding ?? workspace.executionHostBinding,
        }))
        .sort((left, right) => left.id.localeCompare(right.id));
      return readRevision(targets);
    }
    const target = this.catalog.filter((entry) => prepared.entry.path.startsWith(entry.path)
      && entry.methods.includes("GET")
      && compileRoutePatterns(entry.path, entry.cliPath).api.captures.length > 0
      && this.metadata(authority, entry, "GET").automation.policy === "read"
      && this.metadata(authority, entry, "GET").automation.execution?.responseFormat !== "file"
      && (executableSchema(resolveRouteOperation(entry, "GET").querySchema)?.safeParse({}).success ?? true)
      && authority.allows(entry, "GET")).sort((left, right) => right.path.length - left.path.length)[0];
    if (!target) return null;
    const names = compileRoutePatterns(target.path, target.cliPath).api.captures.map(({ name }) => name);
    const read = this.prepare(authority, {
      operationId: `GET ${target.path}`, parameters: names.map((name) => ({ name, value: prepared.parameters[name]! })),
      query: [], bodyJson: null,
    });
    const result = await this.execute(authority, read, { signal, clientId: "" });
    if (!result.ok) throw new DomainError("voice_operation_target", "The target could not be verified before confirmation.");
    return new Bun.CryptoHasher("sha256").update(JSON.stringify(result.data, (key, value: unknown) =>
      ["lastActivityAt", "updatedAt", "logs", "messages", "toolCalls"].includes(key) ? undefined : value)).digest("hex");
  }

  async execute(authority: OperationAuthority, prepared: PreparedOperation, options: {
    signal: AbortSignal;
    clientId?: string;
  }): Promise<OperationResult> {
    this.requireOperation(prepared.id, authority);
    const automation = prepared.metadata.automation!;
    let body = prepared.body;
    if (automation.hiddenInputs?.includes("clientId")) {
      body = { ...(body && typeof body === "object" ? body : {}), clientId: options.clientId };
    }
    if (prepared.metadata.requestSchema instanceof z.ZodType) {
      body = prepared.metadata.requestSchema.parse(body);
    }
    const result = await authority.request({
      method: prepared.method, path: prepared.path, body, signal: options.signal, files: prepared.files,
    });
    return {
      ...result,
      operationId: prepared.id,
      completion: result.ok ? automation.completion ?? "completed"
        : automation.policy === "read" ? "not_executed" : "outcome_unknown",
    };
  }
}
