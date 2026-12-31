import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import cookie from "@fastify/cookie";
import multipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { systemClock, type Clock } from "./clock.js";
import type { AppConfig } from "./config.js";
import { migrateAll, openPlatformDb } from "./db/migrate.js";
import { ConnectionRouter, type TenantContext } from "./db/router.js";
import { AppError, errorBody } from "./errors.js";
import { parseFormBody } from "./http/parse.js";
import { createApiRuntime } from "./http/api-runtime.js";
import { LoginThrottle } from "./modules/auth/throttle.js";
import { resolveActiveTenant } from "./platform/registry.js";
import { registerAdminApi } from "./api/admin-routes.js";
import { registerFrontApi } from "./api/front-routes.js";
import { registerPages } from "./web/pages.js";

export type FoundryApp = Awaited<ReturnType<typeof buildApp>>;

const SECURITY_HEADERS = {
  "Content-Security-Policy": "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "X-Frame-Options": "DENY",
};

function staticRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, "web/static");
}

export async function buildApp(config: AppConfig) {
  const clock: Clock = config.clock
    ? { now: config.clock, today: () => config.clock!().toISOString().slice(0, 10) }
    : systemClock();
  migrateAll(config.dataDir);
  const platform = openPlatformDb(config.dataDir, clock);
  const router = new ConnectionRouter(config.dataDir, clock);
  const throttle = new LoginThrottle();
  const registeredApi: { method: string; url: string }[] = [];

  const app = Fastify({ logger: false, bodyLimit: 2 * 1024 * 1024 });
  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: 20 * 1024 * 1024 } });
  await app.register(fastifyStatic, { root: staticRoot(), prefix: "/assets/" });

  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) => {
    done(null, parseFormBody(String(body)));
  });
  app.addContentTypeParser("text/csv", { parseAs: "string" }, (_req, body, done) => {
    done(null, String(body));
  });

  app.addHook("onRoute", (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) {
      if (method === "HEAD") continue;
      registeredApi.push({ method, url: route.url });
    }
  });

  app.addHook("onSend", async (_req, reply, payload) => {
    for (const [key, value] of Object.entries(SECURITY_HEADERS)) reply.header(key, value);
    return payload;
  });

  app.setErrorHandler((error, request, reply) => {
    const tooLarge =
      (error as { code?: string; statusCode?: number }).code === "FST_ERR_CTP_BODY_TOO_LARGE" ||
      (error as { statusCode?: number }).statusCode === 413;
    if (tooLarge) {
      const mapped = new AppError(400, "upload_too_large", "Upload exceeds 1 MiB.");
      if (request.url.startsWith("/v1/")) return reply.status(400).send(errorBody(mapped));
      return reply.status(400).type("text/plain").send(mapped.message);
    }
    if (error instanceof AppError) {
      if (request.url.startsWith("/v1/")) {
        return reply.status(error.status).send(errorBody(error));
      }
      return reply.status(error.status).type("text/plain").send(error.message);
    }
    request.log.error(error);
    if (request.url.startsWith("/v1/")) {
      return reply.status(500).send({ error: { code: "internal_error", message: "Unexpected error." } });
    }
    return reply.status(500).type("text/plain").send("Unexpected error.");
  });

  const notFoundTenant = (request: FastifyRequest, reply: FastifyReply) => {
    if (request.url.startsWith("/v1/")) {
      return reply.status(404).send({ error: { code: "not_found", message: "Not found." } });
    }
    return reply.status(404).type("text/plain").send("Not found.");
  };

  function resolveTenant(slug: string): TenantContext | null {
    const tenant = resolveActiveTenant(platform, slug);
    if (!tenant) return null;
    return router.openTenant(tenant);
  }

  const api = createApiRuntime({ config, clock, throttle, resolveTenant, notFoundTenant });
  registerFrontApi(app, api);
  registerAdminApi(app, api);
  registerPages(app, { config, clock, throttle, resolveTenant, notFoundTenant });

  app.decorate("foundry", { platform, router, registeredApi, clock });

  app.addHook("onClose", async () => {
    router.closeAll();
    platform.close();
  });

  return app;
}
