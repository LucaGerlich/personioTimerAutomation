/**
 * Downloads all of your own Personio documents, sorted into one folder per category.
 * Documents that are already on disk are skipped, so it is safe to run repeatedly.
 *
 * Usage:
 *   npm run download-documents                                            (locally)
 *   docker compose exec -T personio-timer npm run download-documents      (Docker)
 */

import { resolve } from 'node:path'
import { loadConfig } from './config.ts'
import { downloadDocuments, type DocumentOutcome } from './documents.ts'

async function main(): Promise<void> {
	const config = loadConfig()
	const target = resolve(config.documentsPath)

	console.log('='.repeat(60))
	console.log('  PERSONIO DOCUMENT BACKUP')
	console.log('='.repeat(60))
	console.log(`Target folder: ${target}`)
	console.log()

	const outcomes = await downloadDocuments(config)
	const withStatus = (status: DocumentOutcome['status']): DocumentOutcome[] => outcomes.filter((o) => o.status === status)
	const failed = withStatus('failed')
	const pending = withStatus('pending')

	console.log()
	console.log('='.repeat(60))
	console.log(`  Downloaded:      ${withStatus('downloaded').length}`)
	console.log(`  Already present: ${withStatus('existing').length}`)
	console.log(`  Pending:         ${pending.length}`)
	console.log(`  Failed:          ${failed.length}`)
	for (const { name, status, reason } of [...pending, ...failed]) {
		console.log(`    ${status}: ${name} (${reason})`)
	}
	console.log(`  Folder: ${target}`)
	console.log('='.repeat(60))

	process.exit(failed.length > 0 ? 1 : 0)
}

main().catch((error: unknown) => {
	console.error('[documents] Fatal error:', error instanceof Error ? error.message : error)
	process.exit(1)
})
