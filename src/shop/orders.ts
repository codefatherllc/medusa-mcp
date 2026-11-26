import { type Channel, channelLabel, findChannel, loadChannels } from "./channels.js";
import { type Body, type ShopClient, ShopError, seg } from "./client.js";
import { loadLocations } from "./inventory.js";
import { PREVIEW_NOTE } from "./plan.js";

interface RawAddress {
    first_name?: string | null;
    last_name?: string | null;
    company?: string | null;
    address_1?: string | null;
    address_2?: string | null;
    postal_code?: string | null;
    city?: string | null;
    country_code?: string | null;
    phone?: string | null;
}

interface RawItem {
    id: string;
    title: string;
    variant_sku?: string | null;
    quantity: number;
    unit_price?: number;
    total?: number;
    detail?: { fulfilled_quantity?: number; shipped_quantity?: number; delivered_quantity?: number } | null;
}

interface RawPayment {
    id: string;
    provider_id: string;
    amount: number;
    captured_at?: string | null;
    canceled_at?: string | null;
    captures?: { amount: number }[];
    refunds?: { amount: number }[];
}

interface RawFulfillment {
    id: string;
    provider_id?: string | null;
    created_at?: string;
    packed_at?: string | null;
    shipped_at?: string | null;
    delivered_at?: string | null;
    canceled_at?: string | null;
    labels?: { tracking_number: string; tracking_url?: string | null }[];
    items?: { line_item_id: string; quantity: number; title?: string }[];
}

export interface RawOrder {
    id: string;
    display_id: number;
    status: string;
    payment_status?: string;
    fulfillment_status?: string;
    created_at: string;
    email?: string | null;
    currency_code: string;
    sales_channel_id?: string | null;
    total?: number;
    item_total?: number;
    shipping_total?: number;
    discount_total?: number;
    tax_total?: number;
    metadata?: Record<string, unknown> | null;
    shipping_address?: RawAddress | null;
    billing_address?: RawAddress | null;
    items?: RawItem[];
    shipping_methods?: { name: string; amount?: number; data?: Record<string, unknown> | null }[];
    payment_collections?: { payments?: RawPayment[] }[];
    fulfillments?: RawFulfillment[];
}

const LIST_FIELDS = [
    "id",
    "display_id",
    "status",
    "created_at",
    "email",
    "total",
    "currency_code",
    "sales_channel_id",
    "shipping_address.first_name",
    "shipping_address.last_name",
    "shipping_address.company",
    "shipping_address.city",
    "shipping_methods.name",
    "items.quantity",
].join(",");

const DETAIL_FIELDS = [
    "id",
    "display_id",
    "status",
    "created_at",
    "email",
    "currency_code",
    "sales_channel_id",
    "metadata",
    "total",
    "item_total",
    "shipping_total",
    "discount_total",
    "tax_total",
    "*shipping_address",
    "*billing_address",
    "items.id",
    "items.title",
    "items.variant_sku",
    "items.quantity",
    "items.unit_price",
    "items.total",
    "items.detail.fulfilled_quantity",
    "items.detail.shipped_quantity",
    "items.detail.delivered_quantity",
    "shipping_methods.name",
    "shipping_methods.amount",
    "shipping_methods.data",
    "payment_collections.payments.id",
    "payment_collections.payments.provider_id",
    "payment_collections.payments.amount",
    "payment_collections.payments.captured_at",
    "payment_collections.payments.canceled_at",
    "payment_collections.payments.captures.amount",
    "payment_collections.payments.refunds.amount",
    "fulfillments.id",
    "fulfillments.provider_id",
    "fulfillments.created_at",
    "fulfillments.packed_at",
    "fulfillments.shipped_at",
    "fulfillments.delivered_at",
    "fulfillments.canceled_at",
    "fulfillments.labels.tracking_number",
    "fulfillments.labels.tracking_url",
    "fulfillments.items.line_item_id",
    "fulfillments.items.quantity",
    "fulfillments.items.title",
].join(",");

const CLOSED_STATUSES = new Set(["canceled", "completed", "archived", "draft"]);
const PAID_STATUSES = new Set(["authorized", "partially_authorized", "captured", "partially_captured", "partially_refunded"]);
const UNPAID_STATUSES = new Set(["not_paid", "awaiting", "requires_action"]);

