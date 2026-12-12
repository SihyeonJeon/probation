import { readFile } from "node:fs/promises";
import type { EvidenceStore, Kind } from "./store.ts";

type RecordedRun = { sheet: { id: string; decision?: unknown }; decision?: unknown;
  recheck?: { trial: { id: string } }; agentStarted?: boolean };
type DemoIndex = { records: { id: string; agentStarted?: boolean; hasRecheck?: boolean }[]; recent: string[] };

async function readRecord<T>(file: string) {
  return JSON.parse(await readFile(new URL("../records/" + file, import.meta.url), "utf8")) as T;
}

export class RecordedStore implements EvidenceStore {
  private readonly live: EvidenceStore;
  private readonly records: RecordedRun[];
  private readonly recentIds: string[];
  private constructor(live: EvidenceStore, records: RecordedRun[], recentIds: string[]) {
    this.live = live;
    this.records = records;
    this.recentIds = recentIds;
  }

  static async open(live: EvidenceStore) {
    const original = await readRecord<RecordedRun[]>("evidence.json");
    const demo = await readRecord<DemoIndex>("demo-index.json");
    const records = await Promise.all(demo.records.map(async ({ id, hasRecheck, agentStarted }) => {
      const sheet = await readRecord<RecordedRun["sheet"]>(id + ".json");
      const recheck = hasRecheck ? await readRecord<RecordedRun["recheck"]>(id + ".recheck.json") : undefined;
      return { sheet, decision: sheet.decision, recheck, agentStarted };
    }));
    return new RecordedStore(live, [...original, ...records], demo.recent);
  }

  get sampleId() { return this.records[0]?.sheet.id; }
  recordedRows() { return this.recentIds; }
  recordedByAgent(id: string) { return this.records.some(record => record.sheet.id === id && record.agentStarted); }

  archived(id: string) {
    return this.records.some(record => record.sheet.id === id || record.recheck?.trial.id === id);
  }

  async get<T>(kind: Kind, id: string): Promise<T | null> {
    if (kind !== "sheet" && kind !== "decision" && kind !== "recheck") return this.live.get<T>(kind, id);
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
    const live = await this.live.recent<T>(Math.max(0, limit - this.records.length));
    return [...live, ...this.records.map(record => record.sheet as unknown as NonNullable<T>)].slice(0, limit);
  }

  loadFind<T>(key: string) { return this.live.loadFind<T>(key); }
  saveFind(key: string, value: unknown) { return this.live.saveFind(key, value); }
}
