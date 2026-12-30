# NFA-Time-Leverage-Go

Personal time-series research tooling in TypeScript (npm workspaces).

Nothing in this repository is financial advice.

## Layout

```
apps/       command-line tools and small services
packages/   shared code (database, statistics, types)
docs/       background notes
```

## Getting started

```bash
npm install
npm run lint
npm test
```

Each app has its own short README.

## License

Copyright © 2026 Timber. All rights reserved except as granted below.

BrokerForce is licensed under the **GNU Affero General Public License v3.0 or
later** (AGPL-3.0-or-later) — see [`LICENSE`](LICENSE) for the full text.

What this means in practice: you're free to use, study, and modify this code,
**but** the AGPL's network clause (§13) requires that anyone who runs a modified
version of BrokerForce as a hosted service — a website, an API, a SaaS — must
make their complete corresponding source code available to that service's users.
You cannot take this project, close it up, and run it as a competing product.
The obligation to share applies to network use, not just redistribution, which
ordinary permissive licenses don't cover.

The data BrokerForce collects and produces (pool snapshots, tier-gate history,
ORT scores) is a separate asset from the code and is **not** licensed for reuse
or redistribution by this grant. For any use beyond the AGPL's terms — including
a commercial license without the source-sharing requirement — contact the
copyright holder.
