# Golden Hour

Traces stolen money across the five banks of Byte City and freezes it before it is cashed out.
One Node process (events, worker, API) and one Postgres database.

How it works: [architecture](docs/architecture.md). How it decides, what we rejected, and its limits: [decisions](docs/decisions.md).

## Run it locally

Needs Node 24, `pdftotext` (Poppler) and Podman or Docker (use `docker` in place of `podman`).

1. Copy `.env.example` to `.env` and fill it in. Never commit `.env`.
2. Start the database:
   `podman run -d --name golden-hour-pg --env-file .env -e POSTGRES_USER=golden -e POSTGRES_DB=golden_hour -p 127.0.0.1:5433:5432 -v golden-hour-pgdata:/var/lib/postgresql/data docker.io/library/postgres:16-alpine`
3. `npm install`, `npm run build` (the web pages), then `npm start`. The database tables are created at startup.
   The portal is at http://localhost:9000.
4. Register `http://host.docker.internal:9000/events` in the Test Runner's dashboard.

| Variable | Meaning |
|---|---|
| `CITY_URL`, `CITY_KEY` | The Test Runner or the Evaluator. Only these change between them |
| `DATABASE_URL` | Postgres connection |
| `OPENAI_API_KEY` | Reads messages, files and rule changes. Without it, basic keyword rules are used |
| `LLM_TEXT_MODEL`, `LLM_VISION_MODEL`, `LLM_BACKUP_MODEL` | Optional model names |
| `ADMIN_PASSWORD`, `BCB_PASSWORD`, `NEON_PASSWORD` | Passwords of the first logins: `admin@goldenhour.test`, `officer@bcb.test`, `officer@neon.test` |
| `PORT` | Defaults to 9000 |
| `LOG_LEVEL` | Defaults to `info` |

## Stop and restart

Stop with Ctrl+C and start with `npm start`. A sudden kill is safe too: every event is saved before
it is acknowledged, unfinished work resumes, and missed events are read from the city's inbox.
Run only one copy at a time.

## Deploy

`render.yaml` describes the service and its database for Render (New, then Blueprint). The `Dockerfile` runs anywhere else.
To move from the Test Runner to the Evaluator, change `CITY_URL` and `CITY_KEY`. Nothing else differs.

On Render, restart with Manual Deploy, then "Restart service". Suspend and resume the service to stop and start it.

## Bank rules

`apps/server/library/rules.json` holds the freeze rules of the banks' documents, prepared once and checked against the
originals. `npm run check-rules -w apps/server` reads all documents again with the LLM and prints any difference.
Rule changes during a run are read live and count for that run only.

## Check it

`npm run typecheck` and `npm test` (needs the local database; it uses its own `golden_hour_test...` databases).
GitHub runs both, and the web build, on every push (`.github/workflows/check.yml`).

`npm run show-cases -w apps/server -- R-7` prints every case of a run: each step, the reasons, and what was unsure.
