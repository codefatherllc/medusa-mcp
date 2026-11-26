import { readFileSync } from "node:fs";

export type Api = "admin" | "store";
export type Method = "GET" | "POST" | "DELETE";

type Json = Record<string, unknown>;

interface RawParameter {
    name: string;
    in: "path" | "query";
    required?: boolean;
    description?: string;
    schema?: Json;
}

interface RawOperation {
    operationId: string;
    summary?: string;
    description?: string;
    tags?: string[];
    parameters?: RawParameter[];
    requestBody?: { schema?: Json };
}

export interface Spec {
    paths: Record<string, Record<string, RawOperation>>;
    components?: { schemas?: Record<string, Json> };
}

export interface Operation {
    id: string;
    api: Api;
    method: Method;
    path: string;
    summary: string;
    description: string;
    tags: string[];
    parameters: RawParameter[];
    requestBody?: Json;
}

export interface Catalog {
    operations: Operation[];
    byId: Map<string, Operation>;
    components: Record<Api, Record<string, Json>>;
}

const METHODS: Method[] = ["GET", "POST", "DELETE"];
const PREFIX: Record<Api, string> = { admin: "Admin", store: "Store" };
const BODY_SIZE_CAP = 40_000;
const DEPTH_STEPS = [40, 30, 24, 18, 14, 10, 8, 6, 4, 3, 2, 1];
const DESCRIPTION_LIMIT = 200;
const FILTER_GROUP_KEYS = new Set(["$and", "$or"]);

export function createCatalog(specs: Record<Api, Spec>): Catalog {
    const operations: Operation[] = [];
    for (const api of ["admin", "store"] as const) {
        for (const [path, item] of Object.entries(specs[api].paths)) {
            for (const method of METHODS) {
                const raw = item[method.toLowerCase()];
                if (!raw) continue;
                operations.push({
                    id: PREFIX[api] + raw.operationId,
                    api,
                    method,
                    path,
                    summary: raw.summary ?? "",
                    description: raw.description ?? "",
                    tags: raw.tags ?? [],
                    parameters: raw.parameters ?? [],
                    requestBody: raw.requestBody?.schema,
                });
            }
        }
    }
    return {
        operations,
        byId: new Map(operations.map((op) => [op.id, op])),
        components: {
            admin: specs.admin.components?.schemas ?? {},
            store: specs.store.components?.schemas ?? {},
        },
    };
}

export function loadCatalog(): Catalog {
    const read = (name: string): Spec => JSON.parse(readFileSync(new URL(`../oas/${name}.json`, import.meta.url), "utf8"));
    return createCatalog({ admin: read("admin"), store: read("store") });
}

function operationLine(op: Operation): string {
    return `${op.id}  ${op.method} ${op.path} — ${op.summary}`;
}

function overview(catalog: Catalog, api?: Api): string {
    const counts = new Map<string, number>();
    for (const op of catalog.operations) {
        if (api && op.api !== api) continue;
        for (const tag of op.tags.length ? op.tags : ["(untagged)"]) {
            const key = `${op.api}: ${tag}`;
            counts.set(key, (counts.get(key) ?? 0) + 1);
        }
    }
    const lines = [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([key, count]) => `${key} (${count})`);
    return `Tags with operation counts. Search by keyword to list operations.\n${lines.join("\n")}`;
}

