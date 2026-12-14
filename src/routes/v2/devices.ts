import { Router } from 'express'
import { requireAuth } from '@/middleware/requireAuth.js'
import { rateLimit, route, staffUser } from '@/modules/bharosa/common.js'
import { parseRegisterBody, parseUnregisterBody, registerDevice, unregisterDevice } from '@/modules/bharosa/push/devices.js'

const router = Router()
router.use(requireAuth)

// Staff push tokens (sending to staff is not built yet; this only stores the device).
router.put('/', rateLimit({ windowMs: 60_000, max: 20, key: (r) => `device:${staffUser(r).id}` }), route(async (req, res) => {
  const u = staffUser(req)
  await registerDevice({ orgId: u.organization_id, ownerType: 'user', ownerId: u.id, ...parseRegisterBody(req.body ?? {}) })
  res.json({ ok: true })
}))

router.post('/unregister', rateLimit({ windowMs: 60_000, max: 20, key: (r) => `device:${staffUser(r).id}` }), route(async (req, res) => {
  await unregisterDevice({ ownerType: 'user', ownerId: staffUser(req).id, ...parseUnregisterBody(req.body ?? {}) })
  res.json({ ok: true })
}))

export default router
