import { type Access, type CollectionBeforeValidateHook, type CollectionConfig, type Payload, type TypedUser, type Where } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { onePedigree } from '../src'
import { startPayload, usersCollection } from './helpers'

/**
 * Parent rows the requester left out of a write stay as stored, in the request's locale, when a host `beforeValidate`
 * hook takes the parentage group or its rows out of the write: on single-locale and every-locale writes, drafts and
 * bulk updates, with localized and plain rows. A requester who can read every parent, and trusted server code, still
 * change them. Made-up data only.
 */
type Data = Record<string, unknown>
type Tamper = (data: Data) => Data
type Row = { id?: string; individual: unknown; role?: string }
const role = (u: unknown) => (u as { role?: string } | null)?.role
const read: Access = ({ req }) => (role(req.user) === 'admin' ? true : ({ visibility: { equals: 'public' } } as Where))
const write: Access = ({ req }) => Boolean(req.user)
const host: CollectionBeforeValidateHook = ({ data, req }) => {
  const t = (req.context as { tamper?: Tamper }).tamper
  return t && data ? t(data as Data) : data
}
const refusal = async (run: () => Promise<unknown>) => {
  try {
    await run()
  } catch (e) {
    return (e as { status?: number }).status ?? `error: ${(e as Error).message}`
  }
  return null
}

/** Host hooks that take the rows out of the write in different ways. */
const TAKE_OUT: [string, Tamper][] = [
  ['removes the group', ({ parentage: _p, ...d }) => d],
  ['sets the group to null', (d) => ({ ...d, parentage: null })],
  ['removes the rows from the group', (d) => ({ ...d, parentage: {} })],
]

