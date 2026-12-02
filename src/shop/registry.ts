import { z } from "zod";
import type { ShopClient } from "./client.js";
import { DESCRIPTION_GUIDE } from "./content.js";
import { setStock, stockReport } from "./inventory.js";
import { ORDER_ACTIONS, ORDER_VIEWS, getOrder, listOrders, orderAction } from "./orders.js";
import { shopOverview } from "./overview.js";
import { PLACEMENT_CODES } from "./placement.js";
import { setPrices } from "./pricing.js";
import { PRODUCT_STATUSES, findProducts, getProduct, updateProducts } from "./products.js";

export interface ShopTool {
    name: string;
    command: string;
    description: string;
    shape: z.ZodRawShape;
    readOnly: boolean;
    run: (client: ShopClient, input: never) => Promise<unknown>;
}

const brand = z.string().optional().describe("Brand key from the sales channel's metadata.brand (e.g. vapekitchen, umyjwoz), channel name or id. Omit for all.");
const apply = z.boolean().optional().describe("false (default) previews the change and writes nothing; true writes it.");
const limit = (fallback: number, max: number) => z.number().int().min(1).max(max).optional().describe(`Default ${fallback}, max ${max}.`);
const offset = z.number().int().min(0).optional();

const ISSUES = [
    "any_content",
    "missing_description",
    "short_description",
    "long_description",
    "html_in_description",
    "markdown_in_description",
    "long_lead_sentence",
    "missing_diacritics",
    "description_equals_title",
    "duplicate_description",
    "no_thumbnail",
    "out_of_stock",
    "low_stock",
    "any_placement",
    ...PLACEMENT_CODES,
] as const;

