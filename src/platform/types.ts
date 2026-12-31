export type TenantRecord = {
  id: string;
  slug: string;
  name: string;
  status: "active" | "suspended";
  currency: string;
  created_at: string;
};

export type Role = "distributor_admin" | "distributor_staff" | "buyer";

export type UserRecord = {
  id: string;
  email: string;
  display_name: string;
  password_hash: string;
  password_salt: string;
  role: Role;
  company_id: string | null;
  status: "active" | "disabled";
};

export type SessionRecord = {
  token_hash: string;
  user_id: string;
  csrf_token: string;
  created_at: string;
  expires_at: string;
};
