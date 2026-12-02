import type { Access, CollectionConfig, Field, Payload, TypedUser, Where } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { onePedigree } from '../src'
import { startPayload, usersCollection } from './helpers'

/**
 * With `hiddenRecords: 'omit'`, a record whose parent, cohort or birthing parent the reader can't read gives the same
 * output as a record that never had one, in a single-locale read and in a `locale: 'all'` read, with localized fields.
 * Each test reads a hidden, a cleared and a never-set record as the same reader and compares them. Made-up data only.
 */
const role = (u: unknown) => (u as { role?: string } | null)?.role
const read: Access = ({ req }) => (role(req.user) === 'admin' ? true : ({ visibility: { equals: 'public' } } as Where))
const write: Access = ({ req }) => Boolean(req.user)
const visibility = { name: 'visibility', type: 'select', options: ['public', 'private'], defaultValue: 'public' } as Field
const animals: CollectionConfig = {
  slug: 'animals',
  access: { read, create: write, update: write },
  fields: [
    { name: 'name', type: 'text' },
    visibility,
    { name: 'dam', type: 'relationship', relationTo: 'animals', localized: true },
    { name: 'sire', type: 'relationship', relationTo: 'animals', localized: true },
    { name: 'clutch', type: 'relationship', relationTo: 'clutches', localized: true },
  ],
}
const clutches: CollectionConfig = {
  slug: 'clutches',
  access: { read, create: write, update: write },
  fields: [{ name: 'name', type: 'text' }, visibility, { name: 'mother', type: 'relationship', relationTo: 'animals', localized: true }],
}

let payload: Payload
let stop: () => Promise<void>
const users: Record<string, TypedUser> = {}
const a: Record<string, string> = {}
const c: Record<string, string> = {}

type Data = Record<string, unknown>
const make = async (collection: string, data: Data, fr?: Data) => {
  const id = String((await payload.create({ collection: collection as never, locale: 'en', data: data as never } as never)).id)
  if (fr) await payload.update({ collection: collection as never, id, locale: 'fr', data: fr as never } as never)
  return id
}
/** What the viewer reads, without the fields that differ between any two records. */
const seen = async (collection: string, id: string, locale: 'en' | 'fr' | 'all') => {
  const { id: _id, name: _name, createdAt: _c, updatedAt: _u, ...rest } = (await payload.findByID({ collection: collection as never, id, depth: 0, locale, overrideAccess: false, user: users.viewer } as never)) as unknown as Data
  return rest
}
const LOCALES = ['en', 'fr', 'all'] as const

beforeAll(async () => {
  ;({ payload, stop } = await startPayload({
    collections: [usersCollection, animals, clutches],
    localization: { locales: ['en', 'fr'], defaultLocale: 'en', fallback: false },
    plugins: [
      onePedigree({
        collection: 'animals',
        mode: 'mapped',
        hiddenRecords: 'omit',
        fields: { label: 'name', parentage: { kind: 'role-fields', roles: { mother: 'dam', father: 'sire' }, cohort: 'clutch' } },
        cohorts: { collection: 'clutches', birthParentField: 'mother' },
      }),
    ],
  }))
  for (const r of ['admin', 'viewer']) users[r] = (await payload.create({ collection: 'users', data: { email: `${r}@example.com`, password: 'a-long-test-password', role: r } as never })) as TypedUser
  for (const [k, v] of [['Secret', 'private'], ['Secret Sire', 'private'], ['Open', 'public']] as const) a[k] = await make('animals', { name: k, visibility: v })
  for (const [k, v] of [['Closed', 'private'], ['Shown', 'public']] as const) c[k] = await make('clutches', { name: k, visibility: v })
}, 240_000)
afterAll(async () => stop?.())