export const ORDER_VIEWS = {
    to_fulfill: (order: RawOrder) =>
        !CLOSED_STATUSES.has(order.status) && ["not_fulfilled", "partially_fulfilled"].includes(order.fulfillment_status ?? "") && PAID_STATUSES.has(order.payment_status ?? ""),
    to_ship: (order: RawOrder) => !CLOSED_STATUSES.has(order.status) && ["fulfilled", "partially_shipped", "partially_fulfilled"].includes(order.fulfillment_status ?? ""),
    unpaid: (order: RawOrder) => !CLOSED_STATUSES.has(order.status) && UNPAID_STATUSES.has(order.payment_status ?? ""),
    open: (order: RawOrder) => !CLOSED_STATUSES.has(order.status),
} as const;

export type OrderView = keyof typeof ORDER_VIEWS;

export function parseSince(value: string, now = new Date()): string {
    const relative = value.trim().match(/^(\d+)\s*([hdw])$/i);
    if (relative) {
        const hours = Number(relative[1]) * { h: 1, d: 24, w: 168 }[relative[2].toLowerCase() as "h" | "d" | "w"];
        return new Date(now.getTime() - hours * 3_600_000).toISOString();
    }
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) throw new ShopError(`Cannot read date "${value}". Use ISO (2026-11-01) or relative (24h, 7d, 4w).`);
    return date.toISOString();
}

const personName = (address: RawAddress | null | undefined) => [address?.first_name, address?.last_name].filter(Boolean).join(" ") || null;

function compactAddress(address: RawAddress | null | undefined) {
    if (!address) return null;
    return {
        name: personName(address),
        company: address.company || null,
        street: [address.address_1, address.address_2].filter(Boolean).join(", ") || null,
        postal_code: address.postal_code ?? null,
        city: address.city ?? null,
        country: address.country_code?.toUpperCase() ?? null,
        phone: address.phone || null,
    };
}

function orderRow(order: RawOrder, channels: Channel[]) {
    return {
        id: order.id,
        number: order.display_id,
        created_at: order.created_at,
        brand: channelLabel(channels, order.sales_channel_id),
        customer: order.shipping_address?.company || personName(order.shipping_address) || order.email || null,
        email: order.email ?? null,
        city: order.shipping_address?.city ?? null,
        total: order.total ?? null,
        currency: order.currency_code.toUpperCase(),
        status: order.status,
        payment_status: order.payment_status ?? null,
        fulfillment_status: order.fulfillment_status ?? null,
        shipping: (order.shipping_methods ?? []).map((method) => method.name).join(", ") || null,
        items: (order.items ?? []).reduce((sum, item) => sum + item.quantity, 0),
    };
}

export interface ListOrdersInput {
    brand?: string;
    view?: OrderView;
    status?: string;
    payment_status?: string;
    fulfillment_status?: string;
    since?: string;
    until?: string;
    q?: string;
    limit?: number;
    offset?: number;
}

const ORDER_SCAN_CAP = 2000;

export async function fetchOrders(client: ShopClient, query: Record<string, unknown>, cap = ORDER_SCAN_CAP): Promise<RawOrder[]> {
    return client.listAll<RawOrder>("/admin/orders", "orders", { fields: LIST_FIELDS, order: "-created_at", ...query }, cap);
}

export async function listOrders(client: ShopClient, input: ListOrdersInput) {
    const channels = await loadChannels(client);
    const query: Record<string, unknown> = { fields: LIST_FIELDS, order: "-created_at" };
    if (input.brand) query.sales_channel_id = [findChannel(channels, input.brand).id];
    if (input.status) query.status = input.status;
    if (input.q) query.q = input.q;
    if (input.since || input.until) {
        query.created_at = {
            ...(input.since ? { $gte: parseSince(input.since) } : {}),
            ...(input.until ? { $lte: parseSince(input.until) } : {}),
        };
    }
    const limit = input.limit ?? 25;
    const offset = input.offset ?? 0;
    const filtered = input.view || input.payment_status || input.fulfillment_status;
    if (!filtered) {
        const page = await client.get<{ orders: RawOrder[]; count: number }>("/admin/orders", { ...query, limit, offset });
        return { total: page.count, offset, orders: page.orders.map((order) => orderRow(order, channels)) };
    }
    const orders = (await fetchOrders(client, query)).filter(
        (order) =>
            (!input.view || ORDER_VIEWS[input.view](order)) &&
            (!input.payment_status || order.payment_status === input.payment_status) &&
            (!input.fulfillment_status || order.fulfillment_status === input.fulfillment_status),
    );
    return { total: orders.length, offset, orders: orders.slice(offset, offset + limit).map((order) => orderRow(order, channels)) };
}

