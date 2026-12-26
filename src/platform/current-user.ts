import type { CurrentUser, WebAppUserRole } from "./contracts";

export function toCurrentUser(row: { id: string; username: string; role: WebAppUserRole }): CurrentUser {
  return {
    id: row.id,
    username: row.username,
    role: row.role,
    isOwner: row.role === "owner",
    isAdmin: row.role === "owner" || row.role === "admin",
  };
}
