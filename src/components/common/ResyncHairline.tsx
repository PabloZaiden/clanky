import { useEffect, useState } from "react";
import { useDocumentVisibility } from "../../hooks/useDocumentVisibility";

const RESYNC_HAIRLINE_DELAY_MS = 200;

export function ResyncHairline({
  active,
  placement = "overlay",
  testId,
}: {
  active: boolean;
  placement?: "overlay" | "sticky";
  testId?: string;
}) {
  const visible = useDocumentVisibility();
  const [shown, setShown] = useState(false);

  useEffect(() => {
    if (!active || !visible) {
      setShown(false);
      return;
    }
    const timer = window.setTimeout(() => setShown(true), RESYNC_HAIRLINE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [active, visible]);

  const show = active && visible && shown;

  return (
    <div
      className={placement === "sticky"
        ? "clanky-resync-hairline clanky-resync-hairline-sticky"
        : "clanky-resync-hairline"}
      data-visible={show ? "true" : "false"}
      data-testid={testId}
      aria-hidden="true"
    />
  );
}
