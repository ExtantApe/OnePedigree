import { type Access, type CollectionBeforeValidateHook, type CollectionConfig, type Field, type Payload, type TypedUser, type Where } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { onePedigree } from '../src'
import { startPayload, usersCollection } from './helpers'

/**
 * A host's own `beforeValidate` hooks run before the plugin's. When a requester with access control leaves a hidden
 * stored parent, cohort or birthing parent out of a write, a host hook that clears it is undone and one that replaces
 * it is refused (a parent row it replaces is kept alongside), so the stored value stays. Made-up data only.
 */
type Data = Record<string, unknown>
type Tamper = (data: Data) => Data
const role = (u: unknown) => (u as { role?: string } | null)?.role
const read: Access = ({ req }) => (role(req.user) === 'admin' ? true : ({ visibility: { equals: 'public' } } as Where))
const write: Access = ({ req }) => Boolean(req.user)
const visibility = { name: 'visibility', type: 'select', options: ['public', 'private'], defaultValue: 'public' } as Field
/** The host hook: changes the write as the test asks, through the request context. */
const host: CollectionBeforeValidateHook = ({ data, req }) => {
  const t = (req.context as { tamper?: Tamper }).tamper
  return t && data ? t(data as Data) : data
}
const refusal = async (run: () => Promise<unknown>) => {
  try {
    await run()
  } catch (e) {
    return (e as { status?: number }).status ?? 'error'
  }
  return null
}

