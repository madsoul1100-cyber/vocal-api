import express from 'express'
import cors from 'cors'
import helmet from 'helmet'
import { describeDatabaseBackend } from '@/lib/db.js'
import { getOtpDeliveryStatus } from '@/lib/otp/delivery.js'
import { isAllowedCorsOrigin } from '@/lib/corsOrigins.js'
import { isDevAuthBypassEnabled } from '@/lib/devAuth.js'
import webhooksRouter from '@/routes/webhooks/index.js'
import whatsappRouter from '@/routes/webhooks/whatsapp.js'
import telinfyWebhookRouter from '@/routes/webhooks/telinfy.js'
import bharosaWebhooksRouter from '@/routes/webhooks/bharosa.js'
import v1Router from '@/routes/v1/index.js'
import v2Router from '@/routes/v2/index.js'
import { errorHandler } from '@/middleware/errorHandler.js'

const app = express()

app.use(helmet())
app.use(
  cors({
    origin(origin, callback) {
      if (!origin) {
        callback(null, true)
        return
      }
      if (isAllowedCorsOrigin(origin)) {
        callback(null, origin)
        return
      }
      callback(new Error(`CORS: origin not allowed: ${origin}`))
    },
    credentials: true,
  }),
)

app.use('/webhooks/whatsapp', whatsappRouter)
app.use('/webhooks/telinfy', telinfyWebhookRouter)
app.use('/webhooks/bharosa', bharosaWebhooksRouter)
app.use('/webhooks', express.json(), webhooksRouter)

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'vocal-api',
    auth: isDevAuthBypassEnabled() ? 'dev-bypass' : 'jwt',
    database: describeDatabaseBackend(),
    otp_delivery: getOtpDeliveryStatus(),
    timestamp: new Date().toISOString(),
  })
})

app.use(express.json({ limit: '10mb' }))

// TODO(bharosa-v2): remove app.use('/v1') and src/routes/v1/ once vocal-web
// (and any other clients) are fully on /v2. Keep the mount until then.
app.use('/v1', v1Router)
app.use('/v2', v2Router)

app.use(errorHandler)

export default app