export function searchOperations(catalog: Catalog, input: { query?: string; api?: Api; limit?: number }): string {
    const keywords = (input.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    if (!keywords.length) return overview(catalog, input.api);
    const limit = input.limit ?? 20;
    const matches = catalog.operations.filter((op) => {
        if (input.api && op.api !== input.api) return false;
        const haystack = [op.id, op.method, op.path, op.summary, ...op.tags].join(" ").toLowerCase();
        return keywords.every((keyword) => haystack.includes(keyword));
    });
    if (!matches.length) return "No operations matched. Try fewer or different keywords.";
    const lines = matches.slice(0, limit).map(operationLine);
    const more = matches.length > limit ? `\n(${matches.length - limit} more; narrow the query or raise limit)` : "";
    return lines.join("\n") + more;
}

function refName(node: Json): string | undefined {
    const ref = node.$ref;
    return typeof ref === "string" ? ref.replace("#/components/schemas/", "") : undefined;
}

function isAnnotationNoise(key: string, value: unknown): boolean {
    if (key === "externalDocs" || key.startsWith("x-")) return true;
    return key === "title" && typeof value === "string";
}

function dereference(node: unknown, schemas: Record<string, Json>, maxDepth: number, seen: string[] = [], depth = 0): unknown {
    if (Array.isArray(node)) return node.map((item) => dereference(item, schemas, maxDepth, seen, depth));
    if (!node || typeof node !== "object") return node;
    const obj = node as Json;
    const name = refName(obj);
    if (name) {
        if (seen.includes(name)) return { $recursive: name };
        if (depth >= maxDepth) return { $truncated: name };
        return dereference(schemas[name] ?? { $unresolved: name }, schemas, maxDepth, [...seen, name], depth + 1);
    }
    if (depth >= maxDepth) return { $truncated: obj.type ?? "schema" };
    const out: Json = {};
    for (const [key, value] of Object.entries(obj)) {
        if (isAnnotationNoise(key, value)) continue;
        out[key] = dereference(value, schemas, maxDepth, seen, depth + 1);
    }
    return out;
}

function bodySchema(op: Operation, schemas: Record<string, Json>): unknown {
    if (!op.requestBody) return undefined;
    for (const maxDepth of [Infinity, ...DEPTH_STEPS]) {
        const result = dereference(op.requestBody, schemas, maxDepth);
        if (JSON.stringify(result).length <= BODY_SIZE_CAP) return result;
    }
    return { $truncated: "body schema too large; send a body and read the error response" };
}

interface TypeInfo {
    types: Set<string>;
    properties: Set<string>;
    nestedFilters: boolean;
}

function collectType(schema: Json | undefined, schemas: Record<string, Json>, info: TypeInfo, depth = 0): void {
    if (!schema || depth > 6) return;
    const name = refName(schema);
    if (name) return collectType(schemas[name], schemas, info, depth + 1);
    for (const key of ["oneOf", "anyOf", "allOf"]) {
        const variants = schema[key];
        if (Array.isArray(variants)) variants.forEach((variant) => collectType(variant as Json, schemas, info, depth + 1));
    }
    if (schema.type === "array") {
        const inner: TypeInfo = { types: new Set(), properties: new Set(), nestedFilters: false };
        collectType(schema.items as Json | undefined, schemas, inner, depth + 1);
        info.types.add(`array<${[...inner.types].join("|") || "any"}>`);
        info.nestedFilters ||= inner.nestedFilters || inner.properties.size > 0;
        return;
    }
    if (schema.type === "object") {
        info.types.add("object");
        for (const key of Object.keys((schema.properties as Json | undefined) ?? {})) {
            if (FILTER_GROUP_KEYS.has(key)) info.nestedFilters = true;
            else info.properties.add(key);
        }
        return;
    }
    if (typeof schema.type === "string") info.types.add(schema.type);
}

function trim(text: string | undefined): string | undefined {
    if (!text) return undefined;
    const flat = text.replace(/\s+/g, " ").trim();
    return flat.length > DESCRIPTION_LIMIT ? `${flat.slice(0, DESCRIPTION_LIMIT - 1)}…` : flat;
}

function firstDescription(param: RawParameter, schemas: Record<string, Json>): string | undefined {
    if (param.description) return param.description;
    const schema = param.schema;
    if (!schema) return undefined;
    if (typeof schema.description === "string") return schema.description;
    const variants = [...((schema.oneOf as Json[]) ?? []), ...((schema.anyOf as Json[]) ?? [])];
    for (const variant of variants) {
        const resolved = refName(variant) ? schemas[refName(variant)!] : variant;
        if (typeof resolved?.description === "string") return resolved.description;
    }
    return undefined;
}

function summariseParam(param: RawParameter, schemas: Record<string, Json>): Json {
    const info: TypeInfo = { types: new Set(), properties: new Set(), nestedFilters: false };
    collectType(param.schema, schemas, info);
    const isFilterGroup = FILTER_GROUP_KEYS.has(param.name);
    return {
        name: param.name,
        required: param.required === true,
        type: [...info.types].join(" | ") || "any",
        description: trim(firstDescription(param, schemas)),
        ...(info.properties.size && !isFilterGroup ? { properties: [...info.properties] } : {}),
        ...(info.nestedFilters || isFilterGroup ? { note: "supports nested filter groups ($and / $or) that repeat the operation's query parameters" } : {}),
    };
}

export function describeOperation(catalog: Catalog, id: string): Json | undefined {
    const op = catalog.byId.get(id);
    if (!op) return undefined;
    const schemas = catalog.components[op.api];
    const summaries = (location: string) => op.parameters.filter((p) => p.in === location).map((p) => summariseParam(p, schemas));
    return {
        id: op.id,
        api: op.api,
        method: op.method,
        path: op.path,
        summary: op.summary,
        description: op.description,
        path_params: summaries("path"),
        query_params: summaries("query"),
        body_schema: bodySchema(op, schemas),
    };
}
