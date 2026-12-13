import { Router, type Request } from 'express'
import multer from 'multer'
import { dbQuery } from '@/lib/db.js'
import { tenantApp } from '@/config/tenant.config.js'
import { resolveOtpDeliveryMode } from '@/lib/otp/config.js'
import {
  clientIp,
  HttpError,
  pageParams,
  parseLanguage,
  rateLimit,
  requirePostgres,
  resolvePublicOrgId,
  route,
  str,
  uuid,
  uuidParam,
  type Language,
} from '@/modules/bharosa/common.js'
import { getBharosaSettings } from '@/modules/bharosa/settings.js'
import {
  citizenFromReq,
  optionalCitizen,
  requestCitizenOtp,
  requireCitizen,
  tryCitizenFromReq,
  updateCitizenProfile,
  verifyCitizenOtp,
} from '@/modules/bharosa/citizen/auth.js'
import {
  claimEmailSubmission,
  completeEvidenceUpload,
  confirmSubmission,
  createSubmission,
  deleteEvidence,
  getSubmissionForCitizen,
  issueEvidenceUploadUrl,
  structureSubmission,
  updateSubmission,
} from '@/modules/bharosa/citizen/submissions.js'
import {
  authoritySuggestionsForCitizen,
  getMyCase,
  getMyCommunication,
  listMyCases,
  publicStats,
  publicStatusByNumber,
  reopenCase,
  requestAuthorityEmail,
  requestSocialPost,
  respondToCase,
  submitFeedback,
  trackByToken,
  updateCaseConsents,
} from '@/modules/bharosa/citizen/cases.js'
import {
  approveCommunication,
  citizenView,
  editCommunication,
  markSelfSent,
  rejectCommunication,
} from '@/modules/bharosa/comms/communications.js'
import { listPublicFeed } from '@/modules/bharosa/feed/feed.js'
import { parseRegisterBody, parseUnregisterBody, registerDevice, unregisterDevice } from '@/modules/bharosa/push/devices.js'
import { answerResolution, completeThreadEvidence, getThread, issueThreadEvidenceUploadUrl, postMessage } from '@/modules/bharosa/aiflow/thread.js'
import { translateTexts } from '@/modules/bharosa/ai/translation.js'
import { isInsideTelangana } from '@/lib/serviceArea.js'
import { reverseGeocode } from '@/lib/reverseGeocode.js'
import { handleGuideTurn } from '@/modules/bharosa/guide/agent.js'
import { sarvamConfigured, synthesizeSpeech, transcribeSpeech } from '@/modules/bharosa/guide/sarvam.js'
import { listGuideMessages, loadGuideSession } from '@/modules/bharosa/guide/store.js'
import type { GuideLang } from '@/modules/bharosa/guide/playbooks.js'

/**
 * Bharosa citizen + public API (`/v2/public`).
 * Tenant: `X-Org-Slug` header (or `?org=`), falling back to ORG_ID.
 * Citizen routes: `Authorization: Bearer <citizen token>` from /auth/otp/verify.
 */
const router = Router()
router.use(requirePostgres)

function lang(req: Request, fallback: Language = 'te'): Language {
  const header = req.headers['accept-language']
  const h = typeof header === 'string' ? header.split(',')[0]?.slice(0, 2) : undefined
  return parseLanguage(req.query.lang ?? h, fallback)
}

function citizenLang(req: Request): Language {
  const c = citizenFromReq(req)
  return lang(req, c.preferred_language === 'en' ? 'en' : 'te')
}