describe('a hidden value reads like no value (hiddenRecords: omit, localized fields)', () => {
  for (const field of ['dam', 'clutch'] as const) {
    const hiddenId = () => (field === 'dam' ? a.Secret! : c.Closed!)
    const shownId = () => (field === 'dam' ? a.Open! : c.Shown!)

    it(`gives the same record for a ${field} hidden in every locale and one never set`, async () => {
      const hidden = await make('animals', { name: 'Hidden', [field]: hiddenId() }, { [field]: hiddenId() })
      const never = await make('animals', { name: 'Never' })
      for (const locale of LOCALES) {
        const h = await seen('animals', hidden, locale)
        expect(h, locale).toEqual(await seen('animals', never, locale))
        expect(field in h, locale).toBe(false)
        expect(JSON.stringify(h), locale).not.toContain(hiddenId())
      }
    })

    it(`gives the same record for a ${field} hidden in one locale and one set only in the other`, async () => {
      const hidden = await make('animals', { name: 'Half hidden', [field]: hiddenId() }, { [field]: shownId() })
      const half = await make('animals', { name: 'Half set' })
      await payload.update({ collection: 'animals' as never, id: half, locale: 'fr', data: { [field]: shownId() } as never } as never)
      for (const locale of LOCALES) expect(await seen('animals', hidden, locale), locale).toEqual(await seen('animals', half, locale))
      expect((await seen('animals', hidden, 'all'))[field]).toEqual({ fr: shownId() })
    })

    it(`reads a cleared ${field} the same whether or not another locale hides one`, async () => {
      // Cleared in `fr` on both; `en` holds a hidden value on one and was never set on the other.
      const hidden = await make('animals', { name: 'Hidden and cleared', [field]: hiddenId() }, { [field]: shownId() })
      const plain = await make('animals', { name: 'Cleared' }, { [field]: shownId() })
      for (const id of [hidden, plain]) await payload.update({ collection: 'animals' as never, id, locale: 'fr', data: { [field]: null } as never } as never)
      for (const locale of LOCALES) expect(await seen('animals', hidden, locale), locale).toEqual(await seen('animals', plain, locale))
    })
  }

  it('never gives an empty locale map for a hidden value', async () => {
    const hidden = await make('animals', { name: 'Both hidden', dam: a.Secret, sire: a['Secret Sire'], clutch: c.Closed }, { dam: a.Secret, clutch: c.Closed })
    const all = await seen('animals', hidden, 'all')
    expect(all).toEqual(await seen('animals', await make('animals', { name: 'Nothing' }), 'all'))
    expect(JSON.stringify(all)).not.toContain('{}')
  })

  it('gives the same cohort for a birthing parent hidden in every locale and one never set', async () => {
    const hidden = await make('clutches', { name: 'Hidden mother', mother: a.Secret }, { mother: a.Secret })
    const never = await make('clutches', { name: 'No mother' })
    for (const locale of LOCALES) {
      const h = await seen('clutches', hidden, locale)
      expect(h, locale).toEqual(await seen('clutches', never, locale))
      expect('mother' in h, locale).toBe(false)
    }
    // Still stored.
    expect(JSON.stringify(await payload.findByID({ collection: 'clutches' as never, id: hidden, depth: 0, locale: 'all' } as never))).toContain(a.Secret!)
  })

  it('gives the same cohort for a birthing parent hidden in one locale and one set only in the other', async () => {
    const hidden = await make('clutches', { name: 'Half hidden mother', mother: a.Secret }, { mother: a.Open })
    const half = await make('clutches', { name: 'Half set mother' })
    await payload.update({ collection: 'clutches' as never, id: half, locale: 'fr', data: { mother: a.Open } as never } as never)
    for (const locale of LOCALES) expect(await seen('clutches', hidden, locale), locale).toEqual(await seen('clutches', half, locale))
  })

  it('shows where a cleared value and a never-set value differ on their own, with nothing hidden', async () => {
    // Payload itself reads a cleared value as null and a never-set one as absent. A hidden value takes the never-set form.
    const cleared = await make('animals', { name: 'Was set', dam: a.Open })
    await payload.update({ collection: 'animals' as never, id: cleared, locale: 'en', data: { dam: null } as never } as never)
    const never = await make('animals', { name: 'Never set' })
    expect((await seen('animals', cleared, 'en')).dam).toBeNull()
    expect('dam' in (await seen('animals', never, 'en'))).toBe(false)
  })
})
