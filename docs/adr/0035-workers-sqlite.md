# ADR 0035. A SQLite Durable Object per salon on Cloudflare Workers

Status is implemented as an optional deployment. Adoption is a separate decision for each salon.

## Context

Some operators need to run Nileo without a database server or a separate task process. Existing installations must keep their Docker services, PostgreSQL migration history, backups and client contracts. A salon needs one consistent view of availability, professional capacity, resources, payments, ids and offline receipts. A chain may have several independent salons.

## Decision

Keep the stack in [ADR 0001](0001-stack-and-monorepo.md) as the default. Add [apps/worker](../../apps/worker) as a separate build target. It serves the web and API on one origin. A validated list maps each origin to a stable salon ID and generation. Only the server selects the Durable Object. Multiple objects can share an administrator and a Worker deployment. Each has a separate SQLite database and secrets. Operators requiring independent access to deployment credentials must use separate Workers.

Keep all writes for one salon in the same object. The [adapter](../../apps/worker/src/database/README.md) implements the query patterns used by the shared API. It binds values separately and runs each business transaction inside a storage transaction. Generate and check the schema against a disposable migrated PostgreSQL database. Maintain explicit SQLite constraints, triggers and pre-commit checks for the invariants in [ADR 0002](0002-data-model-and-availability.md) and [ADR 0016](0016-professional-work-capacity.md). New statements and migrations require coverage on both engines.

Store short-lived state, queues and receipts in the same database. An alarm wakes the scheduler at the next deadline. Keep network calls outside write transactions, record dispatch before sending and reconcile uncertain outcomes before repeating them. An authenticated WebSocket can hibernate. Existing clients can use SSE. Clients recover missed updates by pulling the durable change log.

Transfer a salon offline with an authenticated, encrypted archive. Freeze ingress, drain senders and allow only one installation to accept writes or dispatch jobs. Verify the destination before releasing its internal lock. Changing the data history requires a fresh replica generation as in [ADR 0021](0021-desktop-replica-recovery.md). After activity on the destination, recovery requires reconciling external effects and exporting the current data back to a clean database.

## Alternatives considered

- Connecting Workers to the existing PostgreSQL server would retain the database service and its operational dependencies.
- Separating reservations, payments and sync receipts across objects would require a coordinated commit protocol for ordinary salon operations.
- Writing to both production targets during migration would complicate conflict resolution and could repeat external charges or notifications.

## Consequences

The size, CPU and throughput of one object constrain an individual salon. An import or schema upgrade needs room for staged data, indexes and atomic publication. The release checks include a rehearsal with representative data, verification of external providers and a tested way back. Keep the existing deployment for a salon that fails these checks.

The Cloudflare build uses an HTTPS mail provider, the Images binding for conversions, and separate credentials or mTLS bindings for fiscal integrations. The [operator guide](../cloudflare-workers.md), [rollout checklist](../plan-workers-sqlite.md) and [transfer procedure](../../apps/worker/src/transfer/README.md) describe their limitations and validation steps.
