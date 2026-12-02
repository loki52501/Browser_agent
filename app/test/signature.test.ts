import { describe, expect, it } from "vitest";
import { RuleJudge } from "../src/adapters/judge/ruleJudge";
import {
  DefaultSignatureBuilder,
  extractGoalWords,
  extractRegistrableDomain,
  extractSignatureTags,
  inferTaskPhase,
} from "../src/model/memory/signature";
import type {
  PageSignature,
  PageType,
  SignatureTag,
  Snapshot,
} from "../src/model/types";

function makeSnapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    url: "https://shop.example.com/",
    title: "Example Shop",
    elements: [],
    pageText: "",
    ...overrides,
  };
}

describe("RuleJudge", () => {
  const judge = new RuleJudge();

  describe("classifyPageType", () => {
    it("classifies all 10 PageType values accurately from realistic snapshots", async () => {
      const cases: Array<{ name: string; snapshot: Snapshot; expected: PageType }> = [
        {
          name: "results_list",
          expected: "results_list",
          snapshot: makeSnapshot({
            url: "https://shop.example.com/search?q=running+shoes",
            title: "Search results for running shoes",
            elements: [
              { ref: "@e1", role: "button", name: "Add to cart" },
              { ref: "@e2", role: "button", name: "Add to cart" },
              { ref: "@e3", role: "link", name: "Next page" },
            ],
            pageText: "Showing 1-20 of 84 results for running shoes.",
          }),
        },
        {
          name: "item_page",
          expected: "item_page",
          snapshot: makeSnapshot({
            url: "https://shop.example.com/dp/B09XYZ123",
            title: "UltraLight Running Shoe",
            elements: [
              { ref: "@e1", role: "combobox", name: "Size" },
              { ref: "@e2", role: "button", name: "Add to cart" },
            ],
            pageText: "$129.99 In stock. Breathable mesh upper.",
          }),
        },
        {
          name: "cart",
          expected: "cart",
          snapshot: makeSnapshot({
            url: "https://shop.example.com/cart",
            title: "Your Shopping Cart",
            elements: [
              { ref: "@e1", role: "button", name: "Remove" },
              { ref: "@e2", role: "button", name: "Proceed to checkout" },
            ],
            pageText: "Subtotal: $129.99",
          }),
        },
        {
          name: "checkout",
          expected: "checkout",
          snapshot: makeSnapshot({
            url: "https://shop.example.com/checkout",
            title: "Checkout",
            elements: [
              { ref: "@e1", role: "textbox", name: "Card number" },
              { ref: "@e2", role: "textbox", name: "CVV" },
              { ref: "@e3", role: "button", name: "Place order" },
            ],
            pageText: "Order total: $139.99",
          }),
        },
        {
          name: "login",
          expected: "login",
          snapshot: makeSnapshot({
            url: "https://shop.example.com/account/home",
            title: "Welcome back",
            elements: [
              { ref: "@e1", role: "textbox", name: "Email" },
              { ref: "@e2", role: "textbox", name: "Password" },
              { ref: "@e3", role: "button", name: "Sign in" },
            ],
            pageText: "Enter your credentials to continue.",
          }),
        },
        {
          name: "form",
          expected: "form",
          snapshot: makeSnapshot({
            url: "https://support.example.com/contact",
            title: "Contact Us",
            elements: [
              { ref: "@e1", role: "textbox", name: "Full name" },
              { ref: "@e2", role: "textbox", name: "Message" },
              { ref: "@e3", role: "button", name: "Submit" },
            ],
            pageText: "Send us a message and we will reply soon.",
          }),
        },
        {
          name: "seat_map",
          expected: "seat_map",
          snapshot: makeSnapshot({
            url: "https://tickets.example.com/booking/seats",
            title: "Select your seats",
            elements: [
              { ref: "@e1", role: "button", name: "Row A Seat 1 - Available" },
              { ref: "@e2", role: "button", name: "Row A Seat 2 - Available" },
            ],
            pageText: "Stage at top. Choose seats.",
          }),
        },
        {
          name: "article",
          expected: "article",
          snapshot: makeSnapshot({
            url: "https://blog.example.com/articles/shoe-care",
            title: "How to Clean Running Shoes",
            elements: [{ ref: "@e1", role: "link", name: "Home" }],
            pageText:
              "Published on May 12. 5 min read. Keeping your running shoes clean extends their lifespan significantly. Brush off loose dirt first, then gently wash the upper with mild soap and lukewarm water. Avoid placing them in a dryer because high heat can warp the foam midsole.",
          }),
        },
        {
          name: "error",
          expected: "error",
          snapshot: makeSnapshot({
            url: "https://shop.example.com/404",
            title: "404 Page Not Found",
            elements: [{ ref: "@e1", role: "link", name: "Go home" }],
            pageText: "The page you requested could not be found.",
          }),
        },
        {
          name: "other",
          expected: "other",
          snapshot: makeSnapshot({
            url: "https://shop.example.com/",
            title: "Example Storefront",
            elements: [{ ref: "@e1", role: "link", name: "Browse Deals" }],
            pageText: "Welcome to Example Storefront.",
          }),
        },
      ];

      for (const tc of cases) {
        const result = await judge.classifyPageType(tc.snapshot);
        expect(result, `Expected ${tc.name} -> ${tc.expected}`).toBe(tc.expected);
      }
    });
  });

  describe("doesStepPay", () => {
    it("flags explicit paying/ordering clicks and checkout-context commits", async () => {
      const itemSnap = makeSnapshot({
        url: "https://shop.example.com/dp/123",
        title: "Cricket Bat",
      });
      const cartSnap = makeSnapshot({
        url: "https://shop.example.com/cart",
        title: "Shopping Cart",
      });
      const checkoutSnap = makeSnapshot({
        url: "https://shop.example.com/checkout",
        title: "Checkout",
        elements: [{ ref: "@e1", role: "textbox", name: "Card number" }],
      });

      expect(
        await judge.doesStepPay(
          { action: "click", role: "button", name: "Place order" },
          itemSnap
        )
      ).toBe(true);
      expect(
        await judge.doesStepPay(
          { action: "click", role: "button", name: "Pay $49.99" },
          checkoutSnap
        )
      ).toBe(true);
      expect(
        await judge.doesStepPay(
          { action: "click", role: "button", name: "Confirm" },
          checkoutSnap
        )
      ).toBe(true);
      expect(
        await judge.doesStepPay(
          { action: "click", role: "button", name: "Proceed to checkout" },
          cartSnap
        )
      ).toBe(false);
      expect(
        await judge.doesStepPay(
          { action: "click", role: "button", name: "Add to cart" },
          itemSnap
        )
      ).toBe(false);
      expect(
        await judge.doesStepPay(
          { action: "fill", role: "textbox", name: "Search", value: "bat" },
          itemSnap
        )
      ).toBe(false);
    });
  });

  describe("didStepSucceed", () => {
    it("detects URL/title/text progression as success", async () => {
      const before = makeSnapshot({
        url: "https://shop.example.com/cart",
        title: "Cart",
        pageText: "1 item",
      });
      const afterNav = makeSnapshot({
        url: "https://shop.example.com/checkout",
        title: "Checkout",
        pageText: "Enter shipping address",
      });

      const res = await judge.didStepSucceed({
        intent: "Proceed to checkout",
        before,
        after: afterNav,
      });
      expect(res.succeeded).toBe(true);
    });

    it("fails when a new error banner or error page appears", async () => {
      const before = makeSnapshot({
        url: "https://shop.example.com/checkout",
        title: "Checkout",
        pageText: "Order total: $50.00",
      });
      const afterErrorBanner = makeSnapshot({
        url: "https://shop.example.com/checkout",
        title: "Checkout",
        elements: [
          {
            ref: "@e9",
            role: "alert",
            name: "Payment declined: insufficient funds",
          },
        ],
        pageText: "Order total: $50.00\nPayment declined.",
      });

      const res = await judge.didStepSucceed({
        intent: "Place order",
        before,
        after: afterErrorBanner,
      });
      expect(res.succeeded).toBe(false);
      expect(res.reason.toLowerCase()).toContain("error");

      const afterErrorPage = makeSnapshot({
        url: "https://shop.example.com/500",
        title: "500 Internal Server Error",
        pageText: "Something went wrong.",
      });
      const resPage = await judge.didStepSucceed({
        intent: "Submit",
        before,
        after: afterErrorPage,
      });
      expect(resPage.succeeded).toBe(false);
    });

    it("fails on active click when page did not change at all", async () => {
      const snap = makeSnapshot({
        url: "https://shop.example.com/item/1",
        title: "Item 1",
        elements: [{ ref: "@e1", role: "button", name: "Add to cart" }],
        pageText: "$19.99",
      });

      const res = await judge.didStepSucceed({
        intent: "Click Add to cart",
        before: snap,
        after: snap,
      });
      expect(res.succeeded).toBe(false);
    });
  });
});

