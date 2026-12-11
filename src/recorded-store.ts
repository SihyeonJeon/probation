import { readFile } from "node:fs/promises";
import type { EvidenceStore, Kind } from "./store.ts";

type Recordings = { sheet: { id: string }; decision?: unknown; recheck?: { trial: { id: string } } }[];

export class RecordedStore implements EvidenceStore {
  private readonly live: EvidenceStore;
  private readonly records: Recordings;
  constructor(live: EvidenceStore, records: Recordings) {
    this.live = live;
    this.records = records;
  }

  static async open(live: EvidenceStore) {
    const source = await readFile(new URL("../records/evidence.json", import.meta.url), "utf8");
    return new RecordedStore(live, JSON.parse(source) as Recordings);
  }

  get sampleId() { return this.records[0]?.sheet.id; }

  archived(id: string) {
    return this.records.some(record => record.sheet.id === id || record.recheck?.trial.id === id);
  }

  async get<T>(kind: Kind, id: string): Promise<T | null> {
    const record = this.records.find(record => record.sheet.id === id);
    if (record) return (record[kind] ?? null) as T | null;
    const trial = this.records.find(record => record.recheck?.trial.id === id)?.recheck?.trial;
    if (trial) return (kind === "sheet" ? trial : null) as T | null;
    return this.live.get<T>(kind, id);
  }

  async put(kind: Kind, id: string, value: unknown) {
    return this.archived(id) ? false : this.live.put(kind, id, value);
  }

  async recent<T>(limit = 6) {
    const live = await this.live.recent<T>(limit);
    return [...live, ...this.records.map(record => record.sheet as unknown as NonNullable<T>)].slice(0, limit);
  }

  loadFind<T>(key: string) { return this.live.loadFind<T>(key); }
  saveFind(key: string, value: unknown) { return this.live.saveFind(key, value); }
}
