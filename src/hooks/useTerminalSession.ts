/**
 * Hook for a single workspace terminal session detail view.
 */

import type { TerminalSession } from "@/shared";
import { useLiveQuery } from "@pablozaiden/webapp/web";
import { ApiError } from "../lib/api-error";
import { apiRequest } from "../lib/api-client";

export interface UseTerminalSessionResult {
  session: TerminalSession | null;
  loading: boolean;
  error: string | null;
  notFound: boolean;
  refresh: () => Promise<void>;
}

export function useTerminalSession(sessionId: string): UseTerminalSessionResult {
  const query = useLiveQuery<TerminalSession | null>({
    load: async (signal) => {
      try {
        return await apiRequest<TerminalSession>(`/api/terminal-sessions/${sessionId}`, {
          signal,
          action: "Fetch terminal session",
          fallbackMessage: "Failed to fetch terminal session",
        });
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }
    },
    deps: [sessionId],
    realtime: {
      resources: ["terminal-sessions"],
      ids: [sessionId],
    },
  });

  return {
    session: query.data ?? null,
    loading: query.data === undefined && query.loading,
    error: query.error ? String(query.error) : null,
    notFound: query.data === null,
    refresh: query.refresh,
  };
}
