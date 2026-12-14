/**
 * Create the dev S3 bucket (+ CORS) and verify the SES sender in Floci.
 * Only runs against a local AWS endpoint.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import dotenv from 'dotenv'
import {
  CreateBucketCommand,
  HeadBucketCommand,
  PutBucketCorsCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { SESClient, VerifyEmailIdentityCommand } from '@aws-sdk/client-ses'
import { buildAwsClientConfig } from '../src/lib/awsClientConfig.js'

dotenv.config()
dotenv.config({ path: '.env.local', override: true })

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function isLocalEndpoint(url: string): boolean {
  try {
    const h = new URL(url).hostname
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === 'host.docker.internal'
  } catch {
    return false
  }
}

async function main() {
  const endpoint = process.env.AWS_ENDPOINT_URL?.trim()
  if (!endpoint || !isLocalEndpoint(endpoint)) {
    throw new Error('AWS_ENDPOINT_URL must point at a local Floci endpoint (e.g. http://localhost:4566).')
  }
  const bucket = process.env.AWS_S3_BUCKET?.trim()
  if (!bucket) throw new Error('AWS_S3_BUCKET is not set.')
  const region = process.env.AWS_REGION?.trim() || 'us-east-1'

  const s3 = new S3Client(buildAwsClientConfig(region))
  try {
    await s3.send(new HeadBucketCommand({ Bucket: bucket }))
    console.log(`S3 bucket exists: ${bucket}`)
  } catch {
    await s3.send(new CreateBucketCommand({ Bucket: bucket }))
    console.log(`S3 bucket created: ${bucket}`)
  }

  const corsPath = path.resolve(__dirname, '../docs/s3-cors-ticket-attachments.example.json')
  const rules = JSON.parse(fs.readFileSync(corsPath, 'utf8')) as Array<Record<string, unknown>>
  await s3.send(
    new PutBucketCorsCommand({
      Bucket: bucket,
      CORSConfiguration: { CORSRules: rules as never },
    }),
  )
  console.log('S3 CORS applied')

  const from = process.env.AWS_SES_FROM_EMAIL?.trim()
  if (from) {
    const ses = new SESClient(buildAwsClientConfig(process.env.AWS_SES_REGION?.trim() || region))
    await ses.send(new VerifyEmailIdentityCommand({ EmailAddress: from }))
    console.log(`SES identity verified: ${from}`)
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