const CONSENT_TEXT_VERSION = 'v1'
// Telugu wording needs a native-speaker review before launch (checklist C36).
const AI_DISCLOSURE = {
  version: 'ai-v1',
  text: {
    en: 'Your complaint will be handled by Bharosa AI, an automated assistant. It may ask you questions and, with your approval, draft messages to authorities for you. Customer support (people) steps in for emergencies. Please do not share Aadhaar or bank details in messages.',
    te: 'మీ ఫిర్యాదును భరోసా AI, ఒక ఆటోమేటెడ్ సహాయకుడు, నిర్వహిస్తుంది. ఇది మిమ్మల్ని ప్రశ్నలు అడగవచ్చు, మీ అనుమతితో మీ తరఫున అధికారులకు సందేశాలను సిద్ధం చేయవచ్చు. అత్యవసర పరిస్థితులలో కస్టమర్ సపోర్ట్ (మనుషులు) జోక్యం చేసుకుంటారు. దయచేసి సందేశాలలో ఆధార్ లేదా బ్యాంక్ వివరాలను పంచుకోకండి.',
  },
}

// ---------------------------------------------------------------------------
// Public (no login)
// ---------------------------------------------------------------------------

router.get(
  '/config',
  route(async (req, res) => {
    const orgId = await resolvePublicOrgId(req)
    const settings = await getBharosaSettings(orgId)
    const cats = await dbQuery<{ id: string; name: string; parent_id: string | null }>(
      `SELECT id, name, parent_id FROM issue_categories
       WHERE active = true AND (organization_id = $1 OR organization_id IS NULL) ORDER BY sort_order, name`,
      [orgId],
    )
    res.json({
      app_name: tenantApp.name,
      languages: settings.languages,
      default_language: settings.defaultLanguage,
      otp: {
        length: 6,
        resend_after_seconds: settings.otp.resendCooldownSeconds,
        ttl_minutes: settings.otp.ttlMinutes,
        mode: resolveOtpDeliveryMode(),
      },
      consents: {
        text_version: CONSENT_TEXT_VERSION,
        required: ['terms', 'privacy'],
        optional: ['share_with_authority', 'whatsapp_updates', 'contact_by_phone', 'public_status', 'location_exact', 'media_use'],
        // Shown only when the AI flow is on; granting `ai_assistant` is what puts a complaint on the AI flow.
        ai_assistant: settings.flow.aiOnly ? { type: 'ai_assistant', text_version: AI_DISCLOSURE.version, text: AI_DISCLOSURE.text } : null,
      },
      evidence: { max_files: 10 },
      categories: cats.rows,
      features: {
        whatsapp_updates: settings.notifications.whatsappEnabled,
        verification_call: settings.verification.callAfterCreate,
        public_dashboard: true,
        feed: true,
        ai_only_flow: settings.flow.aiOnly,
      },
    })
  }),
)

router.post(
  '/auth/otp/request',
  rateLimit({ windowMs: 60_000, max: 10 }),
  route(async (req, res) => {
    const orgId = await resolvePublicOrgId(req)
    const phone = str(req.body?.phone, 20)
    const email = str(req.body?.email, 200)
    if (!phone && !email) throw new HttpError(400, 'Enter a mobile number or email', 'DESTINATION_REQUIRED')
    res.json(await requestCitizenOtp({ orgId, phoneRaw: phone, emailRaw: email, ip: clientIp(req) }))
  }),
)

router.post(
  '/auth/otp/verify',
  rateLimit({ windowMs: 60_000, max: 20 }),
  route(async (req, res) => {
    const orgId = await resolvePublicOrgId(req)
    const phone = str(req.body?.phone, 20)
    const email = str(req.body?.email, 200)
    const code = str(req.body?.code, 10)
    if ((!phone && !email) || !code) throw new HttpError(400, 'A mobile number or email, and the code, are required')
    const out = await verifyCitizenOtp({
      orgId, phoneRaw: phone, emailRaw: email, code, displayName: str(req.body?.display_name, 120), language: str(req.body?.language, 5),
    })
    res.json({ token: out.token, is_new: out.is_new, citizen: publicCitizen(out.citizen) })
  }),
)

router.get(
  '/track/:token',
  rateLimit({ windowMs: 60_000, max: 60 }),
  route(async (req, res) => {
    const orgId = await resolvePublicOrgId(req)
    res.json(await trackByToken(orgId, String(req.params.token), lang(req)))
  }),
)

