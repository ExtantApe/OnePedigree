import { buildVersionCollectionFields, getLocalizedPaths, type FlattenedField, type Payload } from 'payload'

import type { ResolvedOptions } from './types.js'

/**
 * Which field a query key lands on, asked of Payload's own resolver (`getLocalizedPaths`, the function the query
 * validation and the database adapter use) instead of parsed from the key text. Locale codes, `__`, groups, tabs,
 * arrays and blocks are consumed by the resolver, so the answer is the field object itself, and a parent field is
 * recognised by identity.
 */

/** A key Payload can't resolve, or one too long or too deep to resolve safely. Callers refuse it. */
export class Unresolved extends Error {}

export const MAX_SEGMENTS = 100
/** One entry per collection a key passes through: the host, then one per relationship hop. */
export const MAX_ENTRIES = 9

type Entry = { collectionSlug?: string; complete: boolean; field?: FlattenedField; fields?: FlattenedField[]; invalid?: boolean }
export type Hit = 'exact' | 'below' | null

const child = (f: FlattenedField): FlattenedField[] =>
  ((f as { flattenedFields?: FlattenedField[] }).flattenedFields as FlattenedField[] | undefined) ?? []
const blockFields = (f: FlattenedField, payload: Payload): FlattenedField[][] => {
  const b = f as { type: string; blocks?: unknown[]; blockReferences?: unknown[] }
  if (b.type !== 'blocks') return []
  return (b.blockReferences ?? b.blocks ?? []).map((x) => ((typeof x === 'string' ? (payload.blocks as Record<string, { flattenedFields: FlattenedField[] }>)[x] : (x as { flattenedFields: FlattenedField[] }))?.flattenedFields ?? []))
}

/** Every field object reached by `path` (dot separated field names) through `fields`. Blocks can yield several. */
export function fieldsAt(payload: Payload, fields: FlattenedField[], path: string[]): FlattenedField[] {
  if (!path.length) return []
  const [head, ...rest] = path
  const out: FlattenedField[] = []
  for (const f of fields) {
    if ((f as { name?: string }).name !== head) continue
    if (!rest.length) out.push(f)
    else {
      out.push(...fieldsAt(payload, child(f), rest))
      for (const set of blockFields(f, payload)) out.push(...fieldsAt(payload, set, rest))
    }
  }
  return out
}

/** The parent paths on a collection: the individuals' parent fields, or the cohorts' birthing parent. Empty elsewhere. */
export const guardedPaths = (opts: ResolvedOptions, slug: string): string[] => {
  const m = opts.fields.parentage
  const birth = opts.cohorts?.birthParentField
  if (opts.cohorts && slug === opts.cohorts.collection) return birth ? [birth] : []
  if (slug !== opts.collection) return []
  return m.kind === 'role-fields' ? Object.values(m.roles) : [`${m.path}.parents.${m.individualField}`, `${m.path}.mother`, `${m.path}.father`]
}

/** What a guarded field holds: a parent, or (on the individuals) the cohort. */
export type GuardKind = 'parent' | 'cohort'

/** The cohort reference on the individuals, when cohorts are on. Filtering by it is guarded like a parent field. */
export const guardedCohortPaths = (opts: ResolvedOptions, slug: string): string[] =>
  slug === opts.collection && opts.cohorts && opts.fields.parentage.cohort ? [opts.fields.parentage.cohort] : []

/** In a standard-fields install the parents are array rows. Everything in a row that can hold a hidden parent says that it exists. */
export const guardedRowRoots = (opts: ResolvedOptions, slug: string): string[] => {
  const m = opts.fields.parentage
  return slug === opts.collection && m.kind !== 'role-fields' ? [`${m.path}.parents`] : []
}

/** The field itself and every field inside it, blocks included. */
function withinField(payload: Payload, f: FlattenedField, out: Map<FlattenedField, GuardKind>): void {
  if (out.has(f)) return
  out.set(f, 'parent')
  for (const c of child(f)) withinField(payload, c, out)
  for (const set of blockFields(f, payload)) for (const c of set) withinField(payload, c, out)
}

const guardedCache = new WeakMap<object, Map<string, Map<FlattenedField, GuardKind>>>()
/** The guarded field objects inside one field set (a collection's plain fields, or its version fields), with what each holds. */
function guardedIn(payload: Payload, opts: ResolvedOptions, slug: string, set: FlattenedField[], prefix: string[]): Map<FlattenedField, GuardKind> {
  let byKey = guardedCache.get(set)
  if (!byKey) guardedCache.set(set, (byKey = new Map()))
  const key = `${slug}|${prefix.join('.')}`
  let found = byKey.get(key)
  if (!found) {
    found = new Map()
    for (const p of guardedCohortPaths(opts, slug)) for (const f of fieldsAt(payload, set, [...prefix, ...p.split('.')])) found.set(f, 'cohort')
    // A parent field wins if a mapping ever names one field for both.
    for (const p of guardedPaths(opts, slug)) for (const f of fieldsAt(payload, set, [...prefix, ...p.split('.')])) found.set(f, 'parent')
    for (const p of guardedRowRoots(opts, slug)) for (const f of fieldsAt(payload, set, [...prefix, ...p.split('.')])) withinField(payload, f, found)
    byKey.set(key, found)
  }
  return found
}