describe('host hooks and hidden stored values, mapped fields', () => {
  let payload: Payload
  let stop: () => Promise<void>
  let editor: TypedUser
  const a: Record<string, string> = {}
  const c: Record<string, string> = {}
  const animals: CollectionConfig = {
    slug: 'animals',
    access: { read, create: write, update: write, delete: write },
    hooks: { beforeValidate: [host] },
    fields: [
      { name: 'name', type: 'text' },
      visibility,
      { name: 'dam', type: 'relationship', relationTo: 'animals' },
      { name: 'sire', type: 'relationship', relationTo: 'animals' },
      { name: 'clutch', type: 'relationship', relationTo: 'clutches', localized: true },
    ],
  }
  const clutches: CollectionConfig = {
    slug: 'clutches',
    access: { read, create: write, update: write },
    hooks: { beforeValidate: [host] },
    fields: [{ name: 'name', type: 'text' }, visibility, { name: 'mother', type: 'relationship', relationTo: 'animals' }],
  }
  const update = (collection: string, id: string, tamper: Tamper | null, extra: Data = {}) => () =>
    payload.update({ collection: collection as never, id, data: { name: 'Renamed' } as never, overrideAccess: false, user: editor, context: tamper ? { tamper } : {}, ...extra } as never)
  const stored = async (collection: string, id: string) => (await payload.findByID({ collection: collection as never, id, depth: 0, locale: 'all' } as never)) as unknown as Data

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
    editor = (await payload.create({ collection: 'users', data: { email: 'e@example.com', password: 'a-long-test-password', role: 'editor' } as never })) as TypedUser
    for (const [k, v] of [['Public', 'public'], ['Other', 'public'], ['Secret', 'private']] as const)
      a[k] = String((await payload.create({ collection: 'animals' as never, data: { name: k, visibility: v } as never })).id)
    for (const [k, v] of [['Open', 'public'], ['Open 2', 'public'], ['Closed', 'private']] as const)
      c[k] = String((await payload.create({ collection: 'clutches' as never, data: { name: k, visibility: v } as never })).id)
    c.Brood = String((await payload.create({ collection: 'clutches' as never, data: { name: 'Brood', mother: a.Secret } as never })).id)
    a.Kid = String((await payload.create({ collection: 'animals' as never, locale: 'all', data: { name: 'Kid', dam: a.Secret, sire: a.Public, clutch: { en: c.Closed, fr: c.Open } } as never } as never)).id)
  }, 240_000)
  afterAll(async () => stop?.())

  it('keeps a hidden parent or cohort the write left out, with no host change', async () => {
    expect(await refusal(update('animals', a.Kid!, null))).toBeNull()
    expect(await refusal(update('animals', a.Kid!, null, { locale: 'all' }))).toBeNull()
    const s = await stored('animals', a.Kid!)
    expect(s.dam).toBe(a.Secret)
    expect(s.clutch).toEqual({ en: c.Closed, fr: c.Open })
  })

  it('undoes a host hook that clears a hidden parent or cohort, or removes it from the write', async () => {
    for (const [i, tamper] of [(d: Data) => ({ ...d, dam: null, clutch: null }), (d: Data) => ({ ...d, dam: '', clutch: { private: true } }), ({ dam: _d, clutch: _c, ...d }: Data) => d].entries()) {
      expect(await refusal(update('animals', a.Kid!, tamper)), String(i)).toBeNull()
      const s = await stored('animals', a.Kid!)
      expect(s.dam, String(i)).toBe(a.Secret)
      expect(s.clutch, String(i)).toEqual({ en: c.Closed, fr: c.Open })
    }
    expect(await refusal(update('animals', a.Kid!, (d) => ({ ...d, clutch: { en: null, fr: c.Open } }), { locale: 'all' }))).toBeNull()
    expect((await stored('animals', a.Kid!)).clutch).toEqual({ en: c.Closed, fr: c.Open })
  })

  it('refuses a host hook that replaces a hidden parent or cohort', async () => {
    expect(await refusal(update('animals', a.Kid!, (d) => ({ ...d, dam: a.Other })))).toBe(400)
    expect(await refusal(update('animals', a.Kid!, (d) => ({ ...d, clutch: c['Open 2'] })))).toBe(400)
    expect(await refusal(update('animals', a.Kid!, (d) => ({ ...d, clutch: { en: c['Open 2'], fr: c.Open } }), { locale: 'all' }))).toBe(400)
    const s = await stored('animals', a.Kid!)
    expect(s.dam).toBe(a.Secret)
    expect(s.clutch).toEqual({ en: c.Closed, fr: c.Open })
  })

  it('keeps a hidden birthing parent a host hook clears, and refuses one it replaces', async () => {
    expect(await refusal(update('clutches', c.Brood!, (d) => ({ ...d, mother: null })))).toBeNull()
    expect((await stored('clutches', c.Brood!)).mother).toBe(a.Secret)
    expect(await refusal(update('clutches', c.Brood!, (d) => ({ ...d, mother: a.Public })))).toBe(400)
    expect((await stored('clutches', c.Brood!)).mother).toBe(a.Secret)
  })

  it('lets trusted server code change them through a host hook', async () => {
    await payload.update({ collection: 'clutches' as never, id: c.Brood!, data: { name: 'Trusted' } as never, context: { tamper: (d: Data) => ({ ...d, mother: a.Public }) } } as never)
    expect((await stored('clutches', c.Brood!)).mother).toBe(a.Public)
  })
})

