# Worker database adapter

`createWorkerDb(storage, validateCommit, hooks)` exposes the Drizzle operations used by Nileo's shared API. It uses the PostgreSQL schema for query construction, column metadata and row decoding. The SQLite schema and invariant triggers must already be installed on the same Durable Object.

## Transactions

Each standalone write and each explicit transaction runs inside `storage.transaction`. All SQL runs against `storage.sql`. Nested callbacks have their own rollback boundary. The outer write transaction calls `validateCommit(storage.sql)` before commit. An error rolls back the rows, event records and allocated document numbers together.

The adapter uses the object's transaction serialization for row locks and transaction-scoped advisory locks. These locks require an explicit transaction. They coordinate operations within one object. They do not coordinate writes across objects. The optional `setTransactionSetting` and `flushConstraints` hooks handle the API's transaction-local settings and immediate constraint checks.

## SQL coverage

The adapter accepts Drizzle queries and trusted SQL templates from the shared services. It keeps values bound and reads result columns by position so that joined columns with identical names remain distinct.

- Inserts omit individual `DEFAULT` columns. Declared `now()` defaults share the transaction start time.
- The adapter stores arrays and JSON as text, booleans as integers, timestamps as UTC strings and binary values as `ArrayBuffer`.
- `reports.ts` translates the specific lateral joins and grouped reports in the API. `time.ts` uses Temporal for time zone transitions and preserves microseconds in export cursors.
- `sequences.ts` allocates inventory and fiscal document numbers. Invariant triggers allocate stock ledger positions.
- `stamps.ts` handles the ordered review digest and the stamp void and event batch.

## Limits

This adapter does not provide a PostgreSQL connection or a `$client` pool. There is no general PostgreSQL parser. New SQL expressions need a compatibility test before use.

The adapter rejects multiple statements, schema and role changes, explicit table locks, unsupported transaction settings, and writable CTEs outside the stamp batch. PostgreSQL catalog queries, maintenance scripts, migration backfills, and administrative import staging stay on PostgreSQL. Unrecognized functions and operators that reach SQLite fail there.

The supported PostgreSQL arrays have one dimension. Large lists with binary bindings cannot use JSON expansion. The API's escaped substring searches use `instr`. Complex wildcard patterns over 50 UTF-8 bytes are unsupported. Indexed case folding follows the Latin character set in `../schema/case-fold.ts`. JavaScript integer bindings must fit within its safe integer range.

## Tests

`bun test apps/worker/src/database` uses isolated in-memory SQLite databases. The tests cover the Drizzle boundary, transaction rollback, service SQL and data conversion. The Worker integration suite exercises the real Durable Object runtime.
