export interface ClankyLaunchActionsBridge {
  peekHomeLiveVoice?: () => string | null | Promise<string | null>;
  acknowledgeHomeLiveVoice?: (id: string) => void | Promise<void>;
  subscribeHomeLiveVoice?: (listener: (id: string) => void) => () => void;
}

declare global {
  interface Window {
    clankyLaunchActions?: ClankyLaunchActionsBridge;
  }
}

export async function peekNativeHomeLiveVoice(): Promise<string | null> {
  if (typeof window === "undefined") return null;
  const peek = window.clankyLaunchActions?.peekHomeLiveVoice;
  if (!peek) return null;
  try {
    const id = await Promise.resolve(peek());
    return typeof id === "string" && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

export async function acknowledgeNativeHomeLiveVoice(id: string): Promise<void> {
  if (typeof window === "undefined" || !id) return;
  const acknowledge = window.clankyLaunchActions?.acknowledgeHomeLiveVoice;
  if (!acknowledge) return;
  try {
    await Promise.resolve(acknowledge(id));
  } catch {
    // Ignore native bridge acknowledgement errors; local state already cleared the request.
  }
}

export function subscribeNativeHomeLiveVoice(listener: (id: string) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const subscribe = window.clankyLaunchActions?.subscribeHomeLiveVoice;
  if (!subscribe) return () => {};
  return subscribe((id) => {
    if (typeof id === "string" && id.length > 0) listener(id);
  });
}
