#!/usr/bin/env node
// Downloads Medusa's OpenAPI specs for one release and keeps only what a caller needs:
// operations (no responses, no code samples) and the component schemas they reference.
//
//   npm run update-oas -- 2.16.0
import { writeFile, mkdir } from "node:fs/promises";
import { parse } from "yaml";

const version = process.argv[2];
if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) {
    console.error("usage: npm run update-oas -- <medusa version, e.g. 2.16.0>");
    process.exit(1);
}

const METHODS = ["get", "post", "delete"];
const OPERATION_FIELDS = ["operationId", "summary", "description", "tags", "parameters", "requestBody"];

async function download(api) {
    const url = `https://raw.githubusercontent.com/medusajs/medusa/v${version}/www/apps/api-reference/specs/${api}/openapi.full.yaml`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    return parse(await res.text());
}

function resolveRef(spec, ref) {
    return ref.replace(/^#\//, "").split("/").reduce((node, key) => node?.[key], spec);
}

function collectRefs(node, out) {
    if (Array.isArray(node)) return node.forEach((n) => collectRefs(n, out));
    if (!node || typeof node !== "object") return;
    if (typeof node.$ref === "string") out.add(node.$ref);
    Object.values(node).forEach((v) => collectRefs(v, out));
}

function slimOperation(spec, op) {
    const slim = Object.fromEntries(OPERATION_FIELDS.filter((f) => op[f] !== undefined).map((f) => [f, op[f]]));
    if (slim.parameters) {
        slim.parameters = slim.parameters
            .map((p) => (p.$ref ? resolveRef(spec, p.$ref) : p))
            .filter((p) => p.in !== "header");
    }
    const json = slim.requestBody?.content?.["application/json"]?.schema;
    if (slim.requestBody) slim.requestBody = json ? { schema: json } : undefined;
    return slim;
}

function slim(spec) {
    const paths = {};
    for (const [path, item] of Object.entries(spec.paths)) {
        if (path.startsWith("/auth/")) continue;
        for (const method of METHODS) {
            if (!item[method]) continue;
            (paths[path] ??= {})[method] = slimOperation(spec, item[method]);
        }
    }

    const schemas = {};
    const pending = new Set();
    collectRefs(paths, pending);
    while (pending.size) {
        const [ref] = pending;
        pending.delete(ref);
        const name = ref.split("/").pop();
        if (!ref.startsWith("#/components/schemas/") || schemas[name]) continue;
        schemas[name] = resolveRef(spec, ref);
        const nested = new Set();
        collectRefs(schemas[name], nested);
        nested.forEach((r) => pending.add(r));
    }

    return { info: { title: spec.info.title, version }, paths, components: { schemas } };
}

await mkdir(new URL("../oas/", import.meta.url), { recursive: true });
for (const api of ["admin", "store"]) {
    const out = slim(await download(api));
    const file = new URL(`../oas/${api}.json`, import.meta.url);
    await writeFile(file, JSON.stringify(out));
    const ops = Object.values(out.paths).reduce((n, item) => n + Object.keys(item).length, 0);
    console.log(`${api}: ${ops} operations, ${Object.keys(out.components.schemas).length} schemas -> oas/${api}.json`);
}
