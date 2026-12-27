import { meshJsonRequest, startMeshNode, type ManagedMeshNode } from "./mesh-cluster";
import { currentEnvironment, requireCommand } from "./process";
import { MESH_OPERATION_TIMEOUT_MS } from "./timeouts";

function controllerRequest(controller: ManagedMeshNode) {
  return async function request<T>(path: string, method = "GET", body?: unknown, expected = 200, signal?: AbortSignal): Promise<T> {
    const response = await meshJsonRequest<T>(controller, path, { method, body, signal });
    if (response.status !== expected) {
      throw new Error(`${response.request} returned HTTP ${response.status}, expected ${expected}`);
    }
    return response.body;
  };
}

export async function startWorkspaceWorker(options: {
  command: string[];
  directory: string;
  home: string;
  providerBin: string;
  nodes: ManagedMeshNode[];
  reservationName: string;
  instanceName?: string;
}) {
  const { command, directory, home, providerBin, nodes, reservationName, instanceName = reservationName } = options;
  const environment = { HOME: home, BASH_ENV: undefined, ENV: undefined };
  const controller = await startMeshNode({ role: "controller", command, environment });
  nodes.push(controller);
  const request = controllerRequest(controller);
  const reservation = await request<{ enrollment: { id: string }; token: string }>(
    "/api/workspace-worker-enrollments",
    "POST",
    { name: reservationName, ttlSeconds: 900, route: "direct" },
    201,
  );
  const controllerStatus = await request<{ node: { fingerprint: string } }>("/api/mesh/status");
  const worker = await startMeshNode({
    role: "worker",
    command,
    instanceName,
    environment: { ...environment, PATH: `${providerBin}:${process.env["PATH"] ?? ""}` },
  });
  nodes.push(worker);
  await requireCommand([
    ...command, "worker", "join", controller.meshEndpoint!, "--token", reservation.token,
    "--fingerprint", controllerStatus.node.fingerprint,
  ], { cwd: directory, env: currentEnvironment(worker.environment), timeoutMs: MESH_OPERATION_TIMEOUT_MS });
  return { request, controller, worker, workspaceWorkerEnrollmentId: reservation.enrollment.id };
}

export async function createMeshWorkspaceChat(
  request: ReturnType<typeof controllerRequest>, workspaceId: string, name: string,
): Promise<string> {
  const models = await request<Array<{ providerID: string; modelID: string; connected: boolean }>>(
    `/api/models?workspaceId=${encodeURIComponent(workspaceId)}`,
  );
  const model = models.find((entry) => entry.connected && entry.providerID === "copilot");
  if (!model) throw new Error("Copilot model unavailable on Mesh worker");
  const chat = await request<{ config: { id: string } }>("/api/chats", "POST", {
    name, workspaceId, useWorktree: false,
    model: { providerID: model.providerID, modelID: model.modelID, variant: "" },
  }, 201);
  return `/api/chats/${encodeURIComponent(chat.config.id)}`;
}
