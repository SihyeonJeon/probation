import { mkdir, readFile, writeFile, link, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { sheetId } from "./model.ts";

export class FileStore {
  private readonly root: string;
  constructor(root: string) { this.root = root; }
  async put(kind: "sheet" | "decision", key: string, value: unknown) {
    const path = this.path(kind, key);
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const temp = join(this.root, randomUUID() + ".tmp");
    try {
      await writeFile(temp, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600 });
      await link(temp, path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    } finally {
      await unlink(temp).catch(() => {});
    }
  }
  async get<T>(kind: "sheet" | "decision", key: string): Promise<T | null> {
    try {
      return JSON.parse(await readFile(this.path(kind, key), "utf8")) as T;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
  private path(kind: string, key: string) {
    return join(this.root, kind + "-" + sheetId.parse(key) + ".json");
  }
}
