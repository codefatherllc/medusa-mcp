import type { ShopClient } from "./client.js";

export const PLACEMENT_CODES = ["no_channel", "multiple_channels", "no_category", "category_outside_shop"] as const;

export type PlacementIssue = (typeof PLACEMENT_CODES)[number];

interface PlacementResponse {
    issues: { product_id: string; codes: PlacementIssue[] }[];
}

export async function loadPlacement(client: ShopClient, productId?: string): Promise<Map<string, PlacementIssue[]>> {
    const { issues } = await client.get<PlacementResponse>("/admin/product-placement", productId ? { product_id: productId } : undefined);
    return new Map(issues.map((issue) => [issue.product_id, issue.codes]));
}
