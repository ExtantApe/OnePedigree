import { ValidationError } from 'payload'
import { describe, expect, it } from 'vitest'
import { duplicateRefusal, type RefusalContext } from '../src/payload-numbers.js'
import { numbers } from './numbers-harness.js'

// Which errors count as the database refusing a numbering write as a duplicate. No database is started here: the
// errors are built the way Payload's MongoDB adapter and the MongoDB driver shape them, with made-up values.
const ctx = { uniqueMessages: ['Value must be unique', 'Doit etre unique'], namespace: 'made-up-db.studbook-numbers' }
const unique = (collection: string, ...paths: string[]) => new ValidationError({ collection, errors: paths.map((path) => ({ message: 'Value must be unique', path })) })
const raw = (keyPattern: Record<string, number>, keyValue: Record<string, string>, namespace = ctx.namespace) =>
  Object.assign(new Error(`E11000 duplicate key error collection: ${namespace} index: made-up_1 dup key: (made-up)`), { code: 11000, keyPattern, keyValue })
const refused = (e: unknown, context: RefusalContext = ctx) => duplicateRefusal(numbers, e, context)

describe('duplicateRefusal', () => {
  it('counts a validation error for the number collection whose only path is the studbook field', () => {
    expect(refused(unique('studbook-numbers', 'studbook'))).toBe(true)
    // Also when another error carries it as its cause.
    expect(refused(new Error('wrapped', { cause: unique('studbook-numbers', 'studbook') }))).toBe(true)
  })

  it('does not count a validation error from another collection', () => {
    expect(refused(unique('host-ledger', 'studbook'))).toBe(false)
    expect(refused(new ValidationError({ errors: [{ message: 'Value must be unique', path: 'studbook' }] }))).toBe(false)
  })

  it('does not count a validation error a hook of the number collection raised with its own wording', () => {
    const hook = new ValidationError({ collection: 'studbook-numbers', errors: [{ message: 'A made-up host rule failed', path: 'studbook' }] })
    expect(refused(hook)).toBe(false)
    expect(refused(new Error('wrapped', { cause: hook }))).toBe(false)
    // One good message does not cover a bad one beside it, and with no known wording nothing counts.
    expect(refused(new ValidationError({ collection: 'studbook-numbers', errors: [{ message: 'Value must be unique', path: 'studbook' }, { message: 'Made up', path: 'studbook' }] }))).toBe(false)
    expect(duplicateRefusal(numbers, unique('studbook-numbers', 'studbook'))).toBe(false)
  })

  it('counts a validation error worded in the reader\'s language', () => {
    expect(refused(new ValidationError({ collection: 'studbook-numbers', errors: [{ message: 'Doit etre unique', path: 'studbook' }] }))).toBe(true)
  })

  it('does not count a raw 11000 from another collection, even on the same fields', () => {
    expect(refused(raw({ studbook: 1, number: 1 }, { studbook: 'sb1', number: '7' }, 'made-up-db.host-ledger'))).toBe(false)
    expect(refused(raw({ studbook: 1, number: 1 }, { studbook: 'sb1', number: '7' }, 'made-up-db.studbook-numbers-extra'))).toBe(false)
    expect(refused(raw({ studbook: 1, animal: 1 }, { studbook: 'sb1', animal: 'x' }), {})).toBe(false)
  })

  it('does not count a raw 11000 whose key holds more than the two index fields', () => {
    expect(refused(raw({ studbook: 1, number: 1, note: 1 }, { studbook: 'sb1', number: '7', note: 'x' }))).toBe(false)
    expect(refused(raw({ number: 1 }, { number: '7' }))).toBe(false)
  })

  it('does not count a validation error with an extra or a different path', () => {
    expect(refused(unique('studbook-numbers', 'studbook', 'note'))).toBe(false)
    expect(refused(unique('studbook-numbers', 'number'))).toBe(false)
    expect(refused(unique('studbook-numbers', ''))).toBe(false)
    expect(refused(unique('studbook-numbers'))).toBe(false)
  })

  it('counts a raw 11000 whose key names the number field', () => {
    expect(refused(raw({ studbook: 1, number: 1 }, { studbook: 'sb1', number: '7' }))).toBe(true)
    expect(refused(Object.assign(new Error('E11000 collection: made-up-db.studbook-numbers index: x'), { code: 11000, keyValue: { studbook: 'sb1', number: '7' } }))).toBe(true)
  })

  it('counts a raw 11000 whose key names the animal field', () => {
    expect(refused(raw({ studbook: 1, animal: 1 }, { studbook: 'sb1', animal: 'made-up-id' }))).toBe(true)
    expect(refused(Object.assign(new Error('E11000 collection: made-up-db.studbook-numbers index: x'), { code: 11000, keyPattern: { studbook: 1, animal: 1 } }))).toBe(true)
  })

  it('does not count a raw 11000 on an unrelated field, one with no key, or any other error', () => {
    expect(refused(raw({ entry: 1 }, { entry: 'made-up' }))).toBe(false)
    expect(refused(raw({ studbook: 1 }, { studbook: 'sb1' }))).toBe(false)
    expect(refused(Object.assign(new Error('made-up'), { code: 11000 }))).toBe(false)
    expect(refused(Object.assign(new Error('made-up'), { code: '23505' }))).toBe(false)
    expect(refused(new Error('A made-up host hook failed after the write'))).toBe(false)
    expect(refused(undefined)).toBe(false)
  })
})
