import { ValidationError } from 'payload'
import { describe, expect, it } from 'vitest'
import { duplicateRefusal } from '../src/payload-numbers.js'
import { numbers } from './numbers-harness.js'

// Which errors count as the database refusing a numbering write as a duplicate. No database is started here: the
// errors are built the way Payload's MongoDB adapter and the MongoDB driver shape them, with made-up values.
const unique = (collection: string, ...paths: string[]) => new ValidationError({ collection, errors: paths.map((path) => ({ message: 'Value must be unique', path })) })
const raw = (keyPattern: Record<string, number>, keyValue: Record<string, string>) => Object.assign(new Error('E11000 duplicate key error (made-up)'), { code: 11000, keyPattern, keyValue })

describe('duplicateRefusal', () => {
  it('counts a validation error for the number collection whose only path is the studbook field', () => {
    expect(duplicateRefusal(numbers, unique('studbook-numbers', 'studbook'))).toBe(true)
    // Also when another error carries it as its cause.
    expect(duplicateRefusal(numbers, new Error('wrapped', { cause: unique('studbook-numbers', 'studbook') }))).toBe(true)
  })

  it('does not count a validation error from another collection', () => {
    expect(duplicateRefusal(numbers, unique('host-ledger', 'studbook'))).toBe(false)
    expect(duplicateRefusal(numbers, new ValidationError({ errors: [{ message: 'Value must be unique', path: 'studbook' }] }))).toBe(false)
  })

  it('does not count a validation error with an extra or a different path', () => {
    expect(duplicateRefusal(numbers, unique('studbook-numbers', 'studbook', 'note'))).toBe(false)
    expect(duplicateRefusal(numbers, unique('studbook-numbers', 'number'))).toBe(false)
    expect(duplicateRefusal(numbers, unique('studbook-numbers', ''))).toBe(false)
    expect(duplicateRefusal(numbers, unique('studbook-numbers'))).toBe(false)
  })

  it('counts a raw 11000 whose key names the number field', () => {
    expect(duplicateRefusal(numbers, raw({ studbook: 1, number: 1 }, { studbook: 'sb1', number: '7' }))).toBe(true)
    expect(duplicateRefusal(numbers, Object.assign(new Error('made-up'), { code: 11000, keyValue: { studbook: 'sb1', number: '7' } }))).toBe(true)
  })

  it('counts a raw 11000 whose key names the animal field', () => {
    expect(duplicateRefusal(numbers, raw({ studbook: 1, animal: 1 }, { studbook: 'sb1', animal: 'made-up-id' }))).toBe(true)
    expect(duplicateRefusal(numbers, Object.assign(new Error('made-up'), { code: 11000, keyPattern: { studbook: 1, animal: 1 } }))).toBe(true)
  })

  it('does not count a raw 11000 on an unrelated field, one with no key, or any other error', () => {
    expect(duplicateRefusal(numbers, raw({ entry: 1 }, { entry: 'made-up' }))).toBe(false)
    expect(duplicateRefusal(numbers, raw({ studbook: 1 }, { studbook: 'sb1' }))).toBe(false)
    expect(duplicateRefusal(numbers, Object.assign(new Error('made-up'), { code: 11000 }))).toBe(false)
    expect(duplicateRefusal(numbers, Object.assign(new Error('made-up'), { code: '23505' }))).toBe(false)
    expect(duplicateRefusal(numbers, new Error('A made-up host hook failed after the write'))).toBe(false)
    expect(duplicateRefusal(numbers, undefined)).toBe(false)
  })
})
