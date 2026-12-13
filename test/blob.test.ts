import assert from "node:assert/strict";
import { createServer } from "node:http";
import { get, put, list } from "@vercel/blob";
import test from "node:test";
import { BlobStore } from "../src/blob-store.ts";

test("private Blob SDK reads, writes, lists, and enforces shared quotas against a local HTTP stand-in", async () => {
  let origin = "";
  let version = 0;
  const objects = new Map<string, { body: string; etag: string; uploadedAt: Date }>();
  const token = "vercel_blob_rw_test_abcdefghijklmnop";
  const server = createServer(async (request, response) => {
    const uri = new URL(request.url ?? "/", origin);
    const reply = (status: number, object: unknown) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(object));
    };
    if (request.headers.authorization !== "Bearer " + token) return reply(403, { error:{code:"forbidden"} });
    const meta = (pathname: string, object: { body: string; etag: string; uploadedAt: Date }) => ({
      pathname, url: origin + "/" + pathname, downloadUrl: origin + "/" + pathname,
      contentType: "application/json", contentDisposition: "", size: Buffer.byteLength(object.body),
      etag: object.etag, uploadedAt: object.uploadedAt.toISOString(),
    });
    if (request.method === "PUT") {
      const parts: Buffer[] = [];
      for await (const chunk of request) parts.push(chunk);
      const pathname = uri.searchParams.get("pathname") ?? "";
      const previous = objects.get(pathname);
      if (request.headers["x-vercel-blob-access"] !== "private" && request.headers["x-access"] !== "private") {
        return reply(400, { error: { code: "bad_request", message: "Private access is required." } });
      }
      if ((previous && request.headers["x-allow-overwrite"] !== "1") ||
          (request.headers["x-if-match"] && request.headers["x-if-match"] !== previous?.etag)) {
        return reply(412, { error: { code: "precondition_failed" } });
      }
      const object = { body: Buffer.concat(parts).toString("utf8"), etag: '"' + ++version + '"', uploadedAt: new Date() };
      objects.set(pathname, object);
      return reply(200, meta(pathname, object));
    }
    if (uri.searchParams.has("prefix")) {
      const prefix = uri.searchParams.get("prefix") ?? "";
      return reply(200, { blobs: [...objects].filter(([path]) => path.startsWith(prefix)).map(([path, obj]) => meta(path, obj)), hasMore: false });
    }
    const object = objects.get(uri.pathname.slice(1));
    if (!object) { response.writeHead(404); return response.end(); }
    response.writeHead(200, { ETag: object.etag, "Content-Type": "application/json" });
    response.end(object.body);
  });
  await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  origin = "http://127.0.0.1:" + address.port;
  const former = process.env.VERCEL_BLOB_API_URL;
  process.env.VERCEL_BLOB_API_URL = origin;
  try {
    const sdk = { put, list, get: (path: string, options: Parameters<typeof get>[1]) => get(origin + "/" + path, options) };
    const store = new BlobStore(token, sdk);
    const other = new BlobStore(token, sdk);
    const id = "2bd2ee4c-5f97-4519-9caa-7548f7b3df5e";
    assert.equal(await store.get("sheet",id), null);
    assert.equal(await store.put("sheet",id,{ id }), true);
    assert.equal(await other.put("sheet",id,{ id }), false);
    assert.deepEqual(await other.recent(), [{ id }]);
    assert.deepEqual(await other.get("sheet",id), { id });
    await store.saveFind("1".repeat(64),{ at: "saved" });
    assert.deepEqual(await other.loadFind("1".repeat(64)), { at: "saved" });
    const racing = await Promise.allSettled([store.acquireDemo(2,1), other.acquireDemo(2,1)]);
    const winner = racing.find(result => result.status === "fulfilled");
    assert.equal(racing.filter(result => result.status === "fulfilled").length,1);
    assert.equal(racing.find(result => result.status === "rejected")?.reason.reason,"concurrent");
    await winner?.value();
    const next = await other.acquireDemo(2,1);
    assert.ok(next);
    await next();
    await assert.rejects(other.acquireDemo(2,1), { status:429, reason:"hourly" });
  } finally {
    if (former === undefined) delete process.env.VERCEL_BLOB_API_URL;
    else process.env.VERCEL_BLOB_API_URL = former;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
