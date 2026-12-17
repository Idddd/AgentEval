import { createHash } from "node:crypto";
import type { NmgrPersistence } from "./nmgr";

// Metadata only. Evaluate owns the dataset content; Marketplace keeps the
// reference needed to offer and audit a previously uploaded dataset.
export type EvaluationDataset = {
  id: string;
  version: number;
  name: string;
  uploaded?: boolean;
  cases?: number;
  createdAt?: string;
};

const digest = (parts: string[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");

export class EvaluationDatasetRegistry {
  private readonly scope: string;

  constructor(
    private readonly db: NmgrPersistence,
    workspace: string,
    guardrail: string,
    version: number,
    base: string,
    project: string,
    target: string,
  ) {
    this.scope = digest([workspace, guardrail, String(version), base, project, target]);
  }

  private get index() {
    return "eval-datasets:" + this.scope;
  }

  async recent(): Promise<EvaluationDataset[]> {
    return (await this.db.readDocument<EvaluationDataset[]>(this.index)) ?? [];
  }

  async remember(dataset: EvaluationDataset): Promise<void> {
    await this.db.exclusive(async () => {
      const entries = await this.recent();
      const latest = [
        { ...dataset, uploaded: true },
        ...entries.filter(
          item => item.id !== dataset.id || item.version !== dataset.version,
        ),
      ];
      await this.db.writeDocument(this.index, latest.slice(0, 24));
    });
  }
}

export function mergeEvaluationDatasets(
  configured: EvaluationDataset[],
  uploaded: EvaluationDataset[],
): EvaluationDataset[] {
  const seen = new Set<string>();
  return [...configured, ...uploaded]
    .filter(dataset => {
      const key = `${dataset.id}@${dataset.version}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map(dataset => ({ ...dataset }));
}
