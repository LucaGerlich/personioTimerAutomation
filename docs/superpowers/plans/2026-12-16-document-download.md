# Personio Document Download Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A `npm run download-documents` command that backs up all of my own Personio documents into one folder per category and skips what is already on disk.

**Architecture:** Reuse the existing Playwright profile and `loginIfNeeded`. Read Personio's internal category and document JSON lists via `context.request` (shares the browser cookies), then download each `downloadLink`. Pure helpers (parsing, naming, file check) are separated from the browser flow so they can be unit-tested.

**Tech Stack:** Node >= 22.18 with type stripping (no build), TypeScript strict, Playwright 1.60.0, `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-16-document-download-design.md`

## Global Constraints

- TypeScript strict, no `any`, named exports, functions only, tabs, single quotes, English comments.
- No new dependencies.
- Imports use the `.ts` extension (`import { x } from './y.ts'`), like the existing sources.
- Folder for unknown categories: `Ohne Kategorie`. Fallback for empty names: `unbenannt`. Fallback extension: `bin`.
- Sanitizing: replace `/ \ : * ? " < > |` and control characters with `-`, collapse whitespace to one space, strip leading dots, trim, cap at 120 characters.
- File name: `{date}_{name}_{key}.{ext}`. `key` = `String(id)` for documents, `p{payslipId}` for payslips.
- API mismatch error message starts with `Personio's document API changed:`.
- Downloads are sequential.

## Review Focus

1. A name or category of `..`, `.` or `../x` must never resolve outside `DOCUMENTS_PATH`. Test: `buildDocumentPath stays inside root for dot names` (Task 1).
2. Session expires mid-run, so a download returns Personio's HTML login page with status 200. It must count as failed, never be saved. Test: `isRealFile rejects html served as pdf` (Task 1).
3. A document still in virus scanning (`scanning: true` or `safe !== 'safe'`) is reported as pending, not failed and not downloaded. Test: `parseDocuments marks unscanned documents as not ready` (Task 1).
4. A crash between write and rename leaves only a `.part` file, so the next run downloads that document again. Covered by the write-then-rename step in `saveDocument`.
5. A second run right after the first downloads nothing. Verified by the real run in Task 2, Step 7.

---

### Task 1: Parsing, naming and file check helpers

**Files:**
- Create: `src/documents.ts`
- Create: `src/documents.test.ts`
- Modify: `package.json` (`test` script)

**Interfaces:**
- Produces (all exported from `src/documents.ts`):
  - `interface PersonioDocument { key: string; categoryId: number | null; name: string; fileType: string; date: string; downloadLink: string; ready: boolean }`
  - `parseCategories(json: unknown): Map<number, string>`: throws `Personio's document API changed: ...` unless `success === true` and `data` is an array of `{ id: number, name: string }`.
  - `parseDocuments(json: unknown): PersonioDocument[]`: same check for `data` entries. Requires `name`, `fileType`, `date`, `downloadLink` as strings and `categoryId` as number or null. `key` comes from `payslipId` (`p` prefix) when it is a number, else from `id`; throws if neither is a number. `ready = safe === 'safe' && scanning !== true`.
  - `sanitizeSegment(raw: string): string`
  - `buildDocumentPath(root: string, categoryName: string | undefined, doc: PersonioDocument): string`: returns an absolute path under `resolve(root)`, throws if the result is not inside it.
  - `isRealFile(fileType: string, contentType: string, body: Buffer): boolean`: for `pdf`, the body must start with `%PDF`. For any other type, `contentType` must not include `text/html`.

- [ ] **Step 1: Write the failing tests in `src/documents.test.ts`**

