import type { Access, CollectionConfig, Payload, PayloadRequest, TypedUser, Where } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { onePedigree } from '../src'
import { LOOP_MESSAGE } from '../src/integrity'
import { runContextLeakCheck } from './context-leak'
import { startPayload, usersCollection } from './helpers'

/**
 * Bulk siblings stay apart (2026-12-08). Payload runs a bulk update's documents in parallel on one request. Each test
 * here holds one sibling open inside the plugin's own read of its stored parents (the read that sees stored IDs) and
 * lets the other sibling run meanwhile. The other sibling must still be checked as its caller, must not see a hidden
 * parent, and the caller's req.context must end as it started (the Whitehat context leak check, local copy). Made-up
 * animals only.
 */
const role = (u: unknown) => (u as { role?: string } | null)?.role
const uid = (u: unknown) => (u as { id?: string } | null)?.id
const read: Access = ({ req }) =>
  role(req.user) === 'admin' ? true : ({ or: [{ visibility: { equals: 'public' } }, ...(req.user ? [{ owner: { equals: uid(req.user) } }] : [])] } as Where)
const write: Access = ({ req }) => (role(req.user) === 'admin' ? true : req.user ? ({ owner: { equals: uid(req.user) } } as Where) : false)

const RAW = 'onepedigreeRawParents'

/** What the host hooks below saw: the plugin's reads of stored parents, other reads, and saved animals. */
type Seen = { kind: 'raw'; where: string; overrideAccess: unknown } | { kind: 'read'; where: string } | { kind: 'saved'; id: string }
const seen: Seen[] = []
const waiting: { test: (s: Seen) => boolean; done: () => void }[] = []
const note = (s: Seen) => {
  seen.push(s)
  for (const w of [...waiting]) if (w.test(s)) (waiting.splice(waiting.indexOf(w), 1), w.done())
}
/** `p`, or a clear failure after 15 s instead of a test that hangs. */
async function within<T>(p: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([p, new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error(`timed out waiting for ${what}`)), 15_000)))])
  } finally {
    clearTimeout(timer)
  }
}
/** Settles once the hooks have seen something `test` accepts (already or later). */
const sawOrWait = (test: (s: Seen) => boolean, what: string): Promise<void> =>
  seen.some(test) ? Promise.resolve() : within(new Promise<void>((done) => waiting.push({ test, done })), what)

/** Holds the plugin's read of stored parents whose query names `parent`, once, until `letGo`. */
let gate: { parent: string; arrived: () => void; release: Promise<void> } | null = null
/** A host value for one record: its `dam` is set to `dam` before the plugin's checks, whatever the bulk data says. */
let hostDam: { id: string; dam: string } | null = null
const letGoAll = new Set<() => void>()
function holdRawRead(parent: string) {
  let letGo!: () => void
  const release = new Promise<void>((r) => (letGo = r))
  let arrived!: () => void
  const reached = new Promise<void>((r) => (arrived = r))
  gate = { parent, arrived, release }
  letGoAll.add(letGo)
  return { reached: within(reached, `the read naming ${parent} to be held`), letGo }
}

const animals: CollectionConfig = {
  slug: 'animals',
  access: { read, create: write, update: write, delete: write },
  hooks: {
    // Host hooks. They run before the plugin's own, and only watch or hold; they change nothing.
    beforeOperation: [
      async ({ args, operation, req }) => {
        if (operation !== 'read') return args
        const r = ((args as { req?: PayloadRequest }).req ?? req) as PayloadRequest | undefined
        const where = JSON.stringify((args as { where?: unknown }).where ?? {})
        if (!(r?.context as Record<string, unknown> | undefined)?.[RAW]) return args
        note({ kind: 'raw', where, overrideAccess: (args as { overrideAccess?: unknown }).overrideAccess })
        if (gate && where.includes(gate.parent)) {
          const g = gate
          gate = null
          g.arrived()
          await g.release
        }
        return args
      },
    ],
    beforeValidate: [
      async ({ data, originalDoc }) => {
        if (data && hostDam && String(originalDoc?.id) === hostDam.id) data.dam = hostDam.dam
        return data
      },
    ],
    afterOperation: [
      async ({ args, operation, req, result }) => {
        const r = ((args as { req?: PayloadRequest }).req ?? req) as PayloadRequest | undefined
        if (operation === 'find' && !(r?.context as Record<string, unknown> | undefined)?.[RAW]) note({ kind: 'read', where: JSON.stringify((args as { where?: unknown }).where ?? {}) })
        return result
      },
    ],
    afterChange: [
      async ({ doc }) => {
        note({ kind: 'saved', id: String(doc.id) })
        return doc
      },
    ],
  },
  fields: [
    { name: 'name', type: 'text' },
    { name: 'visibility', type: 'select', options: ['public', 'private'], defaultValue: 'public' },
    { name: 'owner', type: 'relationship', relationTo: 'users' },
    { name: 'dam', type: 'relationship', relationTo: 'animals' },
    { name: 'sire', type: 'relationship', relationTo: 'animals' },
  ],
}

