import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import type { BrowserContext, Page } from 'playwright'
import { captureScreenshot, launchBrowser, loginIfNeeded } from './personio.ts'
import type { AppConfig } from './types.ts'

const UNKNOWN_CATEGORY = 'Ohne Kategorie'
const EMPTY_NAME = 'unbenannt'
const FALLBACK_EXTENSION = 'bin'
const MAX_SEGMENT_LENGTH = 120
const PERSONIO_HOST = /\.personio\.(com|de)$/

/** One entry of Personio's document list, reduced to what the backup needs */
export interface PersonioDocument {
	/** Unique and stable: the document ID, or `p<payslipId>` for payslips (separate ID space) */
	key: string
	categoryId: number | null
	name: string
	fileType: string
	date: string
	downloadLink: string
	/** False while Personio's virus scan has not cleared the file */
	ready: boolean
}

/** What happened to one document in this run */
export interface DocumentOutcome {
	name: string
	status: 'downloaded' | 'existing' | 'pending' | 'failed'
	reason?: string
}

interface DownloadResponse {
	status: number
	contentType: string
	body: Buffer
}

type DownloadFile = (url: string) => Promise<DownloadResponse>

// ============================================================================
// PERSONIO'S INTERNAL API
//
// Undocumented endpoints used by the Personio web app. Everything is validated
// before the first download, so a change on their side fails loudly.
// ============================================================================

