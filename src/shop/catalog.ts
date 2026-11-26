import { type Query, type ShopClient, ShopError, seg } from "./client.js";

export interface RawPrice {
    id: string;
    amount: number;
    currency_code: string;
    min_quantity?: number | null;
    max_quantity?: number | null;
    rules?: Record<string, string>;
}

export interface RawVariant {
    id: string;
    title?: string | null;
    sku?: string | null;
    manage_inventory?: boolean;
    product_id?: string;
    prices?: RawPrice[];
    options?: { value: string; option?: { title: string } | null }[];
    product?: { id: string; title: string; handle?: string } | null;
}

export interface RawProduct {
    id: string;
    title: string;
    subtitle?: string | null;
    handle: string;
    status: string;
    description?: string | null;
    thumbnail?: string | null;
    metadata?: Record<string, unknown> | null;
    updated_at?: string;
    categories?: { id: string; name: string; handle: string }[];
    sales_channels?: { id: string }[];
    variants?: RawVariant[];
    options?: { title: string; values?: { value: string }[] }[];
    images?: { id: string }[];
    tags?: { value: string }[];
}

const PRICE_FIELDS = ["id", "amount", "currency_code", "min_quantity", "max_quantity", "price_rules.attribute", "price_rules.value"].map((field) => `prices.${field}`);

export const VARIANT_PRICE_FIELDS = ["id", "title", "sku", "product_id", "product.id", "product.title", "product.handle", ...PRICE_FIELDS].join(",");

export const PRODUCT_LIST_FIELDS = [
    "id",
    "title",
    "subtitle",
    "handle",
    "status",
    "description",
    "thumbnail",
    "metadata",
    "updated_at",
    "categories.id",
    "categories.name",
    "categories.handle",
    "sales_channels.id",
    "variants.id",
    "variants.title",
    "variants.sku",
    "variants.manage_inventory",
    ...PRICE_FIELDS.map((field) => `variants.${field}`),
].join(",");

export const PRODUCT_DETAIL_FIELDS = [
    PRODUCT_LIST_FIELDS,
    "options.title",
    "options.values.value",
    "variants.options.value",
    "variants.options.option.title",
    "images.id",
    "tags.value",
].join(",");

export async function loadProducts(client: ShopClient, query: Query, fields = PRODUCT_LIST_FIELDS): Promise<RawProduct[]> {
    return client.listAll<RawProduct>("/admin/products", "products", { ...query, fields });
}

async function productById(client: ShopClient, id: string, fields: string): Promise<RawProduct> {
    const { product } = await client.get<{ product: RawProduct }>(`/admin/products/${seg(id)}`, { fields });
    return product;
}

export async function resolveProduct(client: ShopClient, ref: string, fields = PRODUCT_DETAIL_FIELDS): Promise<RawProduct> {
    const value = ref.trim();
    if (value.startsWith("prod_")) return productById(client, value, fields);
    const { products } = await client.get<{ products: RawProduct[] }>("/admin/products", { handle: value, fields, limit: 1 });
    if (products[0]) return products[0];
    const { variants } = await client.get<{ variants: RawVariant[] }>("/admin/product-variants", { sku: value, fields: "id,product_id", limit: 1 });
    if (variants[0]?.product_id) return productById(client, variants[0].product_id, fields);
    throw new ShopError(`No product with id, handle or variant SKU "${ref}".`);
}

export async function resolveCategory(client: ShopClient, ref: string): Promise<{ id: string; name: string; handle: string }> {
    const { product_categories } = await client.get<{ product_categories: { id: string; name: string; handle: string }[] }>("/admin/product-categories", {
        fields: "id,name,handle",
        limit: 1000,
    });
    const needle = ref.trim().toLowerCase();
    const match = product_categories.find((category) => category.id === ref || category.handle === needle || category.name.toLowerCase() === needle);
    if (match) return match;
    throw new ShopError(`Unknown category "${ref}". Available: ${product_categories.map((category) => category.handle).join(", ")}`);
}

export async function variantStock(client: ShopClient, variantIds: string[]): Promise<Map<string, number | null>> {
    const stock = new Map<string, number | null>();
    for (let start = 0; start < variantIds.length; start += 50) {
        const ids = variantIds.slice(start, start + 50);
        const { variants } = await client.get<{ variants: (RawVariant & { inventory_quantity?: number | null })[] }>("/admin/product-variants", {
            id: ids,
            fields: "id,manage_inventory,inventory_quantity",
            limit: ids.length,
        });
        for (const variant of variants) stock.set(variant.id, variant.manage_inventory ? (variant.inventory_quantity ?? 0) : null);
    }
    return stock;
}

const hasRules = (price: RawPrice) => Object.keys(price.rules ?? {}).length > 0;
const isTiered = (price: RawPrice) => price.min_quantity != null || price.max_quantity != null;

export function basePrice(prices: RawPrice[] | undefined, currency: string): RawPrice | undefined {
    const code = currency.toLowerCase();
    return (prices ?? []).find((price) => price.currency_code.toLowerCase() === code && !hasRules(price) && !isTiered(price));
}

export function basePrices(prices: RawPrice[] | undefined): Record<string, number> {
    const result: Record<string, number> = {};
    for (const price of prices ?? []) {
        if (hasRules(price) || isTiered(price)) continue;
        result[price.currency_code.toUpperCase()] = price.amount;
    }
    return result;
}

export const variantLabel = (variant: RawVariant): string => variant.sku || variant.title || variant.id;
