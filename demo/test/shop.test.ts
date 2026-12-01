import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startShop } from "../src/shop/server";

let shop: { url: string; close(): Promise<void> };
beforeAll(async () => { shop = await startShop(0, "₹"); });
afterAll(async () => { await shop.close(); });

async function get(path: string, cookie = "") {
  const res = await fetch(shop.url + path, { headers: { cookie }, redirect: "manual" });
  return { status: res.status, body: await res.text(), cookie: res.headers.get("set-cookie") ?? cookie, location: res.headers.get("location") };
}
async function post(path: string, form: Record<string, string>, cookie: string) {
  const res = await fetch(shop.url + path, { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form), redirect: "manual" });
  return { status: res.status, location: res.headers.get("location"), body: await res.text() };
}

describe("demo shop", () => {
  it("lists the six products with prices", async () => {
    const { body } = await get("/");
    expect(body).toContain("Willow &amp; Co. Cricket Store");
    expect(body).toContain("Grade-A English Willow Bat");
    expect(body).toContain("₹18,500");
    expect((body.match(/href="\/product\//g) ?? []).length).toBe(6);
  });

  it("takes an order from product page to confirmation", async () => {
    const home = await get("/");
    const cookie = home.cookie.split(";")[0];
    const add = await post("/product/english-willow-bat", { size: "Short Handle (SH)" }, cookie);
    expect(add.location).toBe("/cart");
    const cart = await get("/cart", cookie);
    expect(cart.body).toContain("Order total: ₹18,500");
    expect(cart.body).toContain("Short Handle (SH)");
    const ship = await post("/checkout", { fullName: "Asha Rao", address: "42 MG Road", city: "Bengaluru", postalCode: "560001", phone: "+91 98765 43210" }, cookie);
    expect(ship.location).toBe("/pay");
    const pay = await get("/pay", cookie);
    expect(pay.body).toContain("Pay ₹18,500");
    expect(pay.body).toContain("Paying with saved card ending 4242");
    const paid = await post("/pay", {}, cookie);
    expect(paid.location).toBe("/done");
    const done = await get("/done", cookie);
    expect(done.body).toContain("Order confirmed");
    expect(done.body).toMatch(/Order number: WC-\d{6}/);
  });

  it("keeps the customer on checkout when a field is empty", async () => {
    const home = await get("/");
    const cookie = home.cookie.split(";")[0];
    const res = await post("/checkout", { fullName: "", address: "x", city: "y", postalCode: "1", phone: "2" }, cookie);
    expect(res.status).toBe(400);
    expect(res.body).toContain("Full name");
  });
});
