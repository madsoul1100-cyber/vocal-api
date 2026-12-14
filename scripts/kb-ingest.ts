/**
 * Load the markdown files in knowledge/ into the AI knowledge base (kb_documents + kb_chunks).
 * Run: npm run kb:ingest [org-id]        (default: the only organisation)
 * Unchanged files are skipped. Needs OPENROUTER_API_KEY for embeddings; without it chunks are stored for keyword search only.
 * Local database only, unless KB_ALLOW_REMOTE=1 is set by a person who means it.
 */
import '../src/loadEnv.js'
import fs from 'node:fs'
import path from 'node:path'
import { dbQuery } from '../src/lib/db.js'
import { ingestDocument } from '../src/modules/bharosa/aiflow/kb.js'

const url = process.env.DATABASE_URL ?? ''
if (!/(localhost|127\.0\.0\.1|@postgres[:/]|@host\.docker\.internal)/.test(url) && process.env.KB_ALLOW_REMOTE !== '1') {
  console.error('DATABASE_URL is not a local database. Set KB_ALLOW_REMOTE=1 only if you really mean to ingest there.')
  process.exit(1)
}

function parse(file: string) {
  const raw = fs.readFileSync(file, 'utf8')
  const m = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/)
  const meta: Record<string, string> = {}
  for (const line of (m?.[1] ?? '').split('\n')) {
    const i = line.indexOf(':')
    if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim()
  }
  return { meta, body: (m?.[2] ?? raw).trim() }
}

const orgArg = process.argv[2]
const orgs = await dbQuery<{ id: string }>(
  orgArg ? `SELECT id FROM organizations WHERE id = $1` : `SELECT id FROM organizations ORDER BY created_at LIMIT 2`,
  orgArg ? [orgArg] : [],
)
if (orgs.rows.length !== 1) {
  console.error(orgArg ? 'Organisation not found' : 'Pass the organisation id (there is not exactly one)')
  process.exit(1)
}
const orgId = orgs.rows[0].id
const dir = path.resolve(import.meta.dirname, '../knowledge')
let embedded = 0
let total = 0
for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.md')).sort()) {
  const { meta, body } = parse(path.join(dir, f))
  const r = await ingestDocument(orgId, {
    slug: f.replace(/\.md$/, ''),
    title: meta.title ?? f,
    topic: meta.topic ?? 'general',
    language: meta.language === 'te' ? 'te' : 'en',
    status: meta.status === 'reviewed' ? 'reviewed' : 'draft',
    body,
  })
  total++
  if (r.embedded) embedded++
  console.log(`${r.skipped ? 'unchanged' : 'loaded   '} ${f} (${r.chunks} chunks${r.embedded ? '' : ', keywords only'})`)
}
console.log(`${total} documents, ${embedded} with embeddings`)
process.exit(0)
