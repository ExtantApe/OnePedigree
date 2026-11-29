import { APIError, createLocalReq, handleEndpoints, initTransaction, killTransaction, type Access, type CollectionConfig, type Payload, type TypedUser, type Where } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { onePedigree } from '../src'
import type { CohortWriteConfirmArgs } from '../src/types'
import { callEndpoint, keyOf, startPayload, usersCollection } from './helpers'

/**
 * `cohorts.confirmWrite`: the host's say on cohort writes by a requester with access control on. Whether it is asked,
 * what it is told and what the requester sees never depend on a stored value the requester can't read, and its
 * arguments never name a record they can't read. Only an answer of exactly `true` lets the write go ahead, and every
 * refusal reads the same, including no answer in time. Trusted server code is never asked. Without the hook nothing
 * changes (every other suite runs without it). Made-up data only.
 */
const role = (u: unknown) => (u as { role?: string } | null)?.role
const read: Access = ({ req }) => (role(req.user) === 'admin' ? true : ({ visibility: { equals: 'public' } } as Where))
const write: Access = ({ req }) => Boolean(req.user)
const TIMEOUT = 300

const animals: CollectionConfig = {
  slug: 'animals',
  access: { read, create: write, update: write, delete: write, readVersions: write },
  versions: { drafts: true },
  fields: [
    { name: 'name', type: 'text' },
    { name: 'visibility', type: 'select', options: ['public', 'private'], defaultValue: 'public' },
    { name: 'dam', type: 'relationship', relationTo: 'animals' },
    { name: 'sire', type: 'relationship', relationTo: 'animals' },
    { name: 'clutch', type: 'relationship', relationTo: 'clutches', localized: true },
  ],
}
const clutches: CollectionConfig = {
  slug: 'clutches',
  access: { read, create: write, update: write, delete: write },
  fields: [
    { name: 'name', type: 'text' },
    { name: 'visibility', type: 'select', options: ['public', 'private'], defaultValue: 'public' },
    { name: 'mother', type: 'relationship', relationTo: 'animals', localized: true },
  ],
}

type Refusal = string[] | null
const NOT_CONFIRMED = /^clutch: .*not confirmed/