const versionCache = new WeakMap<object, FlattenedField[] | null>()
/** The version fields as Payload's version queries build them, or null if the collection has no versions or the builder fails. */
export function versionFields(payload: Payload, slug: string): FlattenedField[] | null {
  const config = payload.collections[slug as never]?.config
  if (!config?.versions) return null
  if (versionCache.has(config)) return versionCache.get(config)!
  let built: FlattenedField[] | null
  try {
    built = buildVersionCollectionFields(payload.config, config, true)
  } catch {
    built = null
  }
  versionCache.set(config, built)
  return built
}

export type FieldSet = { fields: FlattenedField[]; version: boolean }

/** The field sets a collection's hook `operation` can see: version fields for `countVersions`, plain and version fields for `read`. */
export function fieldSetsFor(payload: Payload, slug: string, operation: string): FieldSet[] {
  const config = payload.collections[slug as never]?.config
  if (!config) throw new Unresolved(`unknown collection ${slug}`)
  const sets: FieldSet[] = []
  const v = config.versions ? versionFields(payload, slug) : null
  if (config.versions && !v) throw new Unresolved('version fields could not be built')
  if (operation !== 'countVersions') sets.push({ fields: config.flattenedFields, version: false })
  if (v && (operation === 'read' || operation === 'countVersions')) sets.push({ fields: v, version: true })
  return sets
}

/** Payload's own key normalizing (`validateSearchParam`): `_id` is `id`, and a double underscore is a dot. */
const normalize = (raw: string): string => (raw === '_id' ? 'id' : raw.replace(/__/g, '.'))

const strongest = (a: Hit, b: Hit): Hit => (a === 'below' || b === 'below' ? 'below' : a === 'exact' || b === 'exact' ? 'exact' : null)

/** `kind`: what the field holds, when the key lands exactly on a guarded field. */
export type Resolved = { hit: Hit; entries: Entry[]; set: FieldSet; kind: GuardKind | null }

/**
 * Resolves `raw` in every field set and classifies it. Returns what was found in each set where the key resolved;
 * throws `Unresolved` when it resolved in none, was too long, or Payload threw.
 */
export function resolveKey(payload: Payload, opts: ResolvedOptions, slug: string, sets: FieldSet[], raw: string, locale: string | undefined): Resolved[] {
  if (typeof raw !== 'string' || raw.length === 0) throw new Unresolved('empty key')
  const incomingPath = normalize(raw)
  if (incomingPath.split('.').length > MAX_SEGMENTS) throw new Unresolved('key too long')
  const out: Resolved[] = []
  for (const set of sets) {
    let entries: Entry[]
    try {
      entries = getLocalizedPaths({ collectionSlug: slug, fields: set.fields, incomingPath, locale, overrideAccess: false, payload, showHiddenFields: false }) as Entry[]
    } catch {
      continue
    }
    if (!entries.length || entries.length > MAX_ENTRIES) throw new Unresolved('too many hops')
    if (entries.some((e) => e.invalid || !e.field)) continue
    let hit: Hit = null
    let kind: GuardKind | null = null
    entries.forEach((e, i) => {
      const first = i === 0
      // After the first entry, Payload searched the related collection's plain fields.
      const guarded = first ? guardedIn(payload, opts, e.collectionSlug ?? slug, e.fields ?? set.fields, set.version ? ['version'] : []) : guardedIn(payload, opts, e.collectionSlug!, e.fields ?? payload.collections[e.collectionSlug as never]?.config.flattenedFields ?? [], [])
      if (e.field && guarded.has(e.field)) {
        hit = strongest(hit, i === entries.length - 1 ? 'exact' : 'below')
        if (i === entries.length - 1) kind = guarded.get(e.field)!
      }
    })
    out.push({ hit, entries, set, kind })
  }
  if (!out.length) throw new Unresolved(`unresolved key`)
  return out
}

export const strongestHit = (rs: Resolved[]): Hit => rs.reduce<Hit>((h, r) => strongest(h, r.hit), null)

/**
 * Startup self-check. The guard recognises a parent field by identity: the object Payload's resolver returns for a key
 * has to be the very object the guard holds. If a Payload version hands back a copy, nothing would match and every
 * filter would pass, so each configured parent path is resolved here and must come back as guarded. Throws if not.
 */
export function assertResolverGuards(payload: Payload, opts: ResolvedOptions): void {
  const slugs = [opts.collection, ...(opts.cohorts ? [opts.cohorts.collection] : [])]
  for (const slug of slugs) {
    // A configured collection that isn't running has no guard to check, and its parents would go out unchecked.
    if (!payload.collections[slug as never]) throw new Error(`OnePedigree: collection "${slug}" isn't in the running config, so its parent fields can't be guarded.`)
    let sets: FieldSet[]
    try {
      sets = fieldSetsFor(payload, slug, 'read')
    } catch (error) {
      throw new Error(`OnePedigree: can't check the query guard on "${slug}": ${(error as Error).message}`)
    }
    for (const set of sets) {
      for (const path of [...guardedPaths(opts, slug), ...guardedCohortPaths(opts, slug), ...guardedRowRoots(opts, slug)]) {
        // A path that names no field in this install has nothing to guard.
        if (!fieldsAt(payload, set.fields, [...(set.version ? ['version'] : []), ...path.split('.')]).length) continue
        let hit: Hit = null
        try {
          hit = strongestHit(resolveKey(payload, opts, slug, [set], set.version ? `version.${path}` : path, undefined))
        } catch {
          hit = null
        }
        if (hit !== 'exact') throw new Error(`OnePedigree: Payload's path resolver didn't return the guarded field for "${path}" on "${slug}", so parent filters can't be guarded. This Payload version isn't supported.`)
      }
    }
  }
}
