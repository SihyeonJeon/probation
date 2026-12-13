import { mkdir, readFile, writeFile, link, unlink, readdir, stat, rename } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { sheetId } from "./model.ts";

export type Kind = "sheet" | "decision" | "recheck" | "workspace" | "hold" | "workspace-trial" | "switch" |
  "use-start" | "use-end" | "use-log" | "demo-change" | "host-grant" | "current-host-grant" | "trial-reopened";
export const isMutable = (kind: Kind) =>
  kind === "recheck" || kind === "workspace" || kind === "use-log" || kind === "current-host-grant";
export interface EvidenceStore {
  archived?(id: string): boolean;
  recordedByAgent?(id: string): boolean;
  recordedRows?(): readonly string[];
  get<T>(kind: Kind, id: string): Promise<T | null>;
  put(kind: Kind, id: string, value: unknown): Promise<boolean>;
  recent<T>(limit?: number): Promise<NonNullable<T>[]>;
  loadFind<T>(key: string): Promise<T | null>;
  saveFind(key: string, value: unknown): Promise<void>;
}
export function findFile(key: string) {
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error("Invalid discovery key.");
  return "find-" + key + ".json";
}

export class FileStore implements EvidenceStore {
  private readonly root: string;
  constructor(root: string) { this.root = root; }
  async put(kind: Kind, key: string, value: unknown) {
    const path = this.path(kind, key);
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const temp = join(this.root, randomUUID() + ".tmp");
    try {
      await writeFile(temp, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600 });
      if (isMutable(kind)) await rename(temp, path);
      else await link(temp, path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    } finally {
      await unlink(temp).catch(() => {});
    }
  }
  async get<T>(kind: Kind, key: string): Promise<T | null> {
    try {
      return JSON.parse(await readFile(this.path(kind, key), "utf8")) as T;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
  async loadFind<T>(key: string) {
    try { return JSON.parse(await readFile(join(this.root, findFile(key)), "utf8")) as T; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  }
  async saveFind(key: string, value: unknown) {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const temp = join(this.root, randomUUID() + ".tmp");
    try {
      await writeFile(temp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
      await rename(temp, join(this.root, findFile(key)));
    } finally { await unlink(temp).catch(() => {}); }
  }
  async recent<T>(limit = 6) {
    const files = await readdir(this.root).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const sheets = await Promise.all(files.flatMap(file => {
      const id = file.startsWith("sheet-") && file.endsWith(".json") ? file.slice(6, -5) : "";
      return sheetId.safeParse(id).success ? [stat(join(this.root, file)).then(info => ({ id, time: info.mtimeMs }))] : [];
    }));
    return (await Promise.all(sheets.sort((a,b) => b.time-a.time).slice(0, limit)
      .map(sheet => this.get<T>("sheet", sheet.id)))).flatMap(sheet => sheet === null ? [] : [sheet as NonNullable<T>]);
  }
  private path(kind: string, key: string) {
    return join(this.root, kind + "-" + sheetId.parse(key) + ".json");
  }
}