router.get(
  '/status/:ticketNumber',
  rateLimit({ windowMs: 60_000, max: 30 }),
  route(async (req, res) => {
    const orgId = await resolvePublicOrgId(req)
    res.json(await publicStatusByNumber(orgId, String(req.params.ticketNumber), lang(req)))
  }),
)

const statsCache = new Map<string, { at: number; data: unknown }>()
router.get(
  '/stats',
  route(async (req, res) => {
    const orgId = await resolvePublicOrgId(req)
    const l = lang(req)
    const key = `${orgId}:${l}`
    const hit = statsCache.get(key)
    if (hit && Date.now() - hit.at < 5 * 60_000) {
      res.json(hit.data)
      return
    }
    const data = await publicStats(orgId, l)
    statsCache.set(key, { at: Date.now(), data })
    res.json(data)
  }),
)

router.get(
  '/feed',
  route(async (req, res) => {
    const orgId = await resolvePublicOrgId(req)
    const { limit, offset, page } = pageParams(req.query as Record<string, unknown>)
    const language = req.query.lang === 'te' || req.query.lang === 'en' ? (req.query.lang as string) : null
    res.json({ items: await listPublicFeed(orgId, { limit, offset, language }), page, limit })
  }),
)

// ---------------------------------------------------------------------------
// Citizen (OTP login)
// ---------------------------------------------------------------------------

function publicCitizen(c: ReturnType<typeof citizenFromReq>) {
  return {
    id: c.id,
    display_name: c.display_name,
    phone: c.phone_e164,
    email: c.email,
    preferred_language: c.preferred_language,
    whatsapp_opt_in: c.whatsapp_opt_in,
    phone_verified_at: c.phone_verified_at,
    email_verified_at: c.email_verified_at,
  }
}

const citizen = Router()
citizen.use(requireCitizen)

citizen.get('/geocode/reverse', rateLimit({ windowMs: 60_000, max: 10, key: (r) => `geo:${citizenFromReq(r).id}` }), route(async (req, res) => {
  const lat = Number(req.query.lat)
  const lng = Number(req.query.lng)
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw new HttpError(400, 'lat and lng are required', 'LOCATION_INVALID')
  }
  const inside = isInsideTelangana(lat, lng)
  res.json({ in_service_area: inside, address: inside ? await reverseGeocode(lat, lng, req.query.lang === 'te' ? 'te' : 'en') : null })
}))
citizen.get('/me', route(async (req, res) => {
  res.json({ citizen: publicCitizen(citizenFromReq(req)) })
}))

citizen.patch('/me', route(async (req, res) => {
  const c = citizenFromReq(req)
  const b = req.body ?? {}
  const email = str(b.email, 200)
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'Invalid email')
  const updated = await updateCitizenProfile(c.id, {
    display_name: str(b.display_name, 120),
    preferred_language: b.preferred_language === 'en' || b.preferred_language === 'te' ? b.preferred_language : null,
    whatsapp_opt_in: typeof b.whatsapp_opt_in === 'boolean' ? b.whatsapp_opt_in : null,
    email,
  })
  res.json({ citizen: updated ? publicCitizen(updated) : null })
}))

// Push notification devices (Firebase token of this phone)
citizen.put('/devices', rateLimit({ windowMs: 60_000, max: 20, key: (r) => `device:${citizenFromReq(r).id}` }), route(async (req, res) => {
  const c = citizenFromReq(req)
  await registerDevice({ orgId: c.organization_id, ownerType: 'citizen', ownerId: c.id, ...parseRegisterBody(req.body ?? {}) })
  res.json({ ok: true })
}))
citizen.post('/devices/unregister', rateLimit({ windowMs: 60_000, max: 20, key: (r) => `device:${citizenFromReq(r).id}` }), route(async (req, res) => {
  await unregisterDevice({ ownerType: 'citizen', ownerId: citizenFromReq(req).id, ...parseUnregisterBody(req.body ?? {}) })
  res.json({ ok: true })
}))

