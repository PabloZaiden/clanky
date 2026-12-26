import type { CurrentUser, WebAppUserRole } from "@/platform/contracts";
import { toCurrentUser } from "@/platform/current-user";
import { getSqlExecutor } from "./database";

export { toCurrentUser };

export async function listActiveUsers(): Promise<CurrentUser[]> {
  const rows = await getSqlExecutor().all<{ id: string; username: string; role: WebAppUserRole }>(`
    SELECT id, username, role
    FROM webapp_users
    WHERE disabled_at IS NULL
    ORDER BY created_at ASC
  `);
  return rows.map(toCurrentUser);
}
