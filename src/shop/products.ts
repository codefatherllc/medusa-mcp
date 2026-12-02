import { type Channel, channelLabel, findChannel, loadChannels } from "./channels.js";
import {
    PRODUCT_DETAIL_FIELDS,
    type RawProduct,
    basePrices,
    loadProducts,
    resolveCategory,
    resolveProduct,
    variantStock,
} from "./catalog.js";
import { type Body, type ShopClient, ShopError, seg } from "./client.js";
import { BLOCKING_ISSUES, type IssueCode, descriptionIssues, duplicateDescriptions, leadSentence, normalizeText } from "./content.js";
import { inventoryBySku, loadLocations, locationLevels } from "./inventory.js";
import { PLACEMENT_CODES, type PlacementIssue, loadPlacement } from "./placement.js";
import { type PlanRow, duplicateKeys, errorMessage, planResult } from "./plan.js";

export type ProductIssue = IssueCode | "out_of_stock" | "low_stock" | PlacementIssue;
export type IssueFilter = ProductIssue | "any_content" | "any_placement";

export const PRODUCT_STATUSES = ["published", "draft", "proposed", "rejected"] as const;

const STOCK_ISSUES: ReadonlySet<ProductIssue> = new Set(["out_of_stock", "low_stock"]);
const PLACEMENT_ISSUES: ReadonlySet<ProductIssue> = new Set(PLACEMENT_CODES);

export interface FindProductsInput {
    q?: string;
    brand?: string;
    category?: string;
    status?: string;
    issue?: IssueFilter;
    low_stock_threshold?: number;
    include_description?: boolean;
    limit?: number;
    offset?: number;
}

function contentIssues(product: RawProduct, duplicates: Set<string>): IssueCode[] {
    const issues = descriptionIssues(product.description, product.title);
    if (duplicates.has(product.id)) issues.push("duplicate_description");
    if (!product.thumbnail) issues.push("no_thumbnail");
    return issues;
}

function stockIssues(product: RawProduct, stock: Map<string, number | null>, threshold: number): ProductIssue[] {
    const levels = (product.variants ?? []).map((variant) => stock.get(variant.id)).filter((level): level is number => level != null);
    if (!levels.length) return [];
    if (levels.every((level) => level <= 0)) return ["out_of_stock"];
    return levels.some((level) => level <= threshold) ? ["low_stock"] : [];
}

function optionsOf(product: RawProduct): Record<string, string[]> {
    return Object.fromEntries((product.options ?? []).map((option) => [option.title, (option.values ?? []).map((value) => value.value)]));
}

function summarize(product: RawProduct, channels: Channel[], stock: Map<string, number | null>, issues: ProductIssue[], withText: boolean) {
    return {
        id: product.id,
        title: product.title,
        handle: product.handle,
        status: product.status,
        brands: (product.sales_channels ?? []).map((channel) => channelLabel(channels, channel.id)),
        categories: (product.categories ?? []).map((category) => category.name),
        manufacturer: product.metadata?.brand ?? null,
        description_chars: (product.description ?? "").trim().length,
        issues,
        variants: (product.variants ?? []).map((variant) => ({
            id: variant.id,
            sku: variant.sku ?? null,
            title: variant.title ?? null,
            prices: basePrices(variant.prices),
            stock: stock.get(variant.id) ?? null,
        })),
        ...(withText ? { subtitle: product.subtitle ?? null, description: product.description ?? "", options: optionsOf(product), metadata: product.metadata ?? {} } : {}),
    };
}

function matchesIssue(issues: ProductIssue[], filter: IssueFilter | undefined): boolean {
    if (!filter) return true;
    if (filter === "any_content") return issues.some((issue) => !STOCK_ISSUES.has(issue) && !PLACEMENT_ISSUES.has(issue));
    if (filter === "any_placement") return issues.some((issue) => PLACEMENT_ISSUES.has(issue));
    return issues.includes(filter);
}

