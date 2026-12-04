import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, createLocalReq, getPayload, type CollectionConfig, type Payload, type PayloadRequest, type TypedUser } from 'payload'
import { expect } from 'vitest'
import type { Studbook } from '../src/index.js'
import { studbookNumberEndpoints, studbookNumberIndexes } from '../src/payload.js'

// A real Payload on an in-memory MongoDB, with made-up animals. Only coordinators may write numbers.
export type Role = 'coordinator' | 'member'
export type Answer = { status: number; body: Record<string, unknown> }
let instances = 0
export type Stored = { id: string; animal: string; number: string; oldNumbers: string[] }

const source = async ({ req }: { studbook: string; req: PayloadRequest }): Promise<Studbook | null> => {
  const { docs } = await req.payload.find({ collection: 'animals' as never, overrideAccess: false, user: req.user, pagination: false, req })
  return {
    title: 'Made-up',
    currentness: '2026-11-01',
    events: [],
    animals: (docs as { id: string; private?: boolean }[]).map((d) => ({ id: String(d.id), studbookNumber: '', coId: '', sex: 'unknown', birthType: 'unknown', birth: { date: null, precision: 'unknown' }, parentage: null, status: 'alive', private: Boolean(d.private) })),
  }
}
export const numbers = { collection: 'studbook-numbers', studbookField: 'studbook', animalField: 'animal', numberField: 'number', oldNumbersField: 'oldNumbers' }
const coordinatorOnly = ({ req }: { req: PayloadRequest }) => (req.user as unknown as { role?: Role })?.role === 'coordinator'
const numberFields: CollectionConfig['fields'] = [{ name: 'studbook', type: 'text', required: true }, { name: 'animal', type: 'text', required: true }, { name: 'number', type: 'text', required: true }, { name: 'oldNumbers', type: 'text', hasMany: true }]
const numberAccess: CollectionConfig['access'] = { read: () => true, create: coordinatorOnly, update: coordinatorOnly, delete: () => false }

/**
 * A gate on the 'gated-numbers' collection. It holds one animal's create or update after the endpoint has read the
 * numbers and before its write reaches the database, so a test can write in between the way another server process
 * would, straight through the Local API. With 'access' it holds an update earlier, in the update access check, which
 * runs before Payload's own read of the document. With `failAfter` set to an animal, the next write for that animal
 * throws in an afterChange hook, the way a host's own hook might after the write has reached the database (the
 * made-up error, or `failWith` when a test gives one). With
 * `read` set, the next read of the collection through Payload's find is held before it reaches the database.
 */
export type Gate = { animal?: string; operation?: 'create' | 'update' | 'access'; reached?: () => void; open?: Promise<void>; failAfter?: string; failWith?: unknown; read?: { reached: () => void; open: Promise<void> } }

/**
 * `ensureIndexes` and `autoIndex` are the adapter's and mongoose's own switches for building declared indexes. Pass
 * `mongo` and `database` to start on a database another instance already wrote to; that instance stops the server.
 */