export const SHOP_TOOLS: ShopTool[] = [
    {
        name: "shop_overview",
        command: "overview",
        description:
            "Dashboard per shop (sales channel): product counts, description/image/stock problems, orders and revenue in the last N days, and the work queue (to fulfill, to ship, unpaid). Start here.",
        shape: {
            brand,
            days: z.number().int().min(1).max(365).optional().describe("Period for recent orders and revenue. Default 7."),
            low_stock_threshold: z.number().int().min(0).optional().describe("Default 3."),
        },
        readOnly: true,
        run: shopOverview,
    },
    {
        name: "shop_find_products",
        command: "find-products",
        description:
            "Search and audit products. Compact rows: brands, categories, base prices, stock per variant and detected issues. Filter by issue to get a work list (e.g. missing_description, any_content, low_stock), or any_placement for products filed in no shop, several shops, no category or another shop's category (a product in no shop only shows when brand is omitted). include_description adds the full text, options and metadata needed to rewrite descriptions in bulk.",
        shape: {
            q: z.string().optional().describe("Free text search (title, handle, SKU...)."),
            brand,
            category: z.string().optional().describe("Category handle, name or id."),
            status: z.enum(PRODUCT_STATUSES).optional(),
            issue: z.enum(ISSUES).optional(),
            low_stock_threshold: z.number().int().min(0).optional().describe("Default 3."),
            include_description: z.boolean().optional(),
            limit: limit(25, 200),
            offset,
        },
        readOnly: true,
        run: findProducts,
    },
    {
        name: "shop_get_product",
        command: "get-product",
        description: "One product in full: description with its lead sentence and issues, metadata, options, every price (with rules) and stock per location for each variant.",
        shape: { product: z.string().describe("Product id (prod_...), handle, or any variant SKU.") },
        readOnly: true,
        run: getProduct,
    },
    {
        name: "shop_update_products",
        command: "update-products",
        description: `Update title, subtitle, description, status or metadata of up to 50 products. Previews by default (before/after per field, description checks); apply: true writes. Only fields you pass change; metadata is merged and null removes a key.\n\n${DESCRIPTION_GUIDE}`,
        shape: {
            updates: z
                .array(
                    z.object({
                        product: z.string().describe("Product id, handle or variant SKU."),
                        title: z.string().optional(),
                        subtitle: z.string().nullable().optional(),
                        description: z.string().optional().describe("Plain text, see the guide."),
                        status: z.enum(PRODUCT_STATUSES).optional(),
                        metadata: z.record(z.string(), z.unknown()).optional(),
                    }),
                )
                .min(1)
                .max(50),
            apply,
        },
        readOnly: false,
        run: updateProducts,
    },
    {
        name: "shop_set_prices",
        command: "set-prices",
        description:
            "Change base prices (no region rules, no tiers) of variants by SKU, variant id, or every variant of a product: a new amount or a percent change (10 = +10%, -15 = -15%), rounded to 0.01. Amounts are in main units (49.99 = 49,99 zł), tax-inclusive. Other prices, region prices and price lists are kept. Previews by default.",
        shape: {
            changes: z
                .array(
                    z.object({
                        sku: z.string().optional(),
                        variant_id: z.string().optional(),
                        product: z.string().optional().describe("Product id, handle or SKU: changes all its variants."),
                        amount: z.number().positive().optional(),
                        percent: z.number().min(-90).max(500).optional(),
                    }),
                )
                .min(1)
                .max(200),
            currency: z.string().optional().describe("Default pln."),
            apply,
        },
        readOnly: false,
        run: setPrices,
    },
    {
        name: "shop_stock_report",
        command: "stock-report",
        description: "Variants whose available stock (stocked minus reserved, all locations) is at or below the threshold, lowest first. Variants without managed inventory are skipped.",
        shape: {
            brand,
            threshold: z.number().int().min(0).optional().describe("Default 3."),
            status: z.enum(PRODUCT_STATUSES).optional().describe("Default published."),
            limit: limit(100, 500),
        },
        readOnly: true,
        run: stockReport,
    },
    {
        name: "shop_set_stock",
        command: "set-stock",
        description:
            "Set (quantity) or adjust (+/-) stocked quantity by SKU at a stock location. With one location the location can be omitted. Warns when stock drops below what open orders reserve. Previews by default.",
        shape: {
            changes: z
                .array(
                    z.object({
                        sku: z.string(),
                        quantity: z.number().int().min(0).optional().describe("New stocked quantity."),
                        adjust: z.number().int().optional().describe("Delta, e.g. 12 after a delivery or -1 for a damaged unit."),
                        location: z.string().optional().describe("Stock location name or id."),
                    }),
                )
                .min(1)
                .max(200),
            apply,
        },
        readOnly: false,
        run: setStock,
    },
    {
        name: "shop_list_orders",
        command: "list-orders",
        description:
            "Orders, newest first, one compact row each (number, brand, customer, total, payment and fulfillment status, shipping method). Views: to_fulfill (paid, not packed), to_ship (packed, not shipped), unpaid, open.",
        shape: {
            brand,
            view: z.enum(Object.keys(ORDER_VIEWS) as [keyof typeof ORDER_VIEWS]).optional(),
            status: z.string().optional().describe("Order status: pending, completed, canceled, requires_action, archived."),
            payment_status: z.string().optional().describe("e.g. authorized, captured, not_paid, refunded."),
            fulfillment_status: z.string().optional().describe("e.g. not_fulfilled, fulfilled, shipped, delivered."),
            since: z.string().optional().describe("ISO date or relative: 24h, 7d, 4w."),
            until: z.string().optional(),
            q: z.string().optional().describe("Search: email, order number..."),
            limit: limit(25, 100),
            offset,
        },
        readOnly: true,
        run: listOrders,
    },
    {
        name: "shop_get_order",
        command: "get-order",
        description: "One order: customer, addresses, items with fulfilled/shipped counts, shipping with pickup point data, payments, fulfillments with tracking, totals and the next possible actions.",
        shape: { order: z.string().describe("Order id (order_...) or number (1042 or #1042).") },
        readOnly: true,
        run: getOrder,
    },
    {
        name: "shop_order_action",
        command: "order-action",
        description:
            "Move an order forward: capture_payment, fulfill (all remaining items), generate_label (InPost/DHL, billable), mark_shipped (emails the customer unless notify=false), mark_delivered, cancel_fulfillment, cancel_order, complete_order, refund (explicit amount). Previews by default with the exact calls and warnings; apply: true runs them and returns the updated order.",
        shape: {
            order: z.string().describe("Order id or number."),
            action: z.enum(ORDER_ACTIONS),
            amount: z.number().positive().optional().describe("Partial capture, or the refund amount (required for refund)."),
            fulfillment_id: z.string().optional().describe("When the order has several fulfillments."),
            tracking_number: z.string().optional().describe("mark_shipped for a manual shipment; needs tracking_url."),
            tracking_url: z.string().url().optional(),
            location: z.string().optional().describe("fulfill: stock location name or id; default is Medusa's choice."),
            note: z.string().optional().describe("refund note."),
            notify: z.boolean().optional().describe("Send the customer email where Medusa sends one. Default true."),
            apply,
        },
        readOnly: false,
        run: orderAction,
    },
];

export const SHOP_INSTRUCTIONS = `Shop tools (shop_*) cover day-to-day work on every storefront of this backend; each storefront is a sales channel tagged metadata.brand. Prefer them over the generic tools: shop_overview first, then find/get, then the write tools. Every write tool previews unless apply is true: show the user the preview, then apply. Use the generic tools for anything the shop tools do not cover.`;