export async function resolveOrder(client: ShopClient, ref: string): Promise<RawOrder> {
    const value = ref.trim();
    if (value.startsWith("order_")) {
        const { order } = await client.get<{ order: RawOrder }>(`/admin/orders/${seg(value)}`, { fields: DETAIL_FIELDS });
        return order;
    }
    const number = Number(value.replace(/^#/, ""));
    if (!Number.isInteger(number) || number <= 0) throw new ShopError(`"${ref}" is neither an order id (order_...) nor an order number.`);
    const { orders } = await client.get<{ orders: { id: string; display_id: number }[] }>("/admin/orders", { q: String(number), fields: "id,display_id", limit: 50 });
    const match = orders.find((order) => order.display_id === number);
    if (!match) throw new ShopError(`No order #${number}.`);
    return resolveOrder(client, match.id);
}

const sum = (values: { amount: number }[] | undefined) => (values ?? []).reduce((total, value) => total + Number(value.amount), 0);
const payments = (order: RawOrder) => (order.payment_collections ?? []).flatMap((collection) => collection.payments ?? []);
const remainingToFulfill = (item: RawItem) => item.quantity - (item.detail?.fulfilled_quantity ?? 0);
const openFulfillments = (order: RawOrder) => (order.fulfillments ?? []).filter((fulfillment) => !fulfillment.canceled_at);

function paymentRow(payment: RawPayment) {
    return {
        id: payment.id,
        provider: payment.provider_id,
        amount: payment.amount,
        captured: sum(payment.captures),
        refunded: sum(payment.refunds),
        canceled: !!payment.canceled_at,
    };
}

function nextActions(order: RawOrder): string[] {
    if (CLOSED_STATUSES.has(order.status)) return [];
    const actions: string[] = [];
    if (payments(order).some((payment) => !payment.canceled_at && sum(payment.captures) < payment.amount)) actions.push("capture_payment");
    if ((order.items ?? []).some((item) => remainingToFulfill(item) > 0)) actions.push("fulfill");
    const open = openFulfillments(order);
    if (open.some((fulfillment) => !fulfillment.shipped_at)) actions.push("generate_label", "mark_shipped", "cancel_fulfillment");
    if (open.some((fulfillment) => fulfillment.shipped_at && !fulfillment.delivered_at)) actions.push("mark_delivered");
    if (open.length && open.every((fulfillment) => fulfillment.delivered_at)) actions.push("complete_order");
    return actions;
}

export function orderDetail(order: RawOrder, channels: Channel[]) {
    return {
        ...orderRow(order, channels),
        customer: { email: order.email ?? null, name: personName(order.shipping_address), company: order.shipping_address?.company || null, phone: order.shipping_address?.phone || null },
        shipping_address: compactAddress(order.shipping_address),
        billing_address: compactAddress(order.billing_address),
        items: (order.items ?? []).map((item) => ({
            id: item.id,
            title: item.title,
            sku: item.variant_sku ?? null,
            quantity: item.quantity,
            unit_price: item.unit_price ?? null,
            total: item.total ?? null,
            fulfilled: item.detail?.fulfilled_quantity ?? 0,
            shipped: item.detail?.shipped_quantity ?? 0,
            delivered: item.detail?.delivered_quantity ?? 0,
        })),
        shipping: (order.shipping_methods ?? []).map((method) => ({ name: method.name, amount: method.amount ?? null, data: method.data ?? null })),
        totals: { items: order.item_total ?? null, shipping: order.shipping_total ?? null, discount: order.discount_total ?? null, tax: order.tax_total ?? null, total: order.total ?? null },
        payments: payments(order).map(paymentRow),
        fulfillments: (order.fulfillments ?? []).map((fulfillment) => ({
            id: fulfillment.id,
            provider: fulfillment.provider_id ?? null,
            created_at: fulfillment.created_at ?? null,
            packed_at: fulfillment.packed_at ?? null,
            shipped_at: fulfillment.shipped_at ?? null,
            delivered_at: fulfillment.delivered_at ?? null,
            canceled_at: fulfillment.canceled_at ?? null,
            tracking: (fulfillment.labels ?? []).map((label) => label.tracking_number),
            items: (fulfillment.items ?? []).map((item) => ({ title: item.title ?? item.line_item_id, quantity: item.quantity })),
        })),
        metadata: order.metadata ?? {},
        next_actions: nextActions(order),
    };
}

export async function getOrder(client: ShopClient, input: { order: string }) {
    const [channels, order] = await Promise.all([loadChannels(client), resolveOrder(client, input.order)]);
    return orderDetail(order, channels);
}

export const ORDER_ACTIONS = [
    "capture_payment",
    "refund",
    "fulfill",
    "generate_label",
    "mark_shipped",
    "mark_delivered",
    "cancel_fulfillment",
    "cancel_order",
    "complete_order",
] as const;

export type OrderAction = (typeof ORDER_ACTIONS)[number];

export interface OrderActionInput {
    order: string;
    action: OrderAction;
    amount?: number;
    fulfillment_id?: string;
    tracking_number?: string;
    tracking_url?: string;
    location?: string;
    note?: string;
    notify?: boolean;
    apply?: boolean;
}

interface PlannedCall {
    method: "POST";
    path: string;
    body: Body;
}

interface ActionPlan {
    calls: PlannedCall[];
    effect: string;
    warnings: string[];
}

function pickPayment(order: RawOrder, predicate: (payment: RawPayment) => boolean, what: string): RawPayment {
    const match = payments(order).find((payment) => !payment.canceled_at && predicate(payment));
    if (!match) throw new ShopError(`Order #${order.display_id} has no payment that can be ${what}.`);
    return match;
}

function pickFulfillment(order: RawOrder, id: string | undefined, predicate: (fulfillment: RawFulfillment) => boolean, what: string): RawFulfillment {
    const candidates = openFulfillments(order).filter(predicate);
    if (id) {
        const match = candidates.find((fulfillment) => fulfillment.id === id);
        if (!match) throw new ShopError(`Fulfillment ${id} is not one that can be ${what}.`);
        return match;
    }
    if (candidates.length === 1) return candidates[0];
    if (!candidates.length) throw new ShopError(`Order #${order.display_id} has no fulfillment that can be ${what}.`);
    throw new ShopError(`Order #${order.display_id} has several fulfillments that can be ${what}; pass fulfillment_id (${candidates.map((fulfillment) => fulfillment.id).join(", ")}).`);
}

const orderPath = (order: RawOrder, suffix = "") => `/admin/orders/${seg(order.id)}${suffix}`;

async function planAction(client: ShopClient, order: RawOrder, input: OrderActionInput): Promise<ActionPlan> {
    const notification = { no_notification: input.notify === false };
    switch (input.action) {
        case "capture_payment": {
            const payment = pickPayment(order, (candidate) => sum(candidate.captures) < candidate.amount, "captured");
            const amount = input.amount ?? payment.amount - sum(payment.captures);
            return {
                calls: [{ method: "POST", path: `/admin/payments/${seg(payment.id)}/capture`, body: input.amount != null ? { amount } : {} }],
                effect: `Capture ${amount} ${order.currency_code.toUpperCase()} on payment ${payment.id} (${payment.provider_id}).`,
                warnings: [],
            };
        }
        case "refund": {
            if (input.amount == null || !(input.amount > 0)) throw new ShopError("refund needs an explicit amount > 0.");
            const payment = pickPayment(order, (candidate) => sum(candidate.captures) - sum(candidate.refunds) >= (input.amount ?? 0), "refunded by that amount");
            return {
                calls: [{ method: "POST", path: `/admin/payments/${seg(payment.id)}/refund`, body: { amount: input.amount, ...(input.note ? { note: input.note } : {}) } }],
                effect: `Refund ${input.amount} ${order.currency_code.toUpperCase()} to the customer through ${payment.provider_id}.`,
                warnings: ["Money goes back to the customer. This cannot be undone."],
            };
        }
        case "fulfill": {
            const items = (order.items ?? []).filter((item) => remainingToFulfill(item) > 0).map((item) => ({ id: item.id, quantity: remainingToFulfill(item) }));
            if (!items.length) throw new ShopError(`Order #${order.display_id} has nothing left to fulfill.`);
            let locationId: string | undefined;
            if (input.location) {
                const needle = input.location.toLowerCase();
                const location = (await loadLocations(client)).find((candidate) => candidate.id === input.location || candidate.name.toLowerCase() === needle);
                if (!location) throw new ShopError(`Unknown location "${input.location}".`);
                locationId = location.id;
            }
            return {
                calls: [{ method: "POST", path: orderPath(order, "/fulfillments"), body: { items, ...(locationId ? { location_id: locationId } : {}), ...notification } }],
                effect: `Create a fulfillment for ${items.reduce((total, item) => total + item.quantity, 0)} unit(s); stock is decremented. No carrier shipment is created yet.`,
                warnings: [],
            };
        }
        case "generate_label": {
            pickFulfillment(order, input.fulfillment_id, (fulfillment) => !fulfillment.shipped_at, "labelled");
            return {
                calls: [{ method: "POST", path: orderPath(order, "/shipping-label"), body: {} }],
                effect: "Create the carrier shipment (InPost/DHL) for the order's courier fulfillment and store its label. A label that already exists is re-served, not re-bought.",
                warnings: ["Billable: the carrier charges for the shipment."],
            };
        }
        case "mark_shipped": {
            const fulfillment = pickFulfillment(order, input.fulfillment_id, (candidate) => !candidate.shipped_at, "marked shipped");
            if (input.tracking_number && !input.tracking_url) throw new ShopError("tracking_number needs tracking_url too.");
            const labels = input.tracking_number ? [{ tracking_number: input.tracking_number, tracking_url: input.tracking_url, label_url: input.tracking_url }] : undefined;
            return {
                calls: [
                    {
                        method: "POST",
                        path: orderPath(order, `/fulfillments/${seg(fulfillment.id)}/shipments`),
                        body: { items: (fulfillment.items ?? []).map((item) => ({ id: item.line_item_id, quantity: item.quantity })), ...(labels ? { labels } : {}), ...notification },
                    },
                ],
                effect: `Mark fulfillment ${fulfillment.id} as shipped${input.notify === false ? "" : "; the customer gets the shipping email"}.`,
                warnings: [],
            };
        }
        case "mark_delivered": {
            const fulfillment = pickFulfillment(order, input.fulfillment_id, (candidate) => !!candidate.shipped_at && !candidate.delivered_at, "marked delivered");
            return {
                calls: [{ method: "POST", path: orderPath(order, `/fulfillments/${seg(fulfillment.id)}/mark-as-delivered`), body: notification }],
                effect: `Mark fulfillment ${fulfillment.id} as delivered.`,
                warnings: [],
            };
        }
        case "cancel_fulfillment": {
            const fulfillment = pickFulfillment(order, input.fulfillment_id, (candidate) => !candidate.shipped_at, "canceled");
            return {
                calls: [{ method: "POST", path: orderPath(order, `/fulfillments/${seg(fulfillment.id)}/cancel`), body: notification }],
                effect: `Cancel fulfillment ${fulfillment.id}; its items go back to stock and can be fulfilled again.`,
                warnings: fulfillment.labels?.length ? ["A carrier label exists; cancel the shipment with the carrier separately."] : [],
            };
        }
        case "cancel_order":
            return {
                calls: [{ method: "POST", path: orderPath(order, "/cancel"), body: {} }],
                effect: `Cancel order #${order.display_id}: reservations are released and uncaptured payments canceled.`,
                warnings: [
                    "Cannot be undone.",
                    ...(openFulfillments(order).length ? ["Cancel its fulfillments first; Medusa refuses to cancel an order with active fulfillments."] : []),
                    ...(payments(order).some((payment) => sum(payment.captures) > sum(payment.refunds)) ? ["Captured money is not refunded automatically; use refund."] : []),
                ],
            };
        case "complete_order":
            return {
                calls: [{ method: "POST", path: orderPath(order, "/complete"), body: {} }],
                effect: `Mark order #${order.display_id} as completed.`,
                warnings: [],
            };
    }
}

export async function orderAction(client: ShopClient, input: OrderActionInput) {
    const [channels, order] = await Promise.all([loadChannels(client), resolveOrder(client, input.order)]);
    if (CLOSED_STATUSES.has(order.status) && input.action !== "refund") throw new ShopError(`Order #${order.display_id} is ${order.status}.`);
    const plan = await planAction(client, order, input);
    const header = { order: order.display_id, id: order.id, action: input.action, effect: plan.effect, ...(plan.warnings.length ? { warnings: plan.warnings } : {}) };
    if (!input.apply) return { applied: false, ...header, calls: plan.calls.map(({ method, path }) => `${method} ${path}`), next: PREVIEW_NOTE };
    for (const call of plan.calls) await client.post(call.path, call.body);
    return { applied: true, ...header, after: orderDetail(await resolveOrder(client, order.id), channels) };
}
