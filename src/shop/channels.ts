import { type ShopClient, ShopError } from "./client.js";

export interface Channel {
    id: string;
    name: string;
    brand: string | null;
    disabled: boolean;
}

interface RawChannel {
    id: string;
    name: string;
    is_disabled?: boolean;
    metadata?: Record<string, unknown> | null;
}

export async function loadChannels(client: ShopClient): Promise<Channel[]> {
    const { sales_channels } = await client.get<{ sales_channels: RawChannel[] }>("/admin/sales-channels", {
        fields: "id,name,is_disabled,metadata",
        limit: 100,
    });
    return sales_channels.map((channel) => ({
        id: channel.id,
        name: channel.name,
        brand: typeof channel.metadata?.brand === "string" ? channel.metadata.brand : null,
        disabled: !!channel.is_disabled,
    }));
}

export function findChannel(channels: Channel[], ref: string): Channel {
    const needle = ref.trim().toLowerCase();
    const match = channels.find((channel) => channel.brand?.toLowerCase() === needle || channel.id === ref || channel.name.toLowerCase() === needle);
    if (match) return match;
    const known = channels.map((channel) => channel.brand ?? channel.name).join(", ");
    throw new ShopError(`Unknown brand or sales channel "${ref}". Available: ${known}`);
}

export function channelLabel(channels: Channel[], id: string | null | undefined): string | null {
    if (!id) return null;
    const channel = channels.find((candidate) => candidate.id === id);
    return channel ? (channel.brand ?? channel.name) : id;
}

export function brandChannels(channels: Channel[], ref?: string): Channel[] {
    if (ref) return [findChannel(channels, ref)];
    const tagged = channels.filter((channel) => channel.brand);
    return tagged.length ? tagged : channels;
}