export function rowsLeftOutSuite(hiddenRecords: 'omit' | 'placeholder') {
  for (const shape of ['rows', 'plain', 'group'] as const)
    describe(`parent rows left out of a write (hiddenRecords: ${hiddenRecords}, ${shape === 'rows' ? 'localized' : shape === 'group' ? 'localized parentage group' : 'plain'} rows)`, () => {
      const localized = shape !== 'plain'
      let payload: Payload
      let stop: () => Promise<void>
      const users: Record<string, TypedUser> = {}
      const a: Record<string, string> = {}
      const animals: CollectionConfig = {
        slug: 'animals',
        access: { read, create: write, update: write, delete: write, readVersions: write },
        versions: { drafts: true },
        hooks: { beforeValidate: [host] },
        fields: [
          { name: 'name', type: 'text' },
          { name: 'visibility', type: 'select', options: ['public', 'private'], defaultValue: 'public' },
          {
            name: 'parentage',
            type: 'group',
            localized: shape === 'group',
            fields: [
              {
                name: 'parents',
                type: 'array',
                localized: shape === 'rows',
                fields: [
                  { name: 'individual', type: 'relationship', relationTo: 'animals' },
                  { name: 'role', type: 'text' },
                  { name: 'kind', type: 'text' },
                ],
              },
            ],
          },
        ],
      }
      const en = () => [{ individual: a.Hidden, role: 'mother' }, { individual: a.Sire, role: 'father' }]
      const fr = () => [{ individual: a.Sire, role: 'father' }]
      const individuals = (rows: unknown) => ((rows ?? []) as Row[]).map((r) => `${r.individual}:${r.role}`)
      /** The stored rows per locale (or as one list for plain rows), read as trusted server code. */
      const storedRows = async (id: string, draft = false) => {
        const doc = (await payload.findByID({ collection: 'animals' as never, id, depth: 0, locale: 'all', draft } as never)) as unknown as { parentage?: Record<string, unknown> }
        if (shape === 'group')
          return Object.fromEntries(Object.entries(doc.parentage ?? {}).map(([l, g]) => [l, individuals((g as { parents?: unknown } | null)?.parents)]))
        const p = (doc.parentage as { parents?: unknown } | undefined)?.parents
        if (!localized) return individuals(p)
        return Object.fromEntries(Object.entries((p ?? {}) as Record<string, unknown>).map(([l, rows]) => [l, individuals(rows)]))
      }
      const expected = () => (localized ? { en: individuals(en()), fr: individuals(fr()) } : individuals(en()))
      const kid = async (name: string) => {
        const id = String((await payload.create({ collection: 'animals' as never, locale: 'en', data: { name, _status: 'published', parentage: { parents: en() } } as never } as never)).id)
        if (localized) await payload.update({ collection: 'animals' as never, id, locale: 'fr', data: { parentage: { parents: fr() } } as never } as never)
        return id
      }
      const asViewer = (id: string, tamper: Tamper | null, extra: Data = {}, user = users.viewer) => () =>
        payload.update({ collection: 'animals' as never, id, data: { name: 'Renamed' } as never, overrideAccess: false, user, context: tamper ? { tamper } : {}, ...extra } as never)

      beforeAll(async () => {
        ;({ payload, stop } = await startPayload({
          collections: [usersCollection, animals],
          localization: { locales: ['en', 'fr'], defaultLocale: 'en' },
          plugins: [onePedigree({ collection: 'animals', mode: 'mapped', hiddenRecords, fields: { label: 'name', parentage: { kind: 'parent-array', path: 'parentage' } } })],
        }))
        for (const r of ['admin', 'viewer'])
          users[r] = (await payload.create({ collection: 'users', data: { email: `${r}@example.com`, password: 'a-long-test-password', role: r } as never })) as TypedUser
        for (const [k, v] of [['Hidden', 'private'], ['Sire', 'public'], ['Other', 'public']] as const)
          a[k] = String((await payload.create({ collection: 'animals' as never, data: { name: k, visibility: v, _status: 'published' } as never })).id)
      }, 240_000)
      afterAll(async () => stop?.())

      for (const [label, tamper] of TAKE_OUT) {
        it(`keeps every stored row when a host hook ${label}, on a single-locale write`, async () => {
          const id = await kid(`Single ${label}`)
          expect(await refusal(asViewer(id, tamper, { locale: 'en' }))).toBeNull()
          expect(await storedRows(id)).toEqual(expected())
          expect((await payload.findByID({ collection: 'animals' as never, id, depth: 0 } as never)) as unknown as Data).toMatchObject({ name: 'Renamed' })
        })

        it(`keeps every stored row when a host hook ${label}, on a write to every locale`, async () => {
          const id = await kid(`All ${label}`)
          const r = await refusal(asViewer(id, tamper, { locale: 'all' }))
          // Plain rows are kept as stored. A requester's write to every locale of localized rows is refused even with
          // no host hook; either way, never saved without the stored rows.
          if (shape === 'rows') expect(r).toBe(400)
          else expect(r).toBeNull()
          expect(await storedRows(id)).toEqual(expected())
        })

        it(`keeps every stored row when a host hook ${label}, on a draft save`, async () => {
          const id = await kid(`Draft ${label}`)
          expect(await refusal(asViewer(id, tamper, { locale: 'en', draft: true }))).toBeNull()
          expect(await storedRows(id, true)).toEqual(expected())
          expect(await storedRows(id)).toEqual(expected())
        })

        it(`keeps every stored row when a host hook ${label}, on a bulk update`, async () => {
          const id = await kid(`Bulk ${label}`)
          const res = (await payload.update({
            collection: 'animals' as never,
            where: { id: { equals: id } },
            locale: 'en',
            data: { name: 'Renamed' } as never,
            overrideAccess: false,
            user: users.viewer,
            context: { tamper },
          } as never)) as unknown as { errors: unknown[] }
          expect(res.errors.length === 0 || res.errors.length === 1).toBe(true)
          expect(await storedRows(id)).toEqual(expected())
        })
      }

      it('keeps every stored row when the requester sends the group without its rows', async () => {
        const id = await kid('Empty group sent')
        expect(await refusal(asViewer(id, null, { locale: 'en', data: { name: 'Renamed', parentage: {} } }))).toBeNull()
        expect(await storedRows(id)).toEqual(expected())
      })

      it('lets a requester who can read every parent clear them', async () => {
        const id = await kid('Cleared by admin')
        expect(await refusal(asViewer(id, null, { locale: 'en', data: { parentage: { parents: [] } } }, users.admin))).toBeNull()
        expect(await storedRows(id)).toEqual(localized ? { en: [], fr: individuals(fr()) } : [])
      })

      it('lets a requester clear rows on a record whose parents they can all read', async () => {
        const id = String((await payload.create({ collection: 'animals' as never, locale: 'en', data: { name: 'Open kid', _status: 'published', parentage: { parents: fr() } } as never } as never)).id)
        expect(await refusal(asViewer(id, (d) => ({ ...d, parentage: { parents: [] } }), { locale: 'en' }))).toBeNull()
        expect(await storedRows(id)).toEqual(localized ? { en: [] } : [])
      })

      // One answer for a group that isn't an object, whether or not the record stores a parent the requester can't
      // read, so the answer says nothing about hidden parents.
      for (const [label, garbage] of [['an array', ['a']], ['a string', 'not a group'], ['a number', 7]] as const)
        for (const via of ['sent by the requester', 'set by a host hook'] as const)
          it(`refuses a parentage group that is ${label}, ${via}, the same with and without a hidden parent`, async () => {
            const hidden = await kid(`Garbage ${label} ${via}`)
            const open = String((await payload.create({ collection: 'animals' as never, locale: 'en', data: { name: `Open ${label} ${via}`, _status: 'published', parentage: { parents: fr() } } as never } as never)).id)
            const before = { hidden: await storedRows(hidden), open: await storedRows(open) }
            const answer = async (id: string) => {
              try {
                await payload.update({
                  collection: 'animals' as never,
                  id,
                  locale: 'en',
                  data: (via === 'sent by the requester' ? { name: 'Renamed', parentage: garbage } : { name: 'Renamed' }) as never,
                  overrideAccess: false,
                  user: users.viewer,
                  context: via === 'set by a host hook' ? { tamper: (d: Data) => ({ ...d, parentage: garbage }) } : {},
                } as never)
              } catch (e) {
                return { status: (e as { status?: number }).status, message: (e as Error).message }
              }
              return null
            }
            const [h, o] = [await answer(hidden), await answer(open)]
            expect(h).toEqual({ status: 400, message: 'This write can’t be saved: parentage must be an object. Send it as an object, or leave it out.' })
            expect(o).toEqual(h)
            expect(h!.message).not.toMatch(/private|hidden|can’t see|parent[^a]/i)
            // Nothing changed on either record, the name included.
            expect({ hidden: await storedRows(hidden), open: await storedRows(open) }).toEqual(before)
            for (const id of [hidden, open]) expect(((await payload.findByID({ collection: 'animals' as never, id, depth: 0, locale: 'en' } as never)) as unknown as { name: string }).name).not.toBe('Renamed')
          })

      it('lets trusted server code change the rows through a host hook', async () => {
        const id = await kid('Trusted')
        await payload.update({
          collection: 'animals' as never,
          id,
          locale: 'en',
          data: { name: 'Trusted' } as never,
          context: { tamper: (d: Data) => ({ ...d, parentage: { parents: [{ individual: a.Other, role: 'father' }] } }) },
        } as never)
        expect(await storedRows(id)).toEqual(localized ? { en: [`${a.Other}:father`], fr: individuals(fr()) } : [`${a.Other}:father`])
      })
    })
}