function apiChanged(detail: string): Error {
	return new Error(`Personio's document API changed: ${detail}`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null
}

/** Unwraps Personio's `{ success, data: [...] }` envelope. */
function parseEntries(json: unknown, label: string): Record<string, unknown>[] {
	if (!isRecord(json) || json.success !== true || !Array.isArray(json.data) || !json.data.every(isRecord)) {
		throw apiChanged(`unexpected ${label} response.`)
	}
	return json.data
}

export function parseCategories(json: unknown): Map<number, string> {
	return new Map(parseEntries(json, 'category').map(({ id, name }): [number, string] => {
		if (typeof id !== 'number' || typeof name !== 'string') throw apiChanged('unexpected category entry.')
		return [id, name]
	}))
}

export function parseDocuments(json: unknown): PersonioDocument[] {
	return parseEntries(json, 'document').map((entry) => {
		const { id, payslipId, categoryId, name, fileType, date, downloadLink, safe, scanning } = entry
		const key = typeof payslipId === 'number' ? `p${payslipId}` : typeof id === 'number' ? String(id) : null

		if (
			key === null
			|| (categoryId !== null && typeof categoryId !== 'number')
			|| typeof name !== 'string'
			|| typeof fileType !== 'string'
			|| typeof date !== 'string'
			|| typeof downloadLink !== 'string'
		) {
			throw apiChanged('unexpected document entry.')
		}

		return { key, categoryId, name, fileType, date, downloadLink, ready: safe === 'safe' && scanning !== true }
	})
}

// ============================================================================
// FILES
// ============================================================================

/** Turns a name from Personio into a single safe folder or file name part. */
export function sanitizeSegment(raw: string): string {
	return raw
		.replace(/[/\\:*?"<>|\u0000-\u001f\u007f]/g, '-')
		.replace(/\s+/g, ' ')
		.replace(/^[.\s]+/, '')
		.slice(0, MAX_SEGMENT_LENGTH)
		.trim() || EMPTY_NAME
}

/**
 * Builds `<root>/<category>/<date>_<name>_<key>.<ext>`.
 * The key keeps documents with the same name apart and makes re-runs recognise existing files.
 */
export function buildDocumentPath(root: string, categoryName: string | undefined, doc: PersonioDocument): string {
	const extension = `.${doc.fileType.toLowerCase().replace(/[^a-z0-9]/g, '') || FALLBACK_EXTENSION}`
	const name = doc.name.trim()
	const baseName = name.toLowerCase().endsWith(extension) ? name.slice(0, -extension.length) : name

	const folder = categoryName === undefined ? UNKNOWN_CATEGORY : sanitizeSegment(categoryName)
	const file = `${sanitizeSegment(doc.date)}_${sanitizeSegment(baseName)}_${doc.key}${extension}`

	const resolvedRoot = resolve(root)
	const target = join(resolvedRoot, folder, file)
	if (!target.startsWith(resolvedRoot + sep)) {
		throw new Error(`Refusing to write outside the documents folder: ${target}`)
	}
	return target
}

/** An expired session answers with an HTML login page and status 200. That must never count as a backup. */
export function isRealFile(fileType: string, contentType: string, body: Buffer): boolean {
	if (body.length === 0) return false
	if (fileType.toLowerCase() === 'pdf') return body.subarray(0, 4).toString('latin1') === '%PDF'
	return !contentType.includes('text/html')
}

/** Download links come from an API response, so only follow them to Personio itself. */
export function isPersonioUrl(url: string): boolean {
	if (!URL.canParse(url)) return false
	const { protocol, hostname } = new URL(url)
	return protocol === 'https:' && PERSONIO_HOST.test(hostname)
}

/**
 * Saves one document unless it is already on disk.
 * Never rejects: a single broken document must not stop the backup of the others.
 */
export async function saveDocument(
	root: string,
	categoryName: string | undefined,
	doc: PersonioDocument,
	download: DownloadFile
): Promise<DocumentOutcome> {
	const { name } = doc
	try {
		const target = buildDocumentPath(root, categoryName, doc)
		if (existsSync(target)) return { name, status: 'existing' }
		if (!doc.ready) return { name, status: 'pending', reason: 'Virus scan not finished or not passed.' }

		if (!isPersonioUrl(doc.downloadLink)) return { name, status: 'failed', reason: 'Download link does not point to Personio.' }

		const { status, contentType, body } = await download(doc.downloadLink)
		if (status !== 200) return { name, status: 'failed', reason: `HTTP ${status}` }
		if (!isRealFile(doc.fileType, contentType, body)) {
			return { name, status: 'failed', reason: `Not a valid ${doc.fileType} file (session expired?)` }
		}

		// Write, then rename: a crash in between leaves a .part file, never a broken file that counts as done
		mkdirSync(dirname(target), { recursive: true })
		writeFileSync(`${target}.part`, body)
		renameSync(`${target}.part`, target)
		return { name, status: 'downloaded' }
	} catch (error: unknown) {
		return { name, status: 'failed', reason: error instanceof Error ? error.message : 'Unknown error' }
	}
}

// ============================================================================
// BROWSER SESSION
// ============================================================================

/** Reads the employee ID from the "Dokumente" link in the sidebar. */
async function findEmployeeId(page: Page): Promise<string> {
	const link = page.locator('a[href*="/documents/employee-documents/"]').first()
	await link.waitFor({ state: 'attached', timeout: 15_000 }).catch(() => {
		throw new Error('No "Dokumente" link found in Personio. Log in again using: npm run login')
	})
	const employeeId = (await link.getAttribute('href'))?.match(/employee-documents\/(\d+)/)?.[1]
	if (!employeeId) throw new Error('Could not read the employee ID from the "Dokumente" link.')
	return employeeId
}

async function fetchJson(context: BrowserContext, url: string): Promise<unknown> {
	const response = await context.request.get(url)
	if (!response.ok()) throw new Error(`Personio answered HTTP ${response.status()} for ${new URL(url).pathname}`)
	return response.json().catch(() => {
		throw apiChanged(`${new URL(url).pathname} did not return JSON.`)
	})
}

/**
 * Backs up all documents of the logged-in employee to `config.documentsPath`.
 * Rejects if login or the document list fails; problems with single documents end up in the outcomes.
 */
export async function downloadDocuments(config: AppConfig): Promise<DocumentOutcome[]> {
	const context = await launchBrowser(config)

	try {
		const page = context.pages()[0] ?? await context.newPage()
		try {
			await loginIfNeeded(page, config)
			const employeeId = await findEmployeeId(page)

			// Personio redirects to its app host, which can differ from PERSONIO_URL
			const api = `${new URL(page.url()).origin}/api/v2/document-management`
			const categories = parseCategories(await fetchJson(context, `${api}/bff/employee-documents/categories?employeeId=${employeeId}`))
			const documents = parseDocuments(await fetchJson(context, `${api}/documents?employeeId=${employeeId}`))
			console.log(`[documents] Found ${documents.length} documents in ${categories.size} categories.`)

			// context.request shares the cookies of the logged-in browser profile
			const download: DownloadFile = async (url) => {
				const response = await context.request.get(url)
				return {
					status: response.status(),
					contentType: response.headers()['content-type'] ?? '',
					body: await response.body(),
				}
			}

			const outcomes: DocumentOutcome[] = []
			for (const doc of documents) {
				const categoryName = doc.categoryId === null ? undefined : categories.get(doc.categoryId)
				const outcome = await saveDocument(config.documentsPath, categoryName, doc, download)
				console.log(`[documents] ${outcome.status}: ${outcome.name}`)
				outcomes.push(outcome)
			}
			return outcomes
		} catch (error: unknown) {
			await captureScreenshot(page, config, 'documents-error').catch(() => {
				console.error('[documents] Failed to capture error screenshot.')
			})
			throw error
		}
	} finally {
		await context.close().catch(() => {})
	}
}
