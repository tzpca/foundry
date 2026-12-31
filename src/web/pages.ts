import type { FastifyInstance } from "fastify";
import { createPageRuntime, type PageDeps } from "./page-runtime.js";
import { registerAdminPages } from "./admin-pages.js";
import { registerOrderPages } from "./order-pages.js";
import { registerShopPages } from "./shop-pages.js";

export function registerPages(app: FastifyInstance, deps: PageDeps & { platform?: unknown; router?: unknown }) {
  const rt = createPageRuntime(deps);
  registerShopPages(app, rt);
  registerOrderPages(app, rt);
  registerAdminPages(app, rt);
}
