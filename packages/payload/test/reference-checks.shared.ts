import { configToSchema } from '@payloadcms/graphql'
import { createRequire } from 'node:module'
import { createLocalReq, handleEndpoints, type Access, type CollectionConfig, type Field, type Payload, type TypedUser, type Where } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { onePedigree } from '../src'
import { parentageBeforeChange } from '../src/integrity'
import { resolveOptions } from '../src/mapping'
import { callEndpoint, keyOf, startPayload, usersCollection } from './helpers'

/**
 * Parent and cohort references on an individual, with localized fields and drafts with autosave. Every new reference
 * on a write with access control must be an ID, a populated document or a placeholder, naming a record the writer can
 * read that exists, in each locale and on every write path; a hidden ID and a made-up one get the same answer.
 * Duplicates copy only what the requester can read. A `locale: 'all'` read shows no hidden ID in any locale. Filtering
 * by the cohort follows the same rules as filtering by a parent. Made-up data only.
 */
// The CommonJS build, as @payloadcms/graphql loads it.
const { graphql } = createRequire(import.meta.url)('graphql') as typeof import('graphql')
const role = (u: unknown) => (u as { role?: string } | null)?.role
const publicOnly = { visibility: { equals: 'public' } } as Where
const read: Access = ({ req }) => (role(req.user) === 'admin' ? true : publicOnly)
const write: Access = ({ req }) => Boolean(req.user)
const visibility = { name: 'visibility', type: 'select', options: ['public', 'private'], defaultValue: 'public' } as Field

const NOBODY = '64b0000000000000000000aa'
type Refusal = { status: number | undefined; errors: string[] } | null
type Loc = Record<string, unknown>

