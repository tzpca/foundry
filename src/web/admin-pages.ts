import type { FastifyInstance } from "fastify";
import { registerAdminAccountPages } from "./admin-account-pages.js";
import { registerAdminCatalogPages } from "./admin-catalog-pages.js";
import type { PageRuntime } from "./page-runtime.js";

export function registerAdminPages(app: FastifyInstance, rt: PageRuntime) {
  registerAdminAccountPages(app, rt);
  registerAdminCatalogPages(app, rt);
}
