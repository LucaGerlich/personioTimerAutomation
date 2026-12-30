# Personio Document Download — Design

Status: implemented, unit-tested, not yet run against a live Personio account
Date: 2026-12-16

## Intent

Back up all of my own Personio documents (contracts, payslips, certificates, ...) as files, sorted into one folder per Personio category.
Mostly run once, locally on the Mac. Later it should also run on a schedule on the VPS, so it is built to be re-run safely from the start.

## Goals

- One command downloads every document I can see under "My profile → Documents", payslips included.
- Files land in `<DOCUMENTS_PATH>/<Category>/<date>_<name>_<id>.<ext>`.
- Re-running only fetches documents that are not on disk yet.
- Works the same locally (`npm run download-documents`) and in the Docker container.

## Non-goals

- Other employees' documents, uploads, deleting or editing anything in Personio.
- Removing local files when a document disappears from Personio (a backup keeps them).
- Re-downloading a document whose content Personio changed under the same ID.
- An HTTP trigger endpoint or notifications (see "Later").

## Anti-goals (failure even if it "works")

- Silent gaps: an expired session returns Personio's HTML login page. Saving that as `.pdf` would mark the document as backed up forever.
- A half-written file that counts as done on the next run.
- Two documents overwriting each other because they share a name.
- Writing anywhere outside `DOCUMENTS_PATH` because of a name coming from Personio.

## How Personio lists documents (observed 2026-12)

The Personio web app lists documents through two internal JSON endpoints that work with the normal browser session:

- `GET {origin}/api/v2/document-management/bff/employee-documents/categories?employeeId={id}` returns `{ success, data: [{ id, name, ... }] }`.
- `GET {origin}/api/v2/document-management/documents?employeeId={id}` returns `{ success, data: [...] }` with all documents in one response, no pagination seen.
  Each document has `id` (null for payslips), `payslipId` (payslips only), `categoryId`, `name`, `fileType`, `size`, `date` (YYYY-MM-DD), an absolute `downloadLink`, `safe` (`"safe"` after the virus scan), `scanning` and `isPayroll`.
- Payslips are included (`isPayroll: true`, category "Lohnbuchhaltung") with their own `downloadLink` under `/api/v2/payroll/...`.
- `origin` is the app host Personio redirects to (`*.app.personio.com`), not necessarily `PERSONIO_URL`.
- Edge cases to handle: category names containing `/` ("Beurteilungen/Feedbacks"), documents sharing a name within one category, some names already ending in `.pdf` while payslip names have no extension, non-PDF files such as `.ics`.

## Approaches

| | Approach | Trade-off |
|---|---|---|
| **A (picked)** | Log in with the existing Playwright profile, read both JSON lists, download each `downloadLink` via `context.request` (shares the browser cookies) | Fast, clean metadata, little code, stable IDs for skip-if-exists. Relies on an undocumented internal API, so the response shape is validated and the run fails loudly if it changes. |
| B | Click "Download" on each table row and catch the Playwright download event | No internal API, but one click per document, slower, category and date scraped from table text, and the UI changes more often than the data endpoints. |
| Dropped | Personio's built-in "Export all documents" ZIP | The link arrives by email, so it cannot be automated, and DATEV/payroll documents may be missing. |
| Dropped | Official Personio API v2 | Needs admin-issued API credentials, and payroll documents are excluded there. |

Picked A in conversation: fastest, simplest, and the per-document ID makes scheduled re-runs trivial.

## Design

### Files

- `src/documents.ts`: the logic. Pure helpers (file naming, response validation) are exported so they can be tested without a browser.
- `src/download-documents.ts`: the CLI entry, same shape as `src/cli.ts` (load config, run, print summary, exit code).
- `src/documents.test.ts`: one small `node:test` file for the pure helpers.
- `package.json`: script `"download-documents": "node src/download-documents.ts"`. The `test` script runs all `src/*.test.ts`.
- `src/config.ts` + `src/types.ts`: new optional `DOCUMENTS_PATH`, default `${STORAGE_PATH}/documents`.
- `.env.example`, `README.md`: document `DOCUMENTS_PATH`, local `STORAGE_PATH`, the new command and the VPS cron line.