```ts
const doc = (over: Partial<PersonioDocument> = {}): PersonioDocument => ({
	key: '1001', categoryId: 1, name: 'Arbeitsvertrag', fileType: 'pdf',
	date: '2026-01-31', downloadLink: 'https://x.app.personio.com/documents/download/1/a.pdf', ready: true, ...over,
})

test('buildDocumentPath uses date_name_key.ext under the category folder', () => {
	assert.equal(buildDocumentPath('/r', 'Arbeitsverträge', doc()), '/r/Arbeitsverträge/2026-01-31_Arbeitsvertrag_1001.pdf')
})
test('buildDocumentPath replaces slashes in category names', () => {
	assert.equal(buildDocumentPath('/r', 'Beurteilungen/Feedbacks', doc()), '/r/Beurteilungen-Feedbacks/2026-01-31_Arbeitsvertrag_1001.pdf')
})
test('buildDocumentPath does not double the extension', () => {
	assert.match(buildDocumentPath('/r', 'A', doc({ name: 'Datenschutz.PDF' })), /_Datenschutz_1001\.pdf$/)
})
test('buildDocumentPath puts unknown categories in Ohne Kategorie', () => {
	assert.match(buildDocumentPath('/r', undefined, doc()), /^\/r\/Ohne Kategorie\//)
})
test('buildDocumentPath falls back for empty name and odd file types', () => {
	assert.match(buildDocumentPath('/r', 'A', doc({ name: '  ', fileType: '' })), /_unbenannt_1001\.bin$/)
	assert.match(buildDocumentPath('/r', 'A', doc({ fileType: 'p/d f' })), /\.pdf$/)
})
test('buildDocumentPath stays inside root for dot names', () => {
	for (const evil of ['..', '.', '../x', '../../etc/passwd']) {
		assert.ok(buildDocumentPath('/r', evil, doc({ name: evil })).startsWith('/r/'))
	}
})
test('sanitizeSegment caps length at 120', () => {
	assert.equal(sanitizeSegment('a'.repeat(300)).length, 120)
})
test('parseDocuments maps payslips to a p-prefixed key', () => {
	const [d] = parseDocuments({ success: true, data: [{ id: null, payslipId: 2002, categoryId: 7, name: 'Lohnkonto', fileType: 'pdf', date: '2026-01-31', downloadLink: 'https://x/api/v2/payroll/1/payslips/2002', safe: 'safe', scanning: false }] })
	assert.equal(d.key, 'p2002')
	assert.equal(d.ready, true)
})
test('parseDocuments marks unscanned documents as not ready', () => {
	const base = { id: 1, payslipId: null, categoryId: 1, name: 'n', fileType: 'pdf', date: '2026-01-01', downloadLink: 'https://x' }
	assert.equal(parseDocuments({ success: true, data: [{ ...base, safe: 'safe', scanning: true }] })[0].ready, false)
	assert.equal(parseDocuments({ success: true, data: [{ ...base, safe: 'unsafe', scanning: false }] })[0].ready, false)
})
test('parseDocuments throws on an unexpected shape', () => {
	assert.throws(() => parseDocuments({ success: false, data: [] }), /Personio's document API changed/)
	assert.throws(() => parseDocuments({ success: true, data: [{ id: 1, name: 'n' }] }), /Personio's document API changed/)
	assert.throws(() => parseDocuments({ success: true, data: [{ id: null, payslipId: null, categoryId: 1, name: 'n', fileType: 'pdf', date: 'd', downloadLink: 'l' }] }), /Personio's document API changed/)
})
test('parseCategories maps id to name', () => {
	assert.equal(parseCategories({ success: true, data: [{ id: 7, name: 'Lohnbuchhaltung' }] }).get(7), 'Lohnbuchhaltung')
	assert.throws(() => parseCategories({ data: 'x' }), /Personio's document API changed/)
})
test('isRealFile rejects html served as pdf', () => {
	assert.equal(isRealFile('pdf', 'application/pdf', Buffer.from('%PDF-1.7 ...')), true)
	assert.equal(isRealFile('pdf', 'text/html', Buffer.from('<!DOCTYPE html>')), false)
	assert.equal(isRealFile('ics', 'text/calendar', Buffer.from('BEGIN:VCALENDAR')), true)
	assert.equal(isRealFile('ics', 'text/html; charset=utf-8', Buffer.from('<html>')), false)
})
```

- [ ] **Step 2: Set `"test": "node --test src/*.test.ts"` in `package.json`, run `npm test`**
Expected: the documents tests FAIL (module has no exports yet), the runner test still passes.

