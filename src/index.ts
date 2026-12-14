import './loadEnv.js'
import app from './app.js'
import { describeDatabaseBackend, isPostgresMode } from '@/lib/db.js'
import { isDevAuthBypassEnabled } from './lib/devAuth.js'
import { getOtpDeliveryStatus } from '@/lib/otp/delivery.js'
import { startBharosaWorker } from '@/modules/bharosa/jobs/worker.js'

const port = Number(process.env.PORT) || 3001

app.listen(port, () => {
  const db = describeDatabaseBackend()
  console.log(`vocal-api listening on http://localhost:${port}`)
  console.log(
    `  database: ${db}${isPostgresMode() ? ' (DATABASE_URL)' : ' (set DATABASE_URL to the PostgreSQL / RDS connection string)'}`,
  )
  if (isDevAuthBypassEnabled()) {
    console.warn(
      '  warn: DEV auth bypass ON — /v2/* (and legacy /v1/*) accept requests without JWT (NODE_ENV=development)',
    )
    console.log(`  auth:     POST http://localhost:${port}/v2/auth/login`)
    console.log(`  auth:     GET  http://localhost:${port}/v2/auth/me  (no token in dev)`)
  } else {
    console.log(`  auth:     POST http://localhost:${port}/v2/auth/login`)
    console.log(`  auth:     GET  http://localhost:${port}/v2/auth/me  (Bearer JWT)`)
  }
  console.log(`  api:      /v2/* (primary)  /v1/* (legacy — kept for vocal-web until migrated)`)
  console.log(`  health:   GET  http://localhost:${port}/health`)
  const otp = getOtpDeliveryStatus()
  console.log(
    `  otp:      mode=${otp.mode} | email=${otp.email.provider}(${otp.email.configured ? 'ok' : 'missing'}) | sms=${otp.sms.provider}(${otp.sms.configured ? 'ok' : 'missing'})`,
  )
  if (!process.env.JWT_SECRET && !isDevAuthBypassEnabled()) {
    console.warn('  warn: JWT_SECRET missing — login and protected routes will fail')
  }
  console.log(`  bharosa:  /v2/public/* (citizen)  /v2/bharosa/* (ops)  /webhooks/bharosa/*`)
  console.log(`  companion:/v2/companion/* (OpenClaw tools, token auth)`)
  if (isPostgresMode() && process.env.JOBS_WORKER_ENABLED !== 'false') {
    const worker = startBharosaWorker()
    const shutdown = () => {
      void worker.stop().finally(() => process.exit(0))
    }
    process.once('SIGTERM', shutdown)
    process.once('SIGINT', shutdown)
  } else {
    console.log('  jobs:     worker disabled (needs DATABASE_URL; set JOBS_WORKER_ENABLED=true)')
  }
})
