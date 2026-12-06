import { parentPort, workerData } from "node:worker_threads";
import { createConnection, MissingStoredTurnStartedError } from "@bb/db";
import { z } from "zod";
import { createDatabaseTaskExecutor } from "./tasks.js";
import { databaseTaskSchema } from "./protocol.js";

const { databasePath } = z
  .object({ databasePath: z.string().min(1) })
  .parse(workerData);
const port = parentPort;
if (port === null) throw new Error("Database worker requires a parent port");
const db = createConnection(databasePath, {
  slowQueryLogger: {
    info(fields, message) {
      port.postMessage({ diagnostic: fields, message });
    },
  },
});
db.$client.pragma("cache_size = -16384");
db.$client.pragma("mmap_size = 67108864");
const execute = createDatabaseTaskExecutor(db, true);
const requestSchema = z.object({
  id: z.number().int().positive(),
  task: databaseTaskSchema,
});
port.on("message", (message: unknown) => {
  const request = requestSchema.parse(message);
  try {
    const result = execute(request.task);
    port.postMessage({ id: request.id, result });
  } catch (error) {
    port.postMessage({
      id: request.id,
      error: {
        message:
          error instanceof Error ? error.message : "Database operation failed",
        missingTurnStarted:
          error instanceof MissingStoredTurnStartedError ? error.details : null,
      },
    });
  }
});
port.on("close", () => db.$client.close());
port.postMessage({ ready: true });
