import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, beforeEach, describe, it } from "node:test";
import qs from "qs";
import { parseInput, findCommand } from "../src/cli.ts";
import { createShopClient } from "../src/shop/client.ts";
import { descriptionIssues, duplicateDescriptions, leadSentence } from "../src/shop/content.ts";
import { setStock } from "../src/shop/inventory.ts";
import { orderAction } from "../src/shop/orders.ts";
import { parseSince } from "../src/shop/orders.ts";
import type { RawPrice } from "../src/shop/catalog.ts";
import { buildPricePayload, newAmount, setPrices } from "../src/shop/pricing.ts";
import { findProducts, getProduct, updateProducts } from "../src/shop/products.ts";
import { SHOP_TOOLS } from "../src/shop/registry.ts";
import { createMcpServer } from "../src/tools.ts";
import { loadCatalog } from "../src/oas.ts";

type Handler = (query: Record<string, unknown>, body: Record<string, unknown> | undefined) => unknown;

const calls: { method: string; path: string; query: Record<string, unknown>; body?: Record<string, unknown> }[] = [];
let routes: Record<string, Handler> = {};

const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
        const [path, search = ""] = (req.url ?? "").split("?");
        const query = qs.parse(search) as Record<string, unknown>;
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
        calls.push({ method: req.method ?? "", path, query, body });
        const handler = routes[`${req.method} ${path}`];
        if (!handler) return void res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ message: `no route ${req.method} ${path}` }));
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(handler(query, body)));
    });
});
const baseUrl = new Promise<string>((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
after(() => server.close());

async function client() {
    return createShopClient({ baseUrl: await baseUrl }, "jwt");
}

const posts = () => calls.filter((call) => call.method === "POST");

const CHANNELS = {
    sales_channels: [
        { id: "sc_vk", name: "VapeKitchen", metadata: { brand: "vapekitchen" } },
        { id: "sc_uw", name: "UmyjWóz", metadata: { brand: "umyjwoz" } },
    ],
};

const POLISH = "Szampon samochodowy o neutralnym pH, bezpieczny dla wosków i powłok ceramicznych. ".repeat(5);

beforeEach(() => {
    calls.length = 0;
    routes = { "GET /admin/sales-channels": () => CHANNELS, "GET /admin/product-placement": () => ({ issues: [], checked: 0 }) };
});

describe("description checks", () => {
    it("accepts good plain Polish text", () => {
        assert.deepEqual(descriptionIssues(POLISH, "Szampon"), []);
    });

    it("flags markup, length, lead and diacritics", () => {
        assert.deepEqual(descriptionIssues("", "x"), ["missing_description"]);
        assert.ok(descriptionIssues("<p>Opis</p>").includes("html_in_description"));
        assert.ok(descriptionIssues("Opis&nbsp;produktu").includes("html_in_description"));
        assert.ok(descriptionIssues("## Opis\n**mocny** liquid").includes("markdown_in_description"));
        assert.ok(descriptionIssues("Krótki opis.").includes("short_description"));
        assert.ok(descriptionIssues(`${"a".repeat(200)}. ${POLISH}`).includes("long_lead_sentence"));
        assert.ok(descriptionIssues("Shampoo for cars with neutral pH. ".repeat(12)).includes("missing_diacritics"));
        assert.ok(descriptionIssues("Szampon", "szampon").includes("description_equals_title"));
        assert.ok(!descriptionIssues(`• pojemność: 500 ml\n• pH: 7\n\n${POLISH}`).includes("markdown_in_description"));
    });

    it("takes the lead sentence from the first paragraph", () => {
        assert.equal(leadSentence("Pierwsze zdanie. Drugie zdanie.\n\nAkapit."), "Pierwsze zdanie.");
        assert.equal(leadSentence("Bez kropki\nDruga linia"), "Bez kropki");
    });

    it("finds duplicate descriptions ignoring case and whitespace", () => {
        const ids = duplicateDescriptions([
            { id: "a", description: "Ten sam  opis" },
            { id: "b", description: "ten sam opis " },
            { id: "c", description: "Inny" },
            { id: "d", description: "" },
        ]);
        assert.deepEqual([...ids].sort(), ["a", "b"]);
    });
});

describe("pricing helpers", () => {
    const prices: RawPrice[] = [
        { id: "p_base", amount: 10, currency_code: "pln", rules: {} },
        { id: "p_region", amount: 9, currency_code: "pln", rules: { region_id: "reg_1" } },
        { id: "p_tier", amount: 8, currency_code: "pln", min_quantity: 10, rules: {} },
        { id: "p_eur", amount: 3, currency_code: "eur", rules: {} },
        { id: "p_list", amount: 7, currency_code: "pln", rules: {} },
    ];

    it("changes only the base price and keeps every other price with its rules and tiers", () => {
        assert.deepEqual(buildPricePayload(prices, new Set(["p_list"]), "pln", 12.5), [
            { id: "p_base", currency_code: "pln", amount: 12.5, rules: {} },
            { id: "p_region", currency_code: "pln", amount: 9, rules: { region_id: "reg_1" } },
            { id: "p_tier", currency_code: "pln", amount: 8, rules: {}, min_quantity: 10 },
            { id: "p_eur", currency_code: "eur", amount: 3, rules: {} },
        ]);
    });

    it("adds a base price when the currency has none", () => {
        const payload = buildPricePayload([prices[3]], new Set(), "PLN", 20);
        assert.deepEqual(payload.at(-1), { currency_code: "pln", amount: 20, rules: {} });
        assert.equal(payload.length, 2);
    });

    it("computes amounts", () => {
        assert.equal(newAmount({ percent: 10 }, 19.99), 21.99);
        assert.equal(newAmount({ percent: -15 }, 49.99), 42.49);
        assert.equal(newAmount({ amount: 12.345 }, null), 12.35);
        assert.throws(() => newAmount({ percent: 10 }, null), /No current price/);
        assert.throws(() => newAmount({ amount: 0 }, 5), /greater than 0/);
    });
});

describe("parseSince", () => {
    it("reads relative and ISO dates", () => {
        const now = new Date("2026-11-26T12:00:00Z");
        assert.equal(parseSince("24h", now), "2026-11-25T12:00:00.000Z");
        assert.equal(parseSince("2w", now), "2026-11-12T12:00:00.000Z");
        assert.equal(parseSince("2026-11-01", now), "2026-11-01T00:00:00.000Z");
        assert.throws(() => parseSince("yesterday", now), /Cannot read date/);
    });
});

describe("shop_set_prices", () => {
    beforeEach(() => {
        routes["GET /admin/product-variants"] = () => ({
            variants: [
                {
                    id: "var_1",
                    sku: "SKU-1",
                    product_id: "prod_1",
                    product: { id: "prod_1", title: "Liquid" },
                    prices: [
                        { id: "p1", amount: 20, currency_code: "pln", rules: {} },
                        { id: "pl1", amount: 15, currency_code: "pln", rules: {} },
                    ],
                },
            ],
        });
        routes["GET /admin/price-lists"] = () => ({ price_lists: [{ id: "plist", prices: [{ id: "pl1" }] }], count: 1 });
        routes["POST /admin/products/prod_1/variants/var_1"] = () => ({ product: {} });
    });

    it("previews without writing", async () => {
        const result = await setPrices(await client(), { changes: [{ sku: "SKU-1", percent: 10 }, { sku: "NOPE", amount: 5 }] });
        assert.equal(result.applied, false);
        assert.deepEqual(result.summary, { would_update: 1, updated: 0, unchanged: 0, error: 1 });
        assert.equal(result.results.find((row) => row.sku === "SKU-1")?.after, 22);
        assert.equal(posts().length, 0);
    });

    it("applies with the full price set minus price-list prices", async () => {
        const result = await setPrices(await client(), { changes: [{ sku: "SKU-1", amount: 25 }], apply: true });
        assert.equal(result.summary.updated, 1);
        assert.deepEqual(posts()[0].body, { prices: [{ id: "p1", currency_code: "pln", amount: 25, rules: {} }] });
    });

    it("rejects ambiguous changes", async () => {
        const result = await setPrices(await client(), { changes: [{ sku: "SKU-1", amount: 5, percent: 3 }] });
        assert.match(result.results[0].error ?? "", /exactly one of amount/);
    });
});

describe("shop_set_stock", () => {
    beforeEach(() => {
        routes["GET /admin/inventory-items"] = () => ({
            inventory_items: [
                { id: "iitem_1", sku: "SKU-1", location_levels: [{ id: "lvl", location_id: "sloc_1", stocked_quantity: 5, reserved_quantity: 4 }] },
                { id: "iitem_2", sku: "SKU-2", location_levels: [] },
            ],
        });
        routes["GET /admin/stock-locations"] = () => ({ stock_locations: [{ id: "sloc_1", name: "Magazyn" }] });
        routes["POST /admin/inventory-items/iitem_1/location-levels/sloc_1"] = () => ({});
        routes["POST /admin/inventory-items/iitem_2/location-levels"] = () => ({});
    });

    it("adjusts, creates missing levels, warns under reservations and rejects bad input", async () => {
        const result = await setStock(await client(), {
            changes: [
                { sku: "SKU-1", adjust: -2 },
                { sku: "SKU-2", quantity: 7 },
                { sku: "SKU-3", quantity: 1 },
            ],
            apply: true,
        });
        const [first, second, third] = result.results;
        assert.deepEqual(first.stocked, { before: 5, after: 3 });
        assert.match(first.warning ?? "", /reserved/);
        assert.equal(second.status, "updated");
        assert.match(third.error ?? "", /No inventory item/);
        assert.deepEqual(
            posts().map((call) => [call.path, call.body]),
            [
                ["/admin/inventory-items/iitem_1/location-levels/sloc_1", { stocked_quantity: 3 }],
                ["/admin/inventory-items/iitem_2/location-levels", { location_id: "sloc_1", stocked_quantity: 7 }],
            ],
        );
    });

    it("refuses negative results", async () => {
        const result = await setStock(await client(), { changes: [{ sku: "SKU-1", adjust: -9 }] });
        assert.match(result.results[0].error ?? "", />= 0/);
    });
});

describe("shop_update_products", () => {
    beforeEach(() => {
        routes["GET /admin/products/prod_1"] = () => ({
            product: { id: "prod_1", title: "Szampon", handle: "szampon", status: "draft", description: "Stary opis.", metadata: { brand: "Koch", old: 1 } },
        });
        routes["POST /admin/products/prod_1"] = () => ({ product: {} });
    });

    it("sends only changed fields and turns null metadata into a delete", async () => {
        const result = await updateProducts(await client(), {
            updates: [{ product: "prod_1", title: "Szampon", description: POLISH, status: "published", metadata: { brand: "Koch", old: null, ean: "590" } }],
            apply: true,
        });
        assert.equal(result.summary.updated, 1);
        assert.deepEqual(posts()[0].body, { status: "published", description: POLISH.trim(), metadata: { old: "", ean: "590" } });
    });

    it("rejects HTML descriptions and reports unchanged products", async () => {
        const result = await updateProducts(await client(), {
            updates: [{ product: "prod_1", description: "<p>Opis</p>" }],
        });
        assert.equal(result.results[0].status, "error");
        assert.match(result.results[0].error ?? "", /html_in_description/);
        const same = await updateProducts(await client(), { updates: [{ product: "prod_1", description: "Stary opis." }] });
        assert.equal(same.results[0].status, "unchanged");
        assert.equal(posts().length, 0);
    });
});

describe("shop_find_products", () => {
    it("filters by issue and reports stock and duplicates", async () => {
        routes["GET /admin/products"] = () => ({
            products: [
                { id: "prod_a", title: "A", handle: "a", status: "published", description: POLISH, thumbnail: "/a.jpg", sales_channels: [{ id: "sc_uw" }], variants: [{ id: "va", sku: "A", prices: [{ id: "p", amount: 10, currency_code: "pln", rules: {} }] }] },
                { id: "prod_b", title: "B", handle: "b", status: "published", description: POLISH, thumbnail: null, sales_channels: [{ id: "sc_uw" }], variants: [{ id: "vb", sku: "B" }] },
                { id: "prod_c", title: "C", handle: "c", status: "published", description: "", thumbnail: "/c.jpg", sales_channels: [{ id: "sc_uw" }], variants: [{ id: "vc", sku: "C" }] },
            ],
            count: 3,
        });
        routes["GET /admin/product-variants"] = () => ({
            variants: [
                { id: "va", manage_inventory: true, inventory_quantity: 0 },
                { id: "vb", manage_inventory: true, inventory_quantity: 50 },
                { id: "vc", manage_inventory: false, inventory_quantity: 0 },
            ],
        });
        const result = await findProducts(await client(), { brand: "umyjwoz", issue: "duplicate_description" });
        assert.equal(calls.find((call) => call.path === "/admin/products")?.query.sales_channel_id?.toString(), "sc_uw");
        assert.deepEqual(result.products.map((product) => product.id), ["prod_a", "prod_b"]);
        assert.deepEqual(result.issue_counts, { duplicate_description: 2, out_of_stock: 1, no_thumbnail: 1, missing_description: 1 });
        assert.deepEqual(result.products[0].variants[0], { id: "va", sku: "A", title: null, prices: { PLN: 10 }, stock: 0 });
        const missing = await findProducts(await client(), { issue: "any_content" });
        assert.deepEqual(missing.products.map((product) => product.id), ["prod_a", "prod_b", "prod_c"]);
    });

    it("rejects an unknown brand with the available ones", async () => {
        await assert.rejects(findProducts(await client(), { brand: "nope" }), /Available: vapekitchen, umyjwoz/);
    });

    it("adds placement codes and keeps them out of any_content", async () => {
        routes["GET /admin/products"] = () => ({
            products: [
                { id: "prod_a", title: "A", handle: "a", status: "published", description: POLISH, thumbnail: "/a.jpg", sales_channels: [{ id: "sc_vk" }], variants: [] },
                { id: "prod_b", title: "B", handle: "b", status: "published", description: "", thumbnail: "/b.jpg", sales_channels: [{ id: "sc_vk" }], variants: [] },
            ],
            count: 2,
        });
        routes["GET /admin/product-placement"] = () => ({ issues: [{ product_id: "prod_a", title: "A", handle: "a", codes: ["no_category", "category_outside_shop"] }], checked: 2 });
        const placed = await findProducts(await client(), { issue: "any_placement" });
        assert.deepEqual(placed.products.map((product) => product.id), ["prod_a"]);
        assert.deepEqual(placed.products[0].issues, ["no_category", "category_outside_shop"]);
        assert.deepEqual(placed.issue_counts, { no_category: 1, category_outside_shop: 1, missing_description: 1 });
        assert.deepEqual((await findProducts(await client(), { issue: "no_category" })).products.map((product) => product.id), ["prod_a"]);
        assert.deepEqual((await findProducts(await client(), { issue: "any_content" })).products.map((product) => product.id), ["prod_b"]);
    });
});

describe("shop_get_product", () => {
    it("reports the product's own placement codes", async () => {
        routes["GET /admin/products/prod_a"] = () => ({ product: { id: "prod_a", title: "A", handle: "a", status: "published", description: POLISH, thumbnail: "/a.jpg", sales_channels: [], variants: [] } });
        routes["GET /admin/stock-locations"] = () => ({ stock_locations: [] });
        routes["GET /admin/product-placement"] = (query) => ({ issues: query.product_id === "prod_a" ? [{ product_id: "prod_a", title: "A", handle: "a", codes: ["no_channel"] }] : [], checked: 1 });
        assert.deepEqual((await getProduct(await client(), { product: "prod_a" })).issues, ["no_channel"]);
    });
});

describe("shop_order_action", () => {
    const order = {
        id: "order_1",
        display_id: 1042,
        status: "pending",
        currency_code: "pln",
        items: [
            { id: "item_1", title: "Szampon", quantity: 3, detail: { fulfilled_quantity: 1 } },
            { id: "item_2", title: "Wosk", quantity: 1, detail: { fulfilled_quantity: 1 } },
        ],
        payment_collections: [{ payments: [{ id: "pay_1", provider_id: "pp_stripe", amount: 100, captures: [] }] }],
        fulfillments: [{ id: "ful_1", items: [{ line_item_id: "item_2", quantity: 1 }], labels: [] }],
    };

    beforeEach(() => {
        routes["GET /admin/orders"] = () => ({ orders: [{ id: "order_9", display_id: 10420 }, { id: "order_1", display_id: 1042 }] });
        routes["GET /admin/orders/order_1"] = () => ({ order });
        routes["POST /admin/orders/order_1/fulfillments"] = () => ({ order });
        routes["POST /admin/orders/order_1/fulfillments/ful_1/shipments"] = () => ({ order });
    });

    it("previews fulfilling the remaining quantities by order number", async () => {
        const result = await orderAction(await client(), { order: "#1042", action: "fulfill" });
        assert.ok("calls" in result && !result.applied);
        assert.deepEqual(result.calls, ["POST /admin/orders/order_1/fulfillments"]);
        assert.equal(posts().length, 0);
    });

    it("applies fulfill and mark_shipped with the right bodies", async () => {
        await orderAction(await client(), { order: "order_1", action: "fulfill", notify: false, apply: true });
        await orderAction(await client(), { order: "order_1", action: "mark_shipped", apply: true });
        assert.deepEqual(
            posts().map((call) => call.body),
            [
                { items: [{ id: "item_1", quantity: 2 }], no_notification: true },
                { items: [{ id: "item_2", quantity: 1 }], no_notification: false },
            ],
        );
    });

    it("refuses refunds without an amount and tracking without a url", async () => {
        await assert.rejects(orderAction(await client(), { order: "order_1", action: "refund" }), /explicit amount/);
        await assert.rejects(orderAction(await client(), { order: "order_1", action: "mark_shipped", tracking_number: "123" }), /tracking_url/);
    });
});

describe("registration and CLI", () => {
    it("registers every shop tool next to the generic ones", () => {
        const names = SHOP_TOOLS.map((tool) => tool.name);
        assert.equal(new Set(names).size, names.length);
        assert.doesNotThrow(() =>
            createMcpServer({ catalog: loadCatalog(), medusa: { baseUrl: "http://x" }, serverName: "t", resolveSession: async () => ({ email: "e" }), audit: () => {} }),
        );
    });

    it("validates CLI input strictly against the tool schema", () => {
        const tool = findCommand("set-stock");
        assert.ok(tool);
        assert.deepEqual(parseInput(tool, '{"changes":[{"sku":"A","adjust":2}]}'), { changes: [{ sku: "A", adjust: 2 }] });
        assert.throws(() => parseInput(tool, '{"changes":[],"aply":true}'), /Invalid input/);
        assert.throws(() => parseInput(tool, "{oops"), /must be JSON/);
        assert.equal(findCommand("shop_overview")?.command, "overview");
        assert.doesNotThrow(() => parseInput(findCommand("find-products")!, '{"issue":"any_placement"}'));
        assert.doesNotThrow(() => parseInput(findCommand("find-products")!, '{"issue":"category_outside_shop"}'));
    });
});
