import { useState } from "react";
import { useLiveQuery } from "@pablozaiden/webapp/web";
import type { AgentInstructions } from "@/contracts/schemas/preferences";
import { CLANKY_REALTIME_RESOURCES } from "@/shared/realtime";
import { apiRequest } from "../lib/api-client";

export function useAgentInstructions(enabled = true) {
  const [saving, setSaving] = useState(false);
  const query = useLiveQuery({
    enabled,
    load: (signal) => apiRequest<AgentInstructions>("/api/preferences/agent-instructions", {
      signal,
      action: "Load agent instructions",
      fallbackMessage: "Failed to load agent instructions",
    }),
    realtime: { resources: [CLANKY_REALTIME_RESOURCES.agentInstructions] },
  });

  async function save(instructions: string): Promise<AgentInstructions> {
    setSaving(true);
    try {
      return await query.mutate(
        (signal) => apiRequest<AgentInstructions>("/api/preferences/agent-instructions", {
          signal,
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ instructions }),
          action: "Save agent instructions",
          fallbackMessage: "Failed to save agent instructions",
        }),
        (_previous, result) => result,
      );
    } finally {
      setSaving(false);
    }
  }

  return { ...query, saving, save };
}

export type UseAgentInstructionsResult = ReturnType<typeof useAgentInstructions>;
