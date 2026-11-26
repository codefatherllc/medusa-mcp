import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createCatalog, describeOperation, loadCatalog, searchOperations } from "../src/oas.ts";

const catalog = loadCatalog();

describe("catalog", () => {
    it("namespaces operation ids so admin and store never collide", () => {
        assert.ok(catalog.byId.has("AdminGetProducts"));
        assert.ok(catalog.byId.has("StoreGetProducts"));
        assert.equal(catalog.byId.size, catalog.operations.length);
        assert.equal(catalog.byId.get("AdminGetProducts")?.api, "admin");
        assert.equal(catalog.byId.get("StoreGetProducts")?.path, "/store/products");
    });

    it("has the api key listing used by the instructions", () => {
        const op = catalog.byId.get("AdminGetApiKeys");
        assert.equal(op?.method, "GET");
        assert.ok(op?.parameters.some((p) => p.name === "type"));
    });

    it("ANDs keywords case-insensitively", () => {
        const result = searchOperations(catalog, { query: "PRODUCT variant", api: "admin", limit: 100 });
        const lines = result.split("\n");
        assert.ok(lines.length > 1);
        for (const line of lines) assert.match(line.toLowerCase(), /product.*variant|variant.*product/);
        assert.match(result, /^Admin\w+ {2}(GET|POST|DELETE) \/admin\/.* — /m);
    });

    it("limits results and says when more exist", () => {
        const result = searchOperations(catalog, { query: "admin", limit: 3 });
        assert.equal(result.split("\n").length, 4);
        assert.match(result, /more; narrow/);
    });

    it("returns a tag overview for an empty query", () => {
        const result = searchOperations(catalog, {});
        assert.match(result, /admin: Products \(\d+\)/);
        assert.match(result, /store: Products \(\d+\)/);
    });

    it("reports no match", () => {
        assert.match(searchOperations(catalog, { query: "zzzzqqq" }), /No operations matched/);
    });
});

describe("describe_operation", () => {
    it("returns undefined for unknown ids", () => {
        assert.equal(describeOperation(catalog, "Nope"), undefined);
    });

    it("summarises the huge AdminGetCustomers parameters", () => {
        const description = describeOperation(catalog, "AdminGetCustomers") as Record<string, unknown>;
        const json = JSON.stringify(description);
        assert.ok(json.length < 15_000, `summary is ${json.length} chars`);
        const params = description.query_params as Array<Record<string, unknown>>;
        const email = params.find((p) => p.name === "email");
        assert.match(String(email?.type), /string/);
        assert.match(String(email?.type), /array<string>/);
        const createdAt = params.find((p) => p.name === "created_at");
        assert.equal(createdAt?.type, "object");
        assert.ok((createdAt?.properties as string[]).includes("$gte"));
        assert.ok(!(createdAt?.properties as string[]).includes("$and"));
        assert.match(String(createdAt?.note), /nested filter groups/);
        const and = params.find((p) => p.name === "$and");
        assert.match(String(and?.note), /nested filter groups/);
    });

    it("dereferences the body schema without leftover refs", () => {
        const description = describeOperation(catalog, "AdminPostProducts") as Record<string, unknown>;
        const json = JSON.stringify(description.body_schema);
        assert.ok(json.length > 100);
        assert.ok(!json.includes('"$ref"'));
        assert.ok(!json.includes("externalDocs"));
        assert.ok(!json.includes('"x-'));
        assert.ok(json.length <= 40_000);
    });

    it("splits path and query params", () => {
        const description = describeOperation(catalog, "AdminGetProductsId") as Record<string, unknown>;
        assert.deepEqual((description.path_params as Array<{ name: string }>).map((p) => p.name), ["id"]);
        assert.ok((description.query_params as Array<{ name: string }>).some((p) => p.name === "fields"));
    });
});

function syntheticCatalog(schemas: Record<string, unknown>, body: unknown) {
    const spec = {
        paths: { "/admin/things": { post: { operationId: "PostThings", requestBody: { schema: body } } } },
        components: { schemas },
    } as never;
    return createCatalog({ admin: spec, store: { paths: {} } });
}

describe("body schema dereferencing", () => {
    it("replaces a recursive ref with a placeholder", () => {
        const cat = syntheticCatalog(
            { Node: { type: "object", properties: { child: { $ref: "#/components/schemas/Node" }, title: { type: "string", title: "T" } } } },
            { $ref: "#/components/schemas/Node" },
        );
        const body = describeOperation(cat, "AdminPostThings")?.body_schema as { properties: Record<string, unknown> };
        assert.deepEqual(body.properties.child, { $recursive: "Node" });
    });

    it("keeps properties named title and drops title annotations", () => {
        const cat = syntheticCatalog(
            { Thing: { type: "object", title: "Thing", properties: { title: { type: "string", title: "title" } } } },
            { $ref: "#/components/schemas/Thing" },
        );
        const body = describeOperation(cat, "AdminPostThings")?.body_schema as Record<string, unknown>;
        assert.deepEqual(body, { type: "object", properties: { title: { type: "string" } } });
    });

    it("depth-limits schemas over the size cap", () => {
        const properties: Record<string, unknown> = {};
        for (let i = 0; i < 400; i++) {
            properties[`field_${i}`] = {
                type: "object",
                properties: Object.fromEntries(Array.from({ length: 10 }, (_, j) => [`inner_${j}`, { type: "string", description: "x".repeat(40) }])),
            };
        }
        const cat = syntheticCatalog({}, { type: "object", properties });
        const body = describeOperation(cat, "AdminPostThings")?.body_schema;
        const size = JSON.stringify(body).length;
        assert.ok(size <= 40_000, `size ${size}`);
        assert.match(JSON.stringify(body), /\$truncated/);
    });
});
