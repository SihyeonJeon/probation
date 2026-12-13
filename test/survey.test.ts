import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createService } from "../src/service.ts";

type SurveyRow = {
  id: string;
  kind: "npm" | "remote";
  surfaceMatched: boolean | null;
  relisting: { surfaceHashChanged: boolean | null };
  untrustedData: { name: string; refusedHosts: string[] | null };
};

test("the public survey download preserves the cohort and missing observations", async () => {
  const folder = await mkdtemp(join(tmpdir(), "probation-survey-"));
  const { serve } = await createService({
    SANDBOX_PROVIDER: "sandcovery",
    SANDCOVERY_API_KEY: "fixture-only",
    TRIAL_DATA_DIR: folder,
  });
  const server = createServer(serve);
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const base = "http://127.0.0.1:" + address.port;
    const download = await fetch(base + "/survey.json");
    assert.equal(download.status, 200);
    assert.match(download.headers.get("content-type") ?? "", /^application\/json/);
    const { records } = await download.json() as { records: SurveyRow[] };
    assert.equal(records.length, 435);
    assert.equal(new Set(records.map(row => row.id)).size, records.length);
    assert.equal(records.filter(row => row.surfaceMatched === false).length, 70);
    assert.equal(records.filter(row => row.relisting.surfaceHashChanged === true).length, 3);

    const npm = records.filter(row => row.kind === "npm");
    assert.equal(npm.filter(row => row.untrustedData.refusedHosts === null).length, 1);
    assert.equal(npm.filter(row => row.untrustedData.refusedHosts?.length === 0).length, 58);
    assert.equal(npm.filter(row => row.untrustedData.refusedHosts?.length).length, 60);
    assert.ok(records.every(row => typeof row.untrustedData.name === "string" && !("name" in row)));

    const page = await fetch(base + "/survey");
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /<\/p>\s*<p class="note">The per-record results are available as <a href="\/survey\.json">JSON<\/a>\.<\/p>/);
    assert.match(html, /@pipeworx npm scope and gateway\.pipeworx\.io count as one publisher/);
    assert.match(html, /25 of 226 tool lists still differed and 15 of 73 npm packages still tried an outside host/);
    assert.match(html, /Of 3 changed remote servers, 2 used gateway\.pipeworx\.io/);
    assert.match(html, /Listed tools that differ from Wellknown&#39;s saved observation/);
    assert.match(html, /Wellknown observes a read-only handshake and does not invoke tools/);

    const home = await (await fetch(base + "/")).text();
    assert.match(home, /<p class="note">Changed overnight: a PostgreSQL mail-search server rewrote 7 of its 131 tool descriptions and added a parameter within 22 hours\. <a href="\/survey\/changed\/pg-ddx-io">See the difference/);
    const changePage = await fetch(base + "/survey/changed/pg-ddx-io");
    assert.equal(changePage.status,200);
    const change = await changePage.text();
    assert.match(change,/listed 131 tools.*21\.6 hours later/);
    assert.match(change,/A third listing.*returned the newer tool-list hash/);
    assert.match(change,/retrieve_context<\/span><\/td><td[^>]*>1046<\/td><td[^>]*>2374<\/td>/);
    assert.match(change,/get_thread<\/span><\/td>.*?Added <span class="quoted">format<\/span>/);
    assert.match(change,/Third-party text shown as data/);
    assert.match(change,/<pre class="connect">START HERE for a PostgreSQL question/);
    assert.match(change,/<pre class="connect">For a question in words/);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(folder, { recursive: true, force: true });
  }
});
