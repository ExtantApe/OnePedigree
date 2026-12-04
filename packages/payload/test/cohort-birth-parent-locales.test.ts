import type { CollectionConfig, Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { onePedigree } from '../src'
import { startPayload, usersCollection } from './helpers'

/**
 * A cohort's birthing parent is checked against its members' mothers in every locale a write carries, not only the
 * request's own. Made-up data only.
 */
const animals: CollectionConfig = {
  slug: 'animals',
  fields: [
    { name: 'name', type: 'text' },
    { name: 'dam', type: 'relationship', relationTo: 'animals' },
    { name: 'sire', type: 'relationship', relationTo: 'animals' },
    { name: 'clutch', type: 'relationship', relationTo: 'clutches' },
  ],
}
const clutches: CollectionConfig = {
  slug: 'clutches',
  fields: [
    { name: 'name', type: 'text' },
    { name: 'mother', type: 'relationship', relationTo: 'animals', localized: true },
  ],
}

let payload: Payload
let stop: () => Promise<void>
const a: Record<string, string> = {}
let clutch = ''

beforeAll(async () => {
  ;({ payload, stop } = await startPayload({
    collections: [usersCollection, animals, clutches],
    localization: { locales: ['en', 'fr'], defaultLocale: 'en' },
    plugins: [
      onePedigree({
        collection: 'animals',
        mode: 'mapped',
        fields: { label: 'name', parentage: { kind: 'role-fields', roles: { mother: 'dam', father: 'sire' }, cohort: 'clutch' } },
        cohorts: { collection: 'clutches', birthParentField: 'mother' },
      }),
    ],
  }))
  for (const k of ['Tinta', 'Other Dam'] as const) a[k] = String((await payload.create({ collection: 'animals' as never, data: { name: k } as never })).id)
  clutch = String((await payload.create({ collection: 'clutches' as never, data: { name: 'Clutch', mother: a.Tinta } as never })).id)
  await payload.create({ collection: 'animals' as never, data: { name: 'Kid', dam: a.Tinta, clutch } as never })
}, 240_000)
afterAll(async () => stop?.())

const storedMother = async () => JSON.stringify(((await payload.findByID({ collection: 'clutches' as never, id: clutch, depth: 0, locale: 'all' } as never)) as unknown as { mother: unknown }).mother)
const different = { data: { errors: [{ path: 'mother', message: expect.stringMatching(/different mother/) }] } }

describe('birthing parent in every locale', () => {
  it('refuses a write to every locale when one locale names a different mother than the members have', async () => {
    const run = () => payload.update({ collection: 'clutches' as never, id: clutch, locale: 'all', data: { mother: { en: a.Tinta, fr: a['Other Dam'] } } as never } as never)
    await expect(run()).rejects.toMatchObject(different)
    expect(await storedMother()).not.toContain(a['Other Dam']!)
  })

  it('refuses a different mother written to one locale', async () => {
    await expect(payload.update({ collection: 'clutches' as never, id: clutch, locale: 'fr', data: { mother: a['Other Dam'] } as never } as never)).rejects.toMatchObject(different)
  })

  it('allows the members mother in every locale', async () => {
    await payload.update({ collection: 'clutches' as never, id: clutch, locale: 'all', data: { mother: { en: a.Tinta, fr: a.Tinta } } as never } as never)
    expect(await storedMother()).toContain(a.Tinta!)
  })
})
