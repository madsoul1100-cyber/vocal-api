import crypto from 'node:crypto'
import express, { Router, type Request } from 'express'
import { handleWhatsAppInbound } from '@/modules/bharosa/whatsapp/guideBridge.js'
import {
  describeShape,
  parseTelinfyConsoleInbound,
  parseTelinfyFailures,
  parseTelinfyInbound,
  wasRecentlySent,
} from '@/modules/bharosa/whatsapp/telinfy.js'

/**
 * Telinfy WhatsApp webhook, mounted at /webhooks/telinfy.
 *
 *   POST /webhooks/telinfy/whatsapp?token=<TELINFY_WEBHOOK_TOKEN>
 *
 * Telinfy has no signature header, so the URL carries a shared secret. We always answer 200
 * quickly (Telinfy/Meta retry otherwise) and run the chatbot in the background.
 */
const router = Router()
router.use(express.json({ limit: '2mb' }))

function tokenOk(req: Request): boolean {
  const expected = (process.env.TELINFY_WEBHOOK_TOKEN ?? '').trim()
  if (!expected) return process.env.NODE_ENV === 'development' // never open in production
  const given =
    (typeof req.query.token === 'string' ? req.query.token : '') ||
    (typeof req.headers['x-webhook-token'] === 'string' ? req.headers['x-webhook-token'] : '')
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

const BURST_WINDOW_MS = 2 * 60_000
const BURST_MAX = 12 // a real person rarely sends more than this in 2 minutes
const bursts = new Map<string, number[]>()

// Per-number queue: messages from one citizen are handled strictly in order.
const queues = new Map<string, Promise<void>>()
function enqueue(wa: string, job: () => Promise<void>): void {
  const prev = queues.get(wa) ?? Promise.resolve()
  const next = prev.then(job).catch((err) => console.error('[telinfy] job failed', err))
  queues.set(wa, next)
  next.finally(() => {
    if (queues.get(wa) === next) queues.delete(wa)
  })
}

router.get('/whatsapp', (req, res) => {
  // Meta-style verification handshake (if Telinfy/Meta ever asks for it) + simple health check.
  const challenge = req.query['hub.challenge']
  if (req.query['hub.mode'] === 'subscribe' && typeof challenge === 'string') {
    const expected = (process.env.TELINFY_WEBHOOK_TOKEN ?? '').trim()
    if (expected && req.query['hub.verify_token'] === expected) {
      res.status(200).send(challenge)
      return
    }
    res.status(403).send('forbidden')
    return
  }
  res.json({ ok: true, service: 'telinfy-whatsapp-webhook' })
})

router.post('/whatsapp', (req, res) => {
  if (!tokenOk(req)) {
    res.status(403).json({ error: 'forbidden' })
    return
  }
  // Acknowledge first — never make Telinfy wait on the chatbot.
  res.status(200).json({ ok: true })

  const orgId = process.env.ORG_ID
  if (!orgId) {
    console.error('[telinfy] ORG_ID not set — dropping inbound message')
    return
  }

  const failures = parseTelinfyFailures(req.body)
  for (const f of failures) {
    console.warn(`[telinfy] delivery failed to ***${f.recipient.slice(-4)} code=${f.code} ${f.title}`)
  }

  // Meta Cloud format (partner webhook) first, then the Telinfy inbox webhook format.
  let inbound = parseTelinfyInbound(req.body)
  if (!inbound.length) inbound = parseTelinfyConsoleInbound(req.body)

  if (process.env.TELINFY_LOG_PAYLOAD_SHAPE === '1' || (!inbound.length && !failures.length)) {
    // Structure only (values replaced by types) — no message text or phone numbers.
    console.log(`[telinfy] payload shape (${inbound.length} inbound): ${JSON.stringify(describeShape(req.body))}`)
  }

  // Per-number burst limit: a hard stop if anything ever makes the bot talk to itself.
  const now = Date.now()
  for (const msg of inbound) {
    if (wasRecentlySent(msg.from, msg.text)) {
      console.log(`[telinfy] dropped echo of our own reply to ***${msg.from.slice(-4)}`)
      continue
    }
    const hits = (bursts.get(msg.from) ?? []).filter((t) => now - t < BURST_WINDOW_MS)
    if (hits.length >= BURST_MAX) {
      console.warn(`[telinfy] burst limit hit for ***${msg.from.slice(-4)} — ignoring message`)
      continue
    }
    hits.push(now)
    bursts.set(msg.from, hits)
    enqueue(msg.from, () => handleWhatsAppInbound({ orgId, msg }))
  }
})

export default router
