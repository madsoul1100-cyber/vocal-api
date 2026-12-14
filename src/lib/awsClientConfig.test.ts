import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { buildAwsClientConfig, toPublicPresignedUrl } from './awsClientConfig.js'

const KEYS = [
  'AWS_ENDPOINT_URL',
  'AWS_PUBLIC_ENDPOINT_URL',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
] as const

afterEach(() => {
  for (const k of KEYS) delete process.env[k]
})

describe('buildAwsClientConfig', () => {
  it('matches the legacy shape when no endpoint override is set', () => {
    process.env.AWS_ACCESS_KEY_ID = 'id'
    process.env.AWS_SECRET_ACCESS_KEY = 'secret'
    assert.deepEqual(buildAwsClientConfig('eu-north-1'), {
      region: 'eu-north-1',
      credentials: { accessKeyId: 'id', secretAccessKey: 'secret' },
    })
  })

  it('leaves credentials undefined when keys are absent', () => {
    assert.equal(buildAwsClientConfig('eu-north-1').credentials, undefined)
  })

  it('adds endpoint and path-style addressing when AWS_ENDPOINT_URL is set', () => {
    process.env.AWS_ENDPOINT_URL = 'http://localhost:4566'
    const cfg = buildAwsClientConfig('us-east-1')
    assert.equal(cfg.endpoint, 'http://localhost:4566')
    assert.equal(cfg.forcePathStyle, true)
  })
})

describe('toPublicPresignedUrl', () => {
  const url = 'http://localhost:4566/bucket/key?X-Amz-Signature=abc'

  it('is a no-op without a public endpoint', () => {
    process.env.AWS_ENDPOINT_URL = 'http://localhost:4566'
    assert.equal(toPublicPresignedUrl(url), url)
  })

  it('is a no-op in production (no endpoint override)', () => {
    process.env.AWS_PUBLIC_ENDPOINT_URL = 'http://10.0.2.2:4566'
    assert.equal(toPublicPresignedUrl(url), url)
  })

  it('swaps the host and keeps path and signature', () => {
    process.env.AWS_ENDPOINT_URL = 'http://localhost:4566'
    process.env.AWS_PUBLIC_ENDPOINT_URL = 'http://10.0.2.2:4566'
    assert.equal(toPublicPresignedUrl(url), 'http://10.0.2.2:4566/bucket/key?X-Amz-Signature=abc')
  })
})