export const referenceChecks = (hiddenRecords: 'omit' | 'placeholder') =>
  describe(`reference checks (${hiddenRecords}, localized, drafts)`, () => {
    const animals: CollectionConfig = {
      slug: 'animals',
      access: { read, create: write, update: write, delete: write, readVersions: write },
      versions: { drafts: { autosave: true }, maxPerDoc: 20 },
      fields: [
        { name: 'name', type: 'text' },
        visibility,
        { name: 'dam', type: 'relationship', relationTo: 'animals', localized: true },
        { name: 'sire', type: 'relationship', relationTo: 'animals' },
        { name: 'clutch', type: 'relationship', relationTo: 'clutches', localized: true },
      ],
    }
    const clutches: CollectionConfig = {
      slug: 'clutches',
      access: { read, create: write, update: write },
      fields: [{ name: 'name', type: 'text' }, visibility, { name: 'birthParent', type: 'relationship', relationTo: 'animals', localized: true }],
    }

    let payload: Payload
    let stop: () => Promise<void>
    const users: Record<string, TypedUser> = {}
    const tokens: Record<string, string> = {}
    const a: Record<string, string> = {}
    const c: Record<string, string> = {}
    const masked = hiddenRecords === 'placeholder' ? { private: true } : null
    /** What a read shows in place of a hidden reference: the placeholder, or nothing at all in omit mode. */
    const maskedRead = hiddenRecords === 'placeholder' ? { private: true } : undefined

    const animal = async (key: string, data: Record<string, unknown> = {}, locale?: string) => {
      a[key] = String((await payload.create({ collection: 'animals' as never, data: { name: key, ...data } as never, ...(locale ? { locale } : {}) } as never)).id)
    }
    const stored = async (id: string) => (await payload.findByID({ collection: 'animals' as never, id, depth: 0, locale: 'all', draft: true } as never)) as unknown as Loc
    const refusal = async (run: () => Promise<unknown>): Promise<Refusal> => {
      try {
        await run()
      } catch (e) {
        const err = e as { status?: number; data?: { errors?: { path: string; message: string }[] } }
        return { status: err.status, errors: (err.data?.errors ?? []).map((x) => `${x.path}: ${x.message}`) }
      }
      return null
    }
    const create = (data: Record<string, unknown>, extra: Record<string, unknown> = {}) => () =>
      payload.create({ collection: 'animals' as never, data: { name: 'New', ...data } as never, overrideAccess: false, user: users.editor, ...extra } as never)
    const update = (key: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}) => () =>
      payload.update({ collection: 'animals' as never, id: a[key]!, data: data as never, overrideAccess: false, user: users.editor, ...extra } as never)
    const rest = async (path: string, who: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers)
      headers.set('Authorization', `JWT ${tokens[who]}`)
      if (init.body) headers.set('Content-Type', 'application/json')
      const res = await handleEndpoints({ config: payload.config, payloadInstanceCacheKey: keyOf(payload), request: new Request(`http://localhost/api${path}`, { ...init, headers }) })
      return { status: res.status, body: (await res.json()) as Record<string, unknown> }
    }
    const asGraphQL = async (who: string, source: string) => {
      const { schema } = configToSchema(payload.config)
      const req = await createLocalReq({ user: users[who] as never }, payload)
      ;(req as { payloadAPI: string }).payloadAPI = 'GraphQL'
      return graphql({ schema, source, contextValue: { req, headers: new Headers() } })
    }

    beforeAll(async () => {
      ;({ payload, stop } = await startPayload({
        collections: [usersCollection, animals, clutches],
        localization: { locales: ['en', 'fr'], defaultLocale: 'en' },
        plugins: [
          onePedigree({
            collection: 'animals',
            mode: 'mapped',
            fields: { label: 'name', parentage: { kind: 'role-fields', roles: { mother: 'dam', father: 'sire' }, cohort: 'clutch' } },
            cohorts: { collection: 'clutches', birthParentField: 'birthParent' },
            hiddenRecords,
          }),
        ],
      }))
      for (const r of ['admin', 'editor']) {
        users[r] = (await payload.create({ collection: 'users', data: { email: `${r}@example.com`, password: 'a-long-test-password', role: r } as never })) as TypedUser
        const login = await handleEndpoints({
          config: payload.config,
          payloadInstanceCacheKey: keyOf(payload),
          request: new Request('http://localhost/api/users/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: `${r}@example.com`, password: 'a-long-test-password' }) }),
        })
        tokens[r] = ((await login.json()) as { token: string }).token
      }
      for (const [key, vis] of [['Open', 'public'], ['Open 2', 'public'], ['Closed', 'private'], ['Brood', 'public'], ['Hidden brood', 'private']] as const)
        c[key] = String((await payload.create({ collection: 'clutches' as never, data: { name: key, visibility: vis } as never })).id)
      await animal('Public Dam')
      await animal('Other Dam')
      await animal('Secret', { visibility: 'private' })
      await animal('Plain')
      // The broods are used only by the filtering tests, so their member counts stay fixed.
      for (const key of ['In open', 'In open B']) await animal(key, { clutch: c.Brood })
      for (const key of ['In closed', 'In closed B']) await animal(key, { clutch: c['Hidden brood'] })
      // Hidden values in one locale only, readable ones in the other.
      await animal('Mixed', { dam: { en: a.Secret, fr: a['Public Dam'] }, clutch: { en: c.Closed, fr: c.Open } }, 'all')
    })
    afterAll(async () => stop?.())

    /** Each shape a relationship value can arrive in, with the ID inside. */
    const shapes = (id: string): [string, unknown][] => {
      let deep: unknown = id
      for (let i = 0; i < 20; i++) deep = [deep]
      return [
        ['array', [id]],
        ['nested array', [[id]]],
        ['array of documents', [{ id }]],
        ['document holding an array', { id: [id] }],
        ['document holding a document', { id: { id } }],
        ['value and relationTo', { value: id, relationTo: 'animals' }],
        ['other object', { other: id }],
        ['deep nesting', deep],
      ]
    }

    describe('writes', () => {
      for (const field of ['dam', 'clutch'] as const) {
        const hiddenId = () => (field === 'dam' ? a.Secret! : c.Closed!)
        const readableId = () => (field === 'dam' ? a['Public Dam']! : c.Open!)

        it(`${field}: every shape other than an ID, a document or a placeholder is refused on create, update and REST, the same for a hidden, made-up or readable ID`, async () => {
          for (const [name, value] of shapes('X')) {
            const hidden = await refusal(create({ [field]: JSON.parse(JSON.stringify(value).replace(/"X"/g, JSON.stringify(hiddenId()))) }))
            expect(hidden, name).not.toBeNull()
            expect(hidden!.status, name).toBe(400)
            expect(hidden!.errors.join(), name).toContain(field)
            const nobody = JSON.parse(JSON.stringify(value).replace(/"X"/g, JSON.stringify(NOBODY)))
            expect(await refusal(create({ [field]: nobody })), name).toEqual(hidden)
            expect(await refusal(update('Plain', { [field]: nobody })), name).toEqual(hidden)
            // A readable ID in these shapes is refused too (Payload may answer first, with its own message).
            const readable = JSON.parse(JSON.stringify(value).replace(/"X"/g, JSON.stringify(readableId())))
            expect((await refusal(create({ [field]: readable })))?.status, name).toBe(400)
            expect((await refusal(update('Plain', { [field]: readable })))?.status, name).toBe(400)
            const restHidden = await rest('/animals', 'editor', { method: 'POST', body: JSON.stringify({ name: 'New', [field]: JSON.parse(JSON.stringify(value).replace(/"X"/g, JSON.stringify(hiddenId()))) }) })
            const restNobody = await rest('/animals', 'editor', { method: 'POST', body: JSON.stringify({ name: 'New', [field]: JSON.parse(JSON.stringify(value).replace(/"X"/g, JSON.stringify(NOBODY))) }) })
            expect(restHidden.status, name).toBe(400)
            expect(restNobody).toEqual(restHidden)
          }
          expect((await stored(a.Plain!))[field]).toBeFalsy()
        })

        it(`${field}: a plain readable ID or a document holding one is accepted, a hidden one refused like a made-up one`, async () => {
          expect(await refusal(create({ [field]: readableId() }))).toBeNull()
          expect(await refusal(create({ [field]: { id: readableId() } }))).toBeNull()
          const hidden = await refusal(create({ [field]: hiddenId() }))
          expect(hidden).not.toBeNull()
          expect(await refusal(create({ [field]: NOBODY }))).toEqual(hidden)
        })

        it(`${field}: drafts, autosave and bulk updates get the same answers`, async () => {
          for (const value of [[hiddenId()], hiddenId()]) {
            const draft = await refusal(create({ [field]: value }, { draft: true }))
            expect(draft).not.toBeNull()
            expect(await refusal(create({ [field]: Array.isArray(value) ? [NOBODY] : NOBODY }, { draft: true }))).toEqual(draft)
            const autosave = await refusal(update('Plain', { [field]: value }, { draft: true, autosave: true }))
            expect(autosave).not.toBeNull()
            expect(await refusal(update('Plain', { [field]: Array.isArray(value) ? [NOBODY] : NOBODY }, { draft: true, autosave: true }))).toEqual(autosave)
            const bulk = async (v: unknown) =>
              ((await payload.update({ collection: 'animals' as never, where: { id: { equals: a.Plain } }, data: { [field]: v } as never, overrideAccess: false, user: users.editor } as never)) as { errors: { message: string }[] }).errors.map((e) => e.message)
            const bulkHidden = await bulk(value)
            expect(bulkHidden.length).toBe(1)
            expect(await bulk(Array.isArray(value) ? [NOBODY] : NOBODY)).toEqual(bulkHidden)
          }
          expect((await stored(a.Plain!))[field]).toBeFalsy()
          expect(await refusal(update('Plain', { [field]: readableId() }, { draft: true, autosave: true }))).toBeNull()
          await payload.update({ collection: 'animals' as never, id: a.Plain!, data: { [field]: null } as never })
        })

        it(`${field}: a locale: 'all' write is checked in each locale`, async () => {
          const hidden = await refusal(create({ [field]: { en: readableId(), fr: hiddenId() } }, { locale: 'all' }))
          expect(hidden).not.toBeNull()
          expect(await refusal(create({ [field]: { en: readableId(), fr: NOBODY } }, { locale: 'all' }))).toEqual(hidden)
          expect(await refusal(create({ [field]: { en: readableId(), fr: [readableId()] } }, { locale: 'all' }))).toEqual(hidden)
          expect(await refusal(create({ [field]: { en: readableId(), fr: readableId() } }, { locale: 'all' }))).toBeNull()
          const fr = await refusal(create({ [field]: hiddenId() }, { locale: 'fr' }))
          expect(fr).toEqual(await refusal(create({ [field]: NOBODY }, { locale: 'fr' })))
          expect(fr).not.toBeNull()
        })

        it(`${field}: a locale: 'all' save keeps the hidden locale value and refuses to replace it`, async () => {
          await animal(`Keep ${field}`, { [field]: { en: readableId(), fr: hiddenId() } }, 'all')
          const key = `Keep ${field}`
          const other = field === 'dam' ? a['Other Dam']! : c['Open 2']!
          // Left out, empty or a placeholder: the hidden value stays.
          for (const fr of [undefined, null, { private: true }]) {
            expect(await refusal(update(key, { [field]: { en: other, ...(fr === undefined ? {} : { fr }) } }, { locale: 'all' }))).toBeNull()
            expect((await stored(a[key]!))[field]).toEqual({ en: other, fr: hiddenId() })
          }
          const replace = await refusal(update(key, { [field]: { en: other, fr: readableId() } }, { locale: 'all' }))
          expect(replace).not.toBeNull()
          expect(replace!.errors.join()).toMatch(/private to you/)
          // The stored ID itself, which this editor can't read, is refused.
          expect(await refusal(update(key, { [field]: { en: other, fr: hiddenId() } }, { locale: 'all' }))).toEqual(replace)
          expect(await refusal(update(key, { [field]: { en: other, fr: NOBODY } }, { locale: 'all' }))).toEqual(replace)
          expect(await refusal(update(key, { [field]: hiddenId() }, { locale: 'fr' }))).toEqual(await refusal(update(key, { [field]: NOBODY }, { locale: 'fr' })))
          expect((await stored(a[key]!))[field]).toEqual({ en: other, fr: hiddenId() })
        })
      }

      it('GraphQL: a hidden parent or cohort is refused like a made-up one, a readable one accepted', async () => {
        const run = (dam: string, clutch: string) => asGraphQL('editor', `mutation { createAnimal(data: { name: "G", dam: "${dam}", clutch: "${clutch}" }) { id } }`)
        const hidden = await run(a.Secret!, c.Open!)
        expect(hidden.errors?.length).toBe(1)
        expect(JSON.stringify((await run(NOBODY, c.Open!)).errors)).toBe(JSON.stringify(hidden.errors))
        const hiddenCohort = await run(a['Public Dam']!, c.Closed!)
        expect(JSON.stringify((await run(a['Public Dam']!, NOBODY)).errors)).toBe(JSON.stringify(hiddenCohort.errors))
        expect(hiddenCohort.errors?.length).toBe(1)
        expect((await run(a['Public Dam']!, c.Open!)).errors).toBeUndefined()
      })

      it('trusted server code may write any reference', async () => {
        const doc = (await payload.create({ collection: 'animals' as never, data: { name: 'Trusted', dam: a.Secret, clutch: c.Closed } as never, depth: 0 })) as unknown as Loc
        expect(doc.dam).toBe(a.Secret)
        expect(doc.clutch).toBe(c.Closed)
      })

      it('values a caller places in the request context under the names the plugin uses change nothing', async () => {
        const context = {
          onepedigreeReadable: new Map([[a.Secret, true]]),
          onepedigreeReadableCohorts: new Map([[c.Closed, true], [c['Hidden brood'], true]]),
          onepedigreeKeptParents: new Map([['x', new Set([a.Secret])]]),
          onepedigreeKeptCohort: new Map([['x', new Set([c.Closed])]]),
          onepedigreeOverrideAccess: true,
          onepedigreeRawParents: 5,
        }
        expect(await refusal(create({ clutch: c.Closed }, { context }))).toEqual(await refusal(create({ clutch: NOBODY })))
        expect(await refusal(create({ dam: a.Secret }, { context }))).toEqual(await refusal(create({ dam: NOBODY })))
        const doc = (await payload.findByID({ collection: 'animals' as never, id: a['In closed']!, depth: 0, overrideAccess: false, user: users.editor, context } as never)) as unknown as Loc
        expect(doc.clutch).toEqual(maskedRead)
        const mixed = (await payload.findByID({ collection: 'animals' as never, id: a.Mixed!, depth: 0, overrideAccess: false, user: users.editor, context } as never)) as unknown as Loc
        expect(mixed.dam).toEqual(maskedRead)
        const dup = (await payload.duplicate({ collection: 'animals' as never, id: a.Mixed!, overrideAccess: false, user: users.editor, context } as never)) as unknown as Loc
        expect(JSON.stringify(await stored(String(dup.id)))).not.toContain(a.Secret!)
      })
    })

    describe('stored references count only where they are stored', () => {
      const asEditor = async (key: string) =>
        (await payload.findByID({ collection: 'animals' as never, id: a[key]!, depth: 0, locale: 'all', draft: true, overrideAccess: false, user: users.editor } as never)) as unknown as Loc
      const same = async (right: () => Promise<unknown>, wrong: () => Promise<unknown>) => {
        const r = await refusal(right)
        expect(r?.status).toBe(400)
        expect(await refusal(wrong)).toEqual(r)
        return r
      }

      it('a parent stored in one field or locale is refused in another, like a made-up ID', async () => {
        await animal('Slots', { dam: { en: a.Secret, fr: a['Public Dam'] }, clutch: { en: c.Closed, fr: c.Open } }, 'all')
        const before = await stored(a.Slots!)
        await same(update('Slots', { sire: a.Secret }), update('Slots', { sire: NOBODY }))
        await same(update('Slots', { sire: a.Secret }, { locale: 'fr' }), update('Slots', { sire: NOBODY }, { locale: 'fr' }))
        await same(update('Slots', { dam: { en: a.Secret, fr: a.Secret } }, { locale: 'all' }), update('Slots', { dam: { en: a.Secret, fr: NOBODY } }, { locale: 'all' }))
        await same(update('Slots', { clutch: { en: c.Closed, fr: c.Closed } }, { locale: 'all' }), update('Slots', { clutch: { en: c.Closed, fr: NOBODY } }, { locale: 'all' }))
        await same(update('Slots', { dam: { en: a['Public Dam'], fr: a.Secret } }, { locale: 'all' }), update('Slots', { dam: { en: a['Public Dam'], fr: NOBODY } }, { locale: 'all' }))
        await same(update('Slots', { clutch: { en: c.Open, fr: c.Closed } }, { locale: 'all' }), update('Slots', { clutch: { en: c.Open, fr: NOBODY } }, { locale: 'all' }))
        await same(update('Slots', { sire: a.Secret }, { draft: true, autosave: true }), update('Slots', { sire: NOBODY }, { draft: true, autosave: true }))
        expect(await stored(a.Slots!)).toEqual(before)
      })

      it('saving back what the editor reads is accepted in one locale and in all, and keeps the hidden values', async () => {
        const before = await stored(a.Slots!)
        const read = await asEditor('Slots')
        expect(await refusal(update('Slots', { dam: read.dam, sire: read.sire ?? null, clutch: read.clutch }, { locale: 'all' }))).toBeNull()
        for (const locale of ['en', 'fr']) {
          const one = (await payload.findByID({ collection: 'animals' as never, id: a.Slots!, depth: 0, locale, overrideAccess: false, user: users.editor } as never)) as unknown as Loc
          expect(await refusal(update('Slots', { dam: one.dam, sire: one.sire ?? null, clutch: one.clutch }, { locale })), locale).toBeNull()
          expect(await refusal(update('Slots', { dam: one.dam, clutch: one.clutch }, { locale, draft: true, autosave: true })), locale).toBeNull()
        }
        const after = await stored(a.Slots!)
        expect(after.dam).toEqual(before.dam)
        expect(after.clutch).toEqual(before.clutch)
      })

      it('a requester who reads every parent may move one to another field or locale', async () => {
        await animal('Movable', { dam: { en: a.Secret }, clutch: { en: c.Closed } }, 'all')
        const asAdmin = { user: users.admin }
        expect(await refusal(update('Movable', { dam: { en: null, fr: a.Secret }, sire: a.Secret, clutch: { en: null, fr: c.Closed } }, { locale: 'all', ...asAdmin }))).toBeNull()
        const after = await stored(a.Movable!)
        expect(after.sire).toBe(a.Secret)
        expect((after.dam as Loc).fr).toBe(a.Secret)
        expect((after.clutch as Loc).fr).toBe(c.Closed)
      })

      it('a birthing parent stored in one locale is refused in another, like a made-up ID', async () => {
        const litter = String((await payload.create({ collection: 'clutches' as never, data: { name: 'Litter', birthParent: { en: a.Secret, fr: a['Public Dam'] } } as never, locale: 'all' } as never)).id)
        const write = (birthParent: unknown) => () =>
          payload.update({ collection: 'clutches' as never, id: litter, data: { birthParent } as never, locale: 'all', overrideAccess: false, user: users.editor } as never)
        await same(write({ en: a.Secret, fr: a.Secret }), write({ en: a.Secret, fr: NOBODY }))
        expect(await refusal(write({ en: masked, fr: a['Public Dam'] }))).toBeNull()
        const after = (await payload.findByID({ collection: 'clutches' as never, id: litter, depth: 0, locale: 'all' } as never)) as unknown as Loc
        expect(after.birthParent).toEqual({ en: a.Secret, fr: a['Public Dam'] })
      })

      it('a birthing parent stored in one locale counts only there for a requester who reads every parent', async () => {
        // Nothing is hidden from this requester, so the keep step plays no part. The stored value names a record
        // that no longer exists: kept where it is stored, refused like a made-up ID anywhere else.
        const brood = String((await payload.create({ collection: 'clutches' as never, data: { name: 'Gone parent', birthParent: { en: a['Public Dam'], fr: a['Public Dam'] } } as never, locale: 'all' } as never)).id)
        await payload.db.updateOne({ collection: 'clutches', id: brood, data: { birthParent: { en: NOBODY, fr: a['Public Dam'] } } } as never)
        const write = (birthParent: unknown) => () =>
          payload.update({ collection: 'clutches' as never, id: brood, data: { birthParent } as never, locale: 'all', overrideAccess: false, user: users.admin } as never)
        expect(await refusal(write({ en: NOBODY, fr: a['Public Dam'] }))).toBeNull()
        expect((await refusal(write({ en: NOBODY, fr: NOBODY })))?.status).toBe(400)
        const after = (await payload.findByID({ collection: 'clutches' as never, id: brood, depth: 0, locale: 'all' } as never)) as unknown as Loc
        expect(after.birthParent).toEqual({ en: NOBODY, fr: a['Public Dam'] })
      })

      it('the reference check counts a stored reference only in its own locale when called on its own', async () => {
        // The last check on the collection, called directly, so the keep step before it plays no part.
        const lastCheck = (slug: string) => payload.collections[slug as never]!.config.hooks.beforeValidate!.at(-1)!
        const run = (slug: string, originalDoc: Record<string, unknown>, data: Record<string, unknown>) => async () => {
          const req = await createLocalReq({ user: users.editor, context: {} }, payload)
          return lastCheck(slug)({ data, originalDoc, req, context: {}, operation: 'update', collection: payload.collections[slug as never]!.config } as never)
        }
        const dam = { en: a.Secret, fr: a['Public Dam'] }
        const clutch = { en: c.Closed, fr: c.Open }
        const animal = { id: a.Slots, name: 'Slots', dam, clutch }
        expect(await refusal(run('animals', animal, { dam: { ...dam }, clutch: { ...clutch } }))).toBeNull()
        await same(run('animals', animal, { dam: { en: a['Public Dam'], fr: a.Secret } }), run('animals', animal, { dam: { en: a['Public Dam'], fr: NOBODY } }))
        await same(run('animals', animal, { clutch: { en: c.Open, fr: c.Closed } }), run('animals', animal, { clutch: { en: c.Open, fr: NOBODY } }))
      })

      it('a reference whose id reads differently each time is stored only as checked (create and update)', async () => {
        const shifting = (ids: string[], proxy: boolean): Loc => {
          let n = 0
          const next = () => ids[n++ % ids.length]
          if (!proxy)
            return {
              get id() {
                return next()
              },
            }
          return new Proxy({} as Loc, {
            get: (_t, k) => (k === 'id' ? next() : undefined),
            has: (_t, k) => k === 'id',
            ownKeys: () => ['id'],
            getOwnPropertyDescriptor: (_t, k) => (k === 'id' ? { configurable: true, enumerable: true, writable: true, value: next() } : undefined),
          })
        }
        const hidden = { dam: a.Secret!, sire: a.Secret!, clutch: c.Closed! }
        const readable = { dam: a['Public Dam']!, sire: a['Public Dam']!, clutch: c.Open! }
        for (const field of ['dam', 'sire', 'clutch'] as const)
          for (const proxy of [false, true])
            for (const order of [[readable[field], hidden[field]], [hidden[field], readable[field]], [readable[field], readable[field], hidden[field]], [readable[field], hidden[field], hidden[field]]])
              for (const locale of [undefined, 'all']) {
                const label = `${field} ${proxy ? 'proxy' : 'getter'} ${order.map((x) => (x === hidden[field] ? 'h' : 'r')).join('')} ${locale ?? 'one locale'}`
                const value = () => (locale && field !== 'sire' ? { en: shifting(order, proxy) } : shifting(order, proxy))
                const extra = locale ? { locale } : {}
                let made: Loc | null = null
                try {
                  made = (await create({ [field]: value() }, extra)()) as unknown as Loc
                } catch {}
                if (made) expect(JSON.stringify(await stored(String(made.id))), label).not.toContain(hidden[field])
                await refusal(update('Plain', { [field]: value() }, extra))
                expect(JSON.stringify(await stored(a.Plain!)), label).not.toContain(hidden[field])
              }
      })
    })

    describe('duplicate', () => {
      it('copies only what the requester can read, in every locale (Local API and REST)', async () => {
        const local = (await payload.duplicate({ collection: 'animals' as never, id: a.Mixed!, overrideAccess: false, user: users.editor } as never)) as unknown as Loc
        const copy = await stored(String(local.id))
        expect(JSON.stringify(copy)).not.toContain(a.Secret!)
        expect(JSON.stringify(copy)).not.toContain(c.Closed!)
        expect((copy.dam as Loc).fr).toBe(a['Public Dam'])
        expect((copy.clutch as Loc).fr).toBe(c.Open)
        const viaRest = await rest(`/animals/${a.Mixed}/duplicate`, 'editor', { method: 'POST', body: JSON.stringify({}) })
        expect(viaRest.status).toBeLessThan(300)
        const restCopy = await stored(String((viaRest.body.doc as Loc).id))
        expect(JSON.stringify(restCopy)).not.toContain(a.Secret!)
        expect(JSON.stringify(restCopy)).not.toContain(c.Closed!)
      })

      it('the parentage check on a create counts nothing on the source document as stored', async () => {
        // The second layer under the write check: called directly, as a duplicate reaches it, with the source as originalDoc.
        const opts = resolveOptions({ collection: 'animals', mode: 'mapped', fields: { label: 'name', parentage: { kind: 'role-fields', roles: { mother: 'dam', father: 'sire' }, cohort: 'clutch' } }, cohorts: { collection: 'clutches' }, hiddenRecords })
        const run = async (operation: 'create' | 'update') => {
          const req = await createLocalReq({ user: users.editor, context: {} }, payload)
          return parentageBeforeChange(opts)({ data: { name: 'Copy', clutch: c.Closed }, originalDoc: { id: a.Mixed, name: 'Mixed', clutch: c.Closed }, req, context: {}, operation, collection: payload.collections['animals' as never]!.config } as never)
        }
        await expect(run('create')).rejects.toMatchObject({ status: 400 })
        await expect(run('update')).resolves.toBeTruthy()
      })

      it('a trusted duplicate copies everything', async () => {
        const dup = (await payload.duplicate({ collection: 'animals' as never, id: a.Mixed!, locale: 'all' } as never)) as unknown as Loc
        const copy = await stored(String(dup.id))
        expect(copy.dam).toEqual({ en: a.Secret, fr: a['Public Dam'] })
        expect(copy.clutch).toEqual({ en: c.Closed, fr: c.Open })
      })
    })

    describe('reads', () => {
      it('a locale: all read shows no hidden ID in any locale (Local API and REST), and the readable one as stored', async () => {
        const doc = (await payload.findByID({ collection: 'animals' as never, id: a.Mixed!, depth: 0, locale: 'all', overrideAccess: false, user: users.editor } as never)) as unknown as Loc
        expect(doc.dam).toEqual({ en: maskedRead, fr: a['Public Dam'] })
        expect(doc.clutch).toEqual({ en: maskedRead, fr: c.Open })
        const { status, body } = await rest(`/animals/${a.Mixed}?locale=all&depth=1`, 'editor')
        expect(status).toBe(200)
        expect(JSON.stringify(body)).not.toContain(a.Secret!)
        expect(JSON.stringify(body)).not.toContain(c.Closed!)
        const admin = (await payload.findByID({ collection: 'animals' as never, id: a.Mixed!, depth: 0, locale: 'all', overrideAccess: false, user: users.admin } as never)) as unknown as Loc
        expect(admin.dam).toEqual({ en: a.Secret, fr: a['Public Dam'] })
      })

      it('REST reads of drafts are answered and redacted', async () => {
        const { status, body } = await rest(`/animals/${a['In closed']}?draft=true`, 'editor')
        expect(status).toBe(200)
        expect(body.clutch).toEqual(maskedRead)
      })

      it('REST restore of a version naming a hidden cohort is refused with a validation error, and the record is unchanged', async () => {
        await animal('Restore me', { clutch: c.Closed })
        const id = a['Restore me']!
        await payload.update({ collection: 'animals' as never, id, data: { clutch: c.Open } as never })
        const versions = await payload.findVersions({ collection: 'animals' as never, where: { parent: { equals: id } }, sort: '-createdAt', depth: 0 } as never)
        const closed = (versions.docs as unknown as { id: string; version: Loc }[]).find((v) => v.version.clutch === c.Closed)!
        const res = await rest(`/animals/versions/${closed.id}`, 'editor', { method: 'POST' })
        expect(res.status).toBe(400)
        const local = await refusal(() =>
          payload.restoreVersion({ collection: 'animals' as never, id: closed.id, overrideAccess: false, user: users.editor, context: { onepedigreeOverrideAccess: true } } as never),
        )
        expect(local?.status).toBe(400)
        expect((await stored(id)).clutch).toEqual({ en: c.Open })
      })
    })

    describe('restoring versions', () => {
      it('a restore that would drop a hidden parent is refused, whatever the caller puts under the trusted name in context', async () => {
        await animal('Restore drops', { dam: a['Public Dam'] })
        const id = a['Restore drops']!
        await payload.update({ collection: 'animals' as never, id, data: { dam: a.Secret } as never })
        const versions = await payload.findVersions({ collection: 'animals' as never, where: { parent: { equals: id } }, sort: '-createdAt', depth: 0 } as never)
        const older = (versions.docs as unknown as { id: string; version: Loc }[]).find((v) => JSON.stringify(v.version.dam).includes(a['Public Dam']!))!
        const restore = (context?: Record<string, unknown>) => () =>
          payload.restoreVersion({ collection: 'animals' as never, id: older.id, overrideAccess: false, user: users.editor, ...(context ? { context } : {}) } as never)
        const plain = await refusal(restore())
        expect(plain?.status).toBe(400)
        expect(await refusal(restore({ onepedigreeOverrideAccess: true }))).toEqual(plain)
        expect(JSON.stringify((await stored(id)).dam)).toContain(a.Secret!)
      })

      it('trusted code restores a version with localized parent and cohort values by writing them with access control overridden', async () => {
        await animal('Restore trusted', { dam: { en: a.Secret, fr: a['Public Dam'] }, clutch: { en: c.Closed, fr: c.Open } }, 'all')
        const id = a['Restore trusted']!
        await payload.update({ collection: 'animals' as never, id, data: { dam: { en: a['Other Dam'], fr: a['Other Dam'] }, clutch: { en: c['Open 2'], fr: c['Open 2'] } } as never, locale: 'all' } as never)
        const versions = await payload.findVersions({ collection: 'animals' as never, where: { parent: { equals: id } }, sort: '-createdAt', depth: 0, locale: 'all' } as never)
        const old = (versions.docs as unknown as { id: string; version: Loc }[]).find((v) => (v.version.dam as Loc | undefined)?.en === a.Secret)!
        expect(old).toBeTruthy()
        // restoreVersion checks references like a write with access control, even from trusted code.
        expect((await refusal(() => payload.restoreVersion({ collection: 'animals' as never, id: old.id } as never)))?.status).toBe(400)
        // The README's way: read the version in trusted code and write its values back.
        const { parent, version } = (await payload.findVersionByID({ collection: 'animals' as never, id: old.id, locale: 'all', depth: 0 } as never)) as unknown as { parent: string; version: Loc }
        expect(String(parent)).toBe(id)
        const { dam, sire, clutch } = version
        expect(await refusal(() => payload.update({ collection: 'animals' as never, id: parent, data: { dam, sire, clutch } as never, locale: 'all', overrideAccess: true } as never))).toBeNull()
        const now = await stored(id)
        expect(now.dam).toEqual({ en: a.Secret, fr: a['Public Dam'] })
        expect(now.clutch).toEqual({ en: c.Closed, fr: c.Open })
      })

      it('a restore is checked in every locale: hidden values still stored in their own locale come back, others are refused', async () => {
        const all = { dam: { en: a.Secret, fr: a.Secret }, clutch: { en: c.Closed, fr: c.Closed } }
        await animal('Restore every locale', { name: 'First', ...all }, 'all')
        const id = a['Restore every locale']!
        const set = (data: Record<string, unknown>) => payload.update({ collection: 'animals' as never, id, data: data as never, locale: 'all' } as never)
        await set({ name: 'Second', dam: { en: a.Secret, fr: a['Other Dam'] }, clutch: { en: c.Closed, fr: c['Open 2'] } })
        const versions = await payload.findVersions({ collection: 'animals' as never, where: { parent: { equals: id } }, sort: 'createdAt', depth: 0, locale: 'all', limit: 50 } as never)
        const first = (versions.docs as unknown as { id: string; version: Loc }[]).find((v) => (v.version.dam as Loc | undefined)?.fr === a.Secret)!
        expect(first).toBeTruthy()
        const restore = (extra: Record<string, unknown> = {}) => () => payload.restoreVersion({ collection: 'animals' as never, id: first.id, overrideAccess: false, user: users.editor, ...extra } as never)
        // The French values are no longer stored, and this editor can't read them.
        const local = await refusal(restore())
        expect(local?.status).toBe(400)
        expect(local!.errors.join()).toContain('does not exist or you cannot access it')
        expect((await rest(`/animals/versions/${first.id}`, 'editor', { method: 'POST' })).status).toBe(400)
        expect((await refusal(restore({ draft: true })))?.status).toBe(400)
        expect((await refusal(() => payload.restoreVersion({ collection: 'animals' as never, id: first.id } as never)))?.status).toBe(400)
        expect((await stored(id)).dam).toEqual({ en: a.Secret, fr: a['Other Dam'] })
        // Stored again in the same places: the version restores, hidden values included.
        await set(all)
        await set({ name: 'Third' })
        expect(await refusal(restore())).toBeNull()
        const now = await stored(id)
        expect(now.dam).toEqual(all.dam)
        expect(now.clutch).toEqual(all.clutch)
        // A later update on the restore's own request is an ordinary update: a hidden ID it sends is refused.
        const shared = await createLocalReq({ user: users.editor }, payload)
        expect(await refusal(() => payload.restoreVersion({ collection: 'animals' as never, id: first.id, overrideAccess: false, user: users.editor, req: shared } as never))).toBeNull()
        const onShared = await refusal(update('Restore every locale', { dam: a.Secret }, { req: shared }))
        expect(onShared?.status).toBe(400)
        expect(onShared).toEqual(await refusal(update('Restore every locale', { dam: NOBODY })))
        // Payload's own restore flag, passed by a caller on an ordinary update, exempts nothing.
        const forged = await refusal(update('Restore every locale', { dam: a.Secret }, { context: { isRestoringVersion: true } }))
        expect(forged).toEqual(await refusal(update('Restore every locale', { dam: NOBODY })))
        expect(forged?.status).toBe(400)
      })
    })

    describe('filtering by the cohort', () => {
      const find = (where: Where, extra: Record<string, unknown> = {}) => () =>
        payload.find({ collection: 'animals' as never, where, depth: 0, overrideAccess: false, user: users.editor, ...extra } as never)
      const refusedLike = async (run: () => Promise<unknown>) => {
        const r = await refusal(run)
        expect(r?.status).toBe(400)
        return r
      }

      it('equals, in, not_equals and not_in work for readable cohorts and are refused for hidden and made-up ones alike', async () => {
        const open = await payload.find({ collection: 'animals' as never, where: { clutch: { equals: c.Brood } }, depth: 0, overrideAccess: false, user: users.editor } as never)
        expect(open.docs.map((d) => (d as { name?: string }).name).sort()).toEqual(['In open', 'In open B'])
        for (const op of ['equals', 'not_equals']) {
          const hidden = await refusedLike(find({ clutch: { [op]: c['Hidden brood'] } }))
          expect(await refusal(find({ clutch: { [op]: NOBODY } }))).toEqual(hidden)
        }
        for (const op of ['in', 'not_in']) {
          const hidden = await refusedLike(find({ clutch: { [op]: [c.Brood, c['Hidden brood']] } }))
          expect(await refusal(find({ clutch: { [op]: [c.Brood, NOBODY] } }))).toEqual(hidden)
          expect(await refusal(find({ clutch: { [op]: `${c.Brood},${c['Hidden brood']}` } }))).toEqual(hidden)
        }
        for (const op of ['like', 'contains', 'near', 'greater_than']) await refusedLike(find({ clutch: { [op]: c.Brood } }))
      })

      it('nesting in and/or, locale-qualified keys and count get the same answers', async () => {
        await refusedLike(find({ or: [{ name: { equals: 'x' } }, { and: [{ clutch: { equals: c['Hidden brood'] } }] }] }))
        await refusedLike(find({ AND: [{ 'clutch.fr': { equals: c['Hidden brood'] } }] } as never))
        await refusedLike(find({ clutch__en: { equals: c['Hidden brood'] } } as never))
        await refusedLike(() => payload.count({ collection: 'animals' as never, where: { clutch: { equals: c['Hidden brood'] } }, overrideAccess: false, user: users.editor } as never))
        await refusedLike(() => payload.count({ collection: 'animals' as never, where: { clutch: { equals: NOBODY } }, overrideAccess: false, user: users.editor } as never))
        const n = await payload.count({ collection: 'animals' as never, where: { or: [{ clutch: { equals: c.Brood } }] }, overrideAccess: false, user: users.editor } as never)
        expect(n.totalDocs).toBe(2)
      })

      it('sorting, distinct values and paths into the cohort are refused', async () => {
        await refusedLike(find({}, { sort: 'clutch' }))
        await refusedLike(find({}, { sort: '-clutch' }))
        await refusedLike(() => payload.findDistinct({ collection: 'animals' as never, field: 'clutch', overrideAccess: false, user: users.editor } as never))
        await refusedLike(find({ 'clutch.name': { equals: 'Closed' } }))
        await refusedLike(find({ 'clutch.visibility': { equals: 'private' } }))
      })

      it('exists and an empty value are allowed only where a hidden cohort shows as a placeholder', async () => {
        for (const where of [{ clutch: { exists: true } }, { clutch: { equals: null } }] as Where[]) {
          const r = await refusal(find(where))
          if (hiddenRecords === 'placeholder') expect(r).toBeNull()
          else expect(r?.status).toBe(400)
        }
      })

      it('versions, REST and GraphQL get the same answers', async () => {
        const v = await refusal(() => payload.findVersions({ collection: 'animals' as never, where: { 'version.clutch': { equals: c['Hidden brood'] } }, overrideAccess: false, user: users.editor } as never))
        expect(v?.status).toBe(400)
        expect(await refusal(() => payload.findVersions({ collection: 'animals' as never, where: { 'version.clutch': { equals: NOBODY } }, overrideAccess: false, user: users.editor } as never))).toEqual(v)
        const hidden = await rest(`/animals?where[clutch][equals]=${c['Hidden brood']}`, 'editor')
        expect(hidden.status).toBe(400)
        expect(await rest(`/animals?where[clutch][equals]=${NOBODY}`, 'editor')).toEqual(hidden)
        expect((await rest(`/animals?where[clutch][equals]=${c.Brood}`, 'editor')).status).toBe(200)
        expect((await rest(`/animals/count?where[clutch][equals]=${c['Hidden brood']}`, 'editor')).status).toBe(400)
        const gq = await asGraphQL('editor', `{ Animals(where: { clutch: { equals: "${c['Hidden brood']}" } }) { docs { id } } }`)
        expect(gq.errors?.length).toBe(1)
        expect(JSON.stringify((await asGraphQL('editor', `{ Animals(where: { clutch: { equals: "${NOBODY}" } }) { docs { id } } }`)).errors)).toBe(JSON.stringify(gq.errors))
      })

      it('a requester who can read every cohort, and trusted code, filter freely', async () => {
        const admin = await payload.find({ collection: 'animals' as never, where: { clutch: { equals: c['Hidden brood'] } }, depth: 0, overrideAccess: false, user: users.admin } as never)
        expect(admin.docs.length).toBe(2)
        const trusted = await payload.find({ collection: 'animals' as never, where: { clutch: { equals: c['Hidden brood'] } }, sort: 'clutch', depth: 0 } as never)
        expect(trusted.docs.length).toBe(2)
        expect((await payload.findDistinct({ collection: 'animals' as never, field: 'clutch' } as never)).values.length).toBeGreaterThan(0)
      })

      it('the cohort view, cohort members and relatives still answer for a readable cohort', async () => {
        const view = await callEndpoint(payload, 'animals', '/:id/pedigree', { id: a['In open']! }, { user: users.editor!, query: { view: 'cohort' } })
        expect(view.status).toBe(200)
        expect(JSON.stringify(view.body)).toContain(a['In open B']!)
        const members = await callEndpoint(payload, 'clutches', '/:id/members', { id: c.Brood! }, { user: users.editor! })
        expect(members.status).toBe(200)
        expect(JSON.stringify(members.body)).toContain(a['In open B']!)
        const relatives = await callEndpoint(payload, 'animals', '/:id/relatives', { id: a['In open']! }, { user: users.editor! })
        expect(relatives.status).toBe(200)
        expect(relatives.body.cohort.id).toBe(c.Brood)
      })
    })
  })
