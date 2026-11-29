import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { randomUUID } from 'node:crypto'
import { createParentTermsPreferenceField } from '../src'
import { buildConfig, createLocalReq, getPayload, inMemoryKVAdapter, type CollectionConfig, type Config, type Payload, type TypedUser } from 'payload'

const keys = new WeakMap<Payload, string>()
/**
 * The instance cache key a started Payload was registered under. REST calls through `handleEndpoints` must pass it as
 * `payloadInstanceCacheKey`, or Payload answers them from its default instance, which in a file that starts several
 * configs is another config's (often already stopped).
 */
export const keyOf = (payload: Payload): string => {
  const key = keys.get(payload)
  if (!key) throw new Error('Not started with startPayload')
  return key
}

/** A real Payload instance on an in-memory MongoDB replica set (transactions on). */
export async function startPayload(config: Omit<Config, 'db' | 'secret'>, options: { disableOnInit?: boolean; replaceDb?: boolean; replaceKv?: boolean; adapter?: Partial<Parameters<typeof mongooseAdapter>[0]> } = {}) {
  const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  // `adapter` adds options to both adapters: the host's and the one `replaceDb` puts in its place.
  const adapter = () => mongooseAdapter({ url: mongo.getUri('onepedigree'), ensureIndexes: true, ...options.adapter })
  // getPayload keeps one instance per key for the whole process, so without a key of its own a second start in the
  // same test file would get the first one back (already stopped) instead of a new one.
  const key = `onepedigree-test-${randomUUID()}`
  const forget = () => (globalThis as { _payload?: Map<string, unknown> })._payload?.delete(key)
  let payload: Payload
  try {
    payload = await getPayload({
      key,
      disableOnInit: options.disableOnInit,
      config: await buildConfig({
        ...config,
        // A plugin that runs last and puts its own adapter in place of the one the host set, as a host's db plugin might.
        // `replaceKv` does the same with the key-value store, so neither of OnePedigree's start wrappers is left.
        plugins: [
          ...(config.plugins ?? []),
          ...(options.replaceDb ? [(c: Config): Config => ({ ...c, db: adapter() })] : []),
          ...(options.replaceKv ? [(c: Config): Config => ({ ...c, kv: inMemoryKVAdapter() })] : []),
        ],
        secret: 'test-secret-not-for-production',
        telemetry: false,
        typescript: { autoGenerate: false },
        db: adapter(),
      }),
    })
  } catch (error) {
    forget()
    await mongo.stop()
    throw error
  }
  keys.set(payload, key)
  return {
    payload,
    /** The instance cache key, for calls such as `handleEndpoints` that look the instance up again. */
    key,
    stop: async () => {
      forget()
      await payload.destroy()
      await mongo.stop()
    },
  }
}

export const usersCollection: CollectionConfig = {
  slug: 'users',
  auth: true,
  fields: [{ name: 'role', type: 'select', options: ['admin', 'editor', 'viewer', 'public-editor'], defaultValue: 'viewer' }, createParentTermsPreferenceField()],
}

/** Calls a collection endpoint the way the REST API would, as `user` (null = anonymous). */
export async function callEndpoint(
  payload: Payload,
  collection: string,
  path: string,
  routeParams: Record<string, string>,
  options: { user?: TypedUser | null; query?: Record<string, string | number | boolean>; body?: unknown } = {},
) {
  const endpoint = (payload.collections[collection as never]!.config.endpoints || []).find((e) => e.path === path)
  if (!endpoint) throw new Error(`No endpoint ${collection}${path}`)
  const req = await createLocalReq({ user: (options.user ?? undefined) as never }, payload)
  if (options.user === null) req.user = null
  const qs = new URLSearchParams(Object.entries(options.query ?? {}).map(([k, v]) => [k, String(v)]))
  ;(req as { url: string }).url = `http://localhost/api/${collection}${path}?${qs}`
  req.routeParams = routeParams
  if (options.body !== undefined) {
    req.data = options.body as never
    ;(req as { json?: () => Promise<unknown> }).json = async () => options.body
  }
  const res = (await endpoint.handler(req)) as Response
  return { status: res.status, body: await res.json(), text: '' }
}