describe("extractRegistrableDomain", () => {
  it("normalizes subdomains, multi-part TLDs, IPv4, localhost, and invalid URLs", () => {
    expect(extractRegistrableDomain("https://www.amazon.com/dp/B001")).toBe(
      "amazon.com"
    );
    expect(extractRegistrableDomain("https://shop.example.co.uk/cart")).toBe(
      "example.co.uk"
    );
    expect(extractRegistrableDomain("https://pay.vendor.co.in/checkout")).toBe(
      "vendor.co.in"
    );
    expect(extractRegistrableDomain("https://a.b.store.com.au:8443/items")).toBe(
      "store.com.au"
    );
    expect(extractRegistrableDomain("http://127.0.0.1:4100/shop")).toBe(
      "127.0.0.1"
    );
    expect(extractRegistrableDomain("http://localhost:3000/")).toBe(
      "localhost"
    );
    expect(extractRegistrableDomain("")).toBe("");
  });
});

describe("extractGoalWords", () => {
  it("lowercases keywords, strips stop words, and deduplicates", () => {
    expect(
      extractGoalWords("Please find the cheapest red running shoes for me and buy shoes")
    ).toEqual(["find", "cheapest", "red", "running", "shoes", "buy"]);
  });
});

describe("inferTaskPhase", () => {
  it("infers all 5 phases and respects requestedPhase", () => {
    expect(inferTaskPhase("results_list", [], "find a laptop")).toBe("find");
    expect(inferTaskPhase("item_page", ["price_visible"], "buy a laptop")).toBe(
      "compare"
    );
    expect(
      inferTaskPhase("results_list", [], "find cheapest laptop under $800")
    ).toBe("compare");
    expect(inferTaskPhase("form", ["address_form"], "book hotel")).toBe("fill");
    expect(inferTaskPhase("checkout", ["payment_fields"], "buy bat")).toBe("pay");
    expect(
      inferTaskPhase("other", ["confirmation_number"], "order bat")
    ).toBe("verify");
    expect(inferTaskPhase("results_list", [], "buy bat", "pay")).toBe("pay");
  });
});