// Submissions (intake wizard)
citizen.post('/submissions', route(async (req, res) => {
  res.status(201).json(await createSubmission(citizenFromReq(req), req.body ?? {}))
}))
// Emailed complaint: the link in the acknowledgement email carries a one-time token.
citizen.post('/submissions/claim', rateLimit({ windowMs: 60_000, max: 10, key: (r) => `claim:${citizenFromReq(r).id}` }), route(async (req, res) => {
  res.json(await claimEmailSubmission(citizenFromReq(req), str(req.body?.token, 200) ?? ''))
}))
citizen.get('/submissions/:id', route(async (req, res) => {
  res.json(await getSubmissionForCitizen(citizenFromReq(req), uuidParam(req, 'id')))
}))
citizen.patch('/submissions/:id', route(async (req, res) => {
  res.json(await updateSubmission(citizenFromReq(req), uuidParam(req, 'id'), req.body ?? {}))
}))
citizen.post('/submissions/:id/evidence/upload-url', route(async (req, res) => {
  res.json(await issueEvidenceUploadUrl(citizenFromReq(req), uuidParam(req, 'id'), req.body ?? {}))
}))
citizen.post('/submissions/:id/evidence', route(async (req, res) => {
  res.status(201).json(await completeEvidenceUpload(citizenFromReq(req), uuidParam(req, 'id'), req.body ?? {}))
}))
citizen.delete('/submissions/:id/evidence/:evidenceId', route(async (req, res) => {
  await deleteEvidence(citizenFromReq(req), uuidParam(req, 'id'), uuidParam(req, 'evidenceId'))
  res.status(204).end()
}))
citizen.post('/submissions/:id/structure', rateLimit({ windowMs: 60_000, max: 10, key: (r) => `structure:${citizenFromReq(r).id}` }), route(async (req, res) => {
  res.json(await structureSubmission(citizenFromReq(req), uuidParam(req, 'id')))
}))
citizen.post('/submissions/:id/confirm', route(async (req, res) => {
  res.status(201).json(await confirmSubmission(citizenFromReq(req), uuidParam(req, 'id'), req.body ?? {}, clientIp(req)))
}))

// Cases
citizen.get('/cases', route(async (req, res) => {
  const { limit, offset, page } = pageParams(req.query as Record<string, unknown>)
  res.json({ ...(await listMyCases(citizenFromReq(req), citizenLang(req), limit, offset)), page, limit })
}))
citizen.get('/cases/:id', route(async (req, res) => {
  res.json(await getMyCase(citizenFromReq(req), uuidParam(req, 'id'), citizenLang(req)))
}))
citizen.get('/cases/:id/authority-suggestions', route(async (req, res) => {
  res.json(await authoritySuggestionsForCitizen(citizenFromReq(req), uuidParam(req, 'id'), citizenLang(req)))
}))
citizen.post('/cases/:id/authority-email', rateLimit({ windowMs: 60_000, max: 5, key: (r) => `draft:${citizenFromReq(r).id}` }), route(async (req, res) => {
  res.status(201).json(await requestAuthorityEmail(citizenFromReq(req), uuidParam(req, 'id'), req.body ?? {}, clientIp(req)))
}))
citizen.post('/cases/:id/respond', route(async (req, res) => {
  res.json(await respondToCase(citizenFromReq(req), uuidParam(req, 'id'), req.body ?? {}))
}))
citizen.post('/cases/:id/feedback', route(async (req, res) => {
  res.json(await submitFeedback(citizenFromReq(req), uuidParam(req, 'id'), req.body ?? {}))
}))
citizen.post('/cases/:id/reopen', route(async (req, res) => {
  await reopenCase(citizenFromReq(req), uuidParam(req, 'id'), req.body ?? {})
  res.json({ ok: true })
}))
// AI-only flow: bot <-> citizen thread (only for cases with flow = 'ai')
citizen.get('/cases/:id/thread', route(async (req, res) => {
  res.json(await getThread(citizenFromReq(req), uuidParam(req, 'id'), citizenLang(req)))
}))
citizen.post('/cases/:id/messages', rateLimit({ windowMs: 60_000, max: 12, key: (r) => `aimsg:${citizenFromReq(r).id}` }), route(async (req, res) => {
  res.status(201).json(await postMessage(citizenFromReq(req), uuidParam(req, 'id'), req.body ?? {}))
}))
citizen.post('/cases/:id/resolution', rateLimit({ windowMs: 60_000, max: 10, key: (r) => `resolution:${citizenFromReq(r).id}` }), route(async (req, res) => {
  res.json(await answerResolution(citizenFromReq(req), uuidParam(req, 'id'), req.body ?? {}))
}))
citizen.post('/cases/:id/evidence/upload-url', rateLimit({ windowMs: 60_000, max: 20, key: (r) => `aiev:${citizenFromReq(r).id}` }), route(async (req, res) => {
  res.json(await issueThreadEvidenceUploadUrl(citizenFromReq(req), uuidParam(req, 'id'), req.body ?? {}))
}))
citizen.post('/cases/:id/evidence', rateLimit({ windowMs: 60_000, max: 20, key: (r) => `aiev2:${citizenFromReq(r).id}` }), route(async (req, res) => {
  res.status(201).json(await completeThreadEvidence(citizenFromReq(req), uuidParam(req, 'id'), req.body ?? {}))
}))
citizen.put('/cases/:id/consents', route(async (req, res) => {
  res.json(await updateCaseConsents(citizenFromReq(req), uuidParam(req, 'id'), req.body ?? {}, clientIp(req)))
}))

