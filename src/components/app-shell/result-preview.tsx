import { useLiveQuery } from "@pablozaiden/webapp/web";
import type { ConversationMessage, Page } from "@/contracts/schemas/resource-read";
import { apiRequest } from "../../lib/api-client";
import { useViewportVisibility } from "../log-viewer/use-viewport-visibility";

const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });

export function ResultPreview({ resource, id, updatedAt, fallback }: {
  resource: "chats" | "automation-runs";
  id: string;
  updatedAt: string;
  fallback: string;
}) {
  const { ref, visible } = useViewportVisibility<HTMLSpanElement>();
  const { data } = useLiveQuery({
    enabled: visible,
    deps: [resource, id, updatedAt],
    load: async (signal) => {
      const page = await apiRequest<Page<ConversationMessage>>(
        `/api/${resource}/${encodeURIComponent(id)}/snapshot?view=conversation&range=latest&limit=1&maxBytes=2048`,
        { signal, action: "Load latest message" },
      );
      const firstLine = page.items?.[0]?.content?.trim().split("\n", 1)[0]
        ?.replace(/^#{1,6}\s+/, "").replace(/(\*\*|`)(.+?)\1/g, "$2");
      return firstLine ? sentences.segment(firstLine).containing(0)?.segment : undefined;
    },
  });
  return <span ref={ref}>{data || fallback}</span>;
}
