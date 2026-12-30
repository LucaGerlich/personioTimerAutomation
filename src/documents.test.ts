import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
	buildDocumentPath,
	isPersonioUrl,
	isRealFile,
	parseCategories,
	parseDocuments,
	sanitizeSegment,
	saveDocument,
	type PersonioDocument,
} from './documents.ts'

const API_CHANGED = /Personio's document API changed/

const doc = (over: Partial<PersonioDocument> = {}): PersonioDocument => ({
	key: '1001',
	categoryId: 1,
	name: 'Arbeitsvertrag',
	fileType: 'pdf',
	date: '2026-01-31',
	downloadLink: 'https://example.app.personio.com/documents/download/1001/a.pdf',
	ready: true,
	...over,
})

const rawDoc = {
	id: 1001,
	payslipId: null,
	categoryId: 1,
	name: 'Arbeitsvertrag',
	fileType: 'pdf',
	date: '2026-01-31',
	downloadLink: 'https://example.app.personio.com/documents/download/1001/a.pdf',
	safe: 'safe',
	scanning: false,
}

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

test('buildDocumentPath falls back for empty names and odd file types', () => {
	assert.match(buildDocumentPath('/r', 'A', doc({ name: '  ', fileType: '' })), /_unbenannt_1001\.bin$/)
	assert.match(buildDocumentPath('/r', 'A', doc({ fileType: 'p/d f' })), /\.pdf$/)
})

test('buildDocumentPath stays inside root for dot names', () => {
	for (const evil of ['..', '.', ' ..', '../x', '../../etc/passwd', '..\\x']) {
		const target = buildDocumentPath('/r', evil, doc({ name: evil, date: evil }))
		// Exactly /r/<folder>/<file>: nothing escaped the root or added a level
		assert.equal(dirname(dirname(target)), '/r')
	}
})

test('sanitizeSegment caps length at 120', () => {
	assert.equal(sanitizeSegment('a'.repeat(300)).length, 120)
})

test('parseDocuments maps documents and gives payslips a p-prefixed key', () => {
	const parsed = parseDocuments({ success: true, data: [rawDoc, { ...rawDoc, id: null, payslipId: 2002 }] })
	assert.deepEqual(parsed, [doc(), doc({ key: 'p2002' })])
})

test('parseDocuments marks unscanned documents as not ready', () => {
	const parsed = parseDocuments({ success: true, data: [{ ...rawDoc, scanning: true }, { ...rawDoc, safe: 'unsafe' }] })
	assert.deepEqual(parsed.map((d) => d.ready), [false, false])
})

test('parseDocuments throws on an unexpected shape', () => {
	assert.throws(() => parseDocuments(null), API_CHANGED)
	assert.throws(() => parseDocuments({ success: false, data: [] }), API_CHANGED)
	assert.throws(() => parseDocuments({ success: true, data: [{ id: 1, name: 'n' }] }), API_CHANGED)
	assert.throws(() => parseDocuments({ success: true, data: [{ ...rawDoc, id: null }] }), API_CHANGED)
})

test('parseCategories maps id to name', () => {
	assert.equal(parseCategories({ success: true, data: [{ id: 7, name: 'Lohnbuchhaltung' }] }).get(7), 'Lohnbuchhaltung')
	assert.throws(() => parseCategories({ data: 'x' }), API_CHANGED)
})

test('isRealFile rejects html served as a document', () => {
	assert.equal(isRealFile('pdf', 'application/pdf', Buffer.from('%PDF-1.7 ...')), true)
	assert.equal(isRealFile('pdf', 'application/pdf', Buffer.from('<!DOCTYPE html>')), false)
	assert.equal(isRealFile('ics', 'text/calendar', Buffer.from('BEGIN:VCALENDAR')), true)
	assert.equal(isRealFile('ics', 'text/html; charset=utf-8', Buffer.from('<html>')), false)
	assert.equal(isRealFile('ics', 'text/calendar', Buffer.alloc(0)), false)
})

test('isPersonioUrl only accepts https links to Personio', () => {
	assert.equal(isPersonioUrl('https://example.app.personio.com/documents/download/1/a.pdf'), true)
	assert.equal(isPersonioUrl('https://example.personio.de/api/v2/payroll/1/payslips/2?title=x'), true)
	for (const url of ['http://example.personio.de/a', 'https://personio.de.evil.test/a', 'https://evilpersonio.com/a', 'https://a.personio.com@evil.test/a', 'http://169.254.169.254/', 'file:///etc/passwd', 'nope']) {
		assert.equal(isPersonioUrl(url), false, url)
	}
})

test('saveDocument saves once, skips existing files and never keeps a login page', async () => {
	const root = mkdtempSync(join(tmpdir(), 'personio-documents-'))
	try {
		const pdf = async () => ({ status: 200, contentType: 'application/pdf', body: Buffer.from('%PDF-1.7 ok') })
		const loginPage = async () => ({ status: 200, contentType: 'text/html', body: Buffer.from('<html>') })
		const unreachable = async () => { throw new Error('must not download') }

		assert.equal((await saveDocument(root, 'A', doc(), pdf)).status, 'downloaded')
		assert.equal(readFileSync(buildDocumentPath(root, 'A', doc()), 'utf8'), '%PDF-1.7 ok')
		assert.deepEqual(readdirSync(join(root, 'A')), ['2026-01-31_Arbeitsvertrag_1001.pdf'])
		assert.equal((await saveDocument(root, 'A', doc(), unreachable)).status, 'existing')

		assert.equal((await saveDocument(root, 'B', doc(), loginPage)).status, 'failed')
		assert.equal((await saveDocument(root, 'B', doc(), unreachable)).status, 'failed')
		assert.equal((await saveDocument(root, 'B', doc({ ready: false }), unreachable)).status, 'pending')
		const foreign = await saveDocument(root, 'B', doc({ downloadLink: 'https://evil.test/a.pdf' }), pdf)
		assert.equal(foreign.status, 'failed')
		assert.equal(existsSync(join(root, 'B')), false)
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})
