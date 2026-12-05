/**
 * Coordinates the lifecycle of workspace-exclusive Mesh worker reservations.
 *
 * Remote revocation remains owned by MeshManager; this service owns the
 * reservation state and its private execution-host binding.
 */

import { createLogger } from "@pablozaiden/webapp/server";
import type { ExecutionHostBinding } from "@/shared/execution-host";
import type { MeshWorkerRegistration } from "@/shared/mesh";
import {
  getWorkerRegistrationByEnrollment,
  getWorkerRegistrationByWorkspace,
  getWorkerRegistrationExecutionHostRef,
  moveDedicatedWorkerToWorkspace,
  updateWorkerRegistrationEndpoint,
} from "../persistence/mesh";
import { InvalidMeshRelayRouteError } from "../persistence/errors";
import {
  getExecutionHostByRef,
  toExecutionHostBinding,
} from "../persistence/execution-hosts";
import {
  attachWorkspaceWorkerEnrollment,
  claimWorkspaceWorkerEnrollment,
  createWorkspaceWorkerEnrollment,
  failWorkspaceWorkerEnrollment,
  getWorkspaceWorkerEnrollment,
  getWorkspaceWorkerEnrollmentByWorkspace,
  listWorkspaceWorkerEnrollments,
  markWorkspaceWorkerConnected,
  releaseWorkspaceWorkerProvisioningClaim,
  type CreatedWorkspaceWorkerEnrollment,
  type WorkspaceWorkerEnrollment,
} from "../persistence/workspace-worker-enrollments";
import { DomainError } from "../domain/domain-error";
import { assertMeshEndpointAllowed } from "./mesh-transport-config";

const log = createLogger("core:workspace-worker-enrollment-service");

function isExpired(enrollment: WorkspaceWorkerEnrollment): boolean {
  return Date.parse(enrollment.expiresAt) <= Date.now();
}

async function requireEnrollment(
  userId: string,
  enrollmentId: string,
): Promise<WorkspaceWorkerEnrollment> {
  const enrollment = await getWorkspaceWorkerEnrollment(userId, enrollmentId);
  if (!enrollment) {
    throw new DomainError(
      "workspace_worker_enrollment_not_found",
      "Workspace worker enrollment not found.",
    );
  }
  return enrollment;
}

function requireRegistration(
  enrollment: WorkspaceWorkerEnrollment,
  registration: MeshWorkerRegistration | null,
): MeshWorkerRegistration {
  if (!registration || registration.grantStatus !== "active") {
    throw new DomainError(
      "workspace_worker_not_connected",
      "The workspace worker has not connected.",
      { details: { enrollmentId: enrollment.id } },
    );
  }
  return registration;
}

async function getEnrollmentWorker(
  enrollmentId: string,
  userId: string,
): Promise<MeshWorkerRegistration | null> {
  try {
    return await getWorkerRegistrationByEnrollment(enrollmentId, userId);
  } catch (error) {
    if (!(error instanceof InvalidMeshRelayRouteError)) {
      throw error;
    }
    log.error("Workspace worker registration has an invalid relay route", {
      enrollmentId,
      userId,
      error: error.message,
    });
    return null;
  }
}

export interface WorkspaceWorkerEnrollmentStatus {
  enrollment: WorkspaceWorkerEnrollment;
  worker: MeshWorkerRegistration | null;
}

export class WorkspaceWorkerEnrollmentService {
  create(
    userId: string,
    input: {
      name: string;
      ttlSeconds: number;
      controller: { nodeId: string; fingerprint: string };
      token?: string;
      expiresAt?: string;
      relay?: { relayUrl: string; relayFingerprint: string };
    },
  ): Promise<CreatedWorkspaceWorkerEnrollment> {
    return createWorkspaceWorkerEnrollment({
      userId,
      ...input,
    });
  }

