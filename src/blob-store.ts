import { randomUUID } from "node:crypto";
import { get, list, put, BlobPreconditionFailedError } from "@vercel/blob";
import { findFile, isMutable, type EvidenceStore, type Kind } from "./store.ts";
import { sheetId } from "./model.ts";
import { SandboxLimit, sandboxHourMs } from "./core.ts";

export class BlobStore implements EvidenceStore {
  private readonly token: string;
  private readonly sdk: { get: typeof get; put: typeof put; list: typeof list };
  constructor(token: string, sdk = { get, put, list }) { this.token = token; this.sdk = sdk; }

  private async readVersion<T>(path: string) {
    const response = await this.sdk.get("trial-service/" + path, { token: this.token, access: "private", useCache: false });
    return response?.statusCode === 200 ? { data: await new Response(response.stream).json() as T, etag: response.blob.etag } : null;
  }
  private async read<T>(path: string) { return (await this.readVersion<T>(path))?.data ?? null; }
  private async write(path: string, value: unknown, allowOverwrite: boolean, ifMatch?: string) {
    await this.sdk.put("trial-service/" + path, JSON.stringify(value), {
      token: this.token, access: "private", allowOverwrite, addRandomSuffix: false, ifMatch, contentType: "application/json",
    });
  }
  get<T>(kind: Kind, id: string) { return this.read<T>(kind + "-" + sheetId.parse(id) + ".json"); }
  async put(kind: Kind, id: string, value: unknown) {
    const path = kind + "-" + sheetId.parse(id) + ".json";
    try { await this.write(path, value, isMutable(kind)); return true; }
    catch (error) {
      if (error instanceof BlobPreconditionFailedError || (error instanceof Error && /already exists/i.test(error.message))) return false;
      throw error;
    }
  }
  loadFind<T>(key: string) { return this.read<T>(findFile(key)); }
  saveFind(key: string, value: unknown) { return this.write(findFile(key), value, true); }
  async acquireDemo(hourly: number, concurrent: number) {
    const id = randomUUID();
    await this.updateDemo(state => {
      if (state.starts.length >= hourly) {
        const next = state.starts.slice().sort((a,b) => a - b)[state.starts.length - hourly];
        throw new SandboxLimit("hourly", next + sandboxHourMs);
      }
      if (state.active.length >= concurrent) {
        throw new SandboxLimit("concurrent", Date.now() + 5000);
      }
      state.starts.push(Date.now());
      state.active.push({ id, expires: Date.now() + 360000 });
    });
    return async () => { await this.updateDemo(state => {
      state.active = state.active.filter(item => item.id !== id);
    }); };
  }
  private async updateDemo(update: (state: DemoState) => void) {
    for (let attempt = 0; attempt < 12; attempt++) {
      const record = await this.readVersion<DemoState>("demo-quota.json");
      const now = Date.now();
      const state = {
        starts: (record?.data.starts ?? []).filter(time => time > now - sandboxHourMs),
        active: (record?.data.active ?? []).filter(item => item.expires > now),
      };
      update(state);
      try {
        await this.write("demo-quota.json", state, record !== null, record?.etag);
        return;
      } catch (error) {
        if (!(error instanceof BlobPreconditionFailedError || (error instanceof Error && /already exists/i.test(error.message)))) throw error;
      }
    }
    throw new Error("The shared trial limiter could not reserve a slot.");
  }
  async recent<T>(limit = 6) {
    let cursor: string | undefined;
    const found: { pathname: string; uploadedAt: Date }[] = [];
    do {
      const page = await this.sdk.list({ token: this.token, prefix: "trial-service/sheet-", cursor, limit: 1000 });
      found.push(...page.blobs);
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
    const selected = found.sort((a,b) => +b.uploadedAt - +a.uploadedAt).slice(0, limit);
    const results = await Promise.all(selected.map(item => this.read<T>(item.pathname.slice("trial-service/".length))));
    return results.flatMap(item => item === null ? [] : [item as NonNullable<T>]);
  }
}

type DemoState = { starts: number[]; active: { id: string; expires: number }[] };
