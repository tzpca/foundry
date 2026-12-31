import type { FastifyInstance } from "fastify";
import {
  createCompany,
  createLocation,
  getCompany,
  listCompanies,
  listLocations,
  setCompanyPaymentTerms,
  updateCompany,
} from "../modules/accounts/service.js";
import { createUser, listUsers, setUserPassword, setUserStatus } from "../modules/auth/service.js";
import type { UserRecord } from "../platform/types.js";
import { escapeHtml, layout } from "./html.js";
import type { PageRuntime } from "./page-runtime.js";

export function registerAdminAccountPages(app: FastifyInstance, rt: PageRuntime) {
  app.get("/t/:slug/admin", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requirePage(request, reply, slug, ["distributor_admin", "distributor_staff"]);
    if (!auth) return;
    return rt.send(reply, layout({
      title: "Admin",
      slug,
      tenantName: auth.ctx.tenant.name,
      user: { displayName: auth.user.display_name, role: auth.user.role },
      csrf: auth.csrf,
      body: `<h1>Admin</h1>
        <ul>
          <li><a href="/t/${escapeHtml(slug)}/admin/companies">Companies</a></li>
          <li><a href="/t/${escapeHtml(slug)}/admin/users">Buyers & staff</a></li>
          <li><a href="/t/${escapeHtml(slug)}/admin/catalog">Catalog</a></li>
          <li><a href="/t/${escapeHtml(slug)}/admin/pricing">Pricing</a></li>
          <li><a href="/t/${escapeHtml(slug)}/admin/orders">Orders</a></li>
          <li><a href="/t/${escapeHtml(slug)}/admin/rfqs">RFQs</a></li>
          ${auth.user.role === "distributor_admin" ? `<li><a href="/t/${escapeHtml(slug)}/admin/audit">Audit log</a></li>` : ""}
        </ul>`,
    }));
  });

  app.get("/t/:slug/admin/companies", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requirePage(request, reply, slug, ["distributor_admin", "distributor_staff"]);
    if (!auth) return;
    const companies = listCompanies(auth.ctx.db, 100, 0);
    const form = auth.user.role === "distributor_admin"
      ? `<form method="post" action="/t/${escapeHtml(slug)}/admin/companies" class="stack">
          <input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf)}">
          <label>Account number <input name="accountNumber" required></label>
          <label>Name <input name="name" required></label>
          <button type="submit">Create company</button>
        </form>`
      : "<p>Read-only</p>";
    return rt.send(reply, layout({
      title: "Companies",
      slug,
      tenantName: auth.ctx.tenant.name,
      user: { displayName: auth.user.display_name, role: auth.user.role },
      csrf: auth.csrf,
      body: `<h1>Companies</h1>${form}
        <div class="table-wrap"><table><thead><tr><th>Account</th><th>Name</th><th>Status</th></tr></thead>
        <tbody>${companies.items.map((company) => `<tr><td><a href="/t/${escapeHtml(slug)}/admin/companies/${escapeHtml(company.id)}">${escapeHtml(company.account_number)}</a></td><td>${escapeHtml(company.name)}</td><td>${escapeHtml(company.status)}</td></tr>`).join("")}</tbody></table></div>`,
    }));
  });

  app.post("/t/:slug/admin/companies", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requirePage(request, reply, slug, ["distributor_admin"]);
    if (!auth) return;
    rt.checkCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { accountNumber?: string; name?: string };
    createCompany(auth.ctx.db, rt.clock, { accountNumber: body.accountNumber ?? "", name: body.name ?? "" }, auth.user.id);
    return reply.redirect(`/t/${slug}/admin/companies`);
  });

  app.get("/t/:slug/admin/companies/:id", async (request, reply) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = rt.requirePage(request, reply, slug, ["distributor_admin", "distributor_staff"]);
    if (!auth) return;
    const company = getCompany(auth.ctx.db, id);
    if (!company) return rt.notFoundTenant(request, reply);
    const locations = listLocations(auth.ctx.db, id);
    const form = auth.user.role === "distributor_admin"
      ? `<form method="post" action="/t/${escapeHtml(slug)}/admin/companies/${escapeHtml(id)}" class="stack">
          <input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf)}">
          <label>Account number <input name="accountNumber" value="${escapeHtml(company.account_number)}" required></label>
          <label>Name <input name="name" value="${escapeHtml(company.name)}" required></label>
          <label>Status <select name="status"><option value="active" ${company.status === "active" ? "selected" : ""}>active</option><option value="inactive" ${company.status === "inactive" ? "selected" : ""}>inactive</option></select></label>
          <label>Default payment terms <input name="defaultPaymentTermsCode" value="${escapeHtml(company.default_payment_terms_code ?? "")}"></label>
          <button type="submit">Save company</button>
        </form>
        <form method="post" action="/t/${escapeHtml(slug)}/admin/companies/${escapeHtml(id)}/locations" class="stack">
          <input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf)}">
          <label>Kind <select name="kind"><option value="branch">branch</option><option value="job_site">job_site</option></select></label>
          <label>Code <input name="code" required></label>
          <label>Name <input name="name" required></label>
          <label>Address <input name="addressLine1" required></label>
          <label>City <input name="city" required></label>
          <label>Region <input name="region" required></label>
          <label>Postal code <input name="postalCode" required></label>
          <label>Country <input name="country" value="US" required></label>
          <button type="submit">Add location</button>
        </form>
        <form method="post" action="/t/${escapeHtml(slug)}/admin/companies/${escapeHtml(id)}/payment-terms" class="stack">
          <input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf)}">
          <label>Allowed terms (comma-separated) <input name="codes" value="NET_30"></label>
          <button type="submit">Save payment terms</button>
        </form>`
      : "<p>Read-only</p>";
    return rt.send(reply, layout({
      title: String(company.name),
      slug,
      tenantName: auth.ctx.tenant.name,
      user: { displayName: auth.user.display_name, role: auth.user.role },
      csrf: auth.csrf,
      body: `<h1>${escapeHtml(company.name)}</h1>${form}
        <ul>${locations.map((loc) => `<li>${escapeHtml(loc.code)} · ${escapeHtml(loc.name)} · ${escapeHtml(loc.kind)}</li>`).join("")}</ul>`,
    }));
  });

  app.post("/t/:slug/admin/companies/:id", async (request, reply) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = rt.requirePage(request, reply, slug, ["distributor_admin"]);
    if (!auth) return;
    rt.checkCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { accountNumber?: string; name?: string; status?: "active" | "inactive"; defaultPaymentTermsCode?: string };
    updateCompany(auth.ctx.db, rt.clock, id, {
      accountNumber: body.accountNumber,
      name: body.name,
      status: body.status,
      defaultPaymentTermsCode: body.defaultPaymentTermsCode || null,
    }, auth.user.id);
    return reply.redirect(`/t/${slug}/admin/companies/${id}`);
  });

  app.post("/t/:slug/admin/companies/:id/locations", async (request, reply) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = rt.requirePage(request, reply, slug, ["distributor_admin"]);
    if (!auth) return;
    rt.checkCsrf(request, auth.csrf);
    const body = request.body as Record<string, string>;
    createLocation(auth.ctx.db, rt.clock, id, {
      kind: body.kind === "job_site" ? "job_site" : "branch",
      code: body.code ?? "",
      name: body.name ?? "",
      addressLine1: body.addressLine1 ?? "",
      city: body.city ?? "",
      region: body.region ?? "",
      postalCode: body.postalCode ?? "",
      country: body.country ?? "US",
    }, auth.user.id);
    return reply.redirect(`/t/${slug}/admin/companies/${id}`);
  });

  app.post("/t/:slug/admin/companies/:id/payment-terms", async (request, reply) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = rt.requirePage(request, reply, slug, ["distributor_admin"]);
    if (!auth) return;
    rt.checkCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { codes?: string };
    setCompanyPaymentTerms(auth.ctx.db, rt.clock, id, (body.codes ?? "").split(",").map((code) => code.trim()).filter(Boolean), auth.user.id);
    return reply.redirect(`/t/${slug}/admin/companies/${id}`);
  });

  app.get("/t/:slug/admin/users", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requirePage(request, reply, slug, ["distributor_admin", "distributor_staff"]);
    if (!auth) return;
    const users = listUsers(auth.ctx.db, 100, 0);
    const companies = listCompanies(auth.ctx.db, 100, 0).items;
    const form = auth.user.role === "distributor_admin"
      ? `<form method="post" action="/t/${escapeHtml(slug)}/admin/users" class="stack">
          <input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf)}">
          <label>Email <input name="email" type="email" required></label>
          <label>Display name <input name="displayName" required></label>
          <label>Password <input name="password" type="password" minlength="12" required></label>
          <label>Role <select name="role"><option>buyer</option><option>distributor_staff</option><option>distributor_admin</option></select></label>
          <label>Company <select name="companyId"><option value="">None</option>${companies.map((company) => `<option value="${escapeHtml(company.id)}">${escapeHtml(company.name)}</option>`).join("")}</select></label>
          <button type="submit">Create user</button>
        </form>`
      : "<p>Read-only</p>";
    return rt.send(reply, layout({
      title: "Buyers & staff",
      slug,
      tenantName: auth.ctx.tenant.name,
      user: { displayName: auth.user.display_name, role: auth.user.role },
      csrf: auth.csrf,
      body: `<h1>Buyers & staff</h1>${form}
        <div class="table-wrap"><table><thead><tr><th>Email</th><th>Role</th><th>Status</th><th>Actions</th></tr></thead>
        <tbody>${users.items.map((user) => `<tr><td>${escapeHtml(user.email)}</td><td>${escapeHtml(user.role)}</td><td>${escapeHtml(user.status)}</td><td>${auth.user.role === "distributor_admin" ? `<form method="post" action="/t/${escapeHtml(slug)}/admin/users/${escapeHtml(user.id)}" class="inline"><input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf)}"><input type="hidden" name="status" value="${user.status === "active" ? "disabled" : "active"}"><button type="submit">${user.status === "active" ? "Disable" : "Enable"}</button></form> <form method="post" action="/t/${escapeHtml(slug)}/admin/users/${escapeHtml(user.id)}" class="inline"><input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf)}"><label>New password <input name="password" type="password" minlength="12" required></label><button type="submit">Reset password</button></form>` : ""}</td></tr>`).join("")}</tbody></table></div>`,
    }));
  });

  app.post("/t/:slug/admin/users", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const auth = rt.requirePage(request, reply, slug, ["distributor_admin"]);
    if (!auth) return;
    rt.checkCsrf(request, auth.csrf);
    const body = request.body as { email: string; displayName: string; password: string; role: UserRecord["role"]; companyId?: string };
    await createUser(auth.ctx.db, rt.clock, {
      email: body.email,
      displayName: body.displayName,
      password: body.password,
      role: body.role,
      companyId: body.companyId || null,
      actorUserId: auth.user.id,
    });
    return reply.redirect(`/t/${slug}/admin/users`);
  });

  app.post("/t/:slug/admin/users/:id", async (request, reply) => {
    const { slug, id } = request.params as { slug: string; id: string };
    const auth = rt.requirePage(request, reply, slug, ["distributor_admin"]);
    if (!auth) return;
    rt.checkCsrf(request, auth.csrf);
    const body = (request.body ?? {}) as { status?: "active" | "disabled"; password?: string };
    if (body.status === "active" || body.status === "disabled") setUserStatus(auth.ctx.db, rt.clock, id, body.status, auth.user.id);
    if (body.password) await setUserPassword(auth.ctx.db, rt.clock, id, body.password, auth.user.id);
    return reply.redirect(`/t/${slug}/admin/users`);
  });

}
