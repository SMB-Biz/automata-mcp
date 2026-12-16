import { S3Client, PutObjectCommand, HeadObjectCommand, GetObjectCommand, HeadBucketCommand } from '@aws-sdk/client-s3'
let memo: { key: string, client: S3Client } | undefined
export function telegramArchiveConfigured() {
  const c = useRuntimeConfig()
  return String(c.telegramArchiveEnabled) === 'true' && !!c.telegramArchiveEndpoint && !!c.telegramArchiveBucket && !!c.telegramArchiveAccessKeyId && !!c.telegramArchiveSecretAccessKey
}
function archiveS3() {
  const c = useRuntimeConfig()
  if (!telegramArchiveConfigured()) throw createError({ statusCode: 503, message: 'Private archive storage is not configured.' })
  const endpoint = new URL(String(c.telegramArchiveEndpoint))
  if (endpoint.protocol !== 'https:' || !endpoint.hostname.endsWith('.storageapi.dev') || endpoint.username || endpoint.password) throw new Error('Invalid private archive endpoint.')
  const key = [c.telegramArchiveEndpoint, c.telegramArchiveRegion, c.telegramArchiveAccessKeyId, c.telegramArchiveSecretAccessKey].join('\0')
  if (memo?.key !== key) {
    memo?.client.destroy()
    memo = { key, client: new S3Client({ endpoint: endpoint.origin, region: String(c.telegramArchiveRegion), forcePathStyle: false,
      credentials: { accessKeyId: String(c.telegramArchiveAccessKeyId), secretAccessKey: String(c.telegramArchiveSecretAccessKey) },
      requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED', maxAttempts: 2,
      requestHandler: { connectionTimeout: 10000, requestTimeout: 120000 },
    }) }
  }
  return { client: memo.client, Bucket: String(c.telegramArchiveBucket) }
}
export async function checkTelegramArchiveBucket() {
  const { client, Bucket } = archiveS3(); await client.send(new HeadBucketCommand({ Bucket }))
}
export async function putTelegramArchiveObject(Key: string, data: Buffer, ContentType: string, hash: string) {
  const { client, Bucket } = archiveS3()
  await client.send(new PutObjectCommand({ Bucket, Key, Body: data, ContentLength: data.length, ContentType, Metadata: { sha256: hash } }))
  const head = await client.send(new HeadObjectCommand({ Bucket, Key }))
  if (head.ContentLength !== data.length || head.Metadata?.sha256 !== hash) throw new Error('Archive verification failed.')
}
export async function getTelegramArchiveObject(Key: string) {
  const { client, Bucket } = archiveS3()
  return await client.send(new GetObjectCommand({ Bucket, Key }))
}