- [ ] **Step 3: Implement the helpers in `src/documents.ts`**
`buildDocumentPath` uses `node:path` `resolve`/`join` and `sep` for the containment check.

- [ ] **Step 4: Run `npm test`**
Expected: all tests PASS.

- [ ] **Step 5: Commit**
```bash
git add src/documents.ts src/documents.test.ts package.json
git commit -m "feat: add document list parsing and backup file naming"
```

---

### Task 2: Download flow, CLI, config and docs

**Files:**
- Modify: `src/types.ts` (`AppConfig.documentsPath: string`)
- Modify: `src/config.ts` (`documentsPath = optionalEnv('DOCUMENTS_PATH', \`${storagePath}/documents\`)`)
- Modify: `src/documents.ts` (add download flow)
- Create: `src/download-documents.ts`
- Modify: `package.json` (`"download-documents": "node src/download-documents.ts"`)
- Modify: `.env.example`, `README.md`

**Interfaces:**
- Consumes: Task 1 exports. From `src/personio.ts`: `launchBrowser(config)`, `loginIfNeeded(page, config)`, `captureScreenshot(page, config, name)`.
- Produces:
  - `interface DocumentOutcome { name: string; status: 'downloaded' | 'existing' | 'pending' | 'failed'; reason?: string }`
  - `saveDocument(root, categoryName, doc, download): Promise<DocumentOutcome>`: takes the download function as a parameter, so saving is tested without a browser.
  - `downloadDocuments(config: AppConfig): Promise<DocumentOutcome[]>` in `src/documents.ts`. Throws on login or API failure (error screenshot `documents-error` first). Never throws for a single document.

- [ ] **Step 1: Add `documentsPath` to `AppConfig` and `loadConfig`**

- [ ] **Step 2: Implement `downloadDocuments` in `src/documents.ts`**
Order follows the spec's Flow section:
- Find the employee ID: `a[href*="/documents/employee-documents/"]`, `waitFor({ state: 'attached', timeout: 15000 })`, regex `/employee-documents\/(\d+)/`.
- `origin = new URL(page.url()).origin`.
- `context.request.get(url, { failOnStatusCode: false })` for both lists, then `parseCategories` / `parseDocuments`.
- Per document: `!ready` goes to pending. `existsSync(target)` counts as existing. Otherwise download, check `status() === 200 && isRealFile(...)`, `mkdirSync(dirname, { recursive: true })`, `writeFileSync(target + '.part')`, `renameSync`. A per-document error goes to `failed` and the loop continues.
- Log one line per downloaded file with the `[documents]` prefix.
- `context.close()` in `finally`.

- [ ] **Step 3: Create `src/download-documents.ts`**
Same shape as `src/cli.ts`: `loadConfig()`, header with target folder, `await downloadDocuments(config)`, then the summary (counts plus each pending and failed name with its reason). Exit code 1 if any outcome is `failed`. Fatal errors print `[documents] Fatal error: ...` and exit 1. No IPC.

- [ ] **Step 4: Add the `download-documents` script, run `npm test` and `npx tsc --noEmit`**
Expected: tests pass, no type errors.

- [ ] **Step 5: Docs**
- `.env.example`: commented `STORAGE_PATH` (local: `./storage/local`) and `DOCUMENTS_PATH` (default `${STORAGE_PATH}/documents`).
- `README.md`: a `## Document Backup` section after `## CLI Commands` covering what is downloaded, the folder layout, local run, Docker run, the nightly cron line from the spec and the profile-lock note. Add the command to the CLI Commands list.

- [ ] **Step 6: Real run (only after the user says go)**
In the Mac `.env`, `STORAGE_PATH=./storage/local`. Then `npm run download-documents`.
Expected: every document from the Documents tab is listed, 0 failed, files sorted by category under `storage/local/documents/`.

- [ ] **Step 7: Run it again**
Expected: `downloaded: 0`, `existing` equal to the first run's downloaded count.

- [ ] **Step 8: Commit**
```bash
git add src/ package.json .env.example README.md
git commit -m "feat: add download-documents command for Personio document backup"
```
