import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { duplicateRefusal, refusalContext } from '../src/payload-numbers.js'
import { numbers, startNumbering } from './numbers-harness.js'

// A raw 11000 from the real MongoDB driver, on a real Payload, with made-up values. The unit tests build their
// errors by hand; this one checks the collection name that refusalContext reads off a real model matches the one
// MongoDB writes into its message.
let h: Awaited<ReturnType<typeof startNumbering>>
beforeAll(async () => {
  h = await startNumbering({ transactions: true })
})
afterAll(async () => {
  await h?.stop()
})

type Native = { insertOne: (doc: object) => Promise<unknown> }
const native = (slug: string) => (h.payload.db as unknown as { collections: Record<string, { collection: Native }> }).collections[slug]!.collection
const refuse = async (slug: string, doc: object) => {
  try {
    await native(slug).insertOne(doc)
  } catch (e) {
    return e
  }
  throw new Error('The database stored a duplicate')
}
const context = (collection: string) => refusalContext({ payload: h.payload, t: (() => '') as never }, { collection })

describe('a raw duplicate-key error from the real driver', () => {
  it('is counted for the number collection, on either unique index', async () => {
    await native('studbook-numbers').insertOne({ studbook: 'driver-1', animal: 'a1', number: '1' })
    const sameNumber = await refuse('studbook-numbers', { studbook: 'driver-1', animal: 'a2', number: '1' })
    const sameAnimal = await refuse('studbook-numbers', { studbook: 'driver-1', animal: 'a1', number: '2' })
    expect((sameNumber as { code?: number }).code).toBe(11000)
    expect(context('studbook-numbers').namespace).toBe('studbook.studbook-numbers')
    expect(duplicateRefusal(numbers, sameNumber, context('studbook-numbers'))).toBe(true)
    expect(duplicateRefusal(numbers, sameAnimal, context('studbook-numbers'))).toBe(true)
  })

  it('is not counted for another collection with the same fields', async () => {
    await native('gated-numbers').insertOne({ studbook: 'driver-2', animal: 'a1', number: '1' })
    const other = await refuse('gated-numbers', { studbook: 'driver-2', animal: 'a2', number: '1' })
    expect(duplicateRefusal(numbers, other, context('studbook-numbers'))).toBe(false)
  })
})
