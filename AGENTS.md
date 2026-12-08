# Checkfu harnesses

Set up with `bun install --frozen-lockfile && bun install --cwd container --frozen-lockfile`.
Before pushing, run `bun run typecheck` and the tests next to what you changed
(`bun x vitest run <file>`; `bun run test:container` after a change under `container/`). CI runs
`bun run verify` in full.

Every value this package stores needs an entry in `src/Host/StorageManifest.ts`. Checkfu reads that
manifest to detect storage changes.

Checkfu pins this package by npm version. A change reaches Checkfu only after a release tag here and
a pin bump there.
