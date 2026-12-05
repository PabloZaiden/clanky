import type { CurrentUser, WebAppUserRole } from "@/platform/contracts";
import { getSqlExecutor } from "./database";

export function toCurrentUser(row: { id: string; username: string; role: WebAppUserRole }): CurrentUser {
  return {
    id: row.id,
    username: row.username,
    role: row.role,
    isOwner: row.role === "owner",
    isAdmin: row.role === "owner" || row.role === "admin",
  };
}

export async function listActiveUsers(): Promise<CurrentUser[]> {
  const rows = await getSqlExecutor().all<{ id: string; username: string; role: WebAppUserRole }>(`
    SELECT id, username, role
    FROM webapp_users
    WHERE disabled_at IS NULL
    ORDER BY created_at ASC
  `);
  return rows.map(toCurrentUser);
}
