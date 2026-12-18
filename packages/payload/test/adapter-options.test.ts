import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { randomUUID } from 'node:crypto'
import { buildConfig, getPayload, handleEndpoints, inMemoryKVAdapter, type Access, type CollectionConfig, type Config, type EmailAdapter, type Payload, type Where } from 'payload'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { onePedigree } from '../src'
import { assertAdapterOptions, assertSupportedAdapter } from '../src/install'
import { startPayload, usersCollection } from './helpers'

/**
 * The plugin refuses to run while the MongoDB adapter's `allowAdditionalKeys` option is on: any value but unset or
 * `false`. It reads the live adapter at start and on every query, so a host that turns it on after start is refused
 * from then on, and answered again once it is off. Made-up data only.
 */
const ON = /OnePedigree: the database adapter option allowAdditionalKeys is on/
const role = (u: unknown) => (u as { role?: string } | null)?.role
const read: Access = ({ req }) => (role(req.user) === 'admin' ? true : ({ visibility: { equals: 'public' } } as Where))
const write: Access = ({ req }) => Boolean(req.user)
const rel = (name: string, relationTo: string) => ({ name, type: 'relationship', relationTo })
const animals = (): CollectionConfig => ({
  slug: 'animals',
  access: { read, create: write },
  fields: [{ name: 'name', type: 'text' }, { name: 'visibility', type: 'select', options: ['public', 'private'], defaultValue: 'public' }, rel('dam', 'animals'), rel('sire', 'animals'), rel('clutch', 'clutches')] as never,
})
const clutches = (): CollectionConfig => ({ slug: 'clutches', access: { read: () => true, create: write }, fields: [{ name: 'name', type: 'text' }, rel('mother', 'animals')] as never })
const plugin = () => onePedigree({ collection: 'animals', mode: 'mapped', fields: { label: 'name', parentage: { kind: 'role-fields', roles: { mother: 'dam', father: 'sire' }, cohort: 'clutch' } }, cohorts: { collection: 'clutches', birthParentField: 'mother' }, hiddenRecords: 'omit' } as never)
const fakeEmail: EmailAdapter = () => ({ name: 'test-email', defaultFromAddress: 'noreply@example.com', defaultFromName: 'Test', sendEmail: async () => undefined })

type Options = NonNullable<Parameters<typeof startPayload>[1]>
const start = (o: Options = {}, extra: Partial<Config> = {}) => startPayload({ collections: [usersCollection, animals(), clutches()], ...extra, plugins: [plugin(), ...(extra.plugins ?? [])] }, o)

/** Starts, and fails the test (after stopping) unless the start is refused with the adapter option message. */
async function refusedStart(o: Options, extra: Partial<Config> = {}) {
  let started: Awaited<ReturnType<typeof start>> | undefined
  try {
    started = await start(o, extra)
  } catch (error) {
    expect((error as Error).message).toMatch(ON)
    return
  }
  await started.stop()
  throw new Error('the start was not refused')
}

const on = (db: unknown, v: unknown) => ((db as { allowAdditionalKeys?: unknown }).allowAdditionalKeys = v)
const localFind = (payload: Payload) => payload.find({ collection: 'animals' as never, depth: 0 })
const adapterFind = (payload: Payload) => (async () => payload.db.find({ collection: 'animals' as never, where: {} }))()
/** An anonymous REST list request, answered by the instance started under `key`. */
const restGet = async (payload: Payload, key: string) => (await handleEndpoints({ config: payload.config, payloadInstanceCacheKey: key, request: new Request('http://localhost/api/animals') })).status
/** A plugin that runs after OnePedigree and hands Payload its own object in place of the adapter. */
const laterAdapter = (wrap: (adapter: object) => object) => (c: Config): Config => {
  const inner = c.db as unknown as { init: (args: unknown) => object }
  return { ...c, db: { ...(c.db as object), init: (args: unknown) => wrap(inner.init(args)) } as never }
}

