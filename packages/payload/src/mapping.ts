import { adaptIndividual, REPRODUCTIVE_MODES, type Individual, type ParentReference, type PedigreeAdapter, type ReproductiveModeId } from '@extantape/onepedigree-core'
import type { Where } from 'payload'

import type { OnePedigreePluginOptions, ResolvedOptions } from './types.js'

/** A relationship value's ID: the value itself, or a populated document's `id`. Other objects (a private placeholder) have none. */
export const idOf = (v: unknown): string | null => {
  if (v && typeof v === 'object') return 'id' in v && (v as { id: unknown }).id != null ? String((v as { id: unknown }).id) : null
  return v !== undefined && v !== null && v !== '' ? String(v) : null
}

export const getAt = (doc: unknown, path: string): unknown =>
  path.split('.').reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), doc)

/** Nesting beyond this, in a reference value or on the way to one, can't be decided, and callers treat it as hidden. */
export const MAX_VALUE_DEPTH = 16

const isPlain = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v)

/** The locale codes of the running config, or none when localization is off. */
export const localeCodes = (payload: { config: { localization?: unknown } } | undefined): string[] => {
  const l = payload?.config.localization as { localeCodes?: string[] } | false | undefined
  return l && Array.isArray(l.localeCodes) ? l.localeCodes : []
}

/** A value keyed by locale codes, as `locale: 'all'` reads and writes a localized field. */
export const isLocaleMap = (v: unknown, codes: readonly string[]): v is Record<string, unknown> =>
  codes.length > 0 && isPlain(v) && !('id' in v) && Object.keys(v).length > 0 && Object.keys(v).every((k) => codes.includes(k))

/**
 * Every ID a relationship value names, in any shape: a plain ID, a populated document's `id`, `{ value }`, arrays,
 * nested arrays, locale maps and other objects. `undecided` when the value nests too deep to read through.
 */
export function idsIn(v: unknown, depth = 0): { ids: string[]; undecided: boolean } {
  if (depth > MAX_VALUE_DEPTH) return { ids: [], undecided: true }
  if (typeof v === 'string') return { ids: v ? [v] : [], undecided: false }
  if (typeof v === 'number' || typeof v === 'bigint') return { ids: [String(v)], undecided: false }
  if (!v || typeof v !== 'object') return { ids: [], undecided: false }
  const parts = Array.isArray(v) ? v : 'id' in v ? [(v as { id: unknown }).id] : Object.values(v)
  const out = { ids: [] as string[], undecided: false }
  for (const p of parts) {
    const r = idsIn(p, depth + 1)
    out.ids.push(...r.ids)
    out.undecided ||= r.undecided
  }
  return out
}

/** A relationship value in one of the shapes the plugin writes and reads: empty, an ID, a populated document, or a placeholder. */
export const isPlainReference = (v: unknown): boolean => {
  if (v === undefined || v === null || v === '' || typeof v === 'string' || typeof v === 'number') return true
  if (!isPlain(v)) return false
  if ('id' in v) return typeof v.id === 'string' || typeof v.id === 'number'
  return v.private === true && Object.keys(v).length === 1
}

/** One place a document holds a reference: its value, a setter, and, inside an array row, a way to drop the row. */
export type Slot = { value: unknown; set: (v: unknown) => void; drop?: () => void; undecided?: boolean; locale?: string }

/**
 * Every place `path` reaches in `doc`, through groups, array rows and locale maps (one entry per row and locale).
 * Locale maps are also opened at the end, so `{ en: id, fr: id }` gives two slots. Each slot's `locale` names the
 * locale keys passed on the way, joined with `/` (empty when none). `done()` applies row drops, replacing each array
 * that lost rows with a new one. A path nested too deep gives an undecided slot. Setting a slot to `undefined` removes
 * its key (inside an array it becomes null); a locale map left with no keys that way is removed as well.
 */
