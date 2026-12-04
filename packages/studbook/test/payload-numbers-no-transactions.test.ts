import { ValidationError } from 'payload'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { expectNoNumberTwice, startNumbering } from './numbers-harness.js'

// The same endpoints on a database connection with transactions turned off, where a renumber can't lean on a write
// conflict: only the unique indexes, the one-at-a-time queue and the look after each write are left.
let h: Awaited<ReturnType<typeof startNumbering>>
beforeAll(async () => {
  h = await startNumbering({ transactions: false })
})
afterAll(async () => {
  await h?.stop()
})

const ROUNDS = 5
const gated = (studbook: string) => ({ collection: 'gated-animals', studbook })

describe('studbook numbering endpoints with database transactions off (real Payload)', () => {
  it('keeps every number when one animal is renumbered four times at the same moment (repeated)', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const studbook = `renumber-one-${round}`
      expect((await h.assign('a', {}, { studbook })).body).toMatchObject({ studbookNumber: '1' })
      const answers = await Promise.all([h.renumberIt('a', {}, { studbook }), h.renumberIt('a', { to: '50' }, { studbook }), h.renumberIt('a', {}, { studbook }), h.renumberIt('a', { to: '60' }, { studbook })])
      expect(answers.map((a) => a.status)).toEqual([200, 200, 200, 200])
      const answered = answers.map((a) => String(a.body.studbookNumber))
      expect(new Set(answered).size).toBe(4)
      const docs = await h.stored(studbook)
      expect(docs).toHaveLength(1)
      expectNoNumberTwice(docs)
      expect([docs[0]!.number, ...docs[0]!.oldNumbers].sort()).toEqual(['1', ...answered].sort())
      const history = [...docs[0]!.oldNumbers, docs[0]!.number]
      for (const a of answers) expect(a.body.oldNumbers).toEqual(history.slice(0, history.indexOf(String(a.body.studbookNumber))))
    }
  })

  it('gives different numbers to assigns and renumbers made at the same moment, one animal asked twice (repeated)', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const studbook = `together-${round}`
      expect((await h.assign('a', {}, { studbook })).body).toMatchObject({ studbookNumber: '1' })
      const answers = await Promise.all([h.assign('b', {}, { studbook }), h.renumberIt('a', {}, { studbook }), h.assign('c', { number: '30' }, { studbook }), h.assign('c', { number: '31' }, { studbook }), h.assign('d', {}, { studbook })])
      expect(answers.map((a) => a.status).sort()).toEqual([200, 201, 201, 201, 409])
      expect([answers[2]!.status, answers[3]!.status].sort()).toEqual([201, 409])
      const docs = await h.stored(studbook)
      expect(docs).toHaveLength(4)
      expectNoNumberTwice(docs)
      const asked = ['b', 'a', 'c', 'c', 'd']
      for (const [i, animal] of asked.entries()) if (answers[i]!.status !== 409) expect(docs.find((d) => d.animal === h.animals[animal])!.number).toBe(answers[i]!.body.studbookNumber)
    }
  })

  it('takes the next number when another writer takes its number between its read and its write', async () => {
    const studbook = 'taken-in-between'
    const g = await h.whileHeld('g', 'create', () => h.assign('g', {}, gated(studbook)), async () => {
      await h.payload.create({ collection: 'gated-numbers' as never, data: { studbook, animal: h.animals.h, number: '1' } as never })
    })
    expect(g).toMatchObject({ status: 201, body: { studbookNumber: '2' } })
    const docs = await h.stored(studbook, 'gated-numbers')
    expectNoNumberTwice(docs)
    expect(docs).toHaveLength(2)
  })

  it('gives a first number back when another animal took it and moved off it between the read and the write', async () => {
    const studbook = 'freed-before-assign'
    // g reads no numbers, picks 1 and is held. Another writer gives h number 1, then moves h to 2 with 1 kept as old.
    // The index entry for 1 is gone, so the database takes g's write. The look after the write finds 1 among h's old
    // numbers, and g gives it back.
    const g = await h.whileHeld('g', 'create', () => h.assign('g', {}, gated(studbook)), async () => {
      const made = await h.payload.create({ collection: 'gated-numbers' as never, data: { studbook, animal: h.animals.h, number: '1' } as never })
      await h.payload.update({ collection: 'gated-numbers' as never, id: made.id, data: { number: '2', oldNumbers: ['1'] } as never })
    })
    expect(g).toMatchObject({ status: 201, body: { studbookNumber: '3' } })
    const docs = await h.stored(studbook, 'gated-numbers')
    expectNoNumberTwice(docs)
    expect(docs.map((d) => [d.animal, d.number, d.oldNumbers]).sort()).toEqual([[h.animals.h, '2', ['1']], [h.animals.g, '3', []]].sort())
  })

  it('steps a renumber back when another animal took its new number and moved off it between the read and the write', async () => {
    const studbook = 'freed-before-renumber'
    expect((await h.assign('g', {}, gated(studbook))).body).toMatchObject({ studbookNumber: '1' })
    // g's renumber reads, picks 2 and is held. Another writer gives h number 2 and moves h to 3. g's write to 2 is
    // taken by the database, found among h's old numbers, and undone. The next try takes 4, and 2 stays h's alone.
    const moved = await h.whileHeld('g', 'update', () => h.renumberIt('g', {}, gated(studbook)), async () => {
      const made = await h.payload.create({ collection: 'gated-numbers' as never, data: { studbook, animal: h.animals.h, number: '2' } as never })
      await h.payload.update({ collection: 'gated-numbers' as never, id: made.id, data: { number: '3', oldNumbers: ['2'] } as never })
    })
    expect(moved).toMatchObject({ status: 200, body: { studbookNumber: '4', oldNumbers: ['1'] } })
    let docs = await h.stored(studbook, 'gated-numbers')
    expectNoNumberTwice(docs)
    expect(docs.find((d) => d.animal === h.animals.g)).toMatchObject({ number: '4', oldNumbers: ['1'] })

    // The same with a number the caller named: it is refused, and the animal is left exactly as it was.
    const hDoc = docs.find((d) => d.animal === h.animals.h)!
    const named = await h.whileHeld('g', 'update', () => h.renumberIt('g', { to: '90' }, gated(studbook)), async () => {
      await h.payload.update({ collection: 'gated-numbers' as never, id: hDoc.id, data: { number: '90', oldNumbers: ['2', '3'] } as never })
      await h.payload.update({ collection: 'gated-numbers' as never, id: hDoc.id, data: { number: '91', oldNumbers: ['2', '3', '90'] } as never })
    })
    expect(named.status).toBe(409)
    expect(named.body.error).toMatch(/90 has already been used/)
    docs = await h.stored(studbook, 'gated-numbers')
    expectNoNumberTwice(docs)
    expect(docs.find((d) => d.animal === h.animals.g)).toMatchObject({ number: '4', oldNumbers: ['1'] })
    expect(docs.find((d) => d.animal === h.animals.h)).toMatchObject({ number: '91', oldNumbers: ['2', '3', '90'] })
  })

  it('answers 409, and no stored-anyway 201, when another writer gives the same animal the same number between its read and its write', async () => {
    const studbook = 'same-number-in-between'
    // g reads no numbers, picks 1 and is held. Another writer stores 1 for g. The database refuses g's write as a
    // duplicate, and the fresh read shows g with number 1: stored by the other writer, so this request stored nothing.
    const quiet = vi.spyOn(h.payload.logger, 'error').mockImplementation(() => undefined)
    const g = await h.whileHeld('g', 'create', () => h.assign('g', {}, gated(studbook)), async () => {
      await h.payload.create({ collection: 'gated-numbers' as never, data: { studbook, animal: h.animals.g, number: '1' } as never })
    })
    expect(g.status).toBe(409)
    expect(g.body).toEqual({ error: "The number collection refused a write as a duplicate, and this animal already holds the number this request meant to give it. Either another request stored it at the same moment, or a hook of yours refused its own write to the number collection after this request stored it. Read the animal's current number before trying again." })
    expect(await h.stored(studbook, 'gated-numbers')).toMatchObject([{ animal: h.animals.g, number: '1', oldNumbers: [] }])
    expect(quiet).not.toHaveBeenCalled()
    quiet.mockRestore()
  })

  it('answers 409, and no stored-anyway 200, when its renumber is refused as a duplicate and another writer makes the same move before its fresh read', async () => {
    const studbook = 'same-move-in-between'
    expect((await h.assign('g', {}, gated(studbook))).body).toMatchObject({ studbookNumber: '1' })
    const [doc] = await h.stored(studbook, 'gated-numbers')
    // g's renumber reads { 1, [] }, picks 2 and is held before its write. Another writer stores 2 for h, so the
    // database refuses g's write as a duplicate. The fresh read that follows is held too: the other writer takes h's
    // document away and moves g to 2 itself. The read then shows g as this request meant to leave it, by another's hand.
    const quiet = vi.spyOn(h.payload.logger, 'error').mockImplementation(() => undefined)
    let read: ReturnType<typeof h.holdNextRead> | undefined
    let armed!: (other: { id: string }) => void
    const whenArmed = new Promise<{ id: string }>((resolve) => (armed = resolve))
    const request = h.whileHeld('g', 'update', () => h.renumberIt('g', {}, gated(studbook)), async () => {
      const other = await h.payload.create({ collection: 'gated-numbers' as never, data: { studbook, animal: h.animals.h, number: '2' } as never })
      read = h.holdNextRead()
      armed(other as unknown as { id: string })
    })
    try {
      const other = await whenArmed
      await read!.reached
      await h.payload.delete({ collection: 'gated-numbers' as never, id: other.id, overrideAccess: true })
      await h.payload.update({ collection: 'gated-numbers' as never, id: doc!.id, data: { number: '2', oldNumbers: ['1'] } as never, overrideAccess: true })
    } finally {
      read?.release()
    }
    const g = await request
    expect(g.status).toBe(409)
    expect(g.body).toEqual({ error: "The number collection refused a write as a duplicate, and this animal already holds the number this request meant to give it. Either another request stored it at the same moment, or a hook of yours refused its own write to the number collection after this request stored it. Read the animal's current number before trying again." })
    expect(await h.stored(studbook, 'gated-numbers')).toMatchObject([{ id: doc!.id, animal: h.animals.g, number: '2', oldNumbers: ['1'] }])
    expect(quiet).not.toHaveBeenCalled()
    quiet.mockRestore()
  })

  it('says the number was stored, and moves the animal once, when a host hook throws after the write', async () => {
    const studbook = 'hook-fails-after'
    const quiet = vi.spyOn(h.payload.logger, 'error').mockImplementation(() => undefined)
    // With no transaction to roll back, the write is in the database by the time the hook throws.
    h.failAfterWrite('g')
    const first = await h.assign('g', {}, gated(studbook))
    expect(first).toMatchObject({ status: 201, body: { animal: h.animals.g, studbookNumber: '1', oldNumbers: [] } })
    expect((first.body.notices as string[]).join(' ')).toMatch(/was stored, but a step that runs after saving failed/)
    expect(await h.stored(studbook, 'gated-numbers')).toMatchObject([{ animal: h.animals.g, number: '1', oldNumbers: [] }])

    h.failAfterWrite('g')
    const moved = await h.renumberIt('g', {}, gated(studbook))
    expect(moved).toMatchObject({ status: 200, body: { animal: h.animals.g, studbookNumber: '2', oldNumbers: ['1'] } })
    expect((moved.body.notices as string[]).join(' ')).toMatch(/was stored, but a step that runs after saving failed/)
    expect(await h.stored(studbook, 'gated-numbers')).toMatchObject([{ animal: h.animals.g, number: '2', oldNumbers: ['1'] }])

    h.failAfterWrite('g')
    const named = await h.renumberIt('g', { to: '40' }, gated(studbook))
    expect(named).toMatchObject({ status: 200, body: { studbookNumber: '40', oldNumbers: ['1', '2'] } })
    const docs = await h.stored(studbook, 'gated-numbers')
    expect(docs).toMatchObject([{ animal: h.animals.g, number: '40', oldNumbers: ['1', '2'] }])
    expectNoNumberTwice(docs)
    expect(quiet).toHaveBeenCalledTimes(3)
    quiet.mockRestore()
  })

  it('answers 201 or 200 with the stored notice, and no 409, when a host hook raises a unique error of its own after the write was stored', async () => {
    const quiet = vi.spyOn(h.payload.logger, 'error').mockImplementation(() => undefined)
    const stored = 'This number was stored, but a step that runs after saving failed on the server. Check the record before relying on anything that step does.'
    // What a host's afterChange hook raises when its own write elsewhere meets a unique index: Payload's validation
    // error for that other collection, or the database's duplicate-key error on a field that isn't a numbering one.
    const fromAnotherCollection = () => new ValidationError({ collection: 'host-ledger', errors: [{ message: 'Value must be unique', path: 'studbook' }] })
    const onAnotherField = () => Object.assign(new Error('E11000 duplicate key error (made-up) index: entry_1'), { code: 11000, keyPattern: { entry: 1 }, keyValue: { entry: 'made-up' } })
    for (const [name, raised] of [['validation', fromAnotherCollection], ['raw', onAnotherField]] as const) {
      const studbook = `host-unique-${name}`
      h.failAfterWrite('g', raised())
      const first = await h.assign('g', {}, gated(studbook))
      expect(first.status).toBe(201)
      expect(first.body).toEqual({ animal: h.animals.g, studbookNumber: '1', oldNumbers: [], notices: [stored] })
      expect(await h.stored(studbook, 'gated-numbers')).toMatchObject([{ animal: h.animals.g, number: '1', oldNumbers: [] }])

      h.failAfterWrite('g', raised())
      const moved = await h.renumberIt('g', {}, gated(studbook))
      expect(moved.status).toBe(200)
      expect(moved.body).toEqual({ animal: h.animals.g, studbookNumber: '2', oldNumbers: ['1'], notices: ["1 was a permanent number; it is kept as an old number and won't be given again", stored] })
      const docs = await h.stored(studbook, 'gated-numbers')
      expect(docs).toMatchObject([{ animal: h.animals.g, number: '2', oldNumbers: ['1'] }])
      expectNoNumberTwice(docs)
    }
    expect(quiet).toHaveBeenCalledTimes(4)
    quiet.mockRestore()
  })

  it('answers 201 or 200 with the stored notice, and no 409, when a hook of the number collection itself raises a validation error on the studbook field', async () => {
    const quiet = vi.spyOn(h.payload.logger, 'error').mockImplementation(() => undefined)
    const stored = 'This number was stored, but a step that runs after saving failed on the server. Check the record before relying on anything that step does.'
    // The same collection and path as a real refusal, with a host rule's own wording.
    const fromTheHook = () => new ValidationError({ collection: 'gated-numbers', errors: [{ message: 'A made-up host rule failed', path: 'studbook' }] })
    const studbook = 'own-hook-validation'
    h.failAfterWrite('g', fromTheHook())
    const first = await h.assign('g', {}, gated(studbook))
    expect(first.status).toBe(201)
    expect(first.body).toEqual({ animal: h.animals.g, studbookNumber: '1', oldNumbers: [], notices: [stored] })
    expect(await h.stored(studbook, 'gated-numbers')).toMatchObject([{ animal: h.animals.g, number: '1', oldNumbers: [] }])

    h.failAfterWrite('g', fromTheHook())
    const moved = await h.renumberIt('g', {}, gated(studbook))
    expect(moved.status).toBe(200)
    expect(moved.body).toEqual({ animal: h.animals.g, studbookNumber: '2', oldNumbers: ['1'], notices: ["1 was a permanent number; it is kept as an old number and won't be given again", stored] })
    const docs = await h.stored(studbook, 'gated-numbers')
    expect(docs).toMatchObject([{ animal: h.animals.g, number: '2', oldNumbers: ['1'] }])
    expectNoNumberTwice(docs)
    expect(quiet).toHaveBeenCalledTimes(2)
    quiet.mockRestore()
  })

  it('gives a number back and numbers again when the write was stored but another document held that number before (real overlap)', async () => {
    const studbook = 'reuse-in-between'
    // g reads no numbers, picks 1 and is held. Meanwhile another animal is stored as number 9 with 1 among its old
    // numbers. The unique indexes see no clash, so g's write goes in; the look after the write finds 1 was used.
    const g = await h.whileHeld('g', 'create', () => h.assign('g', {}, gated(studbook)), async () => {
      await h.payload.create({ collection: 'gated-numbers' as never, data: { studbook, animal: h.animals.h, number: '9', oldNumbers: ['1'] } as never })
    })
    expect(g).toMatchObject({ status: 201, body: { animal: h.animals.g, studbookNumber: '10', oldNumbers: [] } })
    const docs = await h.stored(studbook, 'gated-numbers')
    expect(docs.map((d) => [d.animal, d.number, d.oldNumbers]).sort()).toEqual([[h.animals.h, '9', ['1']], [h.animals.g, '10', []]].sort())
    expectNoNumberTwice(docs)
  })

  it('answers 409 that says the number may be stored when a hook of the number collection has its own write refused as a duplicate', async () => {
    const studbook = 'hook-own-duplicate'
    const quiet = vi.spyOn(h.payload.logger, 'error').mockImplementation(() => undefined)
    // The hook's own write raises the database's duplicate-key error on the studbook and number fields, in this collection.
    const dup = Object.assign(new Error('E11000 duplicate key error collection: studbook.gated-numbers index: studbook_1_number_1 dup key: (made-up)'), { code: 11000, keyPattern: { studbook: 1, number: 1 }, keyValue: { studbook, number: '1' } })
    h.failAfterWrite('g', dup)
    const g = await h.assign('g', {}, gated(studbook))
    expect(g.status).toBe(409)
    expect(String(g.body.error)).toMatch(/hook of yours refused its own write/)
    // The request's own number is stored, which is why the text can't say nothing was stored.
    expect(await h.stored(studbook, 'gated-numbers')).toMatchObject([{ animal: h.animals.g, number: '1', oldNumbers: [] }])
    quiet.mockRestore()
  })
})
