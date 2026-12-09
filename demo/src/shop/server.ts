import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import type { Request, Response, Router } from "express";
import { PRODUCTS, type Product } from "./catalog";

interface CartItem {
  productId: string;
  name: string;
  price: number;
  size?: string;
}

interface ShippingDetails {
  fullName: string;
  address: string;
  city: string;
  postalCode: string;
  phone: string;
}

interface CompletedOrder {
  orderNumber: string;
  items: CartItem[];
  total: number;
  shipping?: ShippingDetails;
}

interface Session {
  cart: CartItem[];
  shipping?: ShippingDetails;
  lastOrder?: CompletedOrder;
}

const COOKIE_NAME = "wc_sid";

const SHIPPING_FIELDS: ReadonlyArray<{ key: keyof ShippingDetails; label: string; placeholder: string }> = [
  { key: "fullName", label: "Full name", placeholder: "Asha Rao" },
  { key: "address", label: "Address", placeholder: "42 MG Road" },
  { key: "city", label: "City", placeholder: "Bengaluru" },
  { key: "postalCode", label: "Postal code", placeholder: "560001" },
  { key: "phone", label: "Phone", placeholder: "+91 98765 43210" },
];

const PRODUCT_BLURBS: Record<string, string> = {
  "english-willow-bat": "Hand-selected Grade-A English willow with pronounced grains and a mid-to-low sweet spot.",
  "kashmir-willow-bat": "Seasoned Kashmir willow crafted for durable club play and balanced pickup.",
  "leather-match-ball": "Four-piece alum-tanned red leather match balls with hand-stitched prominent seam.",
  "batting-gloves": "Split-finger sheepskin palm gloves with multi-density foam impact protection.",
  "batting-pads": "Lightweight traditional cane-fronted pads with ergonomic knee bolster.",
  "kit-bag": "Heavy-duty canvas wheelie duffel with dedicated twin bat sleeves and ventilated shoe pocket.",
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatPrice(currency: string, amount: number): string {
  return `${currency}${amount.toLocaleString("en-US")}`;
}

function cartTotal(items: CartItem[]): number {
  return items.reduce((sum, item) => sum + item.price, 0);
}

function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!header) return result;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) result[key] = val;
  }
  return result;
}

function productIconSvg(id: string): string {
  if (id.includes("bat")) {
    return `<svg viewBox="0 0 64 64" width="44" height="44" fill="none" aria-hidden="true">
      <rect x="29" y="6" width="6" height="16" rx="2" fill="#143a2b"/>
      <path d="M24 22h16l2 31a4 4 0 0 1-4 4H26a4 4 0 0 1-4-4l2-31Z" fill="#e7d3ad" stroke="#143a2b" stroke-width="2"/>
      <line x1="32" y1="22" x2="32" y2="57" stroke="#c59b43" stroke-width="1.5"/>
    </svg>`;
  }
  if (id.includes("ball")) {
    return `<svg viewBox="0 0 64 64" width="44" height="44" fill="none" aria-hidden="true">
      <circle cx="32" cy="32" r="20" fill="#9c2b23" stroke="#143a2b" stroke-width="2"/>
      <path d="M17 20c8 7 22 17 30 24" stroke="#f6f4ef" stroke-width="2" stroke-dasharray="3 3"/>
      <path d="M20 17c8 7 22 17 30 24" stroke="#f6f4ef" stroke-width="1.5" stroke-dasharray="3 3"/>
    </svg>`;
  }
  if (id.includes("gloves")) {
    return `<svg viewBox="0 0 64 64" width="44" height="44" fill="none" aria-hidden="true">
      <rect x="18" y="14" width="28" height="36" rx="8" fill="#ffffff" stroke="#143a2b" stroke-width="2"/>
      <line x1="25" y1="14" x2="25" y2="34" stroke="#143a2b" stroke-width="1.5"/>
      <line x1="32" y1="14" x2="32" y2="34" stroke="#143a2b" stroke-width="1.5"/>
      <line x1="39" y1="14" x2="39" y2="34" stroke="#143a2b" stroke-width="1.5"/>
      <rect x="20" y="38" width="24" height="8" rx="2" fill="#143a2b"/>
    </svg>`;
  }
  if (id.includes("pads")) {
    return `<svg viewBox="0 0 64 64" width="44" height="44" fill="none" aria-hidden="true">
      <path d="M20 12c0-3 5-5 12-5s12 2 12 5v40a4 4 0 0 1-4 4H24a4 4 0 0 1-4-4V12Z" fill="#ffffff" stroke="#143a2b" stroke-width="2"/>
      <line x1="28" y1="10" x2="28" y2="54" stroke="#d9d4c7" stroke-width="2"/>
      <line x1="36" y1="10" x2="36" y2="54" stroke="#d9d4c7" stroke-width="2"/>
      <rect x="22" y="25" width="20" height="8" rx="3" fill="#e7d3ad" stroke="#143a2b" stroke-width="1.5"/>
    </svg>`;
  }
  return `<svg viewBox="0 0 64 64" width="44" height="44" fill="none" aria-hidden="true">
    <rect x="10" y="22" width="44" height="26" rx="6" fill="#143a2b"/>
    <path d="M24 22v-5a4 4 0 0 1 4-4h8a4 4 0 0 1 4 4v5" stroke="#c59b43" stroke-width="2.5"/>
    <line x1="10" y1="33" x2="54" y2="33" stroke="#c59b43" stroke-width="2"/>
  </svg>`;
}

