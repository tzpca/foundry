import type { FastifyReply, FastifyRequest } from "fastify";
import type { Clock } from "../clock.js";
import type { AppConfig } from "../config.js";
import type { TenantContext } from "../db/router.js";
import { AppError } from "../errors.js";
import { sessionCookieName } from "../http/cookies.js";
import { loadSession } from "../modules/auth/service.js";
import type { LoginThrottle } from "../modules/auth/throttle.js";
import type { UserRecord } from "../platform/types.js";
import { layout } from "./html.js";

export type PageDeps = {
  config: AppConfig;
  clock: Clock;
  throttle: LoginThrottle;
  resolveTenant: (slug: string) => TenantContext | null;
  notFoundTenant: (request: FastifyRequest, reply: FastifyReply) => unknown;
};

export type PageAuth = { ctx: TenantContext; user: UserRecord; csrf: string; token: string };

export type PageRuntime = PageDeps & {
  requirePage: (request: FastifyRequest, reply: FastifyReply, slug: string, roles?: UserRecord["role"][]) => PageAuth | null;
  checkCsrf: (request: FastifyRequest, csrf: string) => void;
  send: (reply: FastifyReply, html: string) => FastifyReply;
};

export function createPageRuntime(deps: PageDeps): PageRuntime {
  function loadPage(request: FastifyRequest, slug: string): PageAuth | null {
    const ctx = deps.resolveTenant(slug);
    if (!ctx) return null;
    const token = request.cookies[sessionCookieName(slug)];
    const loaded = loadSession(ctx.db, deps.clock, token);
    if (!loaded) return null;
    return { ctx, user: loaded.user, csrf: loaded.session.csrf_token, token: token! };
  }

  function requirePage(request: FastifyRequest, reply: FastifyReply, slug: string, roles?: UserRecord["role"][]): PageAuth | null {
    const ctx = deps.resolveTenant(slug);
    if (!ctx) {
      deps.notFoundTenant(request, reply);
      return null;
    }
    const auth = loadPage(request, slug);
    if (!auth) {
      reply.redirect(`/t/${slug}/login`);
      return null;
    }
    if (roles && !roles.includes(auth.user.role)) {
      reply.status(403).type("text/html").send(layout({ title: "Forbidden", slug, tenantName: ctx.tenant.name, user: { displayName: auth.user.display_name, role: auth.user.role }, csrf: auth.csrf, body: "<h1>Forbidden</h1><p>You cannot open this page.</p>" }));
      return null;
    }
    return auth;
  }

  function checkCsrf(request: FastifyRequest, csrf: string) {
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (body._csrf !== csrf) throw new AppError(403, "csrf", "CSRF token mismatch.");
  }

  function send(reply: FastifyReply, html: string) {
    return reply.type("text/html").send(html);
  }

  return { ...deps, requirePage, checkCsrf, send };
}
