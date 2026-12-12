import { getCache } from "@vercel/functions";
import { gzipSync, gunzipSync } from "node:zlib";
import { FileStore, type Kind } from "./store.ts";

const lifetime = 24 * 60 * 60;

// Local files provide the recent list. The regional cache lets other instances open an ID.
export class RuntimeStore extends FileStore {
  private readonly cache = getCache({ namespace: "probation-v1" });

  override async get<T>(kind: Kind, id: string): Promise<T | null> {
    if (kind !== "recheck" && kind !== "workspace") {
      const local = await super.get<T>(kind, id);
      if (local !== null) return local;
    }
    const value = await this.cache.get(kind + "-" + id);
    return typeof value === "string" ? JSON.parse(gunzipSync(Buffer.from(value, "base64")).toString("utf8")) as T
      : kind === "recheck" ? super.get<T>(kind, id) : null;
  }

  override async put(kind: Kind, id: string, value: unknown) {
    if (kind !== "recheck" && kind !== "workspace" && await this.get(kind, id)) return false;
    if (!await super.put(kind, id, value)) return false;
    const encoded = gzipSync(JSON.stringify(value)).toString("base64");
    await this.cache.set(kind + "-" + id, encoded, { ttl: lifetime });
    return true;
  }
}
