import { Router } from 'express'
import { requireAuth } from '@/middleware/requireAuth.js'
import {
  archiveDirectoryContact,
  canWriteDirectory,
  createDirectoryContact,
  listDirectoryContactsV2,
  parseDirectoryV2ListQuery,
  searchDirectoryAreas,
  updateDirectoryContact,
} from '@/services/directoryService.js'
import { listCatalogs, queryCatalog } from '@/modules/bharosa/directory/catalog.js'


const router = Router()

type VocalUser = {
  id: string
  organization_id: string
  roles?: { name: string } | null
}

/** Published board directories under data/directory (read-only). */
router.get('/catalogs', requireAuth, (_req, res) => {
  res.json({ catalogs: listCatalogs() })
})

router.get('/catalogs/:id', requireAuth, (req, res) => {
  const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit ?? '40'), 10) || 40))
  const offset = Math.max(0, parseInt(String(req.query.offset ?? '0'), 10) || 0)
  const result = queryCatalog(String(req.params.id), {
    department: typeof req.query.department === 'string' ? req.query.department : undefined,
    channel: typeof req.query.channel === 'string' ? req.query.channel : undefined,
    search: typeof req.query.search === 'string' ? req.query.search : undefined,
    limit,
    offset,
  })
  if (!result) {
    res.status(404).json({ error: 'Directory catalog not found' })
    return
  }
  res.json({
    catalog: result.summary,
    contacts: result.contacts,
    total: result.total,
    limit,
    offset,
  })
})

/** v2: paginated list with keyword, category, and status filters */

router.get('/', requireAuth, async (req, res) => {
  const user = (req as typeof req & { vocalUser: VocalUser }).vocalUser
  const listOpts = parseDirectoryV2ListQuery(req.query as Record<string, unknown>)

  try {
    const { contacts, pagination } = await listDirectoryContactsV2(
      user.organization_id,
      listOpts,
    )
    res.json({
      contacts,
      pagination,
      canWrite: canWriteDirectory(user.roles?.name),
      filters: {
        keyword: listOpts.keyword ?? null,
        category: listOpts.category ?? null,
        status: listOpts.status ?? null,
        limit: listOpts.limit,
        offset: listOpts.offset,
      },
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Directory list failed'
    res.status(500).json({ error: message })
  }
})

/** Areas for the contact form's coverage picker (staff who can edit the directory). */
router.get('/areas', requireAuth, async (req, res) => {
  const user = (req as typeof req & { vocalUser: VocalUser }).vocalUser
  if (!canWriteDirectory(user.roles?.name)) {
    res.status(403).json({ error: 'Insufficient role' })
    return
  }
  const search = typeof req.query.search === 'string' ? req.query.search : ''
  res.json({ areas: await searchDirectoryAreas(user.organization_id, search) })
})

router.post('/', requireAuth, async (req, res) => {
  const user = (req as typeof req & { vocalUser: VocalUser }).vocalUser
  const result = await createDirectoryContact(user, req.body ?? {})
  if (!result.ok) {
    res.status(result.status).json({ error: result.error })
    return
  }
  res.json({ ok: true, id: result.id })
})

router.patch('/:id', requireAuth, async (req, res) => {
  const user = (req as typeof req & { vocalUser: VocalUser }).vocalUser
  const id = String(req.params.id)
  const result = await updateDirectoryContact(user, id, req.body ?? {})
  if (!result.ok) {
    res.status(result.status).json({ error: result.error })
    return
  }
  res.json({ ok: true })
})

router.delete('/:id', requireAuth, async (req, res) => {
  const user = (req as typeof req & { vocalUser: VocalUser }).vocalUser
  const id = String(req.params.id)
  const result = await archiveDirectoryContact(user, id)
  if (!result.ok) {
    res.status(result.status).json({ error: result.error })
    return
  }
  res.json({ ok: true })
})

export default router