let payload: Payload
let stop: () => Promise<void>
let graph: string
const users: Record<string, TypedUser> = {}
const ids: Record<string, string> = {}

/** A made-up animal, written with access overridden (test set-up). Owned by the member unless `data` says otherwise. */
const animal = async (key: string, data: Record<string, unknown> = {}) => {
  ids[key] = String((await payload.create({ collection: 'animals' as never, data: { name: key, owner: users.member!.id, ...data } as never })).id)
  return ids[key]!
}
const stored = (key: string) => payload.findByID({ collection: 'animals' as never, id: ids[key]!, depth: 0 }) as unknown as Promise<Record<string, unknown>>
const revision = async () => ((await payload.findGlobal({ slug: graph as never, depth: 0 })) as { revision?: number }).revision ?? 0
type Bulk = { docs: Record<string, unknown>[]; errors: { id: unknown; message: string }[] }

/**
 * Runs a bulk update of `keys` with `data` as `who`, on a request made by the leak check, while `during` runs. Every
 * hold is let go when `during` ends, pass or fail, so no save is left waiting.
 */
async function bulk(who: string, keys: string[], data: Record<string, unknown>, during: (req: PayloadRequest) => Promise<void>) {
  let result: Bulk | undefined
  let failed: unknown
  // Only what this bulk update does counts, not the test's own set-up.
  seen.length = 0
  const findings = await runContextLeakCheck({
    payload,
    user: users[who],
    operation: async (req) => {
      const run = payload.update({ collection: 'animals' as never, where: { id: { in: keys.map((k) => ids[k]!) } }, data: data as never, overrideAccess: false, req } as never) as unknown as Promise<Bulk>
      try {
        await during(req)
      } catch (error) {
        failed = error
      } finally {
        gate = null
        for (const go of letGoAll) go()
        letGoAll.clear()
      }
      result = await run
    },
  })
  if (failed) throw failed
  return { findings, result: result! }
}
const PASS = [{ status: 'pass', how: 'req.context was the same before and after the operation.' }]
const INVALID_DAM = 'The following field is invalid: dam'
/** The field errors a refused write names, or null when it went through. */
async function reason(run: () => Promise<unknown>): Promise<string[] | null> {
  try {
    await run()
  } catch (e) {
    return ((e as { data?: { errors?: { path: string; message: string }[] } }).data?.errors ?? []).map((x) => `${x.path}: ${x.message}`)
  }
  return null
}
const errorsOf = (r: Bulk) => r.errors.map((e) => [String(e.id), e.message] as const)

beforeAll(async () => {
  ;({ payload, stop } = await startPayload({
    collections: [usersCollection, animals],
    plugins: [onePedigree({ collection: 'animals', mode: 'mapped', fields: { label: 'name', parentage: { kind: 'role-fields', roles: { mother: 'dam', father: 'sire' } } }, hiddenRecords: 'placeholder' })],
  }))
  graph = (payload.config.custom as { onepedigree: { graphGlobal: string } }).onepedigree.graphGlobal
  for (const [name, r] of [['admin', 'admin'], ['member', 'viewer'], ['other', 'viewer']] as const)
    users[name] = (await payload.create({ collection: 'users', data: { email: `${name}@example.com`, password: 'a-long-test-password', role: r } as never })) as TypedUser
  // P is private to the other account: the member can't read it.
  await animal('P', { visibility: 'private', owner: users.other!.id })
}, 180_000)

afterAll(async () => {
  for (const go of letGoAll) go()
  await stop?.()
})

beforeEach(() => {
  seen.length = 0
  waiting.length = 0
  hostDam = null
})

