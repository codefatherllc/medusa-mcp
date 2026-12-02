import { type Channel, brandChannels, loadChannels } from "./channels.js";
import { type RawProduct, loadProducts, variantStock } from "./catalog.js";
import type { ShopClient } from "./client.js";
import { descriptionIssues, duplicateDescriptions } from "./content.js";
import { ORDER_VIEWS, type RawOrder, fetchOrders, parseSince } from "./orders.js";

export interface OverviewInput {
    brand?: string;
    days?: number;
    low_stock_threshold?: number;
}

const OVERVIEW_PRODUCT_FIELDS = "id,title,status,description,thumbnail,variants.id,variants.manage_inventory";

function productStats(products: RawProduct[], stock: Map<string, number | null>, threshold: number) {
    const duplicates = duplicateDescriptions(products);
    const published = products.filter((product) => product.status === "published");
    const levels = published.flatMap((product) => (product.variants ?? []).map((variant) => stock.get(variant.id))).filter((level): level is number => level != null);
    return {
        total: products.length,
        published: published.length,
        draft: products.filter((product) => product.status === "draft").length,
        without_description: products.filter((product) => !(product.description ?? "").trim()).length,
        weak_description: products.filter((product) => {
            const issues = descriptionIssues(product.description, product.title);
            return !issues.includes("missing_description") && issues.length > 0;
        }).length,
        duplicate_description: duplicates.size,
        without_image: products.filter((product) => !product.thumbnail).length,
        variants_out_of_stock: levels.filter((level) => level <= 0).length,
        variants_low_stock: levels.filter((level) => level > 0 && level <= threshold).length,
    };
}

function revenue(orders: RawOrder[]): Record<string, number> {
    const totals: Record<string, number> = {};
    for (const order of orders) {
        if (order.status === "canceled") continue;
        const currency = order.currency_code.toUpperCase();
        totals[currency] = Math.round(((totals[currency] ?? 0) + Number(order.total ?? 0)) * 100) / 100;
    }
    return totals;
}

function orderStats(recent: RawOrder[], open: RawOrder[]) {
    return {
        recent: recent.length,
        recent_canceled: recent.filter((order) => order.status === "canceled").length,
        recent_revenue: revenue(recent),
        to_fulfill: open.filter(ORDER_VIEWS.to_fulfill).length,
        to_ship: open.filter(ORDER_VIEWS.to_ship).length,
        unpaid: open.filter(ORDER_VIEWS.unpaid).length,
        oldest_to_fulfill: open.filter(ORDER_VIEWS.to_fulfill).at(-1)?.display_id ?? null,
    };
}

async function channelOverview(client: ShopClient, channel: Channel, since: string, threshold: number) {
    const scope = { sales_channel_id: [channel.id] };
    const [products, recent, open] = await Promise.all([
        loadProducts(client, scope, OVERVIEW_PRODUCT_FIELDS),
        fetchOrders(client, { ...scope, created_at: { $gte: since } }),
        fetchOrders(client, { ...scope, status: ["pending", "requires_action"] }),
    ]);
    const stock = await variantStock(client, products.flatMap((product) => (product.variants ?? []).map((variant) => variant.id)));
    return {
        brand: channel.brand,
        channel: channel.name,
        channel_id: channel.id,
        disabled: channel.disabled,
        products: productStats(products, stock, threshold),
        orders: orderStats(recent, open),
    };
}

export async function shopOverview(client: ShopClient, input: OverviewInput) {
    const days = input.days ?? 7;
    const threshold = input.low_stock_threshold ?? 3;
    const since = parseSince(`${days}d`);
    const channels = brandChannels(await loadChannels(client), input.brand);
    const shops = [];
    for (const channel of channels) shops.push(await channelOverview(client, channel, since, threshold));
    return {
        period: { days, since },
        low_stock_threshold: threshold,
        shops,
        hints: [
            "shop_list_orders view=to_fulfill / to_ship lists the work queue.",
            "shop_find_products issue=any_content lists products whose descriptions need work.",
            "shop_find_products issue=any_placement lists products filed in the wrong place.",
            "shop_stock_report lists low and out-of-stock variants.",
        ],
    };
}