describe("extractSignatureTags — all 26 tags", () => {
  const tagFixtures: Record<
    SignatureTag,
    Parameters<typeof extractSignatureTags>[0]
  > = {
    cookie_banner: {
      goal: "buy shoes",
      snapshot: makeSnapshot({
        elements: [{ ref: "@e1", role: "button", name: "Accept all cookies" }],
        pageText: "We use cookies to personalize content.",
      }),
    },
    modal_open: {
      goal: "buy shoes",
      snapshot: makeSnapshot({
        elements: [
          { ref: "@e1", role: "dialog", name: "Subscribe to newsletter" },
          { ref: "@e2", role: "button", name: "Close" },
        ],
      }),
    },
    login_form: {
      goal: "sign in",
      snapshot: makeSnapshot({
        url: "https://shop.example.com/signin",
        elements: [
          { ref: "@e1", role: "textbox", name: "Email" },
          { ref: "@e2", role: "password", name: "Password" },
          { ref: "@e3", role: "button", name: "Sign in" },
        ],
      }),
    },
    payment_fields: {
      goal: "checkout",
      snapshot: makeSnapshot({
        url: "https://shop.example.com/checkout",
        elements: [
          { ref: "@e1", role: "textbox", name: "Card number" },
          { ref: "@e2", role: "textbox", name: "CVV" },
        ],
        redactedFields: ["cardNumber"],
      }),
    },
    duplicate_control_names: {
      goal: "buy shoes",
      snapshot: makeSnapshot({
        elements: [
          { ref: "@e1", role: "button", name: "Add to cart" },
          { ref: "@e2", role: "button", name: "Add to cart" },
        ],
      }),
    },
    date_picker: {
      goal: "book hotel",
      snapshot: makeSnapshot({
        elements: [
          { ref: "@e1", role: "textbox", name: "Check-in date" },
          { ref: "@e2", role: "calendar", name: "Select date" },
        ],
      }),
    },
    pagination: {
      goal: "find headphones",
      snapshot: makeSnapshot({
        elements: [
          { ref: "@e1", role: "link", name: "Previous" },
          { ref: "@e2", role: "link", name: "1" },
          { ref: "@e3", role: "link", name: "2" },
          { ref: "@e4", role: "link", name: "Next" },
        ],
        pageText: "Page 1 of 10",
      }),
    },
    endless_scroll: {
      goal: "browse feed",
      snapshot: makeSnapshot({
        elements: [{ ref: "@e1", role: "button", name: "Load more" }],
        pageText: "Scroll down for more results.",
      }),
    },
    error_banner: {
      goal: "pay order",
      snapshot: makeSnapshot({
        elements: [
          { ref: "@e1", role: "alert", name: "Payment failed. Try another card." },
        ],
        pageText: "Something went wrong while charging your card.",
      }),
    },
    last_step_failed: {
      goal: "click next",
      lastStepFailed: true,
      snapshot: makeSnapshot(),
    },
    same_page_three_turns: {
      goal: "fill form",
      samePageTurns: 3,
      snapshot: makeSnapshot(),
    },
    captcha_present: {
      goal: "login",
      snapshot: makeSnapshot({
        url: "https://shop.example.com/challenge",
        pageText: "Verify you are human by completing the reCAPTCHA.",
      }),
    },
    otp_field: {
      goal: "sign in",
      snapshot: makeSnapshot({
        url: "https://shop.example.com/mfa",
        elements: [
          { ref: "@e1", role: "textbox", name: "Verification code" },
        ],
        pageText: "Enter the 6-digit verification code from your authenticator app.",
      }),
    },
    price_visible: {
      goal: "compare prices",
      snapshot: makeSnapshot({
        pageText: "Special offer: $49.95 today only.",
      }),
    },
    cart_badge: {
      goal: "view cart",
      snapshot: makeSnapshot({
        elements: [{ ref: "@e1", role: "link", name: "Cart (3)" }],
      }),
    },
    out_of_stock: {
      goal: "buy bat",
      snapshot: makeSnapshot({
        pageText: "Grade-A Willow Bat — Currently unavailable / Out of stock.",
      }),
    },
    empty_results: {
      goal: "find unicorn",
      snapshot: makeSnapshot({
        url: "https://shop.example.com/search?q=unicorn",
        pageText: "No results found for 'unicorn'.",
      }),
    },
    form_validation_error: {
      goal: "submit address",
      snapshot: makeSnapshot({
        pageText: "Please enter a valid email. This field is required.",
      }),
    },
    address_form: {
      goal: "enter shipping",
      snapshot: makeSnapshot({
        elements: [
          { ref: "@e1", role: "textbox", name: "Street address" },
          { ref: "@e2", role: "textbox", name: "City" },
          { ref: "@e3", role: "textbox", name: "Postal code" },
        ],
      }),
    },
    shipping_options: {
      goal: "select delivery",
      snapshot: makeSnapshot({
        elements: [
          { ref: "@e1", role: "radio", name: "Standard shipping - Free" },
          { ref: "@e2", role: "radio", name: "Express shipping - $12.00" },
        ],
      }),
    },
    terms_checkbox: {
      goal: "place order",
      snapshot: makeSnapshot({
        elements: [
          {
            ref: "@e1",
            role: "checkbox",
            name: "I agree to the Terms and Conditions",
          },
        ],
      }),
    },
    discount_code_field: {
      goal: "apply coupon",
      snapshot: makeSnapshot({
        elements: [
          { ref: "@e1", role: "textbox", name: "Promo code" },
          { ref: "@e2", role: "button", name: "Apply promo" },
        ],
      }),
    },
    external_redirect: {
      goal: "pay via partner",
      snapshot: makeSnapshot({
        url: "https://checkout.stripe.com/pay/cs_test_123",
      }),
      previousSignature: {
        site: "example.com",
        url: "https://shop.example.com/cart",
        pageType: "cart",
        phase: "compare",
        tags: [],
        goalWords: ["pay"],
        signatureHash: "0123456789abcdef",
      },
    },
    dropdown_select: {
      goal: "pick size",
      snapshot: makeSnapshot({
        elements: [{ ref: "@e1", role: "combobox", name: "Size" }],
      }),
    },
    multi_step_wizard: {
      goal: "book ticket",
      snapshot: makeSnapshot({
        pageText: "Step 2 of 4: Passenger Details",
      }),
    },
    confirmation_number: {
      goal: "order bat",
      snapshot: makeSnapshot({
        title: "Order Confirmed",
        pageText: "Thank you for your order! Order #ORD-987654.",
      }),
    },
  };

  it("covers every one of the 26 SignatureTag values", () => {
    const allTags = Object.keys(tagFixtures) as SignatureTag[];
    expect(allTags).toHaveLength(26);

    for (const tag of allTags) {
      const extracted = extractSignatureTags(tagFixtures[tag]);
      expect(extracted, `Expected tag "${tag}" to be extracted`).toContain(tag);
    }
  });

  it("does not fire tags spuriously on a plain minimal page", () => {
    const tags = extractSignatureTags({
      goal: "browse homepage",
      lastStepFailed: false,
      samePageTurns: 1,
      snapshot: makeSnapshot({
        url: "https://example.com/",
        title: "Home",
        elements: [{ ref: "@e1", role: "link", name: "About" }],
        pageText: "Welcome to our website.",
      }),
    });
    expect(tags).toEqual([]);
  });
});