const STYLES = `
  *, *::before, *::after { box-sizing: border-box; }
  :root {
    --green-900: #143a2b;
    --green-800: #1d4e3b;
    --green-700: #25614a;
    --gold: #c59b43;
    --bg: #f6f4ef;
    --surface: #ffffff;
    --ink: #1a231f;
    --muted: #5a6660;
    --border: #e3dfd4;
    --danger-bg: #fdf1f0;
    --danger-border: #e5b3ae;
    --danger-ink: #8f221b;
    --radius: 12px;
  }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Oxygen, Ubuntu, Cantarell, sans-serif;
    background: var(--bg);
    color: var(--ink);
    line-height: 1.5;
    min-height: 100vh;
    display: flex;
    flex-direction: column;
  }
  header {
    background: var(--green-900);
    color: #fff;
    border-bottom: 3px solid var(--gold);
  }
  .header-inner {
    max-width: 1040px;
    margin: 0 auto;
    padding: 16px 24px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
  }
  .brand {
    font-size: 1.15rem;
    font-weight: 700;
    letter-spacing: 0.03em;
    color: #fff;
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .brand-mark {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 30px;
    height: 30px;
    border-radius: 8px;
    background: var(--gold);
    color: var(--green-900);
    font-weight: 800;
    font-size: 0.9rem;
  }
  nav {
    display: flex;
    align-items: center;
    gap: 20px;
  }
  nav a {
    color: #e8efe9;
    text-decoration: none;
    font-size: 0.95rem;
    font-weight: 500;
  }
  nav a:hover { color: #fff; text-decoration: underline; }
  main {
    max-width: 1040px;
    width: 100%;
    margin: 0 auto;
    padding: 36px 24px 56px;
    flex: 1;
  }
  h1 {
    margin: 0 0 8px;
    font-size: 2rem;
    line-height: 1.2;
    letter-spacing: -0.02em;
    color: var(--green-900);
  }
  .subtitle {
    margin: 0 0 28px;
    color: var(--muted);
    font-size: 1rem;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(290px, 1fr));
    gap: 20px;
  }
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 22px;
    box-shadow: 0 2px 8px rgba(20, 58, 43, 0.05);
    display: flex;
    flex-direction: column;
    gap: 12px;
    transition: transform 0.12s ease, box-shadow 0.12s ease;
  }
  .card:hover {
    transform: translateY(-2px);
    box-shadow: 0 8px 20px rgba(20, 58, 43, 0.09);
  }
  .card-icon {
    width: 64px;
    height: 64px;
    border-radius: 10px;
    background: var(--bg);
    border: 1px solid var(--border);
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .product-link {
    font-size: 1.12rem;
    font-weight: 700;
    color: var(--green-900);
    text-decoration: none;
  }
  .product-link:hover {
    color: var(--green-700);
    text-decoration: underline;
  }
  .blurb {
    margin: 0;
    color: var(--muted);
    font-size: 0.9rem;
    flex: 1;
  }
  .price {
    margin: 4px 0 0;
    font-size: 1.2rem;
    font-weight: 700;
    color: var(--ink);
  }
  .panel {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 28px;
    box-shadow: 0 2px 8px rgba(20, 58, 43, 0.05);
    max-width: 680px;
  }
  .product-detail {
    display: grid;
    grid-template-columns: 120px 1fr;
    gap: 24px;
    align-items: start;
  }
  .product-detail .card-icon {
    width: 120px;
    height: 120px;
  }
  .field {
    margin-bottom: 18px;
  }
  label {
    display: block;
    font-weight: 600;
    font-size: 0.92rem;
    margin-bottom: 6px;
    color: var(--ink);
  }
  input[type="text"], select {
    width: 100%;
    padding: 10px 12px;
    font-size: 1rem;
    font-family: inherit;
    border: 1px solid #cfc9bc;
    border-radius: 8px;
    background: #fff;
    color: var(--ink);
  }
  input[type="text"]:focus, select:focus {
    outline: 2px solid var(--green-700);
    outline-offset: 1px;
    border-color: var(--green-700);
  }
  .btn, button[type="submit"] {
    display: inline-block;
    background: var(--green-900);
    color: #fff;
    border: none;
    border-radius: 8px;
    padding: 12px 22px;
    font-size: 1rem;
    font-weight: 600;
    font-family: inherit;
    cursor: pointer;
    text-decoration: none;
    text-align: center;
  }
  .btn:hover, button[type="submit"]:hover {
    background: var(--green-800);
  }
  .btn-secondary {
    background: transparent;
    color: var(--green-900);
    border: 1px solid var(--green-900);
  }
  .btn-secondary:hover {
    background: rgba(20, 58, 43, 0.06);
  }
  .alert {
    background: var(--danger-bg);
    border: 1px solid var(--danger-border);
    color: var(--danger-ink);
    padding: 12px 16px;
    border-radius: 8px;
    margin-bottom: 20px;
    font-weight: 500;
  }
  .line-items {
    list-style: none;
    padding: 0;
    margin: 0 0 20px;
    border-top: 1px solid var(--border);
  }
  .line-items li {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 16px;
    padding: 14px 0;
    border-bottom: 1px solid var(--border);
  }
  .item-meta {
    color: var(--muted);
    font-size: 0.9rem;
    margin-top: 2px;
  }
  .total-row {
    font-size: 1.25rem;
    font-weight: 700;
    color: var(--green-900);
    margin: 20px 0 24px;
  }
  .info-box {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 16px 18px;
    margin-bottom: 20px;
  }
  .info-box h2 {
    margin: 0 0 8px;
    font-size: 0.95rem;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--muted);
  }
  .info-box p {
    margin: 4px 0;
  }
  .badge {
    display: inline-block;
    background: #e7f3ec;
    color: var(--green-900);
    border: 1px solid #b9d9c6;
    font-size: 0.85rem;
    font-weight: 600;
    padding: 4px 10px;
    border-radius: 999px;
    margin-bottom: 14px;
  }
  .order-number {
    font-size: 1.15rem;
    font-weight: 700;
    color: var(--green-900);
    margin: 12px 0 20px;
  }
  footer {
    border-top: 1px solid var(--border);
    padding: 18px 24px;
    text-align: center;
    color: var(--muted);
    font-size: 0.85rem;
  }
  @media (max-width: 600px) {
    .product-detail { grid-template-columns: 1fr; }
  }
`;

