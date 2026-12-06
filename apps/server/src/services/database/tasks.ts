import {
  advanceThreadPruning,
  appendDaemonEventsInTransaction,
  getNextThreadPruningPolicy,
  bumpThreadEventRewriteGeneration,
  type DbConnection,
} from "@bb/db";
import { buildThreadTimelineWithProfile } from "../threads/timeline.js";
import { clearTimelineOrderingContextCache } from "../threads/timeline-context-order.js";
import { forgetTimelineProjectionFolds } from "../threads/timeline-projection-fold.js";
import { forgetLatestTimelineSelections } from "../threads/timeline-selection-memo.js";

type Tasks = {
  append: {
    input: Parameters<typeof appendDaemonEventsInTransaction>[1];
    output: ReturnType<typeof appendDaemonEventsInTransaction>;
  };
  prune: {
    input: Parameters<typeof advanceThreadPruning>[1];
    output: ReturnType<typeof advanceThreadPruning>;
  };
  nextPruningPolicy: {
    input: string[];
    output: ReturnType<typeof getNextThreadPruningPolicy>;
  };
  timeline: {
    input: {
      thread: Parameters<typeof buildThreadTimelineWithProfile>[1];
      options: Parameters<typeof buildThreadTimelineWithProfile>[2];
      generation: number;
    };
    output: ReturnType<typeof buildThreadTimelineWithProfile>;
  };
};

export type DatabaseTaskKind = keyof Tasks;
export type DatabaseTaskInput<K extends DatabaseTaskKind> = Tasks[K]["input"];
export type DatabaseTaskResult<K extends DatabaseTaskKind> = Tasks[K]["output"];
export type DatabaseTask = {
  [K in DatabaseTaskKind]: { kind: K; input: DatabaseTaskInput<K> };
}[DatabaseTaskKind];

export function createDatabaseTaskExecutor(
  db: DbConnection,
  synchronizeRewriteGenerations = false,
) {
  const generations = new Map<string, number>();
  return (task: DatabaseTask) => {
    switch (task.kind) {
      case "append":
        return db.transaction(
          (tx) => appendDaemonEventsInTransaction(tx, task.input),
          { behavior: "immediate" },
        );
      case "prune":
        return advanceThreadPruning(db, task.input);
      case "nextPruningPolicy":
        return getNextThreadPruningPolicy(db, new Set(task.input));
      case "timeline": {
        const { thread, options, generation } = task.input;
        if (
          synchronizeRewriteGenerations &&
          generations.get(thread.id) !== generation
        ) {
          clearTimelineOrderingContextCache(db);
          forgetLatestTimelineSelections(db, thread.id);
          forgetTimelineProjectionFolds(db, thread.id);
          bumpThreadEventRewriteGeneration(thread.id);
          generations.set(thread.id, generation);
          if (generations.size > 512) {
            const oldest = generations.keys().next().value;
            if (oldest !== undefined) generations.delete(oldest);
          }
        }
        return buildThreadTimelineWithProfile(db, thread, options);
      }
    }
  };
}
