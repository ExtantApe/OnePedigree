import { configToSchema } from '@payloadcms/graphql'
import { createRequire } from 'node:module'
import { createLocalReq, handleEndpoints, type Access, type CollectionConfig, type Field, type Payload, type TypedUser, type Where } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { onePedigree } from '../src'
import { callEndpoint, startPayload, usersCollection, keyOf } from './helpers'

/**
 * A cohort must be readable by the editor before a write can set it, and a cohort the reader can't read shows no ID
 * anywhere. A hidden cohort and a made-up one get the same answer. A stored cohort the editor can't read is kept when
 * they save. The pedigree revision moves only when what the reader receives changes. Made-up data only.
 */
// The CommonJS build, as @payloadcms/graphql loads it.
const { graphql } = createRequire(import.meta.url)('graphql') as typeof import('graphql')
const role = (u: unknown) => (u as { role?: string } | null)?.role
const publicOnly = { visibility: { equals: 'public' } } as Where
const read: Access = ({ req }) => (role(req.user) === 'admin' ? true : publicOnly)
const write: Access = ({ req }) => Boolean(req.user)
/** Cohort read access that fails outright for one role: an error counts as unreadable. */
const cohortRead: Access = ({ req }) => {
  if (role(req.user) === 'public-editor') throw new Error('cohort access unavailable')
  return read({ req } as never)
}
const visibility = { name: 'visibility', type: 'select', options: ['public', 'private'], defaultValue: 'public' } as Field

const NOBODY = '64b0000000000000000000aa'
type Doc = { id: string; clutch?: unknown; dam?: unknown; name?: string }
type Refusal = { status: number | undefined; errors: string[] } | null

