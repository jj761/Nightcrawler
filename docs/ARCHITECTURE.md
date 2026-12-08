# Architecture

The README has the system overview. This file grows into the full architecture write-up at M11.

## Package dependency direction (enforced by dependency-cruiser)

- `@ns/shared` ← every package.
- `@ns/db` → shared.
- `@ns/llm` → shared.
- `@ns/tools`, `@ns/prepass` → shared, llm.
- `@ns/memory`, `@ns/policy` → shared, llm, db.
- `@ns/lab` → shared.
- `@ns/agents` → anything except bench and lab.
- `@ns/bench` → anything except apps.
- Apps and services sit on top. No cycles.
