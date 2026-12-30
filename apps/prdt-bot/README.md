# prdt-bot

Command-line tools for analysing market time series, and a scheduled watcher
that runs on GitHub Actions.

Nothing here is financial advice, and nothing here places trades.

## Setup

```bash
npm install
npm run env:init --workspace=apps/prdt-bot   # creates apps/prdt-bot/.env from .env.example
```

Settings are read from environment variables; `.env.example` lists them.
Tokens and keys belong in GitHub secrets (or your local `.env`, which is not
committed), never in the code.

## Commands

```bash
npm run start --workspace=apps/prdt-bot -- --help
```

## Tests

```bash
npm test --workspace=apps/prdt-bot
```
