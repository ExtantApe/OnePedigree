import { type Access, type CollectionConfig, type Field, type Payload, type TypedUser, type Where } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { onePedigree } from '../src'
import { startPayload, usersCollection } from './helpers'

/**
 * Reference checks on a standard-fields install: parent rows, the mother and father pickers and the cohort take a
 * plain ID or document of a record the writer can read, and duplicates keep only the rows and cohort the requester can
 * read. Made-up data only.
 */
type Row = { individual: unknown; role?: string }
const role = (u: unknown) => (u as { role?: string } | null)?.role
const read: Access = ({ req }) => (role(req.user) === 'admin' ? true : ({ visibility: { equals: 'public' } } as Where))
const write: Access = ({ req }) => Boolean(req.user)
const visibility = { name: 'visibility', type: 'select', options: ['public', 'private'], defaultValue: 'public' } as Field
const animals: CollectionConfig = { slug: 'animals', access: { read, create: write, update: write, delete: write }, fields: [{ name: 'name', type: 'text' }, visibility] }
const clutches: CollectionConfig = { slug: 'clutches', access: { read, create: write, update: write }, fields: [{ name: 'name', type: 'text' }, visibility] }
const NOBODY = '64b0000000000000000000aa'
type Parentage = { parents?: { individual: unknown; role?: string }[]; mother?: unknown; father?: unknown; cohort?: unknown }