### Flow

1. `launchBrowser(config)` + `loginIfNeeded(page, config)`, both reused unchanged from `src/personio.ts`. MFA still fails with the existing message pointing to `npm run login`.
2. Find the employee ID from the sidebar link matching `/documents/employee-documents/{id}`. If it is missing, fail with a clear message.
3. `origin = new URL(page.url()).origin`. Fetch categories and documents with `context.request.get(...)`.
4. Validate both responses: HTTP 200, `success === true`, `data` is an array, and every entry has the fields used below with the right types. On mismatch, throw `Personio's document API changed: ...` and download nothing.
5. For each document:
   - `safe !== 'safe'` or `scanning === true`: skip and report it as pending. The next run picks it up.
   - Build the target path (see naming). If the file exists, skip it.
   - `context.request.get(downloadLink)`. Reject the response unless status is 200 and the body is a real file: PDFs must start with `%PDF`, any other type must not have a `text/html` content type.
   - Write to `<target>.part`, then `rename` to the target, so a crash never leaves a file that counts as done.
   - A failed document is recorded and the loop continues.
6. Print a summary (downloaded / already present / pending scan / failed, with names of failures). Exit code 1 if any document failed, else 0.
7. Close the browser context in `finally`.

### Naming

- Folder: category name, sanitized. Unknown `categoryId` goes to `Ohne Kategorie`.
- File: `{date}_{name}_{key}.{ext}`
  - `key` = `id` for normal documents, `p{payslipId}` for payslips. The two ID spaces are separate, so the prefix prevents collisions.
  - `name` has a trailing `.{fileType}` removed (case-insensitive) so it is not doubled.
  - `ext` = `fileType`, restricted to `[a-z0-9]`.
  - Example: `Lohnbuchhaltung/2026-01-31_Entgeltabrechnung_01-2026_p2002.pdf`
- Sanitizing (folder and name): replace `/ \ : * ? " < > |` and control characters with `-`, collapse whitespace, strip leading dots, trim, cap at 120 characters. An empty result becomes `unbenannt`.
- Containment check: the resolved target path must start with the resolved `DOCUMENTS_PATH` plus a path separator, otherwise the document fails.
- Date first, so files sort chronologically within a category.

### Running it

- Locally: `STORAGE_PATH=./storage/local` in the Mac's `.env` (profiles are not portable between macOS and the Linux container). Docker Compose overrides `STORAGE_PATH` in `environment:`, so this line does not affect the container. Then `npm run login` once and `npm run download-documents`. Files go to `storage/local/documents/` unless `DOCUMENTS_PATH` points elsewhere, for example `/Users/you/Documents/Personio-Backup` (absolute, `~` is not expanded).
- Docker / VPS: `docker compose exec -T personio-timer npm run download-documents`. Files land in `./storage/documents` on the host via the existing volume.

### Constraints

- TypeScript strict, Node type stripping (no build step), tabs, single quotes, named exports, functions only.
- No new dependencies: `node:fs`, `node:path`, `node:test` and Playwright cover everything.
- The persistent Chromium profile allows one process at a time. The timer and the download must not run at the same moment.

## Later (not built now)

- Scheduled VPS run: host crontab at night, e.g. `0 3 * * 0 cd /path/to/personioAutoTimer && docker compose exec -T personio-timer npm run download-documents`. Night avoids the profile lock with timer triggers. If that ever collides, add `POST /trigger/documents` behind the server's existing `automationRunning` mutex.

## Left to the builder

- Exact log wording, matching the existing `[personio]` / `[cli]` style.
- Whether downloads run sequentially (default, gentle on Personio) or with small concurrency.
