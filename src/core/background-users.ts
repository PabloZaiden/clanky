import type { CurrentUser } from "@/platform/contracts";
import { listActiveUsers } from "../persistence/users";
import { runWithExecutionOwner } from "../context/user-context";

export async function runForEachActiveUser(
  callback: (user: CurrentUser) => Promise<void>,
): Promise<void> {
  for (const user of await listActiveUsers()) {
    await runWithExecutionOwner(user, () => callback(user));
  }
}
