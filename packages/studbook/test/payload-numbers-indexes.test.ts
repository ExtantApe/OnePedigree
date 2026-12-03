import type { Payload } from 'payload'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { studbookNumberIndexProblem } from '../src/payload.js'
import { numbers, startNumbering } from './numbers-harness.js'

// The number collection's config declares both unique indexes here, and the database is started so that it never
// builds them (the adapter's ensureIndexes off and mongoose's autoIndex off). What counts is what the database has.
type Harness = Awaited<ReturnType<typeof startNumbering>>
let h: Harness
let later: Harness | undefined
beforeAll(async () => {
  h = await startNumbering({ transactions: true, ensureIndexes: false, autoIndex: false })
})
afterAll(async () => {
  await later?.stop()
  await h?.stop()
})
afterEach(() => {
  vi.restoreAllMocks()
})

type Native = { createIndex: (keys: object, options?: object) => Promise<string>; dropIndexes: () => Promise<unknown> }
const model = (p: Payload, slug: string) => (p.db as unknown as { collections: Record<string, { collection: Native; ensureIndexes: () => Promise<void>; init: () => Promise<unknown> }> }).collections[slug]!
const logged = (p: Payload) => {
  const spy = vi.spyOn(p.logger, 'error').mockImplementation(() => undefined)
  return () => spy.mock.calls.map((c) => (typeof c[0] === 'string' ? c[0] : JSON.stringify(c[0]))).join('\n')
}

