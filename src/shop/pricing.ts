import { type RawPrice, type RawProduct, type RawVariant, VARIANT_PRICE_FIELDS, basePrice, resolveProduct } from "./catalog.js";
import { type ShopClient, ShopError, seg } from "./client.js";
import { type PlanRow, duplicateKeys, errorMessage, planResult } from "./plan.js";

export interface PriceChange {
    sku?: string;
    variant_id?: string;
    product?: string;
    amount?: number;
    percent?: number;
}

interface Target {
    change: PriceChange;
    variant: RawVariant;
    productId: string;
    productTitle: string;
}

interface PriceRow extends PlanRow {
    ref: string;
    sku?: string | null;
    variant_id?: string;
    product?: string;
    currency?: string;
    before?: number | null;
    after?: number;
    warning?: string;
    error?: string;
}

const LARGE_CHANGE_PERCENT = 50;

export const roundMoney = (value: number): number => Math.round(value * 100) / 100;

const refOf = (change: PriceChange): string => change.sku ?? change.variant_id ?? change.product ?? "?";

function validateChange(change: PriceChange): void {
    const refs = [change.sku, change.variant_id, change.product].filter((value) => value !== undefined);
    if (refs.length !== 1) throw new ShopError("Give exactly one of sku, variant_id or product.");
    if ((change.amount == null) === (change.percent == null)) throw new ShopError("Give exactly one of amount (new price) or percent (e.g. 10 or -15).");
}

export function newAmount(change: PriceChange, before: number | null): number {
    if (change.amount != null) {
        if (!(change.amount > 0)) throw new ShopError("amount must be greater than 0.");
        return roundMoney(change.amount);
    }
    if (before == null) throw new ShopError("No current price to apply a percent change to; give amount instead.");
    const after = roundMoney(before * (1 + (change.percent ?? 0) / 100));
    if (!(after > 0)) throw new ShopError(`Resulting price ${after} is not greater than 0.`);
    return after;
}

export function buildPricePayload(prices: RawPrice[], excludeIds: Set<string>, currency: string, amount: number) {
    const base = basePrice(prices, currency);
    const kept = prices
        .filter((price) => !excludeIds.has(price.id))
        .map((price) => ({
            id: price.id,
            currency_code: price.currency_code,
            amount: price.id === base?.id ? amount : price.amount,
            rules: price.rules ?? {},
            ...(price.min_quantity != null ? { min_quantity: price.min_quantity } : {}),
            ...(price.max_quantity != null ? { max_quantity: price.max_quantity } : {}),
        }));
    return base ? kept : [...kept, { currency_code: currency.toLowerCase(), amount, rules: {} }];
}

async function variantsBy(client: ShopClient, key: "sku" | "id", values: string[]): Promise<RawVariant[]> {
    if (!values.length) return [];
    const unique = [...new Set(values)];
    const { variants } = await client.get<{ variants: RawVariant[] }>("/admin/product-variants", { [key]: unique, fields: VARIANT_PRICE_FIELDS, limit: unique.length });
    return variants;
}

function variantTarget(change: PriceChange, variant: RawVariant | undefined): Target {
    if (!variant) throw new ShopError(`No variant ${change.sku ? `with SKU ${change.sku}` : change.variant_id}.`);
    const productId = variant.product_id ?? variant.product?.id;
    if (!productId) throw new ShopError(`Variant ${variant.id} has no product.`);
    return { change, variant, productId, productTitle: variant.product?.title ?? productId };
}

async function productTargets(client: ShopClient, change: PriceChange): Promise<Target[]> {
    const fields = `id,title,${VARIANT_PRICE_FIELDS.split(",")
        .filter((field) => !field.startsWith("product"))
        .map((field) => `variants.${field}`)
        .join(",")}`;
    const product: RawProduct = await resolveProduct(client, change.product ?? "", fields);
    const variants = product.variants ?? [];
    if (!variants.length) throw new ShopError(`Product ${product.title} has no variants.`);
    return variants.map((variant) => ({ change, variant, productId: product.id, productTitle: product.title }));
}

async function priceListPriceIds(client: ShopClient): Promise<Set<string>> {
    const lists = await client.listAll<{ prices?: { id: string }[] }>("/admin/price-lists", "price_lists", { fields: "id,prices.id" });
    return new Set(lists.flatMap((list) => (list.prices ?? []).map((price) => price.id)));
}

export async function setPrices(client: ShopClient, input: { changes: PriceChange[]; currency?: string; apply?: boolean }) {
    const apply = input.apply ?? false;
    const currency = (input.currency ?? "pln").toLowerCase();
    const [bySku, byId] = await Promise.all([
        variantsBy(client, "sku", input.changes.flatMap((change) => (change.sku ? [change.sku] : []))),
        variantsBy(client, "id", input.changes.flatMap((change) => (change.variant_id ? [change.variant_id] : []))),
    ]);

    const results: PriceRow[] = [];
    const targets: Target[] = [];
    for (const change of input.changes) {
        try {
            validateChange(change);
            if (change.product) targets.push(...(await productTargets(client, change)));
            else if (change.sku) targets.push(variantTarget(change, bySku.find((variant) => variant.sku === change.sku)));
            else targets.push(variantTarget(change, byId.find((variant) => variant.id === change.variant_id)));
        } catch (error) {
            results.push({ ref: refOf(change), status: "error", error: errorMessage(error) });
        }
    }

    const duplicates = duplicateKeys(targets.map((target) => target.variant.id));
    const excluded = apply && targets.length ? await priceListPriceIds(client) : new Set<string>();
    for (const target of targets) {
        const { change, variant } = target;
        const row: PriceRow = { ref: refOf(change), sku: variant.sku ?? null, variant_id: variant.id, product: target.productTitle, currency: currency.toUpperCase(), status: "error" };
        try {
            if (duplicates.has(variant.id)) throw new ShopError("This variant is targeted more than once in the batch.");
            const before = basePrice(variant.prices, currency)?.amount ?? null;
            const after = newAmount(change, before);
            row.before = before;
            row.after = after;
            if (before != null && Math.abs(after - before) / before * 100 > LARGE_CHANGE_PERCENT) row.warning = `Change larger than ${LARGE_CHANGE_PERCENT}%.`;
            row.status = after === before ? "unchanged" : apply ? "updated" : "would_update";
            if (apply && row.status === "updated") {
                await client.post(`/admin/products/${seg(target.productId)}/variants/${seg(variant.id)}`, {
                    prices: buildPricePayload(variant.prices ?? [], excluded, currency, after),
                });
            }
        } catch (error) {
            row.status = "error";
            row.error = errorMessage(error);
        }
        results.push(row);
    }
    return planResult(results, apply);
}
