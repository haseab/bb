import { missingTurnStartedSchema } from "./protocol.js";
import { serialize } from "node:v8";
import { Worker } from "node:worker_threads";
import { MissingStoredTurnStartedError, type DbConnection } from "@bb/db";
import { z } from "zod";
import {
  createDatabaseTaskExecutor,
  type DatabaseTaskKind,
  type DatabaseTaskInput,
  type DatabaseTaskResult,
} from "./tasks.js";

const replySchema = z.object({
  id: z.number().int().positive(),
  result: z.unknown().optional(),
  error: z
    .object({
      message: z.string(),
      missingTurnStarted: missingTurnStartedSchema.nullable(),
    })
    .optional(),
});
const MAX_PENDING_TASKS = 64;
const MAX_PENDING_BYTES = 32 * 1024 * 1024;
const MAX_TASK_BYTES = 16 * 1024 * 1024;
const clients = new WeakMap<DbConnection, DatabaseWorkerClient>();

export class DatabaseWorkerClient {
  private readonly worker: Worker;
  private nextId = 1;
  private pendingBytes = 0;
  private failure: Error | null = null;
  private readonly pending = new Map<
    number,
    {
      bytes: number;
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
    }
  >();
  private readonly exited: Promise<void>;

  constructor(
    databasePath: string,
    private readonly logger?: { info(fields: object, message: string): void },
  ) {
    const bundled = new URL("./database-worker.js", import.meta.url);
    this.worker = !new URL(import.meta.url).pathname.endsWith(".ts")
      ? new Worker(bundled, { workerData: { databasePath } })
      : new Worker(
          new URL(
            `data:text/javascript,${encodeURIComponent(`import { register } from ${JSON.stringify(import.meta.resolve("tsx/esm/api"))}; register(); await import(${JSON.stringify(new URL("./worker.ts", import.meta.url).href)});`)}`,
          ),
          {
            workerData: { databasePath },
          },
        );
    this.worker.unref();
    this.exited = new Promise((resolve) =>
      this.worker.once("exit", () => resolve()),
    );
    this.worker.on("error", (error) => this.fail(error));
    this.worker.on("exit", (code) =>
      this.fail(
        new Error(
          `Database worker exited (${code}); unconfirmed writes are not replayed`,
        ),
      ),
    );
    this.worker.on("message", (message: unknown) => {
      if (typeof message === "object" && message !== null && "ready" in message)
        return;
      const diagnostic = z
        .object({
          diagnostic: z.record(z.string(), z.unknown()),
          message: z.literal("Slow DB query"),
        })
        .safeParse(message);
      if (diagnostic.success) {
        this.logger?.info(
          { ...diagnostic.data.diagnostic, execution: "database-worker" },
          diagnostic.data.message,
        );
        return;
      }
      const parsed = replySchema.safeParse(message);
      if (!parsed.success) {
        this.fail(new Error("Invalid database worker response"));
        return;
      }
      const reply = parsed.data;
      const pending = this.pending.get(reply.id);
      if (!pending) return;
      this.pending.delete(reply.id);
      this.pendingBytes -= pending.bytes;
      if (this.pending.size === 0) this.worker.unref();
      if (reply.error) {
        const details = reply.error.missingTurnStarted;
        if (details !== null) {
          pending.reject(new MissingStoredTurnStartedError(details));
        } else pending.reject(new Error(reply.error.message));
      } else pending.resolve(reply.result);
    });
  }

  private fail(error: Error): void {
    this.failure ??= error;
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
    this.pendingBytes = 0;
    this.worker.unref();
  }

  run<K extends DatabaseTaskKind>(
    kind: K,
    input: DatabaseTaskInput<K>,
  ): Promise<DatabaseTaskResult<K>> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.pending.size >= MAX_PENDING_TASKS)
      return Promise.reject(new Error("Database worker queue is full"));
    const bytes = serialize(input).byteLength;
    if (bytes > MAX_TASK_BYTES || this.pendingBytes + bytes > MAX_PENDING_BYTES)
      return Promise.reject(
        new Error("Database worker queue byte limit exceeded"),
      );
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { bytes, resolve, reject });
      this.pendingBytes += bytes;
      this.worker.ref();
      try {
        this.worker.postMessage({ id, task: { kind, input } });
      } catch (error) {
        this.pending.delete(id);
        this.pendingBytes -= bytes;
        if (this.pending.size === 0) this.worker.unref();
        reject(error);
      }
    }).then((value) => value as DatabaseTaskResult<K>);
  }

  async close(): Promise<void> {
    this.fail(
      new Error("Database worker closed; unconfirmed writes are not replayed"),
    );
    await this.worker.terminate();
    await this.exited;
  }
}

export async function runDatabaseTask<K extends DatabaseTaskKind>(
  db: DbConnection,
  kind: K,
  input: DatabaseTaskInput<K>,
  logger?: { info(fields: object, message: string): void },
): Promise<DatabaseTaskResult<K>> {
  if (db.$client.memory) {
    const execute = createDatabaseTaskExecutor(db);
    return execute({ kind, input } as Parameters<
      typeof execute
    >[0]) as DatabaseTaskResult<K>;
  }
  let client = clients.get(db);
  if (!client) {
    client = new DatabaseWorkerClient(db.$client.name, logger);
    clients.set(db, client);
  }
  return client.run(kind, input);
}

export async function closeDatabaseWorker(db: DbConnection): Promise<void> {
  const client = clients.get(db);
  if (client) {
    clients.delete(db);
    await client.close();
  }
}