export async function findProducts(client: ShopClient, input: FindProductsInput) {
    const channels = await loadChannels(client);
    const query: Record<string, unknown> = {};
    if (input.q) query.q = input.q;
    if (input.status) query.status = [input.status];
    if (input.brand) query.sales_channel_id = [findChannel(channels, input.brand).id];
    if (input.category) query.category_id = [(await resolveCategory(client, input.category)).id];
    const products = await loadProducts(client, query, input.include_description ? PRODUCT_DETAIL_FIELDS : undefined);
    const [stock, placement] = await Promise.all([
        variantStock(client, products.flatMap((product) => (product.variants ?? []).map((variant) => variant.id))),
        loadPlacement(client),
    ]);
    const duplicates = duplicateDescriptions(products);
    const threshold = input.low_stock_threshold ?? 3;

    const issueCounts: Partial<Record<ProductIssue, number>> = {};
    const rows = products.flatMap((product) => {
        const issues = [...contentIssues(product, duplicates), ...stockIssues(product, stock, threshold), ...(placement.get(product.id) ?? [])];
        for (const issue of issues) issueCounts[issue] = (issueCounts[issue] ?? 0) + 1;
        return matchesIssue(issues, input.issue) ? [{ product, issues }] : [];
    });
    const offset = input.offset ?? 0;
    const page = rows.slice(offset, offset + (input.limit ?? 25));
    return {
        total: rows.length,
        scanned: products.length,
        offset,
        issue_counts: issueCounts,
        products: page.map(({ product, issues }) => summarize(product, channels, stock, issues, !!input.include_description)),
    };
}

export async function getProduct(client: ShopClient, input: { product: string }) {
    const [channels, product, locations] = await Promise.all([loadChannels(client), resolveProduct(client, input.product), loadLocations(client)]);
    const variants = product.variants ?? [];
    const [stock, items, placement] = await Promise.all([
        variantStock(client, variants.map((variant) => variant.id)),
        inventoryBySku(client, variants.flatMap((variant) => (variant.sku ? [variant.sku] : []))),
        loadPlacement(client, product.id),
    ]);
    const description = product.description ?? "";
    return {
        id: product.id,
        title: product.title,
        subtitle: product.subtitle ?? null,
        handle: product.handle,
        status: product.status,
        brands: (product.sales_channels ?? []).map((channel) => channelLabel(channels, channel.id)),
        categories: (product.categories ?? []).map((category) => ({ name: category.name, handle: category.handle })),
        tags: (product.tags ?? []).map((tag) => tag.value),
        manufacturer: product.metadata?.brand ?? null,
        thumbnail: product.thumbnail ?? null,
        images: (product.images ?? []).length,
        metadata: product.metadata ?? {},
        options: optionsOf(product),
        description,
        description_chars: description.trim().length,
        lead_sentence: description ? leadSentence(description) : null,
        issues: [...contentIssues(product, new Set()), ...stockIssues(product, stock, 3), ...(placement.get(product.id) ?? [])],
        variants: variants.map((variant) => ({
            id: variant.id,
            sku: variant.sku ?? null,
            title: variant.title ?? null,
            options: Object.fromEntries((variant.options ?? []).map((option) => [option.option?.title ?? "option", option.value])),
            prices: (variant.prices ?? []).map((price) => ({
                currency: price.currency_code.toUpperCase(),
                amount: price.amount,
                ...(Object.keys(price.rules ?? {}).length ? { rules: price.rules } : {}),
                ...(price.min_quantity != null || price.max_quantity != null ? { min_quantity: price.min_quantity, max_quantity: price.max_quantity } : {}),
            })),
            manage_inventory: variant.manage_inventory ?? null,
            stock: stock.get(variant.id) ?? null,
            locations: variant.sku ? locationLevels(items.get(variant.sku), locations) : [],
        })),
    };
}

export interface ProductUpdate {
    product: string;
    title?: string;
    subtitle?: string | null;
    description?: string;
    status?: string;
    metadata?: Record<string, unknown>;
}

