/**
 * Host capabilities shared by server and browser collaboration clients.
 */

import type { SigningKeyMigrationProof } from "@/contracts/schemas/crypto-migration";

export interface CollaborationSigningIdentity {
  nodeId: string;
  publicKey: string;
  fingerprint: string;
  sign(payload: string): Promise<string>;
  signingKeyMigration?: SigningKeyMigrationProof;
}

export type CollaborationClientLogger = Pick<Console, "debug" | "info" | "warn" | "error">;