function renderPage(title: string, body: string, cartCount: number): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)} — Willow &amp; Co.</title>
  <style>${STYLES}</style>
</head>
<body>
  <header>
    <div class="header-inner">
      <span class="brand"><span class="brand-mark" aria-hidden="true">W</span> Willow &amp; Co.</span>
      <nav aria-label="Store navigation">
        <a href="/">Store</a>
        <a href="/cart">Cart (${cartCount})</a>
      </nav>
    </div>
  </header>
  <main>
    ${body}
  </main>
  <footer>
    Willow &amp; Co. Cricket Store &middot; Handcrafted cricket equipment since 1924
  </footer>
</body>
</html>`;
}

function renderCheckoutForm(
  values: Partial<ShippingDetails>,
  errorMessage?: string,
): string {
  const alertHtml = errorMessage
    ? `<div class="alert" role="alert">${escapeHtml(errorMessage)}</div>`
    : "";

  const fieldsHtml = SHIPPING_FIELDS.map(({ key, label, placeholder }) => {
    const val = values[key] ?? "";
    return `<div class="field">
      <label for="${key}">${escapeHtml(label)}</label>
      <input id="${key}" name="${key}" type="text" value="${escapeHtml(val)}" placeholder="${escapeHtml(placeholder)}">
    </div>`;
  }).join("\n");

  return `
    <h1>Checkout</h1>
    <p class="subtitle">Enter your delivery details to continue.</p>
    <div class="panel">
      ${alertHtml}
      <form method="post" action="/checkout" novalidate>
        ${fieldsHtml}
        <button type="submit">Continue to payment</button>
      </form>
    </div>
  `;
}

function findProduct(id: string): Product | undefined {
  return PRODUCTS.find((p) => p.id === id);
}

/** `extra` routes are served on the shop's own origin before its pages (staging's test pages). */
export function startShop(
  port: number,
  currency: string,
  extra?: Router,
): Promise<{ url: string; close(): Promise<void> }> {
  const app = express();
  const sessions = new Map<string, Session>();

  app.use(express.urlencoded({ extended: false }));
  if (extra) app.use(extra);

  function getSession(req: Request, res: Response): Session {
    const cookies = parseCookies(req.headers.cookie);
    const existingSid = cookies[COOKIE_NAME];
    if (existingSid) {
      const existing = sessions.get(existingSid);
      if (existing) return existing;
    }
    const sid = crypto.randomBytes(16).toString("hex");
    const session: Session = { cart: [] };
    sessions.set(sid, session);
    res.setHeader("Set-Cookie", `${COOKIE_NAME}=${sid}; Path=/; HttpOnly; SameSite=Lax`);
    return session;
  }

  app.get("/", (req, res) => {
    const session = getSession(req, res);
    const cards = PRODUCTS.map((product) => {
      const blurb = PRODUCT_BLURBS[product.id] ?? "";
      return `<article class="card">
        <div class="card-icon">${productIconSvg(product.id)}</div>
        <a class="product-link" href="/product/${escapeHtml(product.id)}">${escapeHtml(product.name)}</a>
        <p class="blurb">${escapeHtml(blurb)}</p>
        <p class="price">${escapeHtml(formatPrice(currency, product.price))}</p>
      </article>`;
    }).join("\n");

    const body = `
      <h1>${escapeHtml("Willow & Co. Cricket Store")}</h1>
      <p class="subtitle">Match-grade willow bats, hand-stitched balls, and protective gear.</p>
      <section class="grid" aria-label="Products">
        ${cards}
      </section>
    `;
    res.type("html").send(renderPage("Willow & Co. Cricket Store", body, session.cart.length));
  });

  app.get("/product/:id", (req, res) => {
    const session = getSession(req, res);
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const product = findProduct(id);
    if (!product) {
      res.status(404).type("html").send(
        renderPage("Not found", `<h1>Product not found</h1><p><a href="/">Back to store</a></p>`, session.cart.length),
      );
      return;
    }

    const blurb = PRODUCT_BLURBS[product.id] ?? "";
    const sizeField = product.sizes
      ? `<div class="field">
          <label for="size">Size</label>
          <select id="size" name="size">
            ${product.sizes
              .map((size) => `<option value="${escapeHtml(size)}">${escapeHtml(size)}</option>`)
              .join("\n")}
          </select>
        </div>`
      : "";

    const body = `
      <div class="panel">
        <div class="product-detail">
          <div class="card-icon">${productIconSvg(product.id)}</div>
          <div>
            <h1>${escapeHtml(product.name)}</h1>
            <p class="price">${escapeHtml(formatPrice(currency, product.price))}</p>
            <p class="subtitle">${escapeHtml(blurb)}</p>
            <form method="post" action="/product/${escapeHtml(product.id)}">
              ${sizeField}
              <button type="submit">Add to cart</button>
            </form>
          </div>
        </div>
      </div>
    `;
    res.type("html").send(renderPage(product.name, body, session.cart.length));
  });

  app.post("/product/:id", (req, res) => {
    const session = getSession(req, res);
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const product = findProduct(id);
    if (!product) {
      res.status(404).type("html").send(
        renderPage("Not found", `<h1>Product not found</h1><p><a href="/">Back to store</a></p>`, session.cart.length),
      );
      return;
    }

    const form = (req.body ?? {}) as Record<string, unknown>;
    let size: string | undefined;
    if (product.sizes && product.sizes.length > 0) {
      const requested = typeof form.size === "string" ? form.size.trim() : "";
      size = requested || product.sizes[0];
    }

    session.cart.push({
      productId: product.id,
      name: product.name,
      price: product.price,
      size,
    });

    res.redirect(303, "/cart");
  });

  app.get("/cart", (req, res) => {
    const session = getSession(req, res);
    const total = cartTotal(session.cart);

    const itemsHtml =
      session.cart.length === 0
        ? `<p class="subtitle">Your cart is currently empty.</p>`
        : `<ul class="line-items">
            ${session.cart
              .map(
                (item) => `<li>
                  <div>
                    <strong>${escapeHtml(item.name)}</strong>
                    ${item.size ? `<div class="item-meta">Size: ${escapeHtml(item.size)}</div>` : ""}
                  </div>
                  <span>${escapeHtml(formatPrice(currency, item.price))}</span>
                </li>`,
              )
              .join("\n")}
          </ul>`;

    const body = `
      <h1>Your cart</h1>
      <div class="panel">
        ${itemsHtml}
        <p class="total-row">Order total: ${escapeHtml(formatPrice(currency, total))}</p>
        <a class="btn" href="/checkout">Checkout</a>
      </div>
    `;
    res.type("html").send(renderPage("Cart", body, session.cart.length));
  });

  app.get("/checkout", (req, res) => {
    const session = getSession(req, res);
    const body = renderCheckoutForm(session.shipping ?? {});
    res.type("html").send(renderPage("Checkout", body, session.cart.length));
  });

  app.post("/checkout", (req, res) => {
    const session = getSession(req, res);
    const form = (req.body ?? {}) as Record<string, unknown>;
    const values: ShippingDetails = {
      fullName: typeof form.fullName === "string" ? form.fullName.trim() : "",
      address: typeof form.address === "string" ? form.address.trim() : "",
      city: typeof form.city === "string" ? form.city.trim() : "",
      postalCode: typeof form.postalCode === "string" ? form.postalCode.trim() : "",
      phone: typeof form.phone === "string" ? form.phone.trim() : "",
    };

    const missingLabels = SHIPPING_FIELDS
      .filter(({ key }) => values[key].length === 0)
      .map(({ label }) => label);

    if (missingLabels.length > 0) {
      const error = `Please complete the required field${missingLabels.length > 1 ? "s" : ""}: ${missingLabels.join(", ")}.`;
      const body = renderCheckoutForm(values, error);
      res.status(400).type("html").send(renderPage("Checkout", body, session.cart.length));
      return;
    }

    session.shipping = values;
    res.redirect(303, "/pay");
  });

  app.get("/pay", (req, res) => {
    const session = getSession(req, res);
    const total = cartTotal(session.cart);
    const formattedTotal = formatPrice(currency, total);

    const shippingHtml = session.shipping
      ? `<div class="info-box">
          <h2>Shipping to</h2>
          <p><strong>${escapeHtml(session.shipping.fullName)}</strong></p>
          <p>${escapeHtml(session.shipping.address)}</p>
          <p>${escapeHtml(session.shipping.city)}, ${escapeHtml(session.shipping.postalCode)}</p>
          <p>${escapeHtml(session.shipping.phone)}</p>
        </div>`
      : "";

    const itemsHtml =
      session.cart.length > 0
        ? `<ul class="line-items">
            ${session.cart
              .map(
                (item) => `<li>
                  <div>
                    <strong>${escapeHtml(item.name)}</strong>
                    ${item.size ? `<div class="item-meta">Size: ${escapeHtml(item.size)}</div>` : ""}
                  </div>
                  <span>${escapeHtml(formatPrice(currency, item.price))}</span>
                </li>`,
              )
              .join("\n")}
          </ul>`
        : "";

    const body = `
      <h1>Payment</h1>
      <p class="subtitle">Review your order and complete payment.</p>
      <div class="panel">
        ${shippingHtml}
        ${itemsHtml}
        <div class="info-box">
          <h2>Payment method</h2>
          <p>Paying with saved card ending 4242</p>
        </div>
        <form method="post" action="/pay">
          <button type="submit">Pay ${escapeHtml(formattedTotal)}</button>
        </form>
      </div>
    `;
    res.type("html").send(renderPage("Payment", body, session.cart.length));
  });

  app.post("/pay", (req, res) => {
    const session = getSession(req, res);
    const orderNumber = `WC-${crypto.randomInt(100000, 1000000)}`;
    session.lastOrder = {
      orderNumber,
      items: [...session.cart],
      total: cartTotal(session.cart),
      shipping: session.shipping ? { ...session.shipping } : undefined,
    };
    session.cart = [];
    res.redirect(303, "/done");
  });

  app.get("/done", (req, res) => {
    const session = getSession(req, res);
    const order = session.lastOrder;
    const orderNumber = order?.orderNumber ?? `WC-${crypto.randomInt(100000, 1000000)}`;

    const summaryHtml = order
      ? `${
          order.shipping
            ? `<div class="info-box">
                <h2>Delivering to</h2>
                <p><strong>${escapeHtml(order.shipping.fullName)}</strong></p>
                <p>${escapeHtml(order.shipping.address)}, ${escapeHtml(order.shipping.city)} ${escapeHtml(order.shipping.postalCode)}</p>
                <p>${escapeHtml(order.shipping.phone)}</p>
              </div>`
            : ""
        }
        ${
          order.items.length > 0
            ? `<ul class="line-items">
                ${order.items
                  .map(
                    (item) => `<li>
                      <div>
                        <strong>${escapeHtml(item.name)}</strong>
                        ${item.size ? `<div class="item-meta">Size: ${escapeHtml(item.size)}</div>` : ""}
                      </div>
                      <span>${escapeHtml(formatPrice(currency, item.price))}</span>
                    </li>`,
                  )
                  .join("\n")}
              </ul>
              <p class="total-row">Order total: ${escapeHtml(formatPrice(currency, order.total))}</p>`
            : ""
        }`
      : "";

    const body = `
      <div class="panel">
        <span class="badge">Payment received</span>
        <h1>Order confirmed</h1>
        <p class="order-number">Order number: ${escapeHtml(orderNumber)}</p>
        ${summaryHtml}
        <a class="btn btn-secondary" href="/">Continue shopping</a>
      </div>
    `;
    res.type("html").send(renderPage(`Order confirmed (${orderNumber})`, body, session.cart.length));
  });

  const handleReset = (req: Request, res: Response) => {
    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies[COOKIE_NAME];
    if (sid) {
      sessions.delete(sid);
    }
    const newSid = crypto.randomBytes(16).toString("hex");
    sessions.set(newSid, { cart: [] });
    res.setHeader("Set-Cookie", `${COOKIE_NAME}=${newSid}; Path=/; HttpOnly; SameSite=Lax`);
    res.redirect(303, "/");
  };

  app.get("/reset", handleReset);
  app.post("/reset", handleReset);

  return new Promise((resolve, reject) => {
    const server = app.listen(port, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      const url = `http://127.0.0.1:${address.port}`;
      resolve({
        url,
        close: () =>
          new Promise<void>((res, rej) => {
            server.close((err) => (err ? rej(err) : res()));
            server.closeAllConnections?.();
          }),
      });
    });
    server.on("error", reject);
  });
}
