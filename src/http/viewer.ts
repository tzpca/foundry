import type { UserRecord } from "../platform/types.js";

export function viewerOf(user: UserRecord): { role: UserRecord["role"]; companyId: string | null } {
  return { role: user.role, companyId: user.company_id };
}