export function slotsAt(doc: unknown, path: string, codes: readonly string[]): { slots: Slot[]; done: () => void } {
  const slots: Slot[] = []
  const finish: (() => void)[] = []
  const walk = (v: unknown, segs: string[], set: (x: unknown) => void, drop: (() => void) | undefined, depth: number, locale: string): void => {
    if (depth > MAX_VALUE_DEPTH) return void slots.push({ value: v, set, drop, undecided: true, locale })
    if (isLocaleMap(v, codes)) {
      // A value removed from one locale takes its key out of the map. When that empties the map, the map itself is
      // removed, so a value removed in every locale leaves nothing behind (an empty map would show one was there).
      const unset = (k: string) => {
        delete v[k]
        if (!Object.keys(v).length) set(undefined)
      }
      for (const k of Object.keys(v)) walk(v[k], segs, (x) => (x === undefined ? unset(k) : void (v[k] = x)), drop, depth + 1, locale ? `${locale}/${k}` : k)
      return
    }
    if (!segs.length) return void slots.push({ value: v, set, drop, locale })
    if (Array.isArray(v)) {
      const dropped = new Set<number>()
      v.forEach((el, i) => walk(el, segs, (x) => void (v[i] = x === undefined ? null : x), () => void dropped.add(i), depth + 1, locale))
      finish.push(() => {
        if (dropped.size) set(v.filter((_, i) => !dropped.has(i)))
      })
      return
    }
    if (!isPlain(v)) return
    const [head, ...rest] = segs as [string, ...string[]]
    if (!(head in v)) return
    walk(v[head], rest, (x) => (x === undefined ? void delete v[head] : void (v[head] = x)), drop, depth + 1, locale)
  }
  if (isPlain(doc)) walk(doc, path.split('.'), () => {}, undefined, 0, '')
  return { slots, done: () => finish.reverse().forEach((f) => f()) }
}

/** Milliseconds `cohorts.confirmWrite` may take: a finite positive number, otherwise the default of 10000. */
const confirmTimeout = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(v, 2_147_483_647) : 10_000)

export function resolveOptions(o: OnePedigreePluginOptions): ResolvedOptions {
  const mapping = o.fields?.parentage ?? { kind: 'parent-array' as const }
  const parentage =
    mapping.kind === 'role-fields'
      ? mapping
      : {
          kind: 'parent-array' as const,
          path: mapping.path ?? 'parentage',
          individualField: mapping.individualField ?? 'individual',
          roleField: mapping.roleField ?? 'role',
          kindField: mapping.kindField ?? 'kind',
          reproductiveMode: mapping.reproductiveMode ?? `${mapping.path ?? 'parentage'}.reproductiveMode`,
          cohort: mapping.cohort ?? `${mapping.path ?? 'parentage'}.cohort`,
        }
  return {
    ...o,
    mode: o.mode ?? 'standard-fields',
    hiddenRecords: o.hiddenRecords ?? 'omit',
    onReferencedIndividualDelete: o.onReferencedIndividualDelete ?? 'restrict',
    fields: { label: o.fields?.label ?? 'name', identifier: o.fields?.identifier ?? null, sex: o.fields?.sex ?? 'sex', parentage, display: o.fields?.display ?? [] },
    cohorts: o.cohorts
      ? { collection: o.cohorts.collection, label: o.cohorts.label ?? 'name', managed: o.cohorts.managed ?? false, birthParentField: o.cohorts.birthParentField ?? null, confirmWrite: typeof o.cohorts.confirmWrite === 'function' ? o.cohorts.confirmWrite : null, confirmWriteTimeout: confirmTimeout(o.cohorts.confirmWriteTimeout) }
      : null,
    limits: { maxDepth: o.limits?.maxDepth ?? 10, maxNodes: o.limits?.maxNodes ?? 500 },
    graphGlobal: `${o.collection}-pedigree-graph`,
    settingsGlobal: 'pedigree-settings',
  }
}

/** The stored parent references of a document (relationship values may be IDs or populated docs). */
export function readParents(doc: unknown, opts: ResolvedOptions): ParentReference[] {
  const m = opts.fields.parentage
  if (m.kind === 'role-fields')
    return Object.entries(m.roles).flatMap(([role, path]) => {
      const id = idOf(getAt(doc, path))
      return id ? [{ individual: id, role }] : []
    })
  const rows = getAt(doc, `${m.path}.parents`)
  if (!Array.isArray(rows)) return []
  return rows.flatMap((r) => {
    const id = idOf((r as Record<string, unknown>)?.[m.individualField])
    const role = (r as Record<string, unknown>)?.[m.roleField]
    const kind = (r as Record<string, unknown>)?.[m.kindField]
    // A kind only when stored, so records without one read exactly as before (biological).
    return id ? [{ individual: id, role: typeof role === 'string' && role ? role : null, ...(typeof kind === 'string' && kind ? { kind } : {}) }] : []
  })
}

