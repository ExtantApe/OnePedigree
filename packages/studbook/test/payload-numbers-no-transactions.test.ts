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
})