for (const hiddenRecords of ['placeholder', 'omit'] as const)
  describe(`confirmWrite (hiddenRecords: ${hiddenRecords})`, () => {
    let payload: Payload
    let stop: () => Promise<void>
    let token = ''
    const users: Record<string, TypedUser> = {}
    const a: Record<string, string> = {}
    const c: Record<string, string> = {}

    /** What the hook was asked, without the request; and who the request was for. */
    const calls: (Omit<CohortWriteConfirmArgs, 'req'> & { user: unknown })[] = []
    let answer: (args: CohortWriteConfirmArgs) => unknown = () => true

    const animal = async (key: string, data: Record<string, unknown> = {}) => {
      a[key] = String((await payload.create({ collection: 'animals' as never, data: { name: key, _status: 'published', ...data } as never })).id)
    }
    const clutch = async (key: string, data: Record<string, unknown> = {}) => {
      c[key] = String((await payload.create({ collection: 'clutches' as never, data: { name: key, ...data } as never })).id)
    }
    const refusal = async (run: () => Promise<unknown>): Promise<Refusal> => {
      try {
        await run()
      } catch (e) {
        const errors = (e as { data?: { errors?: { path: string; message: string }[] } }).data?.errors
        return errors ? errors.map((x) => `${x.path}: ${x.message}`) : [String((e as Error).message)]
      }
      return null
    }
    const asViewer = (collection: string, id: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}) => () =>
      payload.update({ collection: collection as never, id, data: data as never, overrideAccess: false, user: users.viewer, ...extra } as never)
    const createAsViewer = (collection: string, data: Record<string, unknown>) => () =>
      payload.create({ collection: collection as never, data: { _status: 'published', ...data } as never, overrideAccess: false, user: users.viewer } as never)
    const stored = async (collection: string, id: string) => (await payload.findByID({ collection: collection as never, id, depth: 0 } as never)) as unknown as Record<string, unknown>
    /** The value stored in French, without falling back to English. */
    const storedFr = async (collection: string, id: string, field: string) =>
      ((await payload.findByID({ collection: collection as never, id, depth: 0, locale: 'all' } as never)) as unknown as Record<string, Record<string, unknown> | undefined>)[field]?.fr ?? null
    /** A father different from the one stored, so the write changes the parentage. */
    const otherSire = async (id: string) => ((await stored('animals', id)).sire === a['Sire A'] ? a['Sire B'] : a['Sire A'])
    const rest = async (path: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers)
      headers.set('Authorization', `JWT ${token}`)
      if (init.body) headers.set('Content-Type', 'application/json')
      const res = await handleEndpoints({ config: payload.config, payloadInstanceCacheKey: keyOf(payload), request: new Request(`http://localhost/api${path}`, { ...init, headers }) })
      return { status: res.status, body: (await res.json()) as { errors?: { message?: string; data?: { errors?: { path: string; message: string }[] } }[] } }
    }
    /** What a REST update answered, without anything that differs per record. */
    const restAnswer = async (id: string, data: Record<string, unknown>) => {
      const r = await rest(`/animals/${id}`, { method: 'PATCH', body: JSON.stringify(data) })
      return { status: r.status, errors: (r.body.errors ?? []).map((e) => ({ message: e.message, fields: e.data?.errors ?? null })) }
    }
    const asked = () => calls.map(({ kind, operation }) => `${kind}/${operation}`)

    beforeAll(async () => {
      ;({ payload, stop } = await startPayload({
        collections: [usersCollection, animals, clutches],
        localization: { locales: ['en', 'fr'], defaultLocale: 'en' },
        plugins: [
          onePedigree({
            collection: 'animals',
            mode: 'mapped',
            fields: { label: 'name', parentage: { kind: 'role-fields', roles: { mother: 'dam', father: 'sire' }, cohort: 'clutch' } },
            cohorts: {
              collection: 'clutches',
              birthParentField: 'mother',
              confirmWriteTimeout: TIMEOUT,
              confirmWrite: (args) => {
                const { req, ...rest } = args
                calls.push({ ...rest, user: (req.user as { id?: unknown } | null)?.id })
                return answer(args)
              },
            },
            hiddenRecords,
          }),
        ],
      }))
      for (const r of ['admin', 'viewer'])
        users[r] = (await payload.create({ collection: 'users', data: { email: `${r}@example.com`, password: 'a-long-test-password', role: r } as never })) as TypedUser
      const login = await handleEndpoints({
        config: payload.config,
        payloadInstanceCacheKey: keyOf(payload),
        request: new Request('http://localhost/api/users/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'viewer@example.com', password: 'a-long-test-password' }),
        }),
      })
      token = ((await login.json()) as { token: string }).token
      await animal('Secret Dam', { visibility: 'private' })
      await animal('Public Dam')
      for (const k of ['Sire A', 'Sire B', 'Sire C']) await animal(k)
      await clutch('Hidden mother', { mother: a['Secret Dam'] })
      await clutch('No mother')
      await clutch('Visible mother', { mother: a['Public Dam'] })
      await clutch('Hidden clutch', { visibility: 'private', mother: a['Public Dam'] })
      for (const k of ['Hidden mother', 'No mother', 'Visible mother', 'Hidden clutch']) await animal(`Kid of ${k}`, { clutch: c[k] })
      await animal('Kid of none')
      await animal('Hidden kid', { visibility: 'private', clutch: c['Visible mother'] })
    }, 240_000)
    afterAll(async () => stop?.())
    beforeEach(() => {
      calls.length = 0
      answer = () => true
    })

    it('is asked the same way whether the birthing parent is hidden, missing or readable', async () => {
      for (const k of ['Hidden mother', 'No mother', 'Visible mother']) {
        calls.length = 0
        expect(await refusal(asViewer('animals', a[`Kid of ${k}`]!, { dam: a['Public Dam'] }))).toBeNull()
        expect(calls).toEqual([{ kind: 'member', operation: 'update', id: a[`Kid of ${k}`], cohort: c[k], user: users.viewer!.id }])
      }
    })

    it('is asked the same way, with the same answer, for a record in a cohort the requester can’t read and one in no cohort', async () => {
      answer = () => false
      const local: Record<string, { refusal: Refusal; calls: unknown }> = {}
      for (const k of ['Kid of Hidden clutch', 'Kid of none']) {
        calls.length = 0
        local[k] = { refusal: await refusal(asViewer('animals', a[k]!, { sire: a['Sire C'] })), calls: calls.map(({ id: _id, ...x }) => x) }
        expect(calls.map((x) => x.id)).toEqual([a[k]])
      }
      expect(local['Kid of none']!.refusal).toEqual([expect.stringMatching(NOT_CONFIRMED)])
      expect(local['Kid of Hidden clutch']).toEqual(local['Kid of none'])
      expect(local['Kid of none']!.calls).toEqual([{ kind: 'member', operation: 'update', cohort: null, user: users.viewer!.id }])

      calls.length = 0
      const viaRest = [await restAnswer(a['Kid of Hidden clutch']!, { sire: a['Sire B'] }), await restAnswer(a['Kid of none']!, { sire: a['Sire B'] })]
      expect(viaRest[0]!.status).toBe(400)
      expect(viaRest[0]).toEqual(viaRest[1])
      expect(JSON.stringify(viaRest)).toMatch(/not confirmed/)
      expect(calls.map((x) => [x.kind, x.cohort])).toEqual([
        ['member', null],
        ['member', null],
      ])
      for (const k of ['Kid of Hidden clutch', 'Kid of none']) expect((await stored('animals', a[k]!)).sire).toBeUndefined()
      expect((await stored('animals', a['Kid of Hidden clutch']!)).clutch).toBe(c['Hidden clutch'])

      answer = () => true
      expect(await refusal(asViewer('animals', a['Kid of Hidden clutch']!, { sire: a['Sire C'] }))).toBeNull()
      expect((await stored('animals', a['Kid of Hidden clutch']!)).clutch).toBe(c['Hidden clutch'])
    })

    it('never names a record the requester can’t read', async () => {
      const r = await refusal(asViewer('animals', a['Hidden kid']!, { sire: a['Sire A'] }))
      for (const call of calls) {
        expect(call.id).toBeNull()
        expect(call.cohort === null || call.cohort === c['Visible mother']).toBe(true)
      }
      if (r === null) expect(calls).toHaveLength(1)
    })

    it('refuses with one message, the same for a hidden, missing or readable birthing parent', async () => {
      answer = () => false
      const said: unknown[] = []
      for (const k of ['Hidden mother', 'No mother', 'Visible mother']) said.push(await refusal(asViewer('animals', a[`Kid of ${k}`]!, { sire: a['Sire C'] })))
      expect(said[0]).toEqual([expect.stringMatching(NOT_CONFIRMED)])
      expect(said[1]).toEqual(said[0])
      expect(said[2]).toEqual(said[0])
      for (const k of ['Hidden mother', 'No mother', 'Visible mother']) expect((await stored('animals', a[`Kid of ${k}`]!)).sire).toBeUndefined()
    })

    it('allows only an answer of exactly true; any other value, a throw, a rejection or no answer in time refuses the same way', async () => {
      const id = a['Kid of No mother']!
      const others: (() => unknown)[] = [
        () => false,
        () => 'true',
        () => 1,
        () => ({}),
        () => undefined,
        () => [true],
        () => new Boolean(true),
        () => Promise.resolve('yes'),
        () => {
          throw new Error('host failure with private detail')
        },
        () => Promise.reject(new Error('host failure with private detail')),
        () => new Promise(() => {}),
        () => new Promise((resolve) => setTimeout(() => resolve(true), TIMEOUT * 4)),
      ]
      const sire = await otherSire(id)
      answer = others[0]!
      const first = await refusal(asViewer('animals', id, { sire }))
      expect(first).toEqual([expect.stringMatching(NOT_CONFIRMED)])
      for (const other of others.slice(1)) {
        answer = other
        expect(await refusal(asViewer('animals', id, { sire }))).toEqual(first)
      }
      expect(JSON.stringify(first)).not.toContain('private detail')
      expect(calls).toHaveLength(others.length)
      expect((await stored('animals', id)).sire).not.toBe(sire)
      answer = () => new Promise((resolve) => setTimeout(() => resolve(true), TIMEOUT / 6))
      expect(await refusal(asViewer('animals', id, { sire }))).toBeNull()
      expect((await stored('animals', id)).sire).toBe(sire)
    })

    it('gives up on an answer that never comes within the time limit', async () => {
      answer = () => new Promise(() => {})
      const id = a['Kid of Visible mother']!
      const started = Date.now()
      expect(await refusal(asViewer('animals', id, { sire: await otherSire(id) }))).toEqual([expect.stringMatching(NOT_CONFIRMED)])
      expect(Date.now() - started).toBeGreaterThanOrEqual(TIMEOUT - 50)
      expect(Date.now() - started).toBeLessThan(TIMEOUT * 20)
    })

    it('is asked on create, with no id, and refuses the new record, with or without a cohort', async () => {
      answer = () => false
      for (const [name, cohort, told] of [
        ['New kid', c['Hidden mother'], c['Hidden mother']],
        ['New kid in a hidden clutch', c['Hidden clutch'], null],
        ['New kid in no clutch', undefined, null],
      ] as const) {
        calls.length = 0
        const said = await refusal(createAsViewer('animals', { name, ...(cohort ? { clutch: cohort } : {}) }))
        if (cohort !== c['Hidden clutch']) expect(said).toEqual([expect.stringMatching(NOT_CONFIRMED)])
        else expect(said).not.toBeNull()
        if (calls.length) expect(calls).toEqual([{ kind: 'member', operation: 'create', id: null, cohort: told, user: users.viewer!.id }])
        else expect(cohort).toBe(c['Hidden clutch'])
        const { totalDocs } = await payload.count({ collection: 'animals' as never, where: { name: { equals: name } } })
        expect(totalDocs).toBe(0)
      }
    })

    it('is asked when an individual leaves or joins a cohort, and the refusal keeps the stored cohort', async () => {
      answer = () => false
      await animal('Leaver', { clutch: c['Visible mother'] })
      await animal('Joiner')
      expect(await refusal(asViewer('animals', a.Leaver!, { clutch: null }))).toEqual([expect.stringMatching(NOT_CONFIRMED)])
      expect(await refusal(asViewer('animals', a.Joiner!, { clutch: c['No mother'] }))).toEqual([expect.stringMatching(NOT_CONFIRMED)])
      expect(calls.map((x) => [x.kind, x.id, x.cohort])).toEqual([
        ['member', a.Leaver, null],
        ['member', a.Joiner, c['No mother']],
      ])
      expect((await stored('animals', a.Leaver!)).clutch).toBe(c['Visible mother'])
      expect((await stored('animals', a.Joiner!)).clutch ?? null).toBeNull()
    })

    it('is asked when a cohort changes in another locale through a write to every locale', async () => {
      answer = () => false
      await animal('Bilingual', { clutch: c['Visible mother'] })
      const write = () =>
        payload.update({ collection: 'animals' as never, id: a.Bilingual!, locale: 'all', data: { clutch: { en: c['Visible mother'], fr: c['No mother'] } } as never, overrideAccess: false, user: users.viewer } as never)
      expect(await refusal(write)).toEqual([expect.stringMatching(NOT_CONFIRMED)])
      expect(calls.map((x) => x.kind)).toEqual(['member'])
      expect(await storedFr('animals', a.Bilingual!, 'clutch')).toBeNull()
      answer = () => true
      expect(await refusal(write)).toBeNull()
      expect(await storedFr('animals', a.Bilingual!, 'clutch')).toBe(c['No mother'])
    })

    describe('a write to every locale', () => {
      const all = { locale: 'all' }
      const both = () => [c['Visible mother'], c['No mother']].sort()
      const cohorts = () => calls.map((x) => x.cohort)
      const map = () => ({ en: c['Visible mother'], fr: c['No mother'] })

      it('is asked once for each readable cohort it names, and one refusal refuses the write', async () => {
        await animal('Two clutches')
        expect(await refusal(asViewer('animals', a['Two clutches']!, { clutch: map() }, all))).toBeNull()
        expect(calls.map((x) => [x.kind, x.operation, x.id])).toEqual([
          ['member', 'update', a['Two clutches']],
          ['member', 'update', a['Two clutches']],
        ])
        expect(cohorts().sort()).toEqual(both())
        expect(await storedFr('animals', a['Two clutches']!, 'clutch')).toBe(c['No mother'])

        await animal('Two clutches, refused')
        for (const no of both()) {
          calls.length = 0
          answer = (args) => args.cohort !== no
          expect(await refusal(asViewer('animals', a['Two clutches, refused']!, { clutch: map() }, all))).toEqual([expect.stringMatching(NOT_CONFIRMED)])
          expect(cohorts()).toContain(no)
          expect(await storedFr('animals', a['Two clutches, refused']!, 'clutch')).toBeNull()
        }
      })

      it('is asked the same way when another locale keeps a hidden cohort as when it holds none', async () => {
        await animal('Hidden in French')
        await payload.update({ collection: 'animals' as never, id: a['Hidden in French']!, locale: 'fr', data: { clutch: c['Hidden clutch'] } as never })
        await animal('Empty in French')
        const seen: unknown[] = []
        for (const k of ['Hidden in French', 'Empty in French']) {
          calls.length = 0
          expect(await refusal(asViewer('animals', a[k]!, { clutch: { en: c['No mother'] } }, all))).toBeNull()
          seen.push(calls.map(({ id: _id, ...x }) => x))
        }
        expect(seen[0]).toEqual([{ kind: 'member', operation: 'update', cohort: c['No mother'], user: users.viewer!.id }])
        expect(seen[1]).toEqual(seen[0])
        expect(await storedFr('animals', a['Hidden in French']!, 'clutch')).toBe(c['Hidden clutch'])
      })

      it('is asked about every readable cohort on create, draft save, bulk update and validate', async () => {
        expect(await refusal(() => payload.create({ collection: 'animals' as never, data: { name: 'New in two', _status: 'published', clutch: map() } as never, overrideAccess: false, user: users.viewer, ...all } as never))).toBeNull()
        expect(calls.map((x) => [x.operation, x.id])).toEqual([
          ['create', null],
          ['create', null],
        ])
        expect(cohorts().sort()).toEqual(both())

        await animal('Draft in two')
        calls.length = 0
        expect(await refusal(asViewer('animals', a['Draft in two']!, { clutch: map() }, { ...all, draft: true }))).toBeNull()
        expect(cohorts().sort()).toEqual(both())

        await animal('Bulk in two')
        calls.length = 0
        await payload.update({ collection: 'animals' as never, where: { id: { equals: a['Bulk in two'] } }, data: { clutch: map() } as never, overrideAccess: false, user: users.viewer, ...all } as never)
        expect(cohorts().sort()).toEqual(both())
        expect(await storedFr('animals', a['Bulk in two']!, 'clutch')).toBe(c['No mother'])

        calls.length = 0
        const id = a['Kid of none']!
        const res = await callEndpoint(payload, 'animals', '/:id/pedigree/validate', { id }, { user: users.viewer!, body: { id, parents: [], cohort: map() } })
        expect(res.body.valid).toBe(true)
        expect(calls.map((x) => x.operation)).toEqual(['validate', 'validate'])
        expect(cohorts().sort()).toEqual(both())
      })

      it('is asked about every readable cohort a duplicate copies', async () => {
        await animal('To copy')
        await payload.update({ collection: 'animals' as never, id: a['To copy']!, locale: 'all', data: { clutch: map() } as never })
        const dup = (await payload.duplicate({ collection: 'animals' as never, id: a['To copy']!, overrideAccess: false, user: users.viewer } as never)) as unknown as { id: string }
        expect(calls.map((x) => [x.operation, x.id])).toEqual([
          ['create', null],
          ['create', null],
        ])
        expect(cohorts().sort()).toEqual(both())
        expect(await storedFr('animals', String(dup.id), 'clutch')).toBe(c['No mother'])

        await animal('To copy, hidden in French', { clutch: c['No mother'] })
        await payload.update({ collection: 'animals' as never, id: a['To copy, hidden in French']!, locale: 'fr', data: { clutch: c['Hidden clutch'] } as never })
        calls.length = 0
        await payload.duplicate({ collection: 'animals' as never, id: a['To copy, hidden in French']!, overrideAccess: false, user: users.viewer } as never)
        expect(calls.map((x) => [x.operation, x.cohort])).toEqual([['create', c['No mother']]])
      })

      it('refuses without asking a validate body naming too many cohorts or nesting too deep', async () => {
        const id = a['Kid of none']!
        const many = [...Array(33)].map(() => c['No mother']!)
        for (let i = 0; i < 33; i++) {
          await clutch(`Many ${i}`)
          many[i] = c[`Many ${i}`]!
        }
        let deep: unknown = c['No mother']
        for (let i = 0; i < 20; i++) deep = [deep]
        for (const cohort of [many, { en: deep }]) {
          calls.length = 0
          const res = await callEndpoint(payload, 'animals', '/:id/pedigree/validate', { id }, { user: users.viewer!, body: { id, parents: [], cohort } })
          expect(res.body.valid).toBe(false)
          expect(JSON.stringify(res.body)).toMatch(/not confirmed/)
          expect(calls).toEqual([])
        }
        calls.length = 0
        const res = await callEndpoint(payload, 'animals', '/:id/pedigree/validate', { id }, { user: users.viewer!, body: { id, parents: [], cohort: many.slice(0, 32) } })
        expect(res.body.valid).toBe(true)
        expect(calls).toHaveLength(32)
      })

      it('refuses without asking a validate body naming a value the database cannot take as a cohort ID', async () => {
        const id = a['Kid of none']!
        const open = c['No mother']!
        answer = () => true
        for (const user of [users.viewer!, users.admin!])
          for (const cohort of [[open, 'zzz'], [open, 12345], { en: open, fr: 'not-an-id' }, ['zzz'], 'zzz']) {
            calls.length = 0
            const res = await callEndpoint(payload, 'animals', '/:id/pedigree/validate', { id }, { user, body: { id, parents: [], cohort } })
            expect(res.body.valid, JSON.stringify(cohort)).toBe(false)
            // A single cohort is checked first, and answered as one that doesn't exist; the rest are never asked about.
            expect(JSON.stringify(res.body)).toMatch(typeof cohort === 'string' ? /does not exist or you cannot access it/ : /not confirmed/)
            expect(calls).toEqual([])
          }
      })

      it('asks the same about a readable cohort beside a hidden one as beside one that does not exist', async () => {
        const id = a['Kid of none']!
        const open = c['No mother']!
        await clutch('Gone')
        const gone = c.Gone!
        await payload.delete({ collection: 'clutches' as never, id: gone })
        answer = () => true
        const asked: unknown[] = []
        for (const other of [c['Hidden clutch']!, gone]) {
          calls.length = 0
          const res = await callEndpoint(payload, 'animals', '/:id/pedigree/validate', { id }, { user: users.viewer!, body: { id, parents: [], cohort: [open, other] } })
          asked.push({ valid: res.body.valid, calls: [...calls] })
        }
        expect(asked[0]).toEqual(asked[1])
        expect(asked[0]).toEqual({ valid: true, calls: [{ kind: 'member', operation: 'validate', id, cohort: open, user: users.viewer!.id }] })
      })

      it('asks about a cohort created with a birthing parent in every locale once, with no id', async () => {
        expect(await refusal(() => payload.create({ collection: 'clutches' as never, data: { name: 'New bilingual', mother: { en: a['Public Dam'], fr: a['Public Dam'] } } as never, overrideAccess: false, user: users.viewer, ...all } as never))).toBeNull()
        expect(calls).toEqual([{ kind: 'birthParent', operation: 'create', id: null, cohort: null, user: users.viewer!.id }])
      })
    })

    it('is asked for each doc of a bulk update, and a refusal there saves nothing for that doc', async () => {
      answer = (args) => args.id !== a['Kid of Hidden mother']
      const ids = [a['Kid of Hidden mother'], a['Kid of Visible mother']]
      const res = (await payload.update({ collection: 'animals' as never, where: { id: { in: ids } }, data: { sire: a['Sire C'] } as never, overrideAccess: false, user: users.viewer } as never)) as unknown as {
        docs: { id: string }[]
        errors: { id: string; message: string }[]
      }
      expect(res.errors.map((e) => String(e.id))).toEqual([a['Kid of Hidden mother']])
      expect(res.docs.map((d) => String(d.id))).toEqual([a['Kid of Visible mother']])
      expect(calls.map((x) => x.id).sort()).toEqual([...ids].sort())
      expect((await stored('animals', a['Kid of Hidden mother']!)).sire).not.toBe(a['Sire C'])
      expect((await stored('animals', a['Kid of Visible mother']!)).sire).toBe(a['Sire C'])
    })

    it('is asked for a draft save', async () => {
      answer = () => false
      const id = a['Kid of Visible mother']!
      expect(await refusal(asViewer('animals', id, { sire: await otherSire(id) }, { draft: true }))).toEqual([expect.stringMatching(NOT_CONFIRMED)])
      expect(calls).toHaveLength(1)
    })

    it('is asked for a version restore', async () => {
      const id = a['Kid of Visible mother']!
      await payload.update({ collection: 'animals' as never, id, data: { name: 'Before restore', sire: a['Sire A'] } as never })
      const { docs } = await payload.findVersions({ collection: 'animals' as never, where: { parent: { equals: id } }, sort: '-updatedAt', limit: 1 })
      await payload.update({ collection: 'animals' as never, id, data: { name: 'After', sire: a['Sire B'] } as never })
      answer = () => false
      const restore = () => payload.restoreVersion({ collection: 'animals' as never, id: docs[0]!.id, overrideAccess: false, user: users.viewer } as never)
      expect(await refusal(restore)).toEqual([expect.stringMatching(NOT_CONFIRMED)])
      expect(calls.map((x) => [x.kind, x.id])).toEqual([['member', id]])
      expect((await stored('animals', id)).name).toBe('After')
      answer = () => true
      expect(await refusal(restore)).toBeNull()
      expect((await stored('animals', id)).name).toBe('Before restore')
    })

    it('is asked by the validate endpoint, which then answers not valid', async () => {
      answer = () => false
      const id = a['Kid of Hidden mother']!
      const res = await callEndpoint(payload, 'animals', '/:id/pedigree/validate', { id }, { user: users.viewer!, body: { id, parents: [], cohort: c['Hidden mother'] } })
      expect(res.body.valid).toBe(false)
      expect(JSON.stringify(res.body)).toMatch(/not confirmed/)
      expect(calls).toEqual([{ kind: 'member', operation: 'validate', id, cohort: c['Hidden mother'], user: users.viewer!.id }])
    })

    it('is asked when a cohort’s birthing parent is set, changed or cleared, or a cohort is created with one', async () => {
      await clutch('To change')
      answer = () => false
      const refused = [expect.stringMatching(/^mother: .*not confirmed/)]
      expect(await refusal(asViewer('clutches', c['To change']!, { mother: a['Public Dam'] }))).toEqual(refused)
      expect(await refusal(createAsViewer('clutches', { name: 'New with mother', mother: a['Public Dam'] }))).toEqual(refused)
      expect(await refusal(asViewer('clutches', c['Visible mother']!, { mother: null }))).toEqual(refused)
      expect(calls).toEqual([
        { kind: 'birthParent', operation: 'update', id: c['To change'], cohort: c['To change'], user: users.viewer!.id },
        { kind: 'birthParent', operation: 'create', id: null, cohort: null, user: users.viewer!.id },
        { kind: 'birthParent', operation: 'update', id: c['Visible mother'], cohort: c['Visible mother'], user: users.viewer!.id },
      ])
      expect((await payload.count({ collection: 'clutches' as never, where: { name: { equals: 'New with mother' } } })).totalDocs).toBe(0)
      expect((await stored('clutches', c['Visible mother']!)).mother).toBe(a['Public Dam'])
      answer = () => true
      expect(await refusal(asViewer('clutches', c['To change']!, { mother: a['Public Dam'] }))).toBeNull()
    })

    it('is asked when a birthing parent changes through a write to every locale', async () => {
      await clutch('Two languages', { mother: a['Public Dam'] })
      answer = () => false
      const write = () =>
        payload.update({ collection: 'clutches' as never, id: c['Two languages']!, locale: 'all', data: { mother: { en: a['Public Dam'], fr: a['Sire A'] } } as never, overrideAccess: false, user: users.viewer } as never)
      expect(await refusal(write)).toEqual([expect.stringMatching(/^mother: .*not confirmed/)])
      expect(calls.map((x) => x.kind)).toEqual(['birthParent'])
      expect(await storedFr('clutches', c['Two languages']!, 'mother')).toBeNull()
    })

    it('is not asked for a write that leaves parents and cohort as stored, a cohort created without a birthing parent, a delete, or trusted server code', async () => {
      answer = () => false
      await animal('To delete')
      expect(await refusal(asViewer('animals', a['Kid of No mother']!, { name: 'Only renamed' }))).toBeNull()
      expect(await refusal(asViewer('animals', a['Kid of Hidden clutch']!, { name: 'Renamed in a hidden clutch' }))).toBeNull()
      expect(await refusal(createAsViewer('clutches', { name: 'Empty clutch' }))).toBeNull()
      expect(await refusal(asViewer('clutches', c['No mother']!, { name: 'No mother, renamed' }))).toBeNull()
      expect(await refusal(() => payload.delete({ collection: 'animals' as never, id: a['To delete']!, overrideAccess: false, user: users.viewer } as never))).toBeNull()
      expect(await refusal(() => payload.update({ collection: 'animals' as never, id: a['Kid of Hidden clutch']!, data: { name: 'Trusted', sire: a['Sire A'] } as never }))).toBeNull()
      expect(await refusal(() => payload.update({ collection: 'clutches' as never, id: c['No mother']!, data: { mother: a['Public Dam'] } as never }))).toBeNull()
      expect(asked()).toEqual([])
    })
  })