export const cohortReadabilityTests = (hiddenRecords: 'omit' | 'placeholder', { filterOptions = false } = {}) =>
  describe(`cohort readability (${hiddenRecords}${filterOptions ? ', with filterOptions' : ''})`, () => {
    const animals: CollectionConfig = {
      slug: 'animals',
      access: { read, create: write, update: write, delete: write, readVersions: write },
      versions: { maxPerDoc: 10 },
      fields: [
        { name: 'name', type: 'text' },
        visibility,
        { name: 'dam', type: 'relationship', relationTo: 'animals' },
        { name: 'sire', type: 'relationship', relationTo: 'animals' },
        { name: 'clutch', type: 'relationship', relationTo: 'clutches', ...(filterOptions ? { filterOptions: { name: { exists: true } } } : {}) },
      ],
    }
    const clutches: CollectionConfig = {
      slug: 'clutches',
      access: { read: cohortRead, create: write, update: write },
      fields: [{ name: 'name', type: 'text' }, visibility],
    }

    let payload: Payload
    let stop: () => Promise<void>
    const users: Record<string, TypedUser> = {}
    const tokens: Record<string, string> = {}
    const a: Record<string, string> = {}
    const c: Record<string, string> = {}
    /** What the reader sees in place of a cohort they can't read. */
    const masked = (api: 'local' | 'graphql' = 'local') => (hiddenRecords === 'placeholder' && api === 'local' ? { private: true } : api === 'graphql' ? null : undefined)

    const animal = async (key: string, data: Record<string, unknown> = {}) => {
      a[key] = String((await payload.create({ collection: 'animals' as never, data: { name: key, ...data } as never })).id)
    }
    const trusted = async (key: string) => (await payload.findByID({ collection: 'animals' as never, id: a[key]!, depth: 0 })) as unknown as Doc
    const reset = (key: string, data: Record<string, unknown>) => payload.update({ collection: 'animals' as never, id: a[key]!, data: data as never })
    const asUser = (who: string, key: string, depth = 0) =>
      payload.findByID({ collection: 'animals' as never, id: a[key]!, depth, overrideAccess: false, user: users[who] } as never) as unknown as Promise<Doc>
    /** Status and each message with its path: everything a failed write says back. */
    const refusal = async (run: () => Promise<unknown>): Promise<Refusal> => {
      try {
        await run()
      } catch (e) {
        const err = e as { status?: number; data?: { errors?: { path: string; message: string }[] } }
        return { status: err.status, errors: (err.data?.errors ?? []).map((x) => `${x.path}: ${x.message}`) }
      }
      return null
    }
    const update = (who: string, key: string, data: Record<string, unknown>) => () =>
      payload.update({ collection: 'animals' as never, id: a[key]!, data: data as never, overrideAccess: false, user: users[who] } as never)
    const create = (who: string, data: Record<string, unknown>) => () =>
      payload.create({ collection: 'animals' as never, data: { name: 'New', ...data } as never, overrideAccess: false, user: users[who] } as never)
    const rest = async (path: string, who: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers)
      headers.set('Authorization', `JWT ${tokens[who]}`)
      if (init.body) headers.set('Content-Type', 'application/json')
      const res = await handleEndpoints({ config: payload.config, payloadInstanceCacheKey: keyOf(payload), request: new Request(`http://localhost/api${path}`, { ...init, headers }) })
      return { status: res.status, body: (await res.json()) as Record<string, unknown> }
    }
    const pedigree = (who: string, key: string, query: Record<string, string> = {}) =>
      callEndpoint(payload, 'animals', '/:id/pedigree', { id: a[key]! }, { user: users[who]!, query })

    beforeAll(async () => {
      ;({ payload, stop } = await startPayload({
        collections: [usersCollection, animals, clutches],
        plugins: [
          onePedigree({
            collection: 'animals',
            mode: 'mapped',
            fields: { label: 'name', parentage: { kind: 'role-fields', roles: { mother: 'dam', father: 'sire' }, cohort: 'clutch' } },
            cohorts: { collection: 'clutches' },
            hiddenRecords,
          }),
        ],
      }))
      for (const r of ['admin', 'editor', 'public-editor']) {
        users[r] = (await payload.create({ collection: 'users', data: { email: `${r}@example.com`, password: 'a-long-test-password', role: r } as never })) as TypedUser
        const login = await handleEndpoints({
          config: payload.config,
          payloadInstanceCacheKey: keyOf(payload),
          request: new Request('http://localhost/api/users/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: `${r}@example.com`, password: 'a-long-test-password' }),
          }),
        })
        tokens[r] = ((await login.json()) as { token: string }).token
      }
      for (const [key, vis] of [['Open', 'public'], ['Open 2', 'public'], ['Closed', 'private']] as const)
        c[key] = String((await payload.create({ collection: 'clutches' as never, data: { name: key, visibility: vis } as never })).id)
      await animal('Public Dam')
      await animal('Plain')
      // Siblings too, so relatives loads each cohort's other member.
      for (const key of ['In open', 'In open B']) await animal(key, { clutch: c.Open, dam: a['Public Dam'] })
      for (const key of ['In closed', 'In closed B']) await animal(key, { clutch: c.Closed, dam: a['Public Dam'] })
      await animal('Secret', { visibility: 'private' })
    })
    afterAll(async () => stop?.())

    describe('writes', () => {
      it('refuses a hidden cohort on create with the same words and status as a missing one', async () => {
        const hidden = await refusal(create('editor', { clutch: c.Closed }))
        expect(hidden).not.toBeNull()
        expect(hidden!.errors.join()).toMatch(/clutch/)
        expect(await refusal(create('editor', { clutch: NOBODY }))).toEqual(hidden)
        expect(await refusal(create('editor', { clutch: c.Open }))).toBeNull()
        // A reader of every cohort still can't set one that doesn't exist.
        expect(await refusal(create('admin', { clutch: NOBODY }))).toEqual(hidden)
        expect(await refusal(create('admin', { clutch: c.Closed }))).toBeNull()
      })

      it('refuses a hidden cohort on update with the same words and status as a missing one', async () => {
        const hidden = await refusal(update('editor', 'Plain', { clutch: c.Closed }))
        expect(hidden).not.toBeNull()
        expect(await refusal(update('editor', 'Plain', { clutch: NOBODY }))).toEqual(hidden)
        expect((await trusted('Plain')).clutch ?? null).toBeNull()
        expect(await refusal(update('editor', 'Plain', { clutch: c.Open }))).toBeNull()
        await reset('Plain', { clutch: null })
      })

      it('gives a bulk update the same answer for a hidden cohort as for a missing one', async () => {
        const bulk = async (clutch: string) => {
          const res = (await payload.update({ collection: 'animals' as never, where: { id: { equals: a.Plain } }, data: { clutch } as never, overrideAccess: false, user: users.editor } as never)) as unknown as { docs: unknown[]; errors: unknown[] }
          return { docs: res.docs.length, errors: res.errors }
        }
        const hidden = await bulk(c.Closed!)
        expect(hidden.docs).toBe(0)
        expect(hidden.errors.length).toBe(1)
        expect(await bulk(NOBODY)).toEqual(hidden)
        expect((await trusted('Plain')).clutch ?? null).toBeNull()
      })

      it('counts a cohort access check that errors as unreadable', async () => {
        const failing = await refusal(create('public-editor', { clutch: c.Open }))
        expect(failing).not.toBeNull()
        expect(await refusal(create('public-editor', { clutch: NOBODY }))).toEqual(failing)
      })

      it('keeps a stored cohort the editor cannot read when they save other changes or what they read', async () => {
        const seen = await asUser('editor', 'In closed')
        expect(seen.clutch).toEqual(masked())
        for (const data of [{ name: 'In closed' }, { clutch: null }, { clutch: seen.clutch }, { sire: a.Plain }]) {
          expect(await refusal(update('editor', 'In closed', data))).toBeNull()
          expect((await trusted('In closed')).clutch).toBe(c.Closed)
        }
        expect(await refusal(update('editor', 'In closed', { clutch: { private: true } }))).toBeNull()
        expect((await trusted('In closed')).clutch).toBe(c.Closed)
        await reset('In closed', { sire: null })
      })

      it('refuses to replace a stored cohort the editor cannot read, with or without a readable replacement', async () => {
        const readable = await refusal(update('editor', 'In closed', { clutch: c.Open }))
        expect(readable?.errors).toEqual(['clutch: This cohort is private to you, so you can’t change or remove it. Ask someone who can see it.'])
        expect(await refusal(update('editor', 'In closed', { clutch: NOBODY }))).toEqual(readable)
        expect((await trusted('In closed')).clutch).toBe(c.Closed)
      })

      it('refuses the stored cohort ID itself, sent by an editor who cannot read it', async () => {
        const made = await refusal(update('editor', 'In closed', { clutch: NOBODY }))
        expect(made).not.toBeNull()
        expect(await refusal(update('editor', 'In closed', { clutch: c.Closed }))).toEqual(made)
        const bulk = (await payload.update({ collection: 'animals' as never, where: { id: { equals: a['In closed'] } }, data: { clutch: c.Closed } as never, overrideAccess: false, user: users.editor } as never)) as unknown as { docs: unknown[]; errors: unknown[] }
        expect(bulk.docs.length).toBe(0)
        expect(bulk.errors.length).toBe(1)
        expect((await trusted('In closed')).clutch).toBe(c.Closed)
      })

      it('keeps the cohort through a REST save of what the editor read', async () => {
        const seen = await rest(`/animals/${a['In closed']}`, 'editor')
        expect(seen.status).toBe(200)
        expect(JSON.stringify(seen.body)).not.toContain(c.Closed!)
        const { status } = await rest(`/animals/${a['In closed']}`, 'editor', { method: 'PATCH', body: JSON.stringify({ name: 'In closed', clutch: seen.body.clutch ?? null }) })
        expect(status).toBe(200)
        expect((await trusted('In closed')).clutch).toBe(c.Closed)
      })

      it('leaves trusted server code free to set any cohort', async () => {
        await reset('Plain', { clutch: c.Closed })
        expect((await trusted('Plain')).clutch).toBe(c.Closed)
        await reset('Plain', { clutch: null })
        const made = await payload.create({ collection: 'animals' as never, data: { name: 'Trusted', clutch: c.Closed } as never, depth: 0 })
        expect((made as unknown as Doc).clutch).toBe(c.Closed)
        await payload.delete({ collection: 'animals' as never, id: made.id })
      })

      it('the validate endpoint answers a hidden cohort the same as a missing one, the stored one included', async () => {
        // The answer names the ID that was sent; everything else must match.
        const validate = async (key: string, cohort: string, who = 'editor') => {
          const res = await callEndpoint(payload, 'animals', '/:id/pedigree/validate', { id: a[key]! }, { user: users[who]!, body: { parents: [], cohort } })
          return JSON.parse(JSON.stringify(res).replaceAll(cohort, '<sent>'))
        }
        const hidden = await validate('Plain', c.Closed!)
        expect(hidden.body.valid).toBe(false)
        expect(await validate('Plain', NOBODY)).toEqual(hidden)
        expect((await validate('Plain', c.Open!)).body.valid).toBe(true)
        expect(await validate('In closed', c.Closed!)).toEqual(hidden)
        expect((await validate('Plain', c.Closed!, 'admin')).body.valid).toBe(true)
        expect((await validate('Plain', NOBODY, 'admin')).body.valid).toBe(false)
      })
    })

    describe('reads', () => {
      it('shows no ID for a cohort the reader cannot read, at any depth, in find and findByID', async () => {
        for (const depth of [0, 1]) {
          const doc = await asUser('editor', 'In closed', depth)
          expect(doc.clutch).toEqual(masked())
          expect(JSON.stringify(doc)).not.toContain(c.Closed!)
          const list = await payload.find({ collection: 'animals' as never, depth, limit: 100, overrideAccess: false, user: users.editor } as never)
          expect(JSON.stringify(list.docs)).not.toContain(c.Closed!)
        }
        const open = await asUser('editor', 'In open')
        expect(open.clutch).toBe(c.Open)
      })

      it('leaves a hidden dam or cohort out of the document in omit mode, so it looks like no value', async () => {
        const id = String((await payload.create({ collection: 'animals' as never, data: { name: 'Hidden dam kid', clutch: c.Closed, dam: a.Secret } as never })).id)
        const doc = (await payload.findByID({ collection: 'animals' as never, id, depth: 0, overrideAccess: false, user: users.editor } as never)) as unknown as Doc
        if (hiddenRecords === 'omit') {
          expect('clutch' in doc).toBe(false)
          expect('dam' in doc).toBe(false)
          expect(JSON.stringify(doc)).not.toMatch(/"(clutch|dam)"/)
        } else {
          expect(doc.clutch).toEqual({ private: true })
          expect(doc.dam).toEqual({ private: true })
        }
        const all = (await payload.findByID({ collection: 'animals' as never, id, depth: 0, locale: 'all', overrideAccess: false, user: users.editor } as never)) as unknown as Doc
        expect(JSON.stringify(all)).not.toContain(c.Closed!)
      })

      it('shows the cohort as stored to a reader who can read it, and to trusted code', async () => {
        expect((await asUser('admin', 'In closed')).clutch).toBe(c.Closed)
        expect((await trusted('In closed')).clutch).toBe(c.Closed)
      })

      it('counts a cohort access check that errors as unreadable on reads', async () => {
        const doc = await asUser('public-editor', 'In open')
        expect(doc.clutch).toEqual(masked())
        expect(JSON.stringify(doc)).not.toContain(c.Open!)
      })

      it('REST: no ID for an unreadable cohort', async () => {
        for (const depth of [0, 1]) {
          const { status, body } = await rest(`/animals?depth=${depth}&limit=100`, 'editor')
          expect(status).toBe(200)
          expect(JSON.stringify(body)).not.toContain(c.Closed!)
        }
      })

      it('GraphQL: an unreadable cohort is null', async () => {
        const { schema } = configToSchema(payload.config)
        const ask = async (who: string) => {
          const req = await createLocalReq({ user: users[who] as never }, payload)
          ;(req as { payloadAPI: string }).payloadAPI = 'GraphQL'
          return graphql({
            schema,
            source: `{ Animal(id: "${a['In closed']}") { id clutch { id name } } Animals(limit: 100) { docs { id clutch { id } } } }`,
            contextValue: { req, headers: new Headers() },
          })
        }
        const editor = await ask('editor')
        expect(editor.errors).toBeUndefined()
        expect((editor.data as { Animal: { clutch: unknown } }).Animal.clutch).toBe(masked('graphql'))
        expect(JSON.stringify(editor)).not.toContain(c.Closed!)
        expect(JSON.stringify(await ask('admin'))).toContain(c.Closed!)
      })

      it('versions: no ID for an unreadable cohort', async () => {
        const versions = await payload.findVersions({ collection: 'animals' as never, where: { parent: { equals: a['In closed'] } }, depth: 0, overrideAccess: false, user: users.editor } as never)
        expect(versions.docs.length).toBeGreaterThan(0)
        expect(JSON.stringify(versions.docs)).not.toContain(c.Closed!)
        const all = await payload.findVersions({ collection: 'animals' as never, where: { parent: { equals: a['In closed'] } }, depth: 0 } as never)
        expect(JSON.stringify(all.docs)).toContain(c.Closed!)
      })

      it('relatives: an unreadable cohort is null, with no mates', async () => {
        const hidden = await callEndpoint(payload, 'animals', '/:id/relatives', { id: a['In closed']! }, { user: users.editor! })
        expect(hidden.status).toBe(200)
        expect(hidden.body.cohort).toBeNull()
        expect(JSON.stringify(hidden.body)).not.toContain(c.Closed!)
        const open = await callEndpoint(payload, 'animals', '/:id/relatives', { id: a['In open']! }, { user: users.editor! })
        expect(open.body.cohort.id).toBe(c.Open)
        expect(open.body.cohort.mates.map((m: { id: string }) => m.id)).toEqual([a['In open B']])
        const admin = await callEndpoint(payload, 'animals', '/:id/relatives', { id: a['In closed']! }, { user: users.admin! })
        expect(admin.body.cohort.id).toBe(c.Closed)
        expect(admin.body.cohort.mates.map((m: { id: string }) => m.id)).toEqual([a['In closed B']])
      })

      it('pedigree: no unreadable cohort ID, and the cohort view answers a hidden cohort the same as a missing one', async () => {
        for (const view of ['pedigree', 'population', 'cohort']) {
          const res = await pedigree('editor', 'In closed', { view })
          expect(res.status).toBe(200)
          expect(JSON.stringify(res.body)).not.toContain(c.Closed!)
        }
        const hidden = await pedigree('editor', 'In open', { view: 'cohort', cohortId: c.Closed! })
        expect(await pedigree('editor', 'In open', { view: 'cohort', cohortId: NOBODY })).toEqual(hidden)
        expect(JSON.stringify(hidden.body)).not.toContain(c.Closed!)
        const admin = await pedigree('admin', 'In open', { view: 'cohort', cohortId: c.Closed! })
        expect(JSON.stringify(admin.body)).toContain(a['In closed B']!)
      })
    })

    describe('pedigree revision', () => {
      it('stays put for changes the reader cannot see, and moves for ones they can', async () => {
        // Secret, a record the editor can't read, becomes a child of the focal record and gets a father.
        const rev = async () => (await pedigree('editor', 'Public Dam', { view: 'hourglass' })).body.revision as string
        const first = await rev()
        expect(typeof first).toBe('string')
        expect(await rev()).toBe(first)
        await reset('Secret', { dam: a['Public Dam'] })
        await reset('Secret', { sire: a.Plain })
        expect(await rev()).toBe(first)
        await reset('In open', { sire: a.Plain })
        const moved = await rev()
        expect(moved).not.toBe(first)
        await reset('In open', { sire: null })
        expect(await rev()).toBe(first)
      })
    })
  })