  async getStatus(
    userId: string,
    enrollmentId: string,
  ): Promise<WorkspaceWorkerEnrollmentStatus> {
    let enrollment = await requireEnrollment(userId, enrollmentId);
    if (
      isExpired(enrollment)
      && ["pending", "connected"].includes(enrollment.status)
    ) {
      await failWorkspaceWorkerEnrollment({
        userId,
        enrollmentId,
        status: "expired",
        errorCode: "enrollment_expired",
        errorMessage: "The workspace worker enrollment expired.",
      });
      enrollment = await requireEnrollment(userId, enrollmentId);
    }

    return {
      enrollment,
      worker: enrollment.workerNodeId
        ? await getEnrollmentWorker(enrollmentId, userId)
        : null,
    };
  }

  async list(userId: string): Promise<WorkspaceWorkerEnrollmentStatus[]> {
    return Promise.all((await listWorkspaceWorkerEnrollments(userId)).map(async (enrollment) => ({
      enrollment,
      worker: enrollment.workerNodeId
        ? await getEnrollmentWorker(enrollment.id, userId)
        : null,
    })));
  }

  async markConnected(
    userId: string,
    enrollmentId: string,
    workerNodeId: string,
  ): Promise<WorkspaceWorkerEnrollment> {
    try {
      return await markWorkspaceWorkerConnected({
        userId,
        enrollmentId,
        workerNodeId,
      });
    } catch (error) {
      throw new DomainError(
        "workspace_worker_enrollment_unavailable",
        "The workspace worker enrollment is no longer available.",
        { cause: error },
      );
    }
  }

  async getExecutionHostBinding(
    userId: string,
    enrollmentId: string,
  ): Promise<ExecutionHostBinding> {
    const enrollment = await requireEnrollment(userId, enrollmentId);
    if (isExpired(enrollment) && !["claimed", "attached"].includes(enrollment.status)) {
      throw new DomainError(
        "workspace_worker_enrollment_expired",
        "The workspace worker enrollment expired.",
      );
    }
    if (!["connected", "claimed", "attached"].includes(enrollment.status)) {
      throw new DomainError(
        "workspace_worker_enrollment_unavailable",
        "The workspace worker enrollment is not ready for execution.",
      );
    }
    const registration = requireRegistration(
      enrollment,
      enrollment.workerNodeId
        ? await getWorkerRegistrationByEnrollment(enrollmentId, userId)
        : null,
    );
    const hostRef = getWorkerRegistrationExecutionHostRef(registration);
    const host = await getExecutionHostByRef(userId, hostRef);
    if (!host || host.revokedAt) {
      throw new DomainError(
        "execution_host_unavailable",
        "The workspace worker execution host is unavailable.",
      );
    }
    return toExecutionHostBinding(host);
  }

  async claimForProvisioning(
    userId: string,
    enrollmentId: string,
    jobId: string,
  ): Promise<ExecutionHostBinding> {
    const enrollment = await requireEnrollment(userId, enrollmentId);
    if (enrollment.workspaceId) {
      throw new DomainError(
        "workspace_worker_already_attached",
        "The workspace worker is already associated with a workspace.",
      );
    }
    try {
      await claimWorkspaceWorkerEnrollment({
        userId,
        enrollmentId,
        claimedBy: jobId,
      });
    } catch (error) {
      throw new DomainError(
        "workspace_worker_enrollment_claimed",
        "The workspace worker enrollment is already being used.",
        { cause: error },
      );
    }
    return this.getExecutionHostBinding(userId, enrollmentId);
  }

  releaseProvisioningClaim(
    userId: string,
    enrollmentId: string,
    jobId: string,
  ): Promise<boolean> {
    return releaseWorkspaceWorkerProvisioningClaim({
      userId,
      enrollmentId,
      claimedBy: jobId,
    });
  }

