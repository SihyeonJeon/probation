import assert from "node:assert/strict";
import test from "node:test";
import { BoxLiteCloudSandbox } from "../src/sandbox.ts";

for (const running of [false,true]) test("BoxLite uses a UUID request key and removes a " + (running ? "running" : "configured") + " Box", async context => {
  const events: string[] = [];
  const request = context.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    events.push(init?.method + " " + url.pathname + url.search);
    if (url.pathname === "/v1/boxes") {
      const key = new Headers(init?.headers).get("Idempotency-Key");
      assert.match(key ?? "", /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
      const body = JSON.parse(String(init?.body));
      assert.equal(body.name, "probe-" + key);
      assert.deepEqual(body.network, {
        outbound: { mode: "enabled", allow_net: ["registry.npmjs.org"] },
        inbound: { mode: "disabled" },
      });
      return Response.json(running ? { box_id: "box_test", status: "running" } : { id: "box_test" }, { status: 201 });
    }
    if (url.pathname.endsWith("/exec")) {
      return Response.json({ stdout: 'REPORT {"tools":[],"calls":[],"timingsMs":{}}\n' });
    }
    return Response.json({});
  });
  const sandbox = new BoxLiteCloudSandbox("test-key", "node:24-bookworm");
  const result = await sandbox.run({ target: { kind: "npm", name: "fixture-mcp", version: "1.0.0" }, calls: [], extraHosts: [] });
  assert.equal(result.cleanup, "destroyed");
  assert.equal(result.probe.failure, undefined);
  assert.equal(request.mock.callCount(), running ? 3 : 4);
  assert.deepEqual(events, ["POST /v1/boxes", ...running ? [] : ["POST /v1/boxes/box_test/start"],
    "POST /v1/boxes/box_test/exec", "DELETE /v1/boxes/box_test?force=true"]);
});
