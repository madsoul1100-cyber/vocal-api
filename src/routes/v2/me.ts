import { Router } from 'express'
import { requireAuth } from '@/middleware/requireAuth.js'
import { formatSelfUserResponse } from '@/services/selfProfileService.js'

const router = Router()

/** @deprecated Prefer GET /v2/auth/me — kept for compatibility */
router.get('/', requireAuth, async (req, res) => {
  const user = (req as typeof req & { vocalUser: Record<string, unknown> }).vocalUser
  res.json(await formatSelfUserResponse(user))
})

export default router
