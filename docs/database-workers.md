# Event database worker

For a file-backed database, daemon event-batch persistence, timeline window
selection/projection, and background pruning run through one database worker.
Each request awaits its result; HTTP and tunnel callbacks can keep processing
while that worker executes SQL or waits for SQLite. Transactions execute entirely
inside the worker, including sequence allocation, duplicate detection and rollback.
A response is acknowledged only after the operation returns from its transaction.

The queue admits at most 64 outstanding tasks and 32 MiB of serialized input;
a single task is limited to 16 MiB. Excess work fails before being sent. The
worker uses a 16 MiB SQLite page cache and a 64 MiB mapping limit. Slow query
logs return through the server logger with `execution: database-worker`, without
SQL bindings or event payloads. Worker failure rejects outstanding operations;
unconfirmed writes are never automatically replayed. Shutdown stops the worker
after closing request handling. An in-memory database stays on its owning thread
because it cannot be shared with a worker connection.

Timeline builds coalesce matching concurrent reads. Invalidating a window while
its build is pending prevents that result from repopulating the cache. Realtime
pushes serialize builds per thread and schedule another push when events arrive
during an outstanding build. Rewrite generations propagate from the server into
the worker's projection caches and from worker pruning back into server caches.

The built server includes `database-worker.js` alongside `start-server.js`.
Source execution uses the pinned TypeScript loader; packaged execution uses the
compiled worker without that loader.

This is an incremental database boundary. Metadata operations, live per-thread
pruning triggers, and other domain writes still use the main connection. They
can still encounter disk delays and write-lock contention. Moving a write into
a worker does not remove SQLite's single-writer constraint. Further migration
must move complete domain transactions and their callers to asynchronous tasks;
a synchronous proxy that waits for the worker would still block the event loop.

Tunnel heartbeat expiry also gives queued I/O one bounded second to deliver an
acknowledgment. Unanswered connections still expire. This grace period mitigates
unnecessary disconnects after a pause; it does not make blocked work responsive.