export async function startNumbering({ transactions, ensureIndexes = true, autoIndex, mongo: given, database = 'studbook' }: { transactions: boolean; ensureIndexes?: boolean; autoIndex?: boolean; mongo?: MongoMemoryReplSet; database?: string }) {
  const gate: Gate = {}
  const collections: CollectionConfig[] = [
    { slug: 'users', auth: true, fields: [{ name: 'role', type: 'select', options: ['coordinator', 'member'], defaultValue: 'member' }] },
    { slug: 'animals', access: { read: ({ req }) => Boolean(req.user) }, fields: [{ name: 'name', type: 'text' }, { name: 'private', type: 'checkbox' }], endpoints: studbookNumberEndpoints({ source, numbers }) },
    { slug: 'plain-animals', fields: [{ name: 'name', type: 'text' }], endpoints: studbookNumberEndpoints({ source, numbers: { ...numbers, oldNumbersField: undefined } }) },
    { slug: 'studbook-numbers', access: numberAccess, indexes: studbookNumberIndexes(numbers), fields: numberFields },
    {
      slug: 'gated-numbers',
      access: {
        ...numberAccess,
        update: async (args) => {
          if (gate.animal && gate.operation === 'access') {
            gate.animal = undefined
            gate.reached?.()
            await gate.open
          }
          return coordinatorOnly(args)
        },
      },
      indexes: studbookNumberIndexes(numbers),
      hooks: {
        beforeOperation: [
          async ({ args, operation }) => {
            const held = gate.read
            if (held && operation === 'read') {
              gate.read = undefined
              held.reached()
              await held.open
            }
            return args
          },
        ],
        beforeChange: [
          async ({ data, operation, originalDoc }) => {
            if (gate.animal && operation === gate.operation && (data.animal ?? originalDoc?.animal) === gate.animal) {
              gate.animal = undefined
              gate.reached?.()
              await gate.open
            }
            return data
          },
        ],
        afterChange: [
          ({ doc }) => {
            if (gate.failAfter && doc.animal === gate.failAfter) {
              gate.failAfter = undefined
              const raised = gate.failWith ?? new Error('A made-up host hook failed after the write')
              gate.failWith = undefined
              throw raised
            }
            return doc
          },
        ],
      },
      fields: numberFields,
    },
    { slug: 'gated-animals', fields: [{ name: 'name', type: 'text' }], endpoints: studbookNumberEndpoints({ source, numbers: { ...numbers, collection: 'gated-numbers' } }) },
    // A number collection without the unique indexes, and one with only the first of the two.
    { slug: 'bare-numbers', access: numberAccess, fields: numberFields },
    { slug: 'bare-animals', fields: [{ name: 'name', type: 'text' }], endpoints: studbookNumberEndpoints({ source, numbers: { ...numbers, collection: 'bare-numbers' } }) },
    { slug: 'half-numbers', access: numberAccess, indexes: [{ fields: ['studbook', 'number'], unique: true }, { fields: ['studbook', 'animal'] }], fields: numberFields },
    { slug: 'half-animals', fields: [{ name: 'name', type: 'text' }], endpoints: studbookNumberEndpoints({ source, numbers: { ...numbers, collection: 'half-numbers' } }) },
  ]

  const mongo = given ?? (await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } }))
  const payload: Payload = await getPayload({
    key: `numbering-${++instances}`,
    config: await buildConfig({
      collections,
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri(database), ensureIndexes, ...(autoIndex === undefined ? {} : { connectOptions: { autoIndex } }), ...(transactions ? {} : { transactionOptions: false as const }) }),
    }),
  })
  // With index building off nothing has made the collections yet, and MongoDB is unreliable at making one inside a
  // transaction, so make them empty here. This builds no index.
  if (!ensureIndexes) for (const m of Object.values((payload.db as unknown as { collections: Record<string, { createCollection: () => Promise<unknown> }> }).collections)) await m.createCollection().catch(() => undefined)
  const users = {} as Record<Role, TypedUser>
  const animals: Record<string, string> = {}
  const first = async (collection: string, where: Record<string, unknown>) => (await payload.find({ collection: collection as never, where: where as never, limit: 1 })).docs[0] as { id: string } | undefined
  for (const role of ['coordinator', 'member'] as const)
    users[role] = ((await first('users', { email: { equals: `${role}@example.com` } })) ?? (await payload.create({ collection: 'users', data: { email: `${role}@example.com`, password: 'a-long-test-password', role } as never }))) as TypedUser
  for (const name of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'secret'])
    animals[name] = String(((await first('animals', { name: { equals: name } })) ?? (await payload.create({ collection: 'animals' as never, data: { name, private: name === 'secret' } as never }))).id)

  type Call = { user?: TypedUser | null; collection?: string; studbook?: string; transactionID?: PayloadRequest['transactionID'] }
  const post = async (path: string, body: Record<string, unknown>, { user = users.coordinator, collection = 'animals', studbook = 'sb1', transactionID }: Call = {}): Promise<Answer | null> => {
    const endpoint = (payload.collections[collection as never]!.config.endpoints || []).find((e) => e.path === path && e.method === 'post')
    if (!endpoint) return null
    const req = await createLocalReq({ user: (user ?? undefined) as never }, payload)
    if (user === null) req.user = null
    if (transactionID) req.transactionID = transactionID
    req.routeParams = { studbook }
    req.data = body as never
    const res = (await endpoint.handler(req)) as Response
    return { status: res.status, body: (await res.json()) as Record<string, unknown> }
  }
  const assign = async (animal: string, extra: Record<string, unknown> = {}, call: Call = {}) => (await post('/studbook/:studbook/numbers', { animal: animals[animal] ?? animal, ...extra }, call))!
  const renumberIt = async (animal: string, extra: Record<string, unknown> = {}, call: Call = {}) => (await post('/studbook/:studbook/numbers/renumber', { animal: animals[animal], ...extra }, call))!

  /** What is stored for one studbook, read with full access. */
  const stored = async (studbook: string, collection = 'studbook-numbers'): Promise<Stored[]> => {
    const { docs } = await payload.find({ collection: collection as never, where: { studbook: { equals: studbook } }, pagination: false })
    return (docs as unknown as Stored[]).map((d) => ({ id: String(d.id), animal: d.animal, number: d.number, oldNumbers: d.oldNumbers ?? [] }))
  }

  /**
   * Holds the named animal's next create or update on 'gated-numbers' just before it reaches the database, runs
   * `between`, then lets the write go on.
   */
  const whileHeld = async (animal: string, operation: 'create' | 'update' | 'access', request: () => Promise<Answer>, between: () => Promise<void>) => {
    let release!: () => void
    gate.open = new Promise<void>((resolve) => (release = resolve))
    const reached = new Promise<void>((resolve) => (gate.reached = resolve))
    gate.operation = operation
    gate.animal = animals[animal]
    const held = request()
    try {
      await reached
      await between()
    } finally {
      release()
    }
    return held
  }

  /**
   * Holds the next read of 'gated-numbers' through Payload's find, such as the endpoint's fresh read after a refused
   * write. `reached` settles when that read arrives, and `release` lets it go on. Always call `release`.
   */
  const holdNextRead = () => {
    let release!: () => void
    const open = new Promise<void>((resolve) => (release = resolve))
    let arrived!: () => void
    const reached = new Promise<void>((resolve) => (arrived = resolve))
    gate.read = { reached: arrived, open }
    return {
      reached,
      release: () => {
        gate.read = undefined
        release()
      },
    }
  }

  /** Makes the named animal's next write on 'gated-numbers' throw in an afterChange hook: the made-up error, or the one given. */
  const failAfterWrite = (animal: string, error?: unknown) => {
    gate.failAfter = animals[animal]
    gate.failWith = error
  }

  const stop = async () => {
    await payload.destroy()
    if (!given) await mongo.stop()
  }
  return { payload, mongo, users, animals, post, assign, renumberIt, stored, whileHeld, holdNextRead, failAfterWrite, stop }
}

/** One document per animal, and no number twice anywhere in the studbook, current or old. */
export function expectNoNumberTwice(docs: Stored[]) {
  const everyNumber = docs.flatMap((d) => [d.number, ...d.oldNumbers])
  expect([...everyNumber].sort()).toEqual([...new Set(everyNumber)].sort())
  expect(new Set(docs.map((d) => d.animal)).size).toBe(docs.length)
}
