import { useEffect } from "react";

export function useDraftFlush(flush: () => void): void {
  useEffect(() => {
    function flushWhenHidden(): void {
      if (document.visibilityState === "hidden") flush();
    }

    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", flushWhenHidden);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", flushWhenHidden);
      flush();
    };
  }, [flush]);
}