describe('restores of one record on one shared request', () => {
  let payload: Payload
  let stop: () => Promise<void>
  let viewer: TypedUser
  const c: Record<string, string> = {}
  /**
   * Holds each restore at validation until `need` restores have got there (or a second has passed), so they overlap
   * the same way on every run. Off unless a test sets it.
   */
  let gate: { need: number; seen: number; open: () => void; opened: Promise<void> } | null = null
  const hold = (need: number) => {
    let open = () => {}
    const opened = new Promise<void>((resolve) => (open = resolve))
    gate = { need, seen: 0, open, opened }
  }
  /** Runs once inside the next restore, on that restore's own request, as a host hook might. */
  let during: ((req: unknown) => Promise<void>) | null = null
  const held: CollectionConfig = {
    ...animals,
    hooks: {
      beforeValidate: [
        async ({ data, req }) => {
          const run = during
          if (run && (req.context as { isRestoringVersion?: boolean }).isRestoringVersion) {
            during = null
            await run(req)
          }
          const g = gate
          if (g && (req.context as { isRestoringVersion?: boolean }).isRestoringVersion) {
            if (++g.seen >= g.need) g.open()
            // Opens as soon as every held restore arrives; the fallback only stops a broken run from hanging.
            await Promise.race([g.opened, new Promise((resolve) => setTimeout(resolve, 15_000))])
          }
          return data
        },
      ],
    },
  }

  beforeAll(async () => {
    ;({ payload, stop } = await startPayload({
      collections: [usersCollection, held, clutches],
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
    viewer = (await payload.create({ collection: 'users', data: { email: 'viewer@example.com', password: 'a-long-test-password', role: 'viewer' } as never })) as TypedUser
    for (const [k, visibility] of [['Open', 'public'], ['Closed', 'private']] as const)
      c[k] = String((await payload.create({ collection: 'clutches' as never, data: { name: k, visibility } as never })).id)
  }, 240_000)
  afterAll(async () => stop?.())

  /** A record whose older version keeps a hidden cohort in French, and whose newer version has none there. */
  const setup = async (name: string) => {
    const id = String((await payload.create({ collection: 'animals' as never, data: { name, clutch: c.Open, _status: 'published' } as never })).id)
    const latest = async () => String((await payload.findVersions({ collection: 'animals' as never, where: { parent: { equals: id } }, sort: '-updatedAt', limit: 1 })).docs[0]!.id)
    await payload.update({ collection: 'animals' as never, id, locale: 'fr', data: { clutch: c.Closed } as never })
    const withHidden = await latest()
    await payload.update({ collection: 'animals' as never, id, locale: 'fr', data: { clutch: null } as never })
    return { id, withHidden, clean: await latest() }
  }
  const frClutch = async (id: string) => ((await payload.findByID({ collection: 'animals' as never, id, locale: 'all', depth: 0 } as never)) as unknown as { clutch?: { fr?: unknown } }).clutch?.fr ?? null
  const restore = (version: string, req: unknown) => payload.restoreVersion({ collection: 'animals' as never, id: version, overrideAccess: false, req } as never)

  it('refuses a second restore of the same record while the first is running', async () => {
    const r = await setup('Twice')
    const req = await createLocalReq({ user: viewer as never }, payload)
    // The shared request's transaction is started, with one read in it, before either restore. MongoDB opens a
    // transaction at its first command, so two restores sending the first ones together could leave one unable to read
    // its version. That is refused too, but as an unread version, and this test is about the overlap refusal.
    expect(await initTransaction(req)).toBe(true)
    let out: PromiseSettledResult<unknown>[]
    try {
      await payload.db.findOne({ collection: 'users', req, where: {} })
      hold(2)
      out = await Promise.allSettled([restore(r.clean, req), restore(r.clean, req)])
    } finally {
      gate = null
      // Neither restore owns this transaction, so neither commits it.
      await killTransaction(req)
    }
    const refused = out.filter((x) => x.status === 'rejected').map((x) => (x as PromiseRejectedResult).reason as APIError)
    expect(refused).toHaveLength(2)
    expect(refused.every((e) => e.status === 409 && /^Another restore of this record/.test(e.message))).toBe(true)
    expect(await frClutch(r.id)).toBeNull()
  })

  it('never brings back a hidden reference in another locale, whichever restore starts first', async () => {
    for (const order of [0, 1]) {
      const r = await setup(`Race ${order}`)
      const req = await createLocalReq({ user: viewer as never }, payload)
      const pair = order ? [r.clean, r.withHidden] : [r.withHidden, r.clean]
      hold(2)
      const out = await Promise.allSettled(pair.map((v) => restore(v, req)))
      gate = null
      expect(out.map((x) => x.status)).toContain('rejected')
      expect(await frClutch(r.id)).toBeNull()
    }
  })

  it('never brings back a hidden reference in another locale when restores on one request run unheld', async () => {
    for (let i = 0; i < 12; i++) {
      const r = await setup(`Unheld ${i}`)
      const req = await createLocalReq({ user: viewer as never }, payload)
      const pair = i % 2 ? [r.clean, r.withHidden] : [r.withHidden, r.clean]
      const out = await Promise.allSettled(pair.map((v) => restore(v, req)))
      expect(out.map((x) => x.status)).toContain('rejected')
      expect(await frClutch(r.id)).toBeNull()
    }
  })

  it('refuses a restore whose version can’t be read beforehand, and changes nothing', async () => {
    const r = await setup('Unreadable version')
    const db = payload.db as unknown as { findVersions: (...args: unknown[]) => Promise<unknown> }
    const real = db.findVersions
    let fail = true
    db.findVersions = async (...args: unknown[]) => {
      if (fail) {
        fail = false
        throw new Error('made-up read failure')
      }
      return real.apply(payload.db, args)
    }
    try {
      const said = await restore(r.clean, await createLocalReq({ user: viewer as never }, payload)).then(
        () => null,
        (e: APIError) => [e.status, e.message],
      )
      expect(said).toEqual([409, expect.stringMatching(/^This version couldn’t be checked right now/)])
    } finally {
      db.findVersions = real
    }
    expect(fail).toBe(false)
    expect(await frClutch(r.id)).toBeNull()
  })

  it('checks a write made during a restore, on its request, as an ordinary write', async () => {
    const r = await setup('Written during')
    let nested: unknown = 'not run'
    during = async (req) => {
      nested = await payload
        .update({ collection: 'animals' as never, id: r.id, locale: 'fr', data: { clutch: c.Closed } as never, overrideAccess: false, req } as never)
        .then(
          () => null,
          (e: APIError) => e.status,
        )
    }
    await restore(r.withHidden, await createLocalReq({ user: viewer as never }, payload)).catch(() => null)
    during = null
    expect(nested).toBe(400)
    expect(await frClutch(r.id)).toBeNull()
    // The hidden cohort still stored in French, sent back by that write, is refused there too.
    await payload.update({ collection: 'animals' as never, id: r.id, locale: 'fr', data: { clutch: c.Closed } as never })
    nested = 'not run'
    during = async (req) => {
      nested = await payload
        .update({ collection: 'animals' as never, id: r.id, locale: 'fr', data: { clutch: c.Closed } as never, overrideAccess: false, req } as never)
        .then(
          () => null,
          (e: APIError) => e.status,
        )
    }
    await restore(r.withHidden, await createLocalReq({ user: viewer as never }, payload)).catch(() => null)
    during = null
    expect(nested).toBe(400)
  })

  it('lets restores of one record on one request run one after another', async () => {
    const r = await setup('In turn')
    const req = await createLocalReq({ user: viewer as never }, payload)
    await restore(r.clean, req)
    await restore(r.clean, req)
    expect(await frClutch(r.id)).toBeNull()
  })
})
