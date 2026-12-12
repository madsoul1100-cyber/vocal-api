/**
 * Shared S3 / SES client config.
 *
 * Production: leave `AWS_ENDPOINT_URL` unset and the config is identical to the
 * previous inline versions (region + optional static credentials).
 *
 * Local dev (Floci / LocalStack): set `AWS_ENDPOINT_URL=http://localhost:4566`.
 * Presigned URLs then point at that host; set `AWS_PUBLIC_ENDPOINT_URL` when the
 * client cannot reach it (e.g. Android emulator -> `http://10.0.2.2:4566`).
 */

export interface AwsClientConfig {
  region: string | undefined
  credentials?: { accessKeyId: string; secretAccessKey: string }
  endpoint?: string
  forcePathStyle?: boolean
}

function trimmed(name: string): string | undefined {
  return process.env[name]?.trim() || undefined
}

export function awsEndpointOverride(): string | undefined {
  return trimmed('AWS_ENDPOINT_URL')
}

export function buildAwsClientConfig(region: string | undefined): AwsClientConfig {
  const accessKeyId = process.env.AWS_ACCESS_KEY_ID
  const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY
  const endpoint = awsEndpointOverride()
  return {
    region,
    credentials: accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : undefined,
    ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
  }
}

/**
 * Rewrites the host of a presigned URL to `AWS_PUBLIC_ENDPOINT_URL` so devices
 * that cannot reach the internal endpoint can still use it. No-op unless both
 * `AWS_ENDPOINT_URL` and `AWS_PUBLIC_ENDPOINT_URL` are set.
 */
export function toPublicPresignedUrl(url: string): string {
  const internal = awsEndpointOverride()
  const publicBase = trimmed('AWS_PUBLIC_ENDPOINT_URL')
  if (!internal || !publicBase) return url
  try {
    const target = new URL(url)
    const pub = new URL(publicBase)
    target.protocol = pub.protocol
    target.host = pub.host
    return target.toString()
  } catch {
    return url
  }
}
