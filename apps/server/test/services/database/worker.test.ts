import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createConnection,
  events,
  MissingStoredTurnStartedError,
} from "@bb/db";
import { turnScope } from "@bb/domain";
import { NotificationHub } from "../../../src/ws/hub.js";
import {
  seedHost,
  seedProjectWithSource,
  seedThread,
} from "../../helpers/seed.js";
import { createMigratedConnection } from "@bb/db/testing";
import { DatabaseWorkerClient } from "../../../src/services/database/client.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function database() {
  const directory = await mkdtemp(join(tmpdir(), "bb-worker-"));
  const file = join(directory, "database.sqlite");
  const template = createMigratedConnection();
  await template.$client.backup(file);
  template.$client.close();
  const db = createConnection(file);
  const client = new DatabaseWorkerClient(file);
  cleanups.push(async () => {
    await client.close();
    db.$client.close();
    await rm(directory, { recursive: true, force: true });
  });
  await client.run("append", []);
  return { client, db };
}

describe("database worker", () => {
  it("keeps main-thread timers responsive while SQLite waits for a write lock", async () => {
    const { client, db } = await database();
    db.$client.exec("BEGIN IMMEDIATE");
    let ticks = 0;
    const interval = setInterval(() => {
      ticks++;
    }, 10);
    const release = setTimeout(() => db.$client.exec("COMMIT"), 150);
    try {
      const result = await client.run("append", []);
      expect(result.acceptedEvents).toEqual([]);
      expect(ticks).toBeGreaterThan(3);
    } finally {
      clearInterval(interval);
      clearTimeout(release);
      if (db.$client.inTransaction) db.$client.exec("ROLLBACK");
    }
  });

  it("rolls back an invalid batch and preserves typed errors across the worker boundary", async () => {
    const { client, db } = await database();
    const hub = new NotificationHub();
    const deps = { db, hub };
    const host = seedHost(deps);
    const { project } = seedProjectWithSource(deps, { hostId: host.id });
    const thread = seedThread(deps, { projectId: project.id });
    const started = {
      threadId: thread.id,
      environmentId: null,
      itemId: null,
      itemKind: null,
      parentToolCallId: null,
      providerThreadId: "provider-test",
      type: "turn/started" as const,
      scope: turnScope("turn-valid"),
      data: JSON.stringify({ providerThreadId: "provider-test" }),
    };
    await expect(
      client.run("append", [
        started,
        {
          ...started,
          type: "item/agentMessage/delta",
          scope: turnScope("turn-missing"),
          data: JSON.stringify({ itemId: "item-test", delta: "Example" }),
        },
      ]),
    ).rejects.toBeInstanceOf(MissingStoredTurnStartedError);
    expect(db.select().from(events).all()).toEqual([]);
    const result = await client.run("append", [started]);
    expect(result.acceptedEvents).toEqual([
      { threadId: thread.id, sequence: 1 },
    ]);
    const timeline = await client.run("timeline", {
      thread,
      generation: 0,
      options: {
        compactionOfferEnabled: false,
        completedTurnDisplay: "collapse",
        includeClearedContextHistory: false,
        includeDiagnosticOperations: false,
        maxInlineOutputChars: 1000,
        summarizeShellCommands: false,
        eventBudget: 100,
        maxSeq: 1,
        page: { kind: "latest", segmentLimit: 20 },
      },
    });
    expect(timeline.response.maxSeq).toBe(1);
    hub.stopClientChangeNotifications();
  });

  it("bounds queued work and rejects new requests instead of growing the queue", async () => {
    const { client, db } = await database();
    db.$client.exec("BEGIN IMMEDIATE");
    const pending = Array.from({ length: 64 }, () => client.run("append", []));
    const settled = Promise.allSettled(pending);
    await expect(client.run("append", [])).rejects.toThrow("queue is full");
    db.$client.exec("ROLLBACK");
    expect(
      (await settled).every((result) => result.status === "fulfilled"),
    ).toBe(true);
  });

  it("fails pending and future work on shutdown without replaying writes", async () => {
    const { client } = await database();
    const pending = client.run("append", []);
    const settled = Promise.allSettled([pending]);
    await client.close();
    expect((await settled)[0]?.status).toBe("rejected");
    await expect(client.run("append", [])).rejects.toThrow("not replayed");
  });
});