describe('database adapter options', () => {
  it.each([true, 1, 'yes', '', null, 0])('refuses to start when allowAdditionalKeys is %j, before the host onInit', async (v) => {
    const onInit = vi.fn()
    await refusedStart({ adapter: { allowAdditionalKeys: v as never } }, { onInit })
    expect(onInit).not.toHaveBeenCalled()
  })

  it('refuses to start with onInit off', async () => {
    await refusedStart({ adapter: { allowAdditionalKeys: true }, disableOnInit: true })
  })

  it('refuses to start when a later plugin replaced the adapter', async () => {
    await refusedStart({ adapter: { allowAdditionalKeys: true }, replaceDb: true })
  })

  it('refuses to start when a later plugin replaced the adapter and the key-value store, at onInit', async () => {
    await refusedStart({ adapter: { allowAdditionalKeys: true }, replaceDb: true, replaceKv: true })
  })

  it('refuses to start when a later plugin replaced the adapter and the key-value store, at the email adapter', async () => {
    await refusedStart({ adapter: { allowAdditionalKeys: true }, replaceDb: true, replaceKv: true, disableOnInit: true }, { email: fakeEmail })
  })

  it('refuses every query when the adapter and the key-value store were replaced and onInit is off', async () => {
    const { payload, key, stop } = await start({ adapter: { allowAdditionalKeys: true }, replaceDb: true, replaceKv: true, disableOnInit: true })
    try {
      for (let i = 0; i < 2; i++) {
        await expect(localFind(payload)).rejects.toThrow(ON)
        expect(await restGet(payload, key)).toBe(500)
      }
    } finally {
      await stop()
    }
  })

  it('refuses to start when a later plugin hands Payload a proxy that reports the option on', async () => {
    await refusedStart({}, { plugins: [laterAdapter((a) => new Proxy(a, { get: (t, k, r) => (k === 'allowAdditionalKeys' ? true : Reflect.get(t, k, r)) }))] })
  })

  it('refuses to start when a later plugin hands Payload an object derived from the adapter', async () => {
    await refusedStart({ adapter: { allowAdditionalKeys: true } }, { plugins: [laterAdapter((a) => Object.create(a) as object)] })
  })

  it('refuses to start when the option cannot be read', async () => {
    const unreadable = laterAdapter((a) =>
      Object.defineProperty(a, 'allowAdditionalKeys', {
        configurable: true,
        get() {
          throw new Error('unreadable')
        },
      }),
    )
    await refusedStart({}, { plugins: [unreadable] })
  })

  describe('on a running instance', () => {
    let payload: Payload
    let key: string
    let stop: () => Promise<void>
    beforeAll(async () => {
      ;({ payload, key, stop } = await start({ adapter: { allowAdditionalKeys: false } }))
    })
    afterAll(async () => stop?.())

    it('starts and answers with the option set to false', async () => {
      expect((await localFind(payload)).docs).toEqual([])
      expect((await adapterFind(payload)).docs).toEqual([])
      expect(await restGet(payload, key)).toBe(200)
    })

    it('refuses queries while the option is turned on after start, and answers again once it is off', async () => {
      try {
        on(payload.db, true)
        for (let i = 0; i < 2; i++) {
          await expect(localFind(payload)).rejects.toThrow(ON)
          await expect(adapterFind(payload)).rejects.toThrow(ON)
        }
      } finally {
        on(payload.db, false)
      }
      expect((await localFind(payload)).docs).toEqual([])
      expect((await adapterFind(payload)).docs).toEqual([])
    })

    it("refuses the adapter's init while the option is on", async () => {
      try {
        on(payload.db, true)
        await expect((async () => payload.db.init!())()).rejects.toThrow(ON)
      } finally {
        on(payload.db, false)
      }
    })

    it('refuses queries on an object derived from the adapter that turns the option on', async () => {
      const real = payload.db
      const derived = Object.create(real) as typeof real
      on(derived, true)
      try {
        payload.db = derived
        await expect(adapterFind(payload)).rejects.toThrow(ON)
      } finally {
        payload.db = real
      }
      expect((await adapterFind(payload)).docs).toEqual([])
    })
  })

  it('checks each instance started from one config on its own', async () => {
    const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
    const keys = [`onepedigree-test-${randomUUID()}`, `onepedigree-test-${randomUUID()}`]
    const started: Payload[] = []
    try {
      const config = await buildConfig({
        collections: [usersCollection, animals(), clutches()],
        plugins: [plugin()],
        secret: 'test-secret-not-for-production',
        telemetry: false,
        typescript: { autoGenerate: false },
        db: mongooseAdapter({ url: mongo.getUri('onepedigree'), ensureIndexes: true }),
      })
      for (const key of keys) started.push(await getPayload({ key, config }))
      const [a, b] = started as [Payload, Payload]
      expect(a.db).not.toBe(b.db)
      on(a.db, true)
      await expect(localFind(a)).rejects.toThrow(ON)
      await expect(adapterFind(a)).rejects.toThrow(ON)
      expect((await localFind(b)).docs).toEqual([])
      expect((await adapterFind(b)).docs).toEqual([])
    } finally {
      for (const p of started) await p.destroy()
      for (const key of keys) (globalThis as { _payload?: Map<string, unknown> })._payload?.delete(key)
      await mongo.stop()
    }
  })

  it('lets through adapters without the option, and values that are not objects', () => {
    expect(() => assertAdapterOptions({})).not.toThrow()
    expect(() => assertAdapterOptions({ packageName: '@payloadcms/db-postgres' })).not.toThrow()
    expect(() => assertAdapterOptions(false)).not.toThrow()
  })

  it('refuses every database adapter but the MongoDB one', () => {
    const NOT = /OnePedigree: only the MongoDB adapter/
    expect(() => assertSupportedAdapter({ name: 'mongoose' })).not.toThrow()
    for (const name of ['postgres', 'sqlite', 'vercel-postgres', 'd1-sqlite', undefined, 7]) expect(() => assertSupportedAdapter({ name })).toThrow(NOT)
    expect(() => assertSupportedAdapter({})).toThrow(NOT)
    const unreadable = new Proxy({}, { get: () => { throw new Error('no') } })
    expect(() => assertSupportedAdapter(unreadable)).toThrow(NOT)
    expect(() => assertSupportedAdapter(false)).not.toThrow()
  })
})