  async claimForWorkspace(
    userId: string,
    enrollmentId: string,
    workspaceId: string,
    claimId: string = workspaceId,
    previousClaimId?: string,
  ): Promise<ExecutionHostBinding> {
    const enrollment = await requireEnrollment(userId, enrollmentId);
    if (enrollment.status === "attached" && enrollment.workspaceId === workspaceId) {
      return this.getExecutionHostBinding(userId, enrollmentId);
    }
    try {
      await claimWorkspaceWorkerEnrollment({
        userId,
        enrollmentId,
        claimedBy: claimId,
        workspaceId,
        previousClaimedBy: previousClaimId,
      });
    } catch (error) {
      throw new DomainError(
        "workspace_worker_enrollment_claimed",
        "The workspace worker enrollment is already being used.",
        { cause: error },
      );
    }
    const current = await requireEnrollment(userId, enrollmentId);
    const registration = requireRegistration(
      current,
      current.workerNodeId
        ? await getWorkerRegistrationByEnrollment(enrollmentId, userId)
        : null,
    );
    if (current.workspaceId !== workspaceId) {
      throw new DomainError(
        "workspace_worker_workspace_mismatch",
        "The workspace worker enrollment belongs to another workspace.",
      );
    }
    return moveDedicatedWorkerToWorkspace({
      workerNodeId: registration.workerNodeId,
      localUserId: userId,
      enrollmentId,
      workspaceId,
    });
  }

  async attach(
    userId: string,
    enrollmentId: string,
    workspaceId: string,
    claimId: string = workspaceId,
  ): Promise<WorkspaceWorkerEnrollment> {
    try {
      return await attachWorkspaceWorkerEnrollment({
        userId,
        enrollmentId,
        workspaceId,
        claimedBy: claimId,
      });
    } catch (error) {
      throw new DomainError(
        "workspace_worker_attach_failed",
        "The workspace worker could not be attached to the workspace.",
        { cause: error },
      );
    }
  }

  async getByWorkspace(
    userId: string,
    workspaceId: string,
  ): Promise<WorkspaceWorkerEnrollmentStatus | null> {
    const enrollment = await getWorkspaceWorkerEnrollmentByWorkspace(userId, workspaceId);
    if (!enrollment) {
      return null;
    }
    return {
      enrollment,
      worker: await getWorkerRegistrationByWorkspace(workspaceId, userId),
    };
  }

  async updateWorkerEndpoint(
    userId: string,
    enrollmentId: string,
    workerEndpoint: string,
  ): Promise<{ worker: MeshWorkerRegistration; changed: boolean }> {
    const enrollment = await requireEnrollment(userId, enrollmentId);
    const registration = requireRegistration(
      enrollment,
      enrollment.workerNodeId
        ? await getWorkerRegistrationByEnrollment(enrollmentId, userId)
        : null,
    );
    if (
      registration.registrationScope !== "workspace"
      || registration.workspaceWorkerEnrollmentId !== enrollmentId
    ) {
      throw new DomainError(
        "workspace_worker_enrollment_mismatch",
        "The worker registration does not belong to this workspace enrollment.",
      );
    }
    const endpoint = assertMeshEndpointAllowed(
      workerEndpoint,
      registration.workerTransport,
    ).origin;
    if (registration.workerEndpoint === endpoint) {
      return { worker: registration, changed: false };
    }
    const worker = await updateWorkerRegistrationEndpoint({
      workerNodeId: registration.workerNodeId,
      localUserId: userId,
      workerEndpoint: endpoint,
    });
    return { worker, changed: true };
  }

  async markFailed(
    userId: string,
    enrollmentId: string,
    errorCode: string,
    errorMessage: string,
    status: "cancelled" | "expired" | "failed" = "failed",
    allowAttached = false,
  ): Promise<void> {
    await failWorkspaceWorkerEnrollment({
      userId,
      enrollmentId,
      status,
      errorCode,
      errorMessage,
      allowAttached,
    });
  }
}

export const workspaceWorkerEnrollmentService =
  new WorkspaceWorkerEnrollmentService();
