import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { startFixture, type Ctx } from './differential.fixture'
import { guarded } from './guard-late-install.shared'

/**
 * Payload started with `disableOnInit`, a key-value store a later plugin put in place of the one OnePedigree wrapped,
 * and no email adapter. The host's database adapter is the one start point left, so it alone must put the guard on the
 * collection a later plugin added, before any operation runs. The data is written through the adapter, so no guard
 * hook runs before the checks. One start per test file.
 */
describe('guard without onInit, with a replaced key-value store', () => {
  let c: Ctx
  beforeAll(async () => {
    c = await startFixture('omit', { disableOnInit: true, replaceKv: true, rawSeed: true })
  })
  afterAll(async () => {
    await c?.stop()
  })

  it('guards a collection a later plugin added when the database starts', () => {
    expect(guarded(c, 'notes')).toBe(true)
  })

  it('answers a hidden id like a made-up id on that collection', async () => {
    for (const q of ['animal.dam', 'animal__dam', 'animal.clutch.mother']) {
      const p = await c.pair((v) => c.lf('notes', { [q]: { equals: v } }))
      expect(p.equal, `${q}: ${JSON.stringify(p)}`).toBe(true)
    }
  })
})
