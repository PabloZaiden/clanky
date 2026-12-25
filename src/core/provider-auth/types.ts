/**
 * Internal worker-side interface for an active interactive provider auth session.
 */

import type {
  ProviderAuthSessionSnapshot,
  SubmitProviderAuthSessionInputRequest,
} from "@/shared/provider-auth";

export interface ActiveProviderAuthSession {
  readonly sessionId: string;
  readonly ownerScope: string;
  readonly terminalAtMs: number | null;
  snapshot(): ProviderAuthSessionSnapshot;
  poll(): Promise<ProviderAuthSessionSnapshot>;
  submit(input: SubmitProviderAuthSessionInputRequest): Promise<ProviderAuthSessionSnapshot>;
  cancel(): Promise<void>;
  close(): Promise<void>;
}