for (const hiddenRecords of ['omit', 'placeholder'] as const)
  describe(`reference checks, standard fields (${hiddenRecords})`, () => {
    let payload: Payload
    let stop: () => Promise<void>
    let editor: TypedUser
    let admin: TypedUser
    const id: Record<string, string> = {}
    const refusal = async (run: () => Promise<unknown>) => {
      try {
        await run()
      } catch (e) {
        const err = e as { status?: number; data?: { errors?: { path: string; message: string }[] } }
        return { status: err.status, errors: (err.data?.errors ?? []).map((x) => `${x.path}: ${x.message}`) }
      }
      return null
    }
    const create = (parentage: Parentage) => () =>
      payload.create({ collection: 'animals' as never, data: { name: 'New', parentage } as never, overrideAccess: false, user: editor } as never)
    const storedParentage = async (doc: string) =>
      ((await payload.findByID({ collection: 'animals' as never, id: doc, depth: 0 } as never)) as unknown as { parentage: Parentage }).parentage

    beforeAll(async () => {
      ;({ payload, stop } = await startPayload({
        collections: [usersCollection, animals, clutches],
        plugins: [onePedigree({ collection: 'animals', mode: 'standard-fields', cohorts: { collection: 'clutches' }, hiddenRecords })],
      }))
      editor = (await payload.create({ collection: 'users', data: { email: 'e@example.com', password: 'a-long-test-password', role: 'editor' } as never })) as TypedUser
      admin = (await payload.create({ collection: 'users', data: { email: 'a@example.com', password: 'a-long-test-password', role: 'admin' } as never })) as TypedUser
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
    })
    afterAll(async () => stop?.())

    it('a parent row, picker or cohort in an array or other shape is refused, the same for a hidden and a made-up ID', async () => {
      const cases: [string, (v: unknown) => Parentage, string][] = [
        ['row', (v) => ({ parents: [{ individual: v, role: 'mother' }] }), 'H'],
        ['mother', (v) => ({ mother: v }), 'H'],
        ['cohort', (v) => ({ cohort: v }), 'Closed'],
      ]
      for (const [name, make, hidden] of cases)
        for (const shape of [(x: string) => [x], (x: string) => [{ id: x }], (x: string) => ({ id: [x] }), (x: string) => ({ other: x })]) {
          const r = await refusal(create(make(shape(id[hidden]!))))
          expect(r?.status, name).toBe(400)
          expect(await refusal(create(make(shape(NOBODY)))), name).toEqual(r)
        }
    })

    it('a plain readable reference is accepted and a hidden one refused like a made-up one', async () => {
      expect(await refusal(create({ parents: [{ individual: id.A, role: 'mother' }], cohort: id.Open }))).toBeNull()
      const hidden = await refusal(create({ parents: [{ individual: id.H, role: 'mother' }] }))
      expect(hidden?.status).toBe(400)
      expect(await refusal(create({ parents: [{ individual: NOBODY, role: 'mother' }] }))).toEqual(hidden)
      const cohort = await refusal(create({ cohort: id.Closed }))
      expect(cohort?.status).toBe(400)
      expect(await refusal(create({ cohort: NOBODY }))).toEqual(cohort)
    })

    it('a duplicate keeps the readable parent rows and drops hidden rows and a hidden cohort', async () => {
      const dup = (await payload.duplicate({ collection: 'animals' as never, id: id.Kid!, overrideAccess: false, user: editor } as never)) as unknown as { id: string }
      const p = await storedParentage(String(dup.id))
      expect(p.parents?.map((r) => r.individual)).toEqual([id.A])
      expect(p.cohort ?? null).toBeNull()
    })

    it('a trusted duplicate keeps every row and the cohort', async () => {
      const dup = (await payload.duplicate({ collection: 'animals' as never, id: id.Kid! } as never)) as unknown as { id: string }
      const p = await storedParentage(String(dup.id))
      expect(p.parents?.map((r) => r.individual)).toEqual([id.A, id.H])
      expect(p.cohort).toBe(id.Closed)
    })

    describe('stored parents count only where they are stored', () => {
      const update = (parentage: Parentage, user: TypedUser = editor) => () =>
        payload.update({ collection: 'animals' as never, id: id.Kid!, data: { parentage } as never, overrideAccess: false, user } as never)
      const asEditor = async () =>
        ((await payload.findByID({ collection: 'animals' as never, id: id.Kid!, depth: 0, overrideAccess: false, user: editor } as never)) as unknown as { parentage: Parentage }).parentage
      const reset = () =>
        payload.update({ collection: 'animals' as never, id: id.Kid!, data: { parentage: { parents: [{ individual: id.A, role: 'mother' }, { individual: id.H, role: 'father' }], cohort: id.Closed } } as never })
      const roles = async () => (await storedParentage(id.Kid!)).parents?.map((r) => `${r.role}:${r.individual}`).sort()
      const kept = () => [`father:${id.H}`, `mother:${id.A}`].sort()

      it('a parent stored in the father row is refused in the mother picker, like a made-up ID', async () => {
        const r = await refusal(update({ mother: id.H }))
        expect(r?.status).toBe(400)
        expect(await refusal(update({ mother: NOBODY }))).toEqual(r)
        expect(await roles()).toEqual(kept())
      })

      it('a hidden parent sent in more rows than it is stored in is refused like a made-up ID', async () => {
        const rows = (x: string): Row[] => [{ individual: id.A, role: 'mother' }, { individual: x, role: 'father' }, { individual: x, role: 'father' }]
        const r = await refusal(update({ parents: rows(id.H!) }))
        expect(r?.status).toBe(400)
        expect(await refusal(update({ parents: rows(NOBODY) }))).toEqual(r)
        expect(await roles()).toEqual(kept())
      })

      it('saving back what the editor reads, reordered or with a row removed, is accepted and keeps the hidden row', async () => {
        const read = await asEditor()
        expect(await refusal(update(read))).toBeNull()
        expect(await roles()).toEqual(kept())
        const rows = (read.parents ?? []) as Row[]
        expect(await refusal(update({ ...read, parents: [...rows].reverse() }))).toBeNull()
        expect(await roles()).toEqual(kept())
        expect(await refusal(update({ ...read, mother: null, parents: rows.filter((r) => r.individual !== id.A) }))).toBeNull()
        expect(await roles()).toEqual([`father:${id.H}`])
        await reset()
      })

      it('a requester who reads every parent may move one between rows and pickers', async () => {
        expect(await refusal(update({ parents: [{ individual: id.H, role: 'mother' }, { individual: id.A, role: 'father' }] }, admin))).toBeNull()
        expect(await roles()).toEqual([`father:${id.A}`, `mother:${id.H}`].sort())
        expect(await refusal(update({ mother: id.A, father: id.H }, admin))).toBeNull()
        expect(await roles()).toEqual(kept())
        await reset()
      })
    })
  })