citizen.post('/cases/:id/social-post', rateLimit({ windowMs: 60_000, max: 5, key: (r) => `post:${citizenFromReq(r).id}` }), route(async (req, res) => {
  res.status(201).json(await requestSocialPost(citizenFromReq(req), uuidParam(req, 'id'), req.body ?? {}, clientIp(req)))
}))

// Citizen-approved authority emails
citizen.patch('/communications/:id', route(async (req, res) => {
  const c = citizenFromReq(req)
  const id = uuidParam(req, 'id')
  await getMyCommunication(c, id)
  const b = req.body ?? {}
  const next = await editCommunication({
    orgId: c.organization_id, id, editorCitizenId: c.id,
    patch: {
      subject: b.subject !== undefined ? str(b.subject, 300) : undefined,
      body: str(b.body, 20_000),
      language: b.language === 'en' || b.language === 'te' ? b.language : null,
    },
  })
  res.json(citizenView(next))
}))
citizen.post('/communications/:id/approve', route(async (req, res) => {
  const c = citizenFromReq(req)
  const id = uuidParam(req, 'id')
  await getMyCommunication(c, id)
  const language = req.body?.language === 'en' || req.body?.language === 'te' ? req.body.language : null
  res.json(citizenView(await approveCommunication({ orgId: c.organization_id, id, approverCitizenId: c.id, language })))
}))
citizen.post('/communications/:id/mark-sent', route(async (req, res) => {
  const c = citizenFromReq(req)
  const id = uuidParam(req, 'id')
  await getMyCommunication(c, id)
  await markSelfSent({ orgId: c.organization_id, id, citizenId: c.id })
  res.json({ ok: true })
}))
citizen.post('/communications/:id/reject', route(async (req, res) => {
  const c = citizenFromReq(req)
  const id = uuidParam(req, 'id')
  await getMyCommunication(c, id)
  await rejectCommunication({ orgId: c.organization_id, id, citizenId: c.id, reason: str(req.body?.reason, 1000) ?? 'Rejected by citizen' })
  res.json({ ok: true })
}))

