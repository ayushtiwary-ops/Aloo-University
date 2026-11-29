# AdmitGuard

[![ci](https://github.com/ayushtiwary-ops/Aloo-University/actions/workflows/ci.yml/badge.svg)](https://github.com/ayushtiwary-ops/Aloo-University/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-0F4C81.svg)](LICENSE)

Admission data validation for a fictional "ALOO University": a config-driven rule engine in the browser that blocks hard violations and flags soft ones for review, plus an Express and PostgreSQL API with JWT login, role checks, a login rate limiter and reversible migrations.

| evidence | check it |
|---|---|
| **324** client tests (Vitest), passing in CI | `npm test` |
| **12** API smoke tests on a real server and PostgreSQL 16, in CI | `npm run test:smoke` (in `backend/`) |
| **16** validation rules: 9 strict, 4 soft, 3 system | [`src/config/rules.json`](src/config/rules.json) |
| **8** HTTP routes, table generated from the code | `node scripts/gen-api-table.mjs --check` |
| **4** SQL migrations, rolled back and re-applied in CI | `npm run migrate:down -- 4` |

## Why it matters

Admission data has two kinds of rules. Some must never be broken: a phone number that cannot exist, a 12 digit ID with 8 digits, an offer letter for a rejected candidate. Others are policy thresholds that should not stop an application but should not pass silently either: an age outside the usual band, a graduation year before 2015, a screening score under 40. Treating both the same either blocks legitimate applicants or lets bad data through. AdmitGuard keeps the two apart, keeps every threshold in one reviewable file (`src/config/rules.json`), and records every exception with a risk level so staff can review it.

<p align="center">
  <img src="docs/screenshots/form-validation.png" width="440" alt="The admission form with synthetic data. Phone and ID number fields are outlined in red with strict-rule errors that block submission. The graduation year field is outlined in amber with a soft-rule warning. Valid fields are outlined in green.">
</p>

Strict rules (red) block submission. Soft rules (amber) let it through but flag the record, raise its risk level, and log each exception for staff review. System rules enforce dependencies between fields, such as no offer letter unless the interview was cleared.

## Architecture

```mermaid
flowchart TB
  subgraph browser["Browser: Vite app, vanilla JS"]
    form["Admission form"] --> engine["ValidationEngine<br/>16 rules from rules.json"]
    engine --> store[("localStorage")]
    dash["Staff dashboard"] --> store
  end
  browser -- "staff login,<br/>Sheets export" --> global
  subgraph api["Express API"]
    global["helmet > cors > logger<br/>> JSON limit 64 kb"] --> routers["routers"]
    routers -- "login" --> rl["rate limiter<br/>5 per 15 min"]
    routers -- "other /api routes" --> auth["JWT + role check"]
    rl --> ctrl["controllers > services"]
    auth --> ctrl
  end
  ctrl --> pg[("PostgreSQL<br/>users, audit_records")]
  ctrl --> gs["Google Sheets API"]
```

The request path, in registration order: `helmet`, then `cors` pinned to one origin, then a request logger that never logs bodies, then a 64 kb JSON parser, then the routers. Authentication and rate limiting are attached per route, not globally, so each route states exactly what protects it (table below). Inside each router the layers are `routes` to `controllers` to `services` to a single `pg` pool, with no ORM and every query parameterised.

What is wired today: the browser runs the validation engine and stores submissions in `localStorage`; it calls the API for staff login and for the Google Sheets export. The API's audit, analytics and export endpoints are implemented and exercised by the smoke tests, but the current UI does not read or write submissions through them yet (see [Limitations](#limitations)).

### API

<!-- begin:api -->
8 routes, generated from `backend/src/server.js` and `backend/src/routes/*.js` by `node scripts/gen-api-table.mjs`.

| method | path | auth | rate limited | what it does | middleware chain, in order |
|---|---|---|---|---|---|
| GET | `/health` | none | no | Liveness probe, returns `{"status":"ok"}` (does not touch the database) | `inline` |
| GET | `/api/analytics` | JWT, role admin or user | no | Governance metrics in one SQL query: totals, rates, 7 day trend, tier distribution | `authenticateToken > authorizeRole(admin, user) > AnalyticsController.dashboard` |
| POST | `/api/audit` | none (optional JWT is recorded) | no | Stores one audit record; rejects a body with missing fields or `strictValid: false` | `optionalAuth > validateAuditBody > AuditController.create` |
| GET | `/api/audit/export` | JWT, role admin | no | Downloads every audit record as JSON or CSV (`?format=json` or `csv`) | `authenticateToken > authorizeRole(admin) > AuditController.export` |
| GET | `/api/audit` | JWT, role admin or user | no | Lists audit records newest first, paginated (`?page`, `?limit` from 1 to 100, default 20) | `authenticateToken > authorizeRole(admin, user) > parsePagination > AuditController.list` |
| POST | `/api/auth/login` | none | yes | Checks email and password with bcrypt and returns a signed JWT plus `{id, email, role}` | `loginRateLimiter > AuthController.login` |
| GET | `/api/auth/me` | JWT, any role | no | Returns the decoded token payload, so the client can confirm a session | `authenticateToken > inline` |
| POST | `/api/export/google-sheets` | JWT, role admin | no | Appends the posted records to a Google Sheet; 503 when the Sheets env vars are unset | `authenticateToken > authorizeRole(admin) > jsonBody1mb > inline` |
<!-- end:api -->

### Security model

| control | as implemented | proven by |
|---|---|---|
| Password storage | bcrypt, cost 12 (`backend/src/services/AuthService.js`) | smoke test: real login against a cost 12 hash |
| No account enumeration | unknown user and wrong password return the same 401; a dummy hash is compared when the user does not exist | smoke test: identical responses |
| Tokens | HS256 JWT carrying only `id` and `role`, 8 hour lifetime, Bearer header only | smoke test: header, claims and lifetime decoded; query-string token rejected |
| Authorisation | `authorizeRole(...)` per route; roles `admin` and `user` | smoke test: `user` gets 403 on admin-only routes |
| Brute force | `express-rate-limit` on login: 5 attempts per IP per 15 minutes, standard `RateLimit-*` headers | smoke test: 6th attempt returns 429 |
| SQL injection | `pg` placeholders on every query, no string-built SQL | smoke test: an injection string in the login form is rejected with 401 (one probe, not a fuzzing campaign) |
| HTTP headers | `helmet()` defaults: CSP, HSTS, nosniff, frame and referrer policies; `X-Powered-By` removed | smoke test: headers present |
| Logging | Pino with redaction of passwords and the `Authorization` header; bodies never logged | `backend/src/utils/logger.js` |

## Quick start

Requires Node 20 or newer and PostgreSQL.

```bash
# API
cd backend
npm ci
cp .env.example .env        # set DATABASE_URL and a long random JWT_SECRET
npm run migrate:up          # use the migrations, not db:init (see Limitations)
node src/db/seedDemo.js     # optional: 2 demo staff users and 40 synthetic records
npm run dev                 # http://localhost:3001

# client, in a second terminal at the repo root
npm ci
npm run dev                 # http://localhost:5173
```

Demo staff credentials are in `backend/src/db/seedDemo.js`. The Google Sheets export needs `GOOGLE_SERVICE_ACCOUNT_KEY_PATH` and `GOOGLE_SHEET_ID`; without them it answers 503.

## How it's verified

| layer | what runs | where |
|---|---|---|
| Rule engine and form state | 324 Vitest tests over the strict, soft and system rules, the config loader, form state, the submission controller and local audit storage | `src/tests/`, `npm test` |
| API and security model | 12 black-box tests that boot the real server against PostgreSQL 16, create throwaway users and assert every row of the security table above | `backend/test/api.smoke.test.mjs`, `npm run test:smoke` |
| Schema | all 4 migrations applied, rolled back to empty and applied again | CI job `backend` |
| Documentation | the API table above is regenerated from the route code and CI fails if it differs | `scripts/gen-api-table.mjs --check` |

The smoke tests were checked against planted bugs before they were trusted. Each of these one-line edits makes exactly one test fail: delete `loginRateLimiter, ` from `backend/src/routes/auth.js`; change `authorizeRole('admin')` to `authorizeRole('admin', 'user')` on the export route in `backend/src/routes/audit.js`; delete `app.use(helmet());` from `backend/src/server.js`. Then run `npm run test:smoke`.

## How this was built

I set the requirements and the rule model, worked through the design and implementation plans in [`docs/plans/`](docs/plans) with the agent, then had Claude Code implement them task by task over three days (55 of 59 commits in the original build carry a Claude co-author line). My part was the rule model, approving each plan, reviewing the output, and deciding what was done. The API smoke tests, CI and the generated API table were added later, also with a coding agent, to make the claims in this README checkable.

## Limitations

Stated plainly, so nobody has to find them by reading the code:

- **The UI does not use the API for submissions yet.** Submissions and dashboard metrics live in browser `localStorage`. Views that read the API exist in `src/ui/components/` but are not mounted, and one of them calls a route that was later removed.
- **The server trusts the client's validity flags.** `POST /api/audit` is public, is not rate limited, and accepts the `strictValid` and `flagged` values the browser sends. The rules are evaluated only in the browser.
- **Client errors return 500.** Malformed JSON, an oversized body or a wrong field type is reported as a server error instead of 400. The 1 MB limit declared on the Sheets route never applies, because the global 64 kb parser runs first.
- **Personal data handling is not production grade.** ID numbers are stored as plain JSON and are readable by the `user` role; CSV export does not neutralise spreadsheet formulas; the JWT sits in `localStorage` and there is no server-side logout.
- **Soft-rule messages are out of date.** The form used to ask for a written rationale before a soft exception went through; that input was removed, and each exception is now recorded with a fixed note (`AUTO_RATIONALE` in `src/core/SubmissionController.js`). The messages in `rules.json` still say a rationale is required, as the screenshot above shows.
- **Setup rough edges.** `npm run db:init` builds an outdated schema (use the migrations); the demo seed adds another 40 records each time it runs; a production `vite build` does not copy `rules.json`, so the app currently runs only under the Vite dev server; the Sheets export appends every record again on each run.

What I would fix first, in order: evaluate the rules on the server and protect `POST /api/audit`, wire the UI to the API, return 400 for client errors, then encrypt or mask ID numbers.

## License

[MIT](LICENSE). Built by [Ayush Tiwary](https://github.com/aloo7) ([LinkedIn](https://www.linkedin.com/in/ayushtiwary7/), [kriseva.in](https://kriseva.in)).
