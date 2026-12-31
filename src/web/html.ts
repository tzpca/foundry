export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function layout(input: {
  title: string;
  tenantName?: string;
  slug?: string;
  user?: { displayName: string; role: string } | null;
  csrf?: string | null;
  body: string;
  error?: string | null;
}): string {
  const slug = input.slug ?? "";
  const nav = input.user
    ? `<nav aria-label="Primary">
        <a href="/t/${escapeHtml(slug)}/catalog">Catalog</a>
        ${input.user.role === "buyer" ? `<a href="/t/${escapeHtml(slug)}/quick-order">Quick order</a>
        <a href="/t/${escapeHtml(slug)}/cart">Cart</a>
        <a href="/t/${escapeHtml(slug)}/orders">My orders</a>
        <a href="/t/${escapeHtml(slug)}/quotes">My quotes</a>` : ""}
        ${input.user.role !== "buyer" ? `<a href="/t/${escapeHtml(slug)}/admin">Admin</a>
        <a href="/t/${escapeHtml(slug)}/orders">Orders</a>
        <a href="/t/${escapeHtml(slug)}/quotes">RFQs</a>` : ""}
      </nav>
      <form method="post" action="/t/${escapeHtml(slug)}/logout" class="inline">
        <input type="hidden" name="_csrf" value="${escapeHtml(input.csrf ?? "")}">
        <button type="submit">Sign out</button>
      </form>`
    : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(input.title)}</title>
  <link rel="stylesheet" href="/assets/app.css">
</head>
<body>
  <a class="skip" href="#main">Skip to content</a>
  <header>
    <div class="brand">${escapeHtml(input.tenantName ?? "Foundry")}</div>
    ${input.user ? `<p class="who">${escapeHtml(input.user.displayName)} · ${escapeHtml(input.user.role)}</p>` : ""}
    ${nav}
  </header>
  <main id="main">
    ${input.error ? `<p class="error" role="alert">${escapeHtml(input.error)}</p>` : ""}
    ${input.body}
  </main>
  <script src="/assets/app.js" defer></script>
</body>
</html>`;
}
