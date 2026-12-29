/**
 * Retains one displayed snapshot while live data continues updating elsewhere.
 */

import { useLayoutEffect, useRef } from "react";
import { useDocumentVisibility } from "./useDocumentVisibility";

export function useForegroundPresentation<T>(value: T): T {
  const visible = useDocumentVisibility();
  const snapshotRef = useRef<T>(value);

  useLayoutEffect(() => {
    if (visible) {
      snapshotRef.current = value;
    }
  }, [value, visible]);

  return visible ? value : snapshotRef.current;
}