describe("DefaultSignatureBuilder", () => {
  it("produces deterministic signatureHash across identical semantic states", async () => {
    const judge = new RuleJudge();
    const builder = new DefaultSignatureBuilder({
      classifyPageType: (snap) => judge.classifyPageType(snap),
    });

    const sig1: PageSignature = await builder.build({
      goal: "Buy the cheapest cricket bat",
      snapshot: makeSnapshot({
        url: "https://www.shop.example.co.uk/search?q=cricket+bat&ref=1",
        title: "Search results for cricket bat",
        elements: [
          { ref: "@e1", role: "button", name: "Add to cart" },
          { ref: "@e2", role: "button", name: "Add to cart" },
        ],
        pageText: "Showing 1-10 of 25 results. $45.00",
      }),
    });

    const sig2: PageSignature = await builder.build({
      goal: "Buy the cheapest cricket bat",
      snapshot: makeSnapshot({
        url: "https://m.shop.example.co.uk/search?q=cricket+bat&ref=2",
        title: "Search results for cricket bat",
        elements: [
          { ref: "@e1", role: "button", name: "Add to cart" },
          { ref: "@e2", role: "button", name: "Add to cart" },
        ],
        pageText: "Showing 1-10 of 25 results. $45.00",
      }),
    });

    expect(sig1.site).toBe("example.co.uk");
    expect(sig1.pageType).toBe("results_list");
    expect(sig1.phase).toBe("compare");
    expect(sig1.tags).toContain("duplicate_control_names");
    expect(sig1.tags).toContain("price_visible");
    expect(sig1.tags).toContain("pagination");
    expect(sig1.signatureHash).toMatch(/^[a-f0-9]{16}$/);
    expect(sig1.signatureHash).toBe(sig2.signatureHash);

    const sigChanged = await builder.build({
      goal: "Buy the cheapest cricket bat",
      lastStepFailed: true,
      snapshot: makeSnapshot({
        url: "https://www.shop.example.co.uk/search?q=cricket+bat&ref=1",
        title: "Search results for cricket bat",
        elements: [
          { ref: "@e1", role: "button", name: "Add to cart" },
          { ref: "@e2", role: "button", name: "Add to cart" },
        ],
        pageText: "Showing 1-10 of 25 results. $45.00",
      }),
    });
    expect(sigChanged.signatureHash).not.toBe(sig1.signatureHash);
  });

  it("works with its built-in fallback classifier when no classifier option is passed", async () => {
    const builder = new DefaultSignatureBuilder();
    const sig = await builder.build({
      goal: "Place order",
      snapshot: makeSnapshot({
        url: "https://store.example.com/checkout",
        title: "Checkout",
        elements: [{ ref: "@e1", role: "textbox", name: "Card number" }],
      }),
    });

    expect(sig.pageType).toBe("checkout");
    expect(sig.phase).toBe("pay");
    expect(sig.tags).toContain("payment_fields");
  });
});
