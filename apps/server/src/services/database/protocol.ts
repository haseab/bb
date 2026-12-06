import { z } from "zod";
import {
  completedTurnDisplaySchema,
  threadEventItemSchema,
  threadEventScopeSchema,
  threadEventTypeValues,
  threadSchema,
} from "@bb/domain";
import { THREAD_PRUNING_POLICIES } from "@bb/db";
import { timelinePaginationCursorSchema } from "@bb/server-contract";
import type { DatabaseTask } from "./tasks.js";

const appendEventSchema = z.object({
  data: z.string(),
  environmentId: z.string().nullable(),
  itemId: z.string().nullable(),
  itemKind: z
    .union(threadEventItemSchema.options.map((option) => option.shape.type))
    .nullable(),
  parentToolCallId: z.string().nullable(),
  providerThreadId: z.string().nullable(),
  scope: threadEventScopeSchema,
  threadId: z.string().min(1),
  type: z.enum(threadEventTypeValues),
});

export const missingTurnStartedSchema = z.object({
  eventType: z.enum(threadEventTypeValues),
  scopeKind: z.enum(["thread", "turn"]),
  threadId: z.string(),
  turnId: z.string(),
});

const timelineOptionsSchema = z.object({
  compactionOfferEnabled: z.boolean(),
  completedTurnDisplay: completedTurnDisplaySchema,
  deferContent: z.boolean().optional(),
  includeClearedContextHistory: z.boolean(),
  includeDiagnosticOperations: z.boolean(),
  includeNestedRows: z.boolean().optional(),
  maxInlineOutputChars: z.number().int().nonnegative().nullable(),
  providerDisplayName: z.string().optional(),
  planCommand: z
    .object({
      trigger: z.enum(["/", "$"]),
      name: z.string(),
      trailingText: z.string(),
    })
    .nullable()
    .optional(),
  summarizeShellCommands: z.boolean(),
  eventBudget: z.number().int().positive(),
  responseByteBudget: z.number().int().positive().optional(),
  maxSeq: z.number().int().nonnegative(),
  summaryOnly: z.boolean().optional(),
  page: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("latest"),
      segmentLimit: z.number().int().positive(),
    }),
    z.object({
      kind: z.literal("older"),
      segmentLimit: z.number().int().positive(),
      beforeCursor: timelinePaginationCursorSchema,
    }),
  ]),
});

export const databaseTaskSchema: z.ZodType<DatabaseTask> = z.discriminatedUnion(
  "kind",
  [
    z.object({ kind: z.literal("append"), input: z.array(appendEventSchema) }),
    z.object({
      kind: z.literal("prune"),
      input: z.union([
        z.enum(THREAD_PRUNING_POLICIES),
        z.object({ threadId: z.string().min(1) }),
      ]),
    }),
    z.object({
      kind: z.literal("nextPruningPolicy"),
      input: z.array(z.string()),
    }),
    z.object({
      kind: z.literal("timeline"),
      input: z.object({
        thread: threadSchema,
        options: timelineOptionsSchema,
        generation: z.number().int().nonnegative(),
      }),
    }),
  ],
);
