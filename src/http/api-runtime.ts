import type { FastifyReply, FastifyRequest } from "fastify";
import type { Clock } from "../clock.js";
import type { AppConfig } from "../config.js";
import type { TenantContext } from "../db/router.js";
import { AppError } from "../errors.js";
import { sessionCookieName } from "../http/cookies.js";
import { loadSession } from "../modules/auth/service.js";
import type { LoginThrottle } from "../modules/auth/throttle.js";
import type { Role, UserRecord } from "../platform/types.js";

export type Authed = {
  ctx: TenantContext;
  user: UserRecord;
  csrf: string;
  token: string;
};

export type ApiRuntime = {
  config: AppConfig;
  clock: Clock;
  throttle: LoginThrottle;
  resolveTenant: (slug: string) => TenantContext | null;
  notFoundTenant: (request: FastifyRequest, reply: FastifyReply) => unknown;
  requireApiAuth: (request: FastifyRequest, slug: string, roles: Role[] | "public") => Authed;
  requireCsrf: (request: FastifyRequest, csrf: string) => void;
  priceCompany: (user: UserRecord, queryCompanyId?: string) => string | null;
  allRoles: Role[];
  staffAdmin: Role[];
  adminOnly: Role[];
  buyerOnly: Role[];
};

export function createApiRuntime(input: {
  config: AppConfig;
  clock: Clock;
  throttle: LoginThrottle;
  resolveTenant: (slug: string) => TenantContext | null;
  notFoundTenant: (request: FastifyRequest, reply: FastifyReply) => unknown;
}): ApiRuntime {
  function readToken(request: FastifyRequest, slug: string): string | undefined {
    const raw = request.cookies[sessionCookieName(slug)];
    return raw || undefined;
  }

  function requireApiAuth(request: FastifyRequest, slug: string, roles: Role[] | "public"): Authed {
    const ctx = input.resolveTenant(slug);
    if (!ctx) throw new AppError(404, "not_found", "Not found.");
    if (roles === "public") {
      return { ctx, user: null as unknown as UserRecord, csrf: "", token: "" };
    }
    const token = readToken(request, slug);
    const loaded = loadSession(ctx.db, input.clock, token);
    if (!loaded) throw new AppError(401, "unauthenticated", "Sign in required.");
    if (!roles.includes(loaded.user.role)) throw new AppError(403, "forbidden", "Not allowed.");
    return { ctx, user: loaded.user, csrf: loaded.session.csrf_token, token: token! };
  }

  function requireCsrf(request: FastifyRequest, csrf: string) {
    const header = request.headers["x-csrf-token"];
    const body = request.body as Record<string, unknown> | undefined;
    const provided = (typeof header === "string" ? header : undefined) ?? (body && typeof body._csrf === "string" ? body._csrf : undefined);
    if (!provided || provided !== csrf) throw new AppError(403, "csrf", "CSRF token mismatch.");
  }

  function priceCompany(user: UserRecord, queryCompanyId?: string): string | null {
    if (user.role === "buyer") return user.company_id;
    return queryCompanyId ?? null;
  }

  return {
    ...input,
    requireApiAuth,
    requireCsrf,
    priceCompany,
    allRoles: ["distributor_admin", "distributor_staff", "buyer"],
    staffAdmin: ["distributor_admin", "distributor_staff"],
    adminOnly: ["distributor_admin"],
    buyerOnly: ["buyer"],
  };
}