citizen.post('/translate', rateLimit({ windowMs: 60_000, max: 30, key: (r) => `tr:${citizenFromReq(r).id}` }), route(async (req, res) => {
  const c = citizenFromReq(req)
  const texts = Array.isArray(req.body?.texts) ? (req.body.texts as unknown[]).map((t) => (typeof t === 'string' ? t.slice(0, 2000) : '')) : []
  if (!texts.length) throw new HttpError(400, 'texts[] is required')
  const target = req.body?.target === 'en' ? 'en' : 'te'
  res.json(await translateTexts({ texts, target, orgId: c.organization_id }))
}))

function guideLang(v: unknown): GuideLang | null {
  return v === 'en' || v === 'hi' || v === 'te' ? v : null
}

const guideBillUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024, files: 1 },
})

function parseGuideLocation(body: unknown): { lat: number; lng: number; label?: string } | null {
  if (!body || typeof body !== 'object') return null
  const row = body as Record<string, unknown>
  const loc = row.location && typeof row.location === 'object' ? (row.location as Record<string, unknown>) : row
  const lat = typeof loc.lat === 'number' ? loc.lat : typeof loc.latitude === 'number' ? loc.latitude : Number(loc.lat ?? loc.latitude)
  const lng = typeof loc.lng === 'number' ? loc.lng : typeof loc.longitude === 'number' ? loc.longitude : Number(loc.lng ?? loc.longitude)
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null
  const label = typeof loc.label === 'string' ? loc.label.slice(0, 120) : typeof loc.address === 'string' ? loc.address.slice(0, 120) : undefined
  return { lat, lng, label }
}

function parseGuideImage(body: unknown): { buffer: Buffer; mimetype: string } | null {
  if (!body || typeof body !== 'object') return null
  const row = body as Record<string, unknown>
  const b64 = typeof row.image_base64 === 'string' ? row.image_base64 : typeof row.bill_image_base64 === 'string' ? row.bill_image_base64 : null
  if (!b64) return null
  const mime = (typeof row.image_mime === 'string' ? row.image_mime : 'image/jpeg').slice(0, 80)
  try {
    const buffer = Buffer.from(b64.replace(/^data:image\/\w+;base64,/, ''), 'base64')
    if (buffer.length < 200) return null
    return { buffer, mimetype: mime }
  } catch {
    return null
  }
}

router.post(
  '/guide/messages',
  optionalCitizen,
  rateLimit({
    windowMs: 60_000,
    max: 20,
    key: (r) => `guide:${tryCitizenFromReq(r)?.id ?? clientIp(r)}`,
  }),
  route(async (req, res) => {
    const orgId = await resolvePublicOrgId(req)
    const message = str(req.body?.message, 4000)
    const confirmSend = req.body?.confirm_send === true
    const location = parseGuideLocation(req.body)
    const image = parseGuideImage(req.body)
    const sessionId = uuid(req.body?.session_id)
    if (req.body?.session_id && !sessionId) throw new HttpError(400, 'Invalid session', 'INVALID_SESSION')
    const citizen = tryCitizenFromReq(req)
    // Empty message is allowed for logged-in bootstrap (case list) and for media/location turns.
    // Anonymous empty posts with nothing else are still rejected.
    if (!message && !confirmSend && !location && !image && !citizen) {
      throw new HttpError(400, 'Message is required', 'MESSAGE_REQUIRED')
    }
    res.json(await handleGuideTurn({
      orgId,
      sessionId,
      language: guideLang(req.body?.language),
      message,
      confirmSend,
      citizenId: citizen?.id ?? null,
      citizenName: citizen?.display_name ?? null,
      citizenPhone: citizen?.phone_e164 ?? null,
      citizenEmail: citizen?.email ?? null,
      image,
      location,
    }))
  }),
)