export const readMode = (doc: unknown, opts: ResolvedOptions): ReproductiveModeId | null => {
  const path = opts.fields.parentage.reproductiveMode
  const v = path ? getAt(doc, path) : null
  return typeof v === 'string' && (REPRODUCTIVE_MODES as readonly string[]).includes(v) ? (v as ReproductiveModeId) : null
}

export const readCohort = (doc: unknown, opts: ResolvedOptions) => {
  const path = opts.fields.parentage.cohort
  return path && opts.cohorts ? idOf(getAt(doc, path)) : null
}

/** Paths that hold parent IDs, for queries and indexes. */
export function parentPaths(opts: ResolvedOptions): string[] {
  const m = opts.fields.parentage
  return m.kind === 'role-fields' ? Object.values(m.roles) : [`${m.path}.parents.${m.individualField}`]
}

/** Records that list any of `ids` as a parent. */
export const childrenWhere = (opts: ResolvedOptions, ids: readonly string[]): Where => ({
  or: parentPaths(opts).map((p) => ({ [p]: { in: [...ids] } })),
})

/** The identifier field for this requester, if any (see `fields.identifier`). */
export const identifierPath = (opts: ResolvedOptions, user: unknown): string | null => {
  const f = opts.fields.identifier
  return (typeof f === 'function' ? f({ user }) : f) || null
}

/** Fields to read for the graph (keeps queries small; never the whole document). */
export function graphSelect(opts: ResolvedOptions, user?: unknown): Record<string, true> {
  const m = opts.fields.parentage
  const top = (p: string) => p.split('.')[0]!
  const idPath = identifierPath(opts, user)
  const keys = new Set<string>([opts.fields.label, ...(idPath ? [top(idPath)] : []), ...(opts.fields.sex ? [opts.fields.sex] : []), ...opts.fields.display.map(top)])
  if (m.kind === 'role-fields') for (const p of Object.values(m.roles)) keys.add(top(p))
  else keys.add(top(m.path))
  for (const p of [m.reproductiveMode, m.cohort]) if (p) keys.add(top(p))
  return Object.fromEntries([...keys].map((k) => [k, true as const]))
}

export function documentAdapter(opts: ResolvedOptions, user?: unknown): PedigreeAdapter<Record<string, unknown>> {
  const idPath = identifierPath(opts, user)
  return {
    getIdentifier: (d) => {
      const v = idPath ? getAt(d, idPath) : null
      return typeof v === 'string' && v ? v : typeof v === 'number' ? String(v) : null
    },
    getId: (d) => String(d.id),
    getParents: (d) => readParents(d, opts),
    getReproductiveMode: (d) => readMode(d, opts),
    getCohortId: (d) => readCohort(d, opts),
    getLabel: (d) => {
      const v = getAt(d, opts.fields.label)
      return typeof v === 'string' && v ? v : null
    },
    getSexLabel: (d) => {
      const v = opts.fields.sex ? getAt(d, opts.fields.sex) : null
      return typeof v === 'string' && v ? v : null
    },
    getDisplayData: (d) => Object.fromEntries(opts.fields.display.map((p) => [p, getAt(d, p) ?? null])),
  }
}

export const toIndividual = (doc: Record<string, unknown>, opts: ResolvedOptions, user?: unknown): Individual => adaptIndividual(doc, documentAdapter(opts, user))

/** Maternal (birthing) roles. */
export const maternalRoles = (opts: ResolvedOptions) => opts.lineageRoles?.maternal ?? ['mother', 'dam', 'egg']

/** Parent terms for a request: the user's preference (if configured), else the installation default. */
export async function termsFor(opts: ResolvedOptions, user: unknown) {
  const { resolveParentTerms } = await import('@extantape/onepedigree-core')
  const pref = opts.terminology?.userPreference && user ? getAt(user, opts.terminology.userPreference) : undefined
  return resolveParentTerms(pref, opts.terminology?.parents ?? 'mother-father')
}
