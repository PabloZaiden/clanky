import { DomainError, type DomainErrorOptions } from "../domain/domain-error";

export type PersistenceErrorCode =
  | "database_not_initialized"
  | "mesh_relay_route_invalid"
  | "persistence_failed";

export class PersistenceError<
  TCode extends PersistenceErrorCode = PersistenceErrorCode,
> extends DomainError<TCode> {
  constructor(
    code: TCode,
    message: string,
    options: DomainErrorOptions = {},
  ) {
    super(code, message, options);
    this.name = "PersistenceError";
  }
}

export class DatabaseNotInitializedError extends PersistenceError<"database_not_initialized"> {
  constructor() {
    super(
      "database_not_initialized",
      "Database not initialized. Call initializeDatabase() first.",
    );
    this.name = "DatabaseNotInitializedError";
  }
}

export class InvalidMeshRelayRouteError extends PersistenceError<"mesh_relay_route_invalid"> {
  constructor(peerKind: "controller" | "worker", nodeId: string) {
    super(
      "mesh_relay_route_invalid",
      `The persisted Mesh ${peerKind} relay route for "${nodeId}" is incomplete.`,
      { details: { peerKind, nodeId } },
    );
    this.name = "InvalidMeshRelayRouteError";
  }
}

export function isPersistenceError(
  error: unknown,
): error is PersistenceError {
  return error instanceof PersistenceError;
}