/** Multipart bill photo upload for Feature 1 (web chat). */
router.post(
  '/guide/bill-photo',
  optionalCitizen,
  rateLimit({
    windowMs: 60_000,
    max: 10,
    key: (r) => `guide-bill:${tryCitizenFromReq(r)?.id ?? clientIp(r)}`,
  }),
  guideBillUpload.single('photo'),
  route(async (req, res) => {
    const orgId = await resolvePublicOrgId(req)
    const file = req.file
    if (!file?.buffer?.length) throw new HttpError(400, 'Bill photo is required', 'PHOTO_REQUIRED')
    if (!file.mimetype.startsWith('image/')) {
      throw new HttpError(400, 'Please send an image of the bill', 'PHOTO_INVALID')
    }
    const sessionId = uuid(req.body?.session_id)
    if (req.body?.session_id && !sessionId) throw new HttpError(400, 'Invalid session', 'INVALID_SESSION')
    const citizen = tryCitizenFromReq(req)
    const caption = str(req.body?.message, 500) || 'Explain my electricity bill'
    res.json(await handleGuideTurn({
      orgId,
      sessionId,
      language: guideLang(req.body?.language),
      message: caption,
      confirmSend: false,
      citizenId: citizen?.id ?? null,
      citizenName: citizen?.display_name ?? null,
      citizenPhone: citizen?.phone_e164 ?? null,
      citizenEmail: citizen?.email ?? null,
      image: { buffer: file.buffer, mimetype: file.mimetype },
    }))
  }),
)

router.post(
  '/guide/transcribe',
  rateLimit({ windowMs: 60_000, max: 20, key: (r) => `guide-stt:${clientIp(r)}` }),
  route(async (req, res) => {
    if (!sarvamConfigured()) throw new HttpError(503, 'Voice transcription is not configured', 'VOICE_UNAVAILABLE')
    const audio = str(req.body?.audio_base64, 8_000_000)
    if (!audio) throw new HttpError(400, 'Audio is required', 'AUDIO_REQUIRED')
    const language = guideLang(req.body?.language) ?? 'te'
    const mime = str(req.body?.mime, 80) ?? 'audio/webm'
    let buffer: Buffer
    try {
      buffer = Buffer.from(audio, 'base64')
    } catch {
      throw new HttpError(400, 'Audio could not be read', 'AUDIO_INVALID')
    }
    if (buffer.length < 800) throw new HttpError(400, 'Recording was too short', 'AUDIO_SHORT')
    let transcript = ''
    try {
      transcript = await transcribeSpeech(buffer, mime, language)
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Transcription failed'
      console.error('[guide] transcribe fallback', message)
      throw new HttpError(503, 'Voice typing is unavailable right now. You can still type.', 'VOICE_UNAVAILABLE')
    }
    if (!transcript) throw new HttpError(422, 'Could not hear that. Try again.', 'TRANSCRIPT_EMPTY')
    res.json({ transcript, language })
  }),
)

router.post(
  '/guide/speak',
  rateLimit({ windowMs: 60_000, max: 30, key: (r) => `guide-tts:${clientIp(r)}` }),
  route(async (req, res) => {
    if (!sarvamConfigured()) throw new HttpError(503, 'Spoken answers are not configured', 'VOICE_UNAVAILABLE')
    const text = str(req.body?.text, 700)
    if (!text) throw new HttpError(400, 'Nothing to say', 'TEXT_REQUIRED')
    const language = guideLang(req.body?.language) ?? 'te'
    let audio: Buffer
    try {
      audio = await synthesizeSpeech(text, language)
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Speech failed'
      console.error('[guide] speech fallback', message)
      throw new HttpError(503, 'Spoken voice is unavailable right now', 'VOICE_UNAVAILABLE')
    }
    res.setHeader('Content-Type', 'audio/mpeg')
    res.setHeader('Cache-Control', 'no-store')
    res.send(audio)
  }),
)

router.get('/guide/sessions/:id', route(async (req, res) => {
  const orgId = await resolvePublicOrgId(req)
  const id = uuidParam(req, 'id')
  const session = await loadGuideSession(orgId, id)
  if (!session) throw new HttpError(404, 'Chat not found', 'NOT_FOUND')
  const messages = await listGuideMessages(id)
  res.json({
    session_id: session.id,
    language: session.language,
    status: session.status,
    draft: session.draft,
    messages,
  })
}))

router.use(citizen)

export default router