describe('host hooks and hidden stored values, standard fields', () => {
  let payload: Payload
  let stop: () => Promise<void>
  let editor: TypedUser
  const id: Record<string, string> = {}
  type Row = { id?: string; individual: unknown; role?: string }
  type Parentage = { parents?: Row[] | null; cohort?: unknown }
  const animals: CollectionConfig = { slug: 'animals', access: { read, create: write, update: write, delete: write }, hooks: { beforeValidate: [host] }, fields: [{ name: 'name', type: 'text' }, visibility] }
  const clutches: CollectionConfig = { slug: 'clutches', access: { read, create: write, update: write }, fields: [{ name: 'name', type: 'text' }, visibility] }
  const update = (tamper: (p: Parentage) => Parentage) => () =>
    payload.update({
      collection: 'animals' as never,
      id: id.Kid!,
      data: { name: 'Renamed' } as never,
      overrideAccess: false,
      user: editor,
      context: { tamper: (d: Data) => ({ ...d, parentage: tamper({ ...(d.parentage as Parentage) }) }) },
    } as never)
  const parentage = async () => ((await payload.findByID({ collection: 'animals' as never, id: id.Kid!, depth: 0 } as never)) as unknown as { parentage: Parentage }).parentage
  const individuals = async () => ((await parentage()).parents ?? []).map((r) => r.individual).sort()

  beforeAll(async () => {
    ;({ payload, stop } = await startPayload({
      collections: [usersCollection, animals, clutches],
      plugins: [onePedigree({ collection: 'animals', mode: 'standard-fields', cohorts: { collection: 'clutches' } })],
    }))
    editor = (await payload.create({ collection: 'users', data: { email: 'e@example.com', password: 'a-long-test-password', role: 'editor' } as never })) as TypedUser
    for (const [k, v] of [['A', 'public'], ['B', 'public'], ['H', 'private']] as const)
      id[k] = String((await payload.create({ collection: 'animals' as never, data: { name: k, visibility: v } as never })).id)
    for (const [k, v] of [['Open', 'public'], ['Closed', 'private']] as const)
      id[k] = String((await payload.create({ collection: 'clutches' as never, data: { name: k, visibility: v } as never })).id)
    id.Kid = String(
      (
        await payload.create({
          collection: 'animals' as never,
          data: { name: 'Kid', parentage: { parents: [{ individual: id.A, role: 'mother' }, { individual: id.H, role: 'father' }], cohort: id.Closed } } as never,
        })
      ).id,
    )
  }, 240_000)
  afterAll(async () => stop?.())

  it('puts back a hidden parent row a host hook removes, empties or changes, and keeps a hidden cohort it clears', async () => {
    const reset = () =>
      payload.update({ collection: 'animals' as never, id: id.Kid!, data: { parentage: { parents: [{ individual: id.A, role: 'mother' }, { individual: id.H, role: 'father' }], cohort: id.Closed } } as never })
    for (const [i, tamper] of [
      (p: Parentage) => ({ ...p, parents: (p.parents ?? []).filter((r) => r.individual !== id.H) }),
      (p: Parentage) => ({ ...p, parents: [] }),
      (p: Parentage) => ({ ...p, parents: null }),
      (p: Parentage) => ({ ...p, parents: (p.parents ?? []).map((r) => (r.individual === id.H ? { ...r, individual: { private: true } } : r)) }),
      (p: Parentage) => ({ ...p, cohort: null }),
    ].entries()) {
      await reset()
      expect(await refusal(update(tamper)), String(i)).toBeNull()
      expect(await individuals(), String(i)).toContain(id.H)
      expect((await parentage()).cohort).toBe(id.Closed)
    }
    await reset()
    expect(await refusal(update((p) => ({ ...p, parents: (p.parents ?? []).map((r) => (r.individual === id.H ? { ...r, individual: id.B } : r)) })))).toBeNull()
    expect(await individuals()).toContain(id.H)
    await reset()
    expect(await refusal(update((p) => ({ ...p, parents: (p.parents ?? []).filter((r) => r.individual !== id.A) })))).toBeNull()
    expect(await individuals()).toEqual([id.H])
  })

  it('keeps a hidden cohort when a host hook removes or nulls the whole parentage group', async () => {
    const kid = String((await payload.create({ collection: 'animals' as never, data: { name: 'Open parents', parentage: { parents: [{ individual: id.A, role: 'mother' }], cohort: id.Closed } } as never })).id)
    for (const tamper of [({ parentage: _p, ...d }: Data) => d, (d: Data) => ({ ...d, parentage: null })]) {
      const run = () => payload.update({ collection: 'animals' as never, id: kid, data: { name: 'Renamed' } as never, overrideAccess: false, user: editor, context: { tamper } } as never)
      expect(await refusal(run)).toBeNull()
      const p = ((await payload.findByID({ collection: 'animals' as never, id: kid, depth: 0 } as never)) as unknown as { parentage: Parentage }).parentage
      expect(p.cohort).toBe(id.Closed)
    }
  })

  it('refuses a host hook that replaces a hidden cohort', async () => {
    expect(await refusal(update((p) => ({ ...p, cohort: id.Open })))).toBe(400)
    expect((await parentage()).cohort).toBe(id.Closed)
  })
})
