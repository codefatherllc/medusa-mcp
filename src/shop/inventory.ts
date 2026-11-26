import { brandChannels, channelLabel, loadChannels } from "./channels.js";
import { loadProducts, variantLabel, variantStock } from "./catalog.js";
import { type ShopClient, ShopError, seg } from "./client.js";
import { type PlanRow, duplicateKeys, errorMessage, planResult } from "./plan.js";

export interface Location {
    id: string;
    name: string;
}

export interface RawLevel {
    id: string;
    location_id: string;
    stocked_quantity: number;
    reserved_quantity: number;
}

export interface RawInventoryItem {
    id: string;
    sku: string | null;
    title?: string | null;
    location_levels?: RawLevel[];
}

const INVENTORY_FIELDS = [
    "id",
    "sku",
    "title",
    "location_levels.id",
    "location_levels.location_id",
    "location_levels.stocked_quantity",
    "location_levels.reserved_quantity",
].join(",");

export async function loadLocations(client: ShopClient): Promise<Location[]> {
    const { stock_locations } = await client.get<{ stock_locations: Location[] }>("/admin/stock-locations", { fields: "id,name", limit: 100 });
    return stock_locations;
}

export async function inventoryBySku(client: ShopClient, skus: string[]): Promise<Map<string, RawInventoryItem>> {
    const items = new Map<string, RawInventoryItem>();
    const unique = [...new Set(skus)];
    for (let start = 0; start < unique.length; start += 50) {
        const chunk = unique.slice(start, start + 50);
        const { inventory_items } = await client.get<{ inventory_items: RawInventoryItem[] }>("/admin/inventory-items", {
            sku: chunk,
            fields: INVENTORY_FIELDS,
            limit: chunk.length,
        });
        for (const item of inventory_items) if (item.sku) items.set(item.sku, item);
    }
    return items;
}

export function locationLevels(item: RawInventoryItem | undefined, locations: Location[]) {
    return (item?.location_levels ?? []).map((level) => ({
        location: locations.find((location) => location.id === level.location_id)?.name ?? level.location_id,
        stocked: level.stocked_quantity,
        reserved: level.reserved_quantity,
        available: Number(level.stocked_quantity) - Number(level.reserved_quantity),
    }));
}

export interface StockReportInput {
    brand?: string;
    threshold?: number;
    status?: string;
    limit?: number;
}

export async function stockReport(client: ShopClient, input: StockReportInput) {
    const threshold = input.threshold ?? 3;
    const channels = await loadChannels(client);
    const scope = input.brand ? brandChannels(channels, input.brand) : [];
    const products = await loadProducts(
        client,
        {
            status: [input.status ?? "published"],
            ...(scope.length ? { sales_channel_id: scope.map((channel) => channel.id) } : {}),
        },
        "id,title,handle,status,sales_channels.id,variants.id,variants.title,variants.sku,variants.manage_inventory",
    );
    const stock = await variantStock(client, products.flatMap((product) => (product.variants ?? []).map((variant) => variant.id)));
    const rows = products.flatMap((product) =>
        (product.variants ?? []).flatMap((variant) => {
            const available = stock.get(variant.id);
            if (available == null || available > threshold) return [];
            return [
                {
                    sku: variant.sku ?? null,
                    variant: variantLabel(variant),
                    product: product.title,
                    product_id: product.id,
                    brands: (product.sales_channels ?? []).map((channel) => channelLabel(channels, channel.id)),
                    available,
                },
            ];
        }),
    );
    rows.sort((a, b) => a.available - b.available);
    return {
        threshold,
        low_or_out: rows.length,
        out_of_stock: rows.filter((row) => row.available <= 0).length,
        variants: rows.slice(0, input.limit ?? 100),
    };
}

export interface StockChange {
    sku: string;
    quantity?: number;
    adjust?: number;
    location?: string;
}

interface StockRow extends PlanRow {
    sku: string;
    location?: string;
    stocked?: { before: number; after: number };
    reserved?: number;
    available_after?: number;
    warning?: string;
    error?: string;
}

function pickLocation(change: StockChange, item: RawInventoryItem, locations: Location[]): Location {
    if (change.location) {
        const needle = change.location.trim().toLowerCase();
        const match = locations.find((location) => location.id === change.location || location.name.toLowerCase() === needle);
        if (!match) throw new ShopError(`Unknown location "${change.location}". Available: ${locations.map((location) => location.name).join(", ")}`);
        return match;
    }
    const levels = item.location_levels ?? [];
    if (levels.length === 1) return locations.find((location) => location.id === levels[0].location_id) ?? { id: levels[0].location_id, name: levels[0].location_id };
    if (!levels.length && locations.length === 1) return locations[0];
    throw new ShopError(`SKU ${change.sku} needs a location: ${locations.map((location) => location.name).join(", ")}`);
}

function targetQuantity(change: StockChange, before: number): number {
    if ((change.quantity == null) === (change.adjust == null)) throw new ShopError("Give exactly one of quantity (set) or adjust (+/-).");
    const after = change.quantity ?? before + (change.adjust ?? 0);
    if (!Number.isInteger(after) || after < 0) throw new ShopError(`Resulting stock ${after} is not a whole number >= 0.`);
    return after;
}

async function writeLevel(client: ShopClient, item: RawInventoryItem, location: Location, hasLevel: boolean, quantity: number) {
    if (hasLevel) {
        await client.post(`/admin/inventory-items/${seg(item.id)}/location-levels/${seg(location.id)}`, { stocked_quantity: quantity });
        return;
    }
    await client.post(`/admin/inventory-items/${seg(item.id)}/location-levels`, { location_id: location.id, stocked_quantity: quantity });
}

export async function setStock(client: ShopClient, input: { changes: StockChange[]; apply?: boolean }) {
    const apply = input.apply ?? false;
    const [items, locations] = await Promise.all([inventoryBySku(client, input.changes.map((change) => change.sku)), loadLocations(client)]);
    const duplicates = duplicateKeys(input.changes.map((change) => `${change.sku}@${change.location ?? ""}`));
    const results: StockRow[] = [];
    for (const change of input.changes) {
        try {
            if (duplicates.has(`${change.sku}@${change.location ?? ""}`)) throw new ShopError("Same SKU and location appear more than once in this batch.");
            const item = items.get(change.sku);
            if (!item) throw new ShopError(`No inventory item with SKU ${change.sku} (the variant may not manage inventory).`);
            const location = pickLocation(change, item, locations);
            const level = item.location_levels?.find((candidate) => candidate.location_id === location.id);
            const before = Number(level?.stocked_quantity ?? 0);
            const after = targetQuantity(change, before);
            const reserved = Number(level?.reserved_quantity ?? 0);
            const row: StockRow = {
                sku: change.sku,
                location: location.name,
                status: after === before && level ? "unchanged" : apply ? "updated" : "would_update",
                stocked: { before, after },
                reserved,
                available_after: after - reserved,
                ...(after < reserved ? { warning: `Stock below the ${reserved} units reserved by open orders.` } : {}),
            };
            if (apply && row.status === "updated") await writeLevel(client, item, location, !!level, after);
            results.push(row);
        } catch (error) {
            results.push({ sku: change.sku, status: "error", error: errorMessage(error) });
        }
    }
    return planResult(results, apply);
}
