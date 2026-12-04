import { commitTransaction, createLocalReq, initTransaction } from 'payload'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { expectNoNumberTwice, startNumbering } from './numbers-harness.js'

let h: Awaited<ReturnType<typeof startNumbering>>
beforeAll(async () => {
  h = await startNumbering({ transactions: true })
})
afterAll(async () => {
  await h?.stop()
})

const ROUNDS = 5
const everyone = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']
const gated = (studbook: string) => ({ collection: 'gated-animals', studbook })

describe('studbook numbering endpoints (real Payload)', () => {
  it('gives the next permanent number, a T number, or a given unused number such as the international one', async () => {
    expect((await h.assign('a')).body).toMatchObject({ studbookNumber: '1' })
    expect((await h.assign('b', { temporary: true })).body).toMatchObject({ studbookNumber: 'T1' })
    expect((await h.assign('c', { number: '512' })).status).toBe(201)
    expect((await h.assign('d')).body).toMatchObject({ studbookNumber: '513' })
  })

  it('never gives a number held by an animal this reader cannot see', async () => {
    await h.payload.create({ collection: 'studbook-numbers' as never, data: { studbook: 'sb1', animal: h.animals.secret, number: '514' } as never })
    const r = await h.assign('e')
    expect(r.body).toMatchObject({ studbookNumber: '515' })
    expect(JSON.stringify(r.body)).not.toContain(h.animals.secret!)
  })

  it('refuses: a reader without write access (403), anonymous, private or unknown animals (404), and bad or taken numbers', async () => {
    const before = await h.stored('sb1')
    expect((await h.assign('f', {}, { user: h.users.member })).status).toBe(403)
    expect((await h.assign('f', {}, { user: null })).status).toBe(404)
    expect((await h.assign('secret')).status).toBe(404)
    expect((await h.assign('not-an-animal')).status).toBe(404)
    expect((await h.assign('f', { number: '01' })).status).toBe(400)
    expect((await h.assign('f', { number: '1' })).status).toBe(409)
    expect((await h.assign('a')).status).toBe(409)
    expect((await h.post('/studbook/:studbook/numbers', {}))!.status).toBe(400)
    expect(await h.stored('sb1')).toEqual(before)
  })

  it('renumbers: confirms a T number to the next permanent one, keeps the old one, and never gives an old number again', async () => {
    const r = await h.renumberIt('b')
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ studbookNumber: '516', oldNumbers: ['T1'] })
    expect((await h.assign('f', { number: 'T1' })).status).toBe(409)
    expect((await h.assign('f', { temporary: true })).body).toMatchObject({ studbookNumber: 'T2' })
    const moved = await h.renumberIt('a', { to: '600' })
    expect(moved.body).toMatchObject({ studbookNumber: '600', oldNumbers: ['1'] })
    expect((moved.body.notices as string[])[0]).toMatch(/permanent number/)
    expect((await h.renumberIt('c', { to: '1' })).status).toBe(409)
    expect((await h.renumberIt('g')).status).toBe(409)
    expect((await h.renumberIt('c', {}, { user: h.users.member })).status).toBe(403)
    expectNoNumberTwice(await h.stored('sb1'))
  })

  it('refuses with a 500 and writes nothing when the number collection lacks either unique index', async () => {
    for (const kind of ['bare', 'half']) {
      const first = await h.assign('a', {}, { collection: `${kind}-animals` })
      expect(first.status).toBe(500)
      expect(first.body.error).toMatch(/unique indexes/)
      await h.payload.create({ collection: `${kind}-numbers` as never, data: { studbook: 'sb1', animal: h.animals.a, number: '1' } as never })
      expect((await h.renumberIt('a', {}, { collection: `${kind}-animals` })).status).toBe(500)
      expect(await h.stored('sb1', `${kind}-numbers`)).toMatchObject([{ animal: h.animals.a, number: '1', oldNumbers: [] }])
      // Whether an animal can be seen is still answered first.
      expect((await h.assign('secret', {}, { collection: `${kind}-animals` })).status).toBe(404)
    }
  })

  it('gives eight animals numbered at the same moment eight different numbers, each answer the one stored (repeated)', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const studbook = `different-animals-${round}`
      const answers = await Promise.all(everyone.map((animal) => h.assign(animal, {}, { studbook })))
      expect(answers.map((a) => a.status)).toEqual(everyone.map(() => 201))
      const docs = await h.stored(studbook)
      expectNoNumberTwice(docs)
      expect(docs.map((d) => Number(d.number)).sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
      for (const [i, animal] of everyone.entries()) expect(docs.find((d) => d.animal === h.animals[animal])!.number).toBe(answers[i]!.body.studbookNumber)
    }
  })

  it('numbers one animal once when it is given different numbers at the same moment (repeated)', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const studbook = `one-animal-${round}`
      const answers = await Promise.all([h.assign('a', { number: '10' }, { studbook }), h.assign('a', { number: '20' }, { studbook }), h.assign('a', {}, { studbook }), h.assign('a', { temporary: true }, { studbook })])
      const given = answers.filter((a) => a.status === 201)
      expect(given).toHaveLength(1)
      expect(answers.filter((a) => a.status === 409)).toHaveLength(3)
      const docs = await h.stored(studbook)
      expect(docs).toMatchObject([{ animal: h.animals.a, number: given[0]!.body.studbookNumber, oldNumbers: [] }])
    }
  })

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
      // Every number a caller was told is in the stored history, and the stored document is one caller's whole answer.
      expect([docs[0]!.number, ...docs[0]!.oldNumbers].sort()).toEqual(['1', ...answered].sort())
      expect(answers.filter((a) => a.body.studbookNumber === docs[0]!.number && JSON.stringify(a.body.oldNumbers) === JSON.stringify(docs[0]!.oldNumbers))).toHaveLength(1)
      // Each answer's old numbers are the stored history up to that answer's own number.
      const history = [...docs[0]!.oldNumbers, docs[0]!.number]
      for (const a of answers) expect(a.body.oldNumbers).toEqual(history.slice(0, history.indexOf(String(a.body.studbookNumber))))
    }
  })

  it('gives different numbers to assigns and renumbers made at the same moment (repeated)', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const studbook = `together-${round}`
      expect((await h.assign('a', {}, { studbook })).body).toMatchObject({ studbookNumber: '1' })
      expect((await h.assign('b', { temporary: true }, { studbook })).body).toMatchObject({ studbookNumber: 'T1' })
      const asked = ['c', 'a', 'd', 'b', 'e', 'f']
      const answers = await Promise.all([
        h.assign('c', {}, { studbook }),
        h.renumberIt('a', {}, { studbook }),
        h.assign('d', {}, { studbook }),
        h.renumberIt('b', {}, { studbook }),
        h.assign('e', { temporary: true }, { studbook }),
        h.assign('f', {}, { studbook }),
      ])
      expect(answers.map((a) => a.status)).toEqual([201, 200, 201, 200, 201, 201])
      const docs = await h.stored(studbook)
      expect(docs).toHaveLength(6)
      expectNoNumberTwice(docs)
      for (const [i, animal] of asked.entries()) {
        const doc = docs.find((d) => d.animal === h.animals[animal])!
        expect({ studbookNumber: doc.number, oldNumbers: doc.oldNumbers }).toEqual({ studbookNumber: answers[i]!.body.studbookNumber, oldNumbers: answers[i]!.body.oldNumbers })
      }
      expect(docs.find((d) => d.animal === h.animals.a)!.oldNumbers).toEqual(['1'])
      expect(docs.find((d) => d.animal === h.animals.b)!.oldNumbers).toEqual(['T1'])
    }
  })

  it('gives different numbers to four assigns and a renumber made at the same moment inside one outer transaction (repeated)', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const studbook = `one-transaction-${round}`
      expect((await h.assign('e', {}, { studbook })).body).toMatchObject({ studbookNumber: '1' })
      const outer = await createLocalReq({ user: h.users.coordinator as never }, h.payload)
      expect(await initTransaction(outer)).toBe(true)
      const call = { studbook, transactionID: outer.transactionID }
      const asked = ['a', 'b', 'c', 'd', 'e']
      const answers = await Promise.all([h.assign('a', {}, call), h.assign('b', {}, call), h.assign('c', {}, call), h.assign('d', {}, call), h.renumberIt('e', {}, call)])
      expect(answers.map((a) => a.status)).toEqual([201, 201, 201, 201, 200])
      expect(answers.map((a) => Number(a.body.studbookNumber)).sort()).toEqual([2, 3, 4, 5, 6])
      // Nothing is stored for anyone else until the caller commits.
      expect(await h.stored(studbook)).toMatchObject([{ animal: h.animals.e, number: '1', oldNumbers: [] }])
      await commitTransaction(outer)
      const docs = await h.stored(studbook)
      expect(docs).toHaveLength(5)
      expectNoNumberTwice(docs)
      for (const [i, animal] of asked.entries()) expect(docs.find((d) => d.animal === h.animals[animal])!.number).toBe(answers[i]!.body.studbookNumber)
      expect(docs.find((d) => d.animal === h.animals.e)!.oldNumbers).toEqual(['1'])
    }
  })

  it('takes the next number when another writer takes its number between its read and its write', async () => {
    const studbook = 'taken-in-between'
    expect((await h.assign('a', {}, gated(studbook))).body).toMatchObject({ studbookNumber: '1' })
    // g reads the numbers, picks 2 and is held before its write. Another writer stores 2 for h. g's write is then
    // refused by the database, and g reads again.
    const g = await h.whileHeld('g', 'create', () => h.assign('g', {}, gated(studbook)), async () => {
      await h.payload.create({ collection: 'gated-numbers' as never, data: { studbook, animal: h.animals.h, number: '2' } as never })
    })
    expect(g).toMatchObject({ status: 201, body: { studbookNumber: '3' } })
    const docs = await h.stored(studbook, 'gated-numbers')
    expectNoNumberTwice(docs)
    expect(docs.map((d) => [d.animal, d.number]).sort()).toEqual([[h.animals.a, '1'], [h.animals.h, '2'], [h.animals.g, '3']].sort())
  })

  it('answers 409 and stores one document when another writer numbers the same animal between its read and its write', async () => {
    const studbook = 'same-animal-in-between'
    const g = await h.whileHeld('g', 'create', () => h.assign('g', {}, gated(studbook)), async () => {
      await h.payload.create({ collection: 'gated-numbers' as never, data: { studbook, animal: h.animals.g, number: '40' } as never })
    })
    expect(g.status).toBe(409)
    expect(g.body.error).toMatch(/already has a studbook number/)
    expect(await h.stored(studbook, 'gated-numbers')).toMatchObject([{ animal: h.animals.g, number: '40', oldNumbers: [] }])
  })

  it('renumbers from a fresh read when another writer renumbers the same animal between its read and its write', async () => {
    const studbook = 'renumbered-in-between'
    expect((await h.assign('g', {}, gated(studbook))).body).toMatchObject({ studbookNumber: '1' })
    const [doc] = await h.stored(studbook, 'gated-numbers')
    // g's renumber reads { 1, [] }, picks 2 and is held. Another writer moves g to 70. The held write would have put
    // { 2, [1] } over it and lost 70; the database refuses it, and the renumber starts again from { 70, [1] }.
    // Held once in the access check, before Payload reads the document for the update, and once just before the write.
    let g = await h.whileHeld('g', 'access', () => h.renumberIt('g', {}, gated(studbook)), async () => {
      await h.payload.update({ collection: 'gated-numbers' as never, id: doc!.id, data: { number: '70', oldNumbers: ['1'] } as never, overrideAccess: true })
    })
    expect(g).toMatchObject({ status: 200, body: { studbookNumber: '71', oldNumbers: ['1', '70'] } })
    expect(await h.stored(studbook, 'gated-numbers')).toMatchObject([{ animal: h.animals.g, number: '71', oldNumbers: ['1', '70'] }])
    g = await h.whileHeld('g', 'update', () => h.renumberIt('g', {}, gated(studbook)), async () => {
      await h.payload.update({ collection: 'gated-numbers' as never, id: doc!.id, data: { number: '80', oldNumbers: ['1', '70', '71'] } as never, overrideAccess: true })
    })
    expect(g).toMatchObject({ status: 200, body: { studbookNumber: '81', oldNumbers: ['1', '70', '71', '80'] } })
    expect(await h.stored(studbook, 'gated-numbers')).toMatchObject([{ animal: h.animals.g, number: '81', oldNumbers: ['1', '70', '71', '80'] }])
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

  it('answers 200 with one more move, and no 409, when its held renumber is refused and another writer makes the same move before its next read', async () => {
    const studbook = 'same-move-in-between'
    expect((await h.assign('g', {}, gated(studbook))).body).toMatchObject({ studbookNumber: '1' })
    const [doc] = await h.stored(studbook, 'gated-numbers')
    // The same overlap that answers 409 with transactions off. g's renumber reads { 1, [] }, picks 2 and is held before
    // its write. Another writer stores 2 for h, and the database refuses g's write. The read that follows is held too:
    // the other writer takes h's document away and moves g to 2 itself. With transactions on, the refused write starts
    // the renumber again, so that read is the start of a new try: it finds g at { 2, [1] } and moves it once more.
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
    expect(g.status).toBe(200)
    expect(g.body).toMatchObject({ animal: h.animals.g, studbookNumber: '3', oldNumbers: ['1', '2'] })
    expect(g.body.error).toBeUndefined()
    expect(JSON.stringify(g.body)).not.toMatch(/The number collection refused a write as a duplicate/)
    const docs = await h.stored(studbook, 'gated-numbers')
    expect(docs).toHaveLength(1)
    expect(docs).toMatchObject([{ id: doc!.id, animal: h.animals.g, number: '3', oldNumbers: ['1', '2'] }])
    expectNoNumberTwice(docs)
    expect(quiet).not.toHaveBeenCalled()
    quiet.mockRestore()
  })

  it('stores nothing and passes the error on when a host hook throws after the write, with transactions on', async () => {
    const studbook = 'hook-fails-after'
    h.failAfterWrite('g')
    await expect(h.assign('g', {}, gated(studbook))).rejects.toThrow(/made-up host hook/)
    expect(await h.stored(studbook, 'gated-numbers')).toEqual([])
    expect((await h.assign('g', {}, gated(studbook))).body).toMatchObject({ studbookNumber: '1' })
    h.failAfterWrite('g')
    await expect(h.renumberIt('g', {}, gated(studbook))).rejects.toThrow(/made-up host hook/)
    expect(await h.stored(studbook, 'gated-numbers')).toMatchObject([{ animal: h.animals.g, number: '1', oldNumbers: [] }])
  })

  it('offers no renumbering when old numbers have nowhere to be kept', () => {
    const paths = (h.payload.collections['plain-animals' as never]!.config.endpoints || []).map((e) => e.path).filter((p) => p.startsWith('/studbook'))
    expect(paths).toEqual(['/studbook/:studbook/numbers'])
  })
})