describe('studbook numbering and the indexes the database really has (real Payload)', () => {
  it('refuses with a 500 and writes nothing when the config declares the indexes and the database never built them', async () => {
    const declared = h.payload.collections['studbook-numbers' as never]!.config.indexes
    expect(declared).toHaveLength(2)
    expect(declared.every((i) => i.unique === true)).toBe(true)
    const log = logged(h.payload)

    const first = await h.assign('a', {}, { studbook: 'unbuilt' })
    expect(first.status).toBe(500)
    expect(first.body.error).toMatch(/unique indexes/)
    expect(await h.stored('unbuilt')).toEqual([])
    expect(log()).toMatch(/collection "studbook-numbers" has no unique index on \(studbook, number\) and \(studbook, animal\) in the database/)
    expect(log()).toMatch(/ensureIndexes on/)
    expect(log()).toMatch(/No number was written/)

    await h.payload.create({ collection: 'studbook-numbers' as never, data: { studbook: 'unbuilt', animal: h.animals.a, number: '1' } as never })
    const before = await h.stored('unbuilt')
    expect((await h.renumberIt('a', {}, { studbook: 'unbuilt' })).status).toBe(500)
    expect((await h.assign('b', {}, { studbook: 'unbuilt' })).status).toBe(500)
    expect(await h.stored('unbuilt')).toEqual(before)
    // Whether an animal can be seen is still answered first.
    expect((await h.assign('secret', {}, { studbook: 'unbuilt' })).status).toBe(404)
  })

  it('does not count a partial unique index, and numbers once both real indexes are built by hand', async () => {
    const bare = { collection: 'bare-animals', studbook: 'by-hand' }
    const native = model(h.payload, 'bare-numbers').collection
    await native.createIndex({ studbook: 1, number: 1 }, { unique: true, partialFilterExpression: { number: { $gt: '5' } } })
    await native.createIndex({ studbook: 1, animal: 1 }, { unique: true })
    const log = logged(h.payload)
    const refused = await h.assign('a', {}, bare)
    expect(refused.status).toBe(500)
    expect(await h.stored('by-hand', 'bare-numbers')).toEqual([])
    expect(log()).toMatch(/has no unique index on \(studbook, number\) in the database/)
    expect(log()).not.toMatch(/\(studbook, animal\)/)

    await native.dropIndexes()
    await native.createIndex({ studbook: 1, animal: 1 }, { unique: true })
    await native.createIndex({ studbook: 1, number: 1 }, { unique: true })
    expect(await h.assign('a', {}, bare)).toMatchObject({ status: 201, body: { studbookNumber: '1' } })
    expect(await h.stored('by-hand', 'bare-numbers')).toMatchObject([{ animal: h.animals.a, number: '1' }])
  })

  it('names the stored duplicates in the server log only, and numbers again once they are cleared and the indexes built', async () => {
    const studbook = 'doubled'
    const create = (animal: string, number: string) => h.payload.create({ collection: 'studbook-numbers' as never, data: { studbook, animal: h.animals[animal], number } as never })
    await create('a', '7')
    const second = await create('b', '7')
    await create('c', '8')
    const twice = await create('c', '9')
    const before = await h.stored(studbook)
    const log = logged(h.payload)

    const refused = await h.assign('d', {}, { studbook })
    expect(refused.status).toBe(500)
    expect(refused.body).toEqual({ error: 'Studbook numbering is not set up: the number collection needs its unique indexes' })
    expect(await h.stored(studbook)).toEqual(before)
    expect(log()).toMatch(/can't build them while duplicates are stored/)
    expect(log()).toContain('studbook "doubled" stores number "7" 2 times')
    expect(log()).toContain(`studbook "doubled" stores animal "${h.animals.c}" 2 times`)
    expect(log()).toMatch(/Clear the duplicates first/)

    // Asking the database to build the indexes now fails with its own duplicate-key error, and numbering stays refused.
    await expect(model(h.payload, 'studbook-numbers').ensureIndexes()).rejects.toThrow(/E11000/)
    expect((await h.renumberIt('a', {}, { studbook })).status).toBe(500)
    expect(await h.stored(studbook)).toEqual(before)
    expect(await studbookNumberIndexProblem(h.payload, numbers)).toMatch(/duplicates are stored/)

    await h.payload.delete({ collection: 'studbook-numbers' as never, id: second.id, overrideAccess: true })
    await h.payload.delete({ collection: 'studbook-numbers' as never, id: twice.id, overrideAccess: true })
    await model(h.payload, 'studbook-numbers').ensureIndexes()
    expect(await studbookNumberIndexProblem(h.payload, numbers)).toBeNull()
    expect(await h.assign('d', {}, { studbook })).toMatchObject({ status: 201, body: { studbookNumber: '9' } })
  })

  it('refuses after a start with ensureIndexes off when a stored duplicate kept the database from building the index', async () => {
    // A database that already holds one number twice, written while it had no indexes at all.
    const database = 'doubled-before-start'
    const seed = await startNumbering({ transactions: true, ensureIndexes: false, autoIndex: false, mongo: h.mongo, database })
    await seed.payload.create({ collection: 'studbook-numbers' as never, data: { studbook: 'sb1', animal: seed.animals.a, number: '4' } as never })
    await seed.payload.create({ collection: 'studbook-numbers' as never, data: { studbook: 'sb1', animal: seed.animals.b, number: '4' } as never })
    await seed.stop()

    // The adapter's defaults: ensureIndexes off, and mongoose builds indexes in the background and keeps quiet when
    // one fails. The server starts without a word.
    later = await startNumbering({ transactions: true, ensureIndexes: false, mongo: h.mongo, database })
    await model(later.payload, 'studbook-numbers')
      .init()
      .catch(() => undefined)
    const before = await later.stored('sb1')
    expect(before).toHaveLength(2)
    const log = logged(later.payload)
    const refused = await later.assign('c')
    expect(refused.status).toBe(500)
    expect(refused.body.error).toMatch(/unique indexes/)
    expect(await later.stored('sb1')).toEqual(before)
    expect(log()).toMatch(/has no unique index on \(studbook, number\) in the database/)
    expect(log()).toContain('studbook "sb1" stores number "4" 2 times')
    expect(log()).not.toMatch(/E11000/)

    // The index covers the whole collection, so a studbook with no duplicate of its own is refused as well.
    const elsewhere = await later.assign('c', {}, { studbook: 'no-duplicates-here' })
    expect(elsewhere.status).toBe(500)
    expect(elsewhere.body.error).toMatch(/unique indexes/)
    expect(await later.stored('no-duplicates-here')).toEqual([])
    expect(await later.stored('sb1')).toEqual(before)
  })

  it('counts a database it cannot list indexes for as missing them, unless the host answers an exact true', async () => {
    const other = { db: { name: 'another-database' } } as unknown as Payload
    expect(await studbookNumberIndexProblem(other, numbers)).toMatch(/can't be checked for its two unique indexes on this database/)
    const asked: unknown[] = []
    for (const answer of [false, 'yes', 1, undefined]) {
      const problem = await studbookNumberIndexProblem(other, { ...numbers, indexesInDatabase: ((args: unknown) => (asked.push(args), answer)) as never })
      expect(problem).toMatch(/indexesInDatabase/)
    }
    expect(asked).toHaveLength(4)
    expect(asked[0]).toEqual({ payload: other, collection: 'studbook-numbers' })
    const throws = () => {
      throw new Error('made-up failure')
    }
    expect(await studbookNumberIndexProblem(other, { ...numbers, indexesInDatabase: throws })).toMatch(/indexesInDatabase/)
    expect(await studbookNumberIndexProblem(other, { ...numbers, indexesInDatabase: async () => true })).toBeNull()
    // On MongoDB the host is never asked: the database's own answer stands.
    const never = vi.fn(() => true)
    expect(await studbookNumberIndexProblem(h.payload, { ...numbers, collection: 'half-numbers', indexesInDatabase: never })).toMatch(/no unique index/)
    expect(never).not.toHaveBeenCalled()
  })
})