describe('a bulk update with one sibling held inside its read of stored parents', () => {
  it('keeps a hidden parent hidden from the other sibling, in its result and in a read on the same request', async () => {
    const G = await animal('G1')
    const SA = await animal('SA1')
    await animal('A1', { sire: SA })
    // B's sire is the hidden P, stored by trusted set-up.
    await animal('B1', { sire: ids.P })
    const graphBefore = await revision()
    const hold = holdRawRead(SA)
    let sideRead: unknown
    const { findings, result } = await bulk('member', ['A1', 'B1'], { dam: G }, async (req) => {
      await hold.reached
      // While A is held with its stored-parent read open, B is checked, saved and read back.
      await sawOrWait((s) => s.kind === 'saved' && s.id === ids.B1, 'B to be saved')
      sideRead = await payload.findByID({ collection: 'animals' as never, id: ids.B1!, depth: 0, overrideAccess: false, req } as never)
    })
    expect(findings).toEqual(PASS)
    expect(errorsOf(result)).toEqual([])
    expect(result.docs).toHaveLength(2)
    expect(JSON.stringify(result.docs)).not.toContain(ids.P)
    expect(JSON.stringify(sideRead)).not.toContain(ids.P)
    expect(sideRead).toMatchObject({ dam: G, sire: { private: true } })
    // Stored as asked, and the hidden parent kept as stored. Each accepted parentage change moved the graph once.
    expect(await stored('A1')).toMatchObject({ dam: G, sire: SA })
    expect(await stored('B1')).toMatchObject({ dam: G, sire: ids.P })
    expect(await revision()).toBe(graphBefore + 2)
  })

  it('still checks the other sibling as its caller and refuses a loop in it, while saving the held one', async () => {
    const SA = await animal('SA2')
    await animal('A2', { sire: SA })
    const C = await animal('C2')
    // G is C's child, so C can't take G as its dam.
    const G = await animal('G2', { dam: C })
    const graphBefore = await revision()
    const hold = holdRawRead(SA)
    const { findings, result } = await bulk('member', ['A2', 'C2'], { dam: G }, async () => {
      await hold.reached
      // C's own read of its stored parents ran as its caller, and its loop check looked below C, while A was held.
      await sawOrWait((s) => s.kind === 'raw' && s.where.includes(G) && !s.where.includes(SA), 'C’s read of its parents')
      await sawOrWait((s) => s.kind === 'read' && s.where.includes(C) && !s.where.includes('"id"'), 'C’s loop check')
    })
    expect(findings).toEqual(PASS)
    expect(seen.filter((s) => s.kind === 'raw').map((s) => (s as { overrideAccess: unknown }).overrideAccess)).toEqual([false, false])
    // A bulk update reports only the field. The same update of C alone names the loop.
    expect(errorsOf(result)).toEqual([[C, INVALID_DAM]])
    expect(await reason(() => payload.update({ collection: 'animals' as never, id: C, data: { dam: G } as never, overrideAccess: false, user: users.member } as never))).toEqual([
      `dam: ${LOOP_MESSAGE}`,
    ])
    expect(result.docs.map((d) => String(d.id))).toEqual([ids.A2])
    expect(await stored('A2')).toMatchObject({ dam: G, sire: SA })
    expect((await stored('C2')).dam ?? null).toBeNull()
    expect(await revision()).toBe(graphBefore + 1)
  })

  it('refuses a hidden parent for the other sibling, as its caller, while saving the held one', async () => {
    const G = await animal('G3')
    const SA = await animal('SA3')
    await animal('A3', { sire: SA })
    await animal('B3')
    const before = await stored('B3')
    const graphBefore = await revision()
    // The bulk data names the hidden P. A host hook gives A a readable dam instead, so A goes on to its read of
    // stored parents and is held there, while B, sent P as its dam, is checked.
    hostDam = { id: ids.A3!, dam: G }
    const hold = holdRawRead(SA)
    const { findings, result } = await bulk('member', ['A3', 'B3'], { dam: ids.P }, async () => {
      await hold.reached
      // B's reference check asked, as the member, whether P can be read, while A was held.
      await sawOrWait((s) => s.kind === 'read' && s.where.includes(ids.P!) && !s.where.includes(SA), 'B’s reference check')
    })
    expect(findings).toEqual(PASS)
    expect(seen.filter((s) => s.kind === 'raw').map((s) => (s as { overrideAccess: unknown }).overrideAccess)).toEqual([false])
    // A bulk update reports only the field. The same update of B alone names the reason, the same as for a missing record.
    expect(errorsOf(result)).toEqual([[ids.B3, INVALID_DAM]])
    expect(await reason(() => payload.update({ collection: 'animals' as never, id: ids.B3!, data: { dam: ids.P } as never, overrideAccess: false, user: users.member } as never))).toEqual([
      expect.stringMatching(/^dam: .*does not exist or you cannot access/),
    ])
    expect(result.docs.map((d) => String(d.id))).toEqual([ids.A3])
    expect(JSON.stringify(result.docs)).not.toContain(ids.P)
    expect(await stored('A3')).toMatchObject({ dam: G, sire: SA })
    expect(await stored('B3')).toEqual(before)
    expect(await revision()).toBe(graphBefore + 1)
  })

  it('refuses the same bulk update from an account that may not write these animals, and writes nothing', async () => {
    const G = await animal('G4')
    await animal('A4')
    await animal('B4')
    const before = [await stored('A4'), await stored('B4')]
    const graphBefore = await revision()
    // Signed out: refused outright.
    await expect(payload.update({ collection: 'animals' as never, where: { id: { in: [ids.A4, ids.B4] } }, data: { dam: G } as never, overrideAccess: false } as never)).rejects.toMatchObject({ status: 403 })
    // Another account: its write access matches none of them, so nothing is updated.
    const { findings, result } = await bulk('other', ['A4', 'B4'], { dam: G }, async () => {})
    expect(findings).toEqual(PASS)
    expect(result.docs).toEqual([])
    expect([await stored('A4'), await stored('B4')]).toEqual(before)
    expect(await revision()).toBe(graphBefore)
    expect(seen.filter((s) => s.kind === 'saved')).toEqual([])
  })
})
