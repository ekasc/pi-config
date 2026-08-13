# Architecture

`workflow` validates strict TypeBox plan data, exact current-message evidence, limits, graph, writable boundary, and tier routes before worker creation. The deterministic scheduler releases dependencies in declared task order, limits concurrency, serializes writes, records failures/blocks, and signals cancellation. Each worker is a new in-memory Pi session with only role context, declared dependency summaries, configured model, and allowlisted tools. JSON runs and journal records contain immutable route/limit snapshots.