interface UpdateRow extends PlanRow {
    product: string;
    id?: string;
    title?: string;
    changes?: Record<string, unknown>;
    warnings?: IssueCode[];
    error?: string;
}

const UPDATE_FIELDS = "id,title,subtitle,handle,status,description,metadata";
const EXCERPT_CHARS = 300;

function textChange(before: string | null | undefined, after: string) {
    return {
        before_chars: (before ?? "").trim().length,
        after_chars: after.trim().length,
        before_excerpt: (before ?? "").slice(0, EXCERPT_CHARS),
        lead_sentence: leadSentence(after),
    };
}

function metadataPatch(current: Record<string, unknown>, patch: Record<string, unknown>) {
    const body: Record<string, unknown> = {};
    const changes: Record<string, { before: unknown; after: unknown }> = {};
    for (const [key, value] of Object.entries(patch)) {
        const after = value === null ? undefined : value;
        if (JSON.stringify(current[key]) === JSON.stringify(after)) continue;
        if (after === undefined && !(key in current)) continue;
        body[key] = after === undefined ? "" : after;
        changes[key] = { before: current[key] ?? null, after: after ?? null };
    }
    return { body, changes };
}

function diffProduct(product: RawProduct, update: ProductUpdate) {
    const body: Body = {};
    const changes: Record<string, unknown> = {};
    let warnings: IssueCode[] = [];
    if (update.title !== undefined && update.title !== product.title) {
        if (!update.title.trim()) throw new ShopError("title must not be empty.");
        body.title = update.title;
        changes.title = { before: product.title, after: update.title };
    }
    if (update.subtitle !== undefined && (update.subtitle ?? null) !== (product.subtitle ?? null)) {
        body.subtitle = update.subtitle;
        changes.subtitle = { before: product.subtitle ?? null, after: update.subtitle };
    }
    if (update.status !== undefined && update.status !== product.status) {
        body.status = update.status;
        changes.status = { before: product.status, after: update.status };
    }
    if (update.description !== undefined && update.description.trim() !== (product.description ?? "").trim()) {
        const description = update.description.trim();
        warnings = descriptionIssues(description, update.title ?? product.title);
        const blocking = warnings.filter((issue) => BLOCKING_ISSUES.has(issue));
        if (blocking.length) throw new ShopError(`Description rejected: ${blocking.join(", ")}. Write plain text.`);
        body.description = description;
        changes.description = textChange(product.description, description);
    }
    if (update.metadata) {
        const patch = metadataPatch(product.metadata ?? {}, update.metadata);
        if (Object.keys(patch.body).length) {
            body.metadata = patch.body;
            changes.metadata = patch.changes;
        }
    }
    return { body, changes, warnings };
}

export async function updateProducts(client: ShopClient, input: { updates: ProductUpdate[]; apply?: boolean }) {
    const apply = input.apply ?? false;
    const duplicateRefs = duplicateKeys(input.updates.map((update) => update.product));
    const duplicateTexts = duplicateKeys(input.updates.flatMap((update) => (update.description ? [normalizeText(update.description)] : [])));
    const results: UpdateRow[] = [];
    for (const update of input.updates) {
        try {
            if (duplicateRefs.has(update.product)) throw new ShopError("This product appears more than once in the batch.");
            const product = await resolveProduct(client, update.product, UPDATE_FIELDS);
            const { body, changes, warnings } = diffProduct(product, update);
            if (update.description && duplicateTexts.has(normalizeText(update.description))) warnings.push("duplicate_description");
            const changed = Object.keys(body).length > 0;
            if (apply && changed) await client.post(`/admin/products/${seg(product.id)}`, body);
            results.push({
                product: update.product,
                id: product.id,
                title: product.title,
                status: !changed ? "unchanged" : apply ? "updated" : "would_update",
                ...(changed ? { changes } : {}),
                ...(warnings.length ? { warnings } : {}),
            });
        } catch (error) {
            results.push({ product: update.product, status: "error", error: errorMessage(error) });
        }
    }
    return planResult(results, apply);
}
