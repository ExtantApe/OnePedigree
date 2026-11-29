import { APIError, validations, ValidationError, type CollectionAfterReadHook, type CollectionBeforeOperationHook, type CollectionBeforeValidateHook, type CollectionSlug, type FieldHook, type PayloadRequest, type Where } from 'payload'

import { isBiologicalKind } from '@extantape/onepedigree-core'

import { getAt, idOf, idsIn, isLocaleMap, isPlainReference, localeCodes, slotsAt, type Slot } from './mapping.js'
import { fieldSetsFor, resolveKey, strongestHit, Unresolved } from './parentPaths.js'
import { childReq, TRUSTED_ON } from './request.js'
import type { ResolvedOptions } from './types.js'

/**
 * What a reader gets in place of a parent they may not read, on plain collection reads (REST, GraphQL, Admin, Local
 * API with access control): no ID, name or link. With `hiddenRecords: 'omit'` the parent is left out instead.
 */
export type PrivateParent = { private: true }
export const isPrivateParent = (v: unknown): v is PrivateParent =>
  Boolean(v) && typeof v === 'object' && !('id' in (v as object)) && (v as { private?: unknown }).private === true

/**
 * Per request: which individuals its user may read, and which of them exist. These and the other per-request records
 * below sit under private keys on the request's context, so nothing a caller passes in `context` can stand in for them.
 */
const READABLE = Symbol('onepedigree.readable')
const READABLE_EXISTING = Symbol('onepedigree.readableExisting')
const SELECTOR_ROLES = { mother: 'mother', father: 'father' } as const
/** Per request and record: stored parents the editor can't read, kept by `keepHiddenParents`. */
const KEPT = Symbol('onepedigree.keptParents')
/** Per request and record: a stored cohort the editor can't read, kept by `keepHiddenCohort`. */
export const KEPT_COHORT = Symbol('onepedigree.keptCohort')

/** A per-request record under a private key, created on first use. */
const own = <T>(req: PayloadRequest | undefined, key: symbol, make: () => T): T => {
  const c = req?.context as unknown as Record<symbol, unknown> | undefined
  if (!c) return make()
  return ((c[key] as T | undefined) ??= make()) as T
}

/**
 * Wraps a parent field's validation. A stored parent that `keepHiddenParents` kept on this record is valid as it is:
 * Payload's own check would look it up with the editor's access whenever the field has `filterOptions` (multi-tenant
 * adds them), and refuse it, so the editor couldn't save the record at all. Every other value goes through the
 * field's own validation, or Payload's relationship validation.
 */
export const keptParentValidate =
  (original: ((value: unknown, options: unknown) => unknown) | undefined, key: symbol = KEPT) =>
  (value: unknown, options: { id?: string | number; req?: PayloadRequest; [k: string]: unknown }) => {
    const kept = options?.id != null ? ((options.req?.context as unknown as Record<symbol, unknown> | undefined)?.[key] as Map<string, Set<string>> | undefined)?.get(String(options.id)) : undefined
    const id = idOf(value)
    if (kept && id && kept.has(id)) return true
    return (original ?? (validations.relationship as (value: unknown, options: unknown) => unknown))(value, options)
  }

/** Per request: how many of the plugin's own reads are running that need stored IDs (they redact for themselves). */
const RAW = 'onepedigreeRawParents'
/** The marker's value. Only the plugin makes one, so a value a caller puts in `context` under that name does nothing. */
class RawDepth {
  constructor(readonly n: number) {}
}
const rawDepth = (req: PayloadRequest): number => {
  const v = (req.context as Record<string, unknown>)[RAW]
  return v instanceof RawDepth ? v.n : 0
}

/**
 * Runs `read` with stored parent IDs left in place, for the plugin's own reads through access control: the pedigree
 * and relatives endpoints, which replace hidden parents with their own placeholders, and the parentage check. `read`
 * gets a child request carrying the marker and must pass it to Payload; the caller's request is left as it was, so
 * sibling documents in a bulk update and later reads on the same request are still redacted. A counter, not a flag,
 * so nested reads keep it. Never return these documents to a reader as they are.
 */
export async function withStoredParents<T>(req: PayloadRequest, read: (req: PayloadRequest) => Promise<T>): Promise<T> {
  return read(childReq(req, { [RAW]: new RawDepth(rawDepth(req) + 1) }))
}

/**
 * The IDs among `ids` that the request's user may read. Without `exists`, a requester whose access to the individuals
 * is exactly `true` gets every ID back: nothing is hidden from them (reads). With `exists`, each must also be found, so
 * a hidden ID and a made-up one get the same answer for everyone (writes). Cached on the request.
 */
export async function readableIds(req: PayloadRequest, opts: ResolvedOptions, ids: readonly string[], { exists = false }: { exists?: boolean } = {}): Promise<Set<string>> {
  const cache = own(req, exists ? READABLE_EXISTING : READABLE, () => new Map<string, boolean>())
  const unknown = [...new Set(ids)].filter((id) => !cache.has(id))
  if (unknown.length) {
    const read = req.payload.collections[opts.collection as CollectionSlug]?.config.access.read
    const all = !exists && (read ? (await read({ req } as never)) === true : Boolean(req.user))
    let found = new Set(unknown)
    if (!all) {
      const { docs } = await req.payload.find({
        collection: opts.collection as CollectionSlug,
        where: { id: { in: unknown } } as Where,
        depth: 0,
        pagination: false,
        select: {} as never,
        overrideAccess: false,
        // No context flag here: Payload would copy it onto this request. These docs carry IDs only, so this hook
        // finds no parents in them and returns at once.
        req,
      })
      found = new Set((docs as unknown as { id: unknown }[]).map((d) => String(d.id)))
    }
    for (const id of unknown) cache.set(id, found.has(id))
  }
  return new Set(ids.filter((id) => cache.get(id)))
}

/** Per request: which cohorts its user may read, each confirmed to exist. */
const READABLE_COHORTS = Symbol('onepedigree.readableCohorts')

/**
 * The IDs among `ids` that are cohorts the request's user may read. With `exists`, each must also exist, so a hidden
 * cohort and a made-up ID get the same answer (writes). Without it, a requester whose cohort access is exactly `true`
 * gets every ID back: nothing is hidden from them, so a stored ID shows as stored (reads). An access check or an ID
 * that errors counts as unreadable. Confirmed answers are cached on the request.
 */
export async function readableCohortIds(req: PayloadRequest, opts: ResolvedOptions, ids: readonly string[], { exists = false }: { exists?: boolean } = {}): Promise<Set<string>> {
  if (!opts.cohorts || !ids.length) return new Set()
  const slug = opts.cohorts.collection as CollectionSlug
  if (!exists) {
    const read = req.payload.collections[slug]?.config.access.read
    const all = await Promise.resolve()
      .then(async () => (read ? (await read({ req } as never)) === true : Boolean(req.user)))
      .catch(() => false)
    if (all) return new Set(ids)
  }
  const cache = own(req, READABLE_COHORTS, () => new Map<string, boolean>())
  const unknown = [...new Set(ids)].filter((id) => !cache.has(id))
  if (unknown.length) {
    let found = new Set<string>()
    try {
      const { docs } = await req.payload.find({ collection: slug, where: { id: { in: unknown } } as Where, depth: 0, pagination: false, select: {} as never, overrideAccess: false, req })
      found = new Set((docs as unknown as { id: unknown }[]).map((d) => String(d.id)))
    } catch {
      // Unreadable, and not cached: the next check asks again.
      return new Set(ids.filter((id) => cache.get(id)))
    }
    for (const id of unknown) cache.set(id, found.has(id))
  }
  return new Set(ids.filter((id) => cache.get(id)))
}

/** The stored cohort reference on an individual, where the mapping keeps it (null when cohorts are off). */
const cohortPath = (opts: ResolvedOptions): string | null => (opts.cohorts && opts.fields.parentage.cohort) || null

const setAt = (doc: Record<string, unknown>, path: string, value: unknown) => {
  const keys = path.split('.')
  let o: Record<string, unknown> = doc
  for (const k of keys.slice(0, -1)) {
    if (!o[k] || typeof o[k] !== 'object') return
    o = o[k] as Record<string, unknown>
  }
  if (value === undefined) delete o[keys.at(-1)!]
  else o[keys.at(-1)!] = value
}

/** Where an individual holds parents: role fields, or the rows' individual (`row`) and the pickers. */
const parentSlotPaths = (opts: ResolvedOptions): { path: string; row: boolean }[] => {
  const m = opts.fields.parentage
  if (m.kind === 'role-fields') return Object.values(m.roles).map((path) => ({ path, row: false }))
  return [{ path: `${m.path}.parents.${m.individualField}`, row: true }, ...Object.keys(SELECTOR_ROLES).map((k) => ({ path: `${m.path}.${k}`, row: false }))]
}

/** Every stored parent ID of a document, wherever the mapping keeps it (role fields, rows, pickers), in every shape and locale. */
function storedIds(doc: unknown, opts: ResolvedOptions, codes: readonly string[] = []): string[] {
  return parentSlotPaths(opts).flatMap(({ path }) => slotsAt(doc, path, codes).slots.flatMap((s) => idsIn(s.value).ids))
}

/** True when the slot's value names an ID outside `ok`, or can't be read through. */
const namesHidden = (s: Slot, ok: Set<string>): boolean => {
  const { ids, undecided } = idsIn(s.value)
  return Boolean(s.undecided) || undecided || ids.some((id) => !ok.has(id))
}

/**
 * Plain reads (spec §42.4): a parent the reader may not read comes back as `{ private: true }`, or is left out with
 * `hiddenRecords: 'omit'`, at every depth, in every value shape and in each locale of a `locale: 'all'` read. Trusted
 * Local API reads (access control overridden) are unchanged.
 */
export const parentageAfterRead =
  (opts: ResolvedOptions): CollectionAfterReadHook =>
  async ({ doc, req, overrideAccess }) => {
    if (overrideAccess === true || rawDepth(req) > 0 || !doc || typeof doc !== 'object') return doc
    // GraphQL resolves relationship values itself and needs an ID or nothing; there, a hidden parent is null.
    const graphQL = req.payloadAPI === 'GraphQL'
    const placeholder = opts.hiddenRecords === 'placeholder' && !graphQL
    const codes = localeCodes(req.payload)
    // A cohort the reader can't read: no ID, like a hidden parent.
    const cPath = cohortPath(opts)
    if (cPath) {
      const { slots } = slotsAt(doc, cPath, codes)
      const ids = slots.flatMap((s) => idsIn(s.value).ids)
      const ok = ids.length ? await readableCohortIds(req, opts, ids) : new Set<string>()
      for (const s of slots) if (namesHidden(s, ok)) s.set(placeholder ? { private: true } : null)
    }
    const found = parentSlotPaths(opts).map((p) => ({ ...p, ...slotsAt(doc, p.path, codes) }))
    const ids = found.flatMap((f) => f.slots.flatMap((s) => idsIn(s.value).ids))
    const undecided = found.some((f) => f.slots.some((s) => s.undecided || idsIn(s.value).undecided))
    if (!ids.length && !undecided) return doc
    const ok = ids.length ? await readableIds(req, opts, ids) : new Set<string>()
    for (const f of found) {
      for (const s of f.slots) {
        if (!namesHidden(s, ok)) continue
        if (placeholder) s.set({ private: true })
        else if (f.row && s.drop && !graphQL) s.drop()
        else s.set(null)
      }
      f.done()
    }
    return doc
  }

const refuse = (opts: ResolvedOptions, path: string): never => {
  throw new ValidationError({
    collection: opts.collection,
    errors: [{ path, message: 'This parent is private to you, so you can’t change or remove it. Ask someone who can see it.' }],
  })
}

/** True when a locale map lies anywhere on `path` in `doc` (a `locale: 'all'` write of a localized field or group). */
const localizedOnPath = (doc: unknown, path: string, codes: readonly string[]): boolean => {
  let o: unknown = doc
  for (const k of path.split('.')) {
    if (isLocaleMap(o, codes)) return true
    if (!o || typeof o !== 'object' || Array.isArray(o)) return false
    o = (o as Record<string, unknown>)[k]
  }
  return isLocaleMap(o, codes)
}

/**
 * Keeps hidden stored values at one path that isn't an array row (a role field, the cohort, a birthing parent). A
 * placeholder, an empty value, the same ID or (per locale) a missing value means "unchanged"; anything else is refused.
 * Handles the plain value and, for a `locale: 'all'` write, each locale.
 */
function keepAt(d: Record<string, unknown>, original: unknown, path: string, codes: readonly string[], hidden: (id: string) => boolean, onRefuse: () => never): void {
  const before = getAt(original, path)
  const next = getAt(d, path)
  if (next === undefined) return
  const unchanged = (n: unknown, b: string) => n === null || n === '' || isPrivateParent(n) || idOf(n) === b
  if (!isLocaleMap(before, codes) && !isLocaleMap(next, codes)) {
    const b = idOf(before)
    if (!b || !hidden(b)) return
    if (unchanged(next, b)) setAt(d, path, b)
    else onRefuse()
    return
  }
  const stored = isLocaleMap(before, codes) ? before : null
  if (!stored) {
    // A plain stored value with a locale map sent: only a value that hides nothing can be matched up.
    const b = idOf(before)
    if (b && hidden(b)) onRefuse()
    return
  }
  const sent = isLocaleMap(next, codes) ? next : null
  for (const [loc, value] of Object.entries(stored)) {
    const b = idOf(value)
    if (!b || !hidden(b)) continue
    if (!sent) {
      if (unchanged(next, b)) setAt(d, path, { ...stored })
      else onRefuse()
      return
    }
    if (sent[loc] === undefined || unchanged(sent[loc], b)) sent[loc] = b
    else onRefuse()
  }
}

/**
 * The write side of the redaction: on an update with access control, parents the editor may not read are kept as
 * stored. A placeholder, an empty value or a missing row means "unchanged", so saving a form that showed a private
 * parent never erases it; replacing one with another parent is refused. Runs before field validation. With
 * `locale: 'all'`, role fields are kept per locale; parent rows in a localized group or array can't be matched up per
 * locale, so such a write is refused while a hidden parent is stored.
 */
export const keepHiddenParents =
  (opts: ResolvedOptions, trustedKey: string, skipKey: string): CollectionBeforeValidateHook =>
  async ({ data, originalDoc, req, operation, context }) => {
    if (operation !== 'update' || !data || !originalDoc || context[skipKey] || context[trustedKey] === TRUSTED_ON) return data
    const codes = localeCodes(req.payload)
    const stored = storedIds(originalDoc, opts, codes)
    if (!stored.length) return data
    const ok = await readableIds(req, opts, stored)
    const hidden = new Set(stored.filter((id) => !ok.has(id)))
    if (!hidden.size) return data
    // For `keptParentValidate`: these stored parents stay on this record, so field validation lets them through.
    own(req, KEPT, () => new Map<string, Set<string>>()).set(String(originalDoc.id), hidden)
    const d = data as Record<string, unknown>
    const m = opts.fields.parentage

    if (m.kind === 'role-fields') {
      for (const path of Object.values(m.roles)) keepAt(d, originalDoc, path, codes, (id) => hidden.has(id), () => refuse(opts, path))
      return d
    }

    const rowsPath = `${m.path}.parents`
    if (localizedOnPath(d, rowsPath, codes) || localizedOnPath(originalDoc, rowsPath, codes)) {
      if (getAt(d, m.path) !== undefined) refuse(opts, rowsPath)
      return d
    }

    for (const k of Object.keys(SELECTOR_ROLES) as (keyof typeof SELECTOR_ROLES)[]) {
      const path = `${m.path}.${k}`
      const next = getAt(d, path)
      if (next === undefined) continue
      const rows = (getAt(originalDoc, rowsPath) ?? []) as Record<string, unknown>[]
      // The picker shows the biological row with its role (see `createRoleSelectorField`).
      const before = idOf(rows.find((r) => r?.[m.roleField] === SELECTOR_ROLES[k] && isBiologicalKind(r?.[m.kindField] as string | null | undefined))?.[m.individualField])
      if (!before || !hidden.has(before)) continue
      // Leave the picker out of the write: the rows below keep the private parent.
      if (next === null || isPrivateParent(next) || idOf(next) === before) setAt(d, path, undefined)
      else refuse(opts, path)
    }

    const incoming = getAt(d, rowsPath)
    if (!Array.isArray(incoming)) return d
    const originals = ((getAt(originalDoc, rowsPath) ?? []) as Record<string, unknown>[]).filter((r) => hidden.has(idOf(r?.[m.individualField]) ?? ''))
    const used = new Set<Record<string, unknown>>()
    const restore = (row: Record<string, unknown>) => {
      const match = originals.find((o) => !used.has(o) && row?.id != null && o.id === row.id) ?? originals.find((o) => !used.has(o))
      if (!match) return null
      used.add(match)
      return { ...match, [m.individualField]: idOf(match[m.individualField]) }
    }
    const rows: Record<string, unknown>[] = []
    for (const row of incoming as Record<string, unknown>[]) {
      const v = row?.[m.individualField]
      if (isPrivateParent(v)) {
        const r = restore(row)
        if (r) rows.push(r)
        continue
      }
      const id = idOf(v)
      if (id && hidden.has(id)) {
        const o = originals.find((x) => !used.has(x) && idOf(x[m.individualField]) === id)
        if (o) used.add(o)
      }
      rows.push(row)
    }
    // Private rows the editor didn't send (left out, or omitted from what they read) stay.
    for (const o of originals) if (!used.has(o)) rows.push({ ...o, [m.individualField]: idOf(o[m.individualField]) })
    setAt(d, rowsPath, rows)
    return d
  }

/**
 * The write side of the cohort redaction: on an update with access control, a stored cohort the editor can't read is
 * kept, per locale with `locale: 'all'`. A placeholder, an empty value or the same ID means "unchanged"; another
 * cohort is refused. Runs before field validation. A new or changed cohort is checked in `checkWrittenReferences`.
 */
export const keepHiddenCohort =
  (opts: ResolvedOptions, trustedKey: string, skipKey: string): CollectionBeforeValidateHook =>
  async ({ data, originalDoc, req, operation, context }) => {
    const path = cohortPath(opts)
    if (!path || operation !== 'update' || !data || !originalDoc || context[skipKey] || context[trustedKey] === TRUSTED_ON) return data
    const codes = localeCodes(req.payload)
    const stored = slotsAt(originalDoc, path, codes).slots.flatMap((s) => idsIn(s.value).ids)
    if (!stored.length) return data
    const ok = await readableCohortIds(req, opts, stored)
    const hidden = new Set(stored.filter((id) => !ok.has(id)))
    if (!hidden.size) return data
    // For `keptParentValidate`: this stored cohort stays on this record, so field validation lets it through.
    own(req, KEPT_COHORT, () => new Map<string, Set<string>>()).set(String(originalDoc.id), hidden)
    keepAt(data as Record<string, unknown>, originalDoc, path, codes, (id) => hidden.has(id), () => {
      throw new ValidationError({ collection: opts.collection, errors: [{ path, message: 'This cohort is private to you, so you can’t change or remove it. Ask someone who can see it.' }] })
    })
    return data
  }

const PARENT_UNRESOLVED = 'A parent does not exist or you cannot access it.'
const COHORT_UNRESOLVED = 'A cohort does not exist or you cannot access it.'

/** Stored IDs per place (field path and locale), each with how many times it is stored there. */
type Pool = Map<string, Map<string, number>>
const placeOf = (path: string, s: Slot) => `${path}\u0000${s.locale ?? ''}`
function poolOf(doc: unknown, paths: readonly string[], codes: readonly string[]): Pool {
  const pool: Pool = new Map()
  for (const path of paths)
    for (const s of slotsAt(doc, path, codes).slots) {
      const place = pool.get(placeOf(path, s)) ?? new Map<string, number>()
      for (const id of idsIn(s.value).ids) place.set(id, (place.get(id) ?? 0) + 1)
      pool.set(placeOf(path, s), place)
    }
  return pool
}
/** Uses up one stored copy of `id` at `place`; false when none is left there. */
const takeStored = (pool: Pool, place: string, id: string): boolean => {
  const n = pool.get(place)?.get(id) ?? 0
  if (n < 1) return false
  pool.get(place)!.set(id, n - 1)
  return true
}

/**
 * Every new reference on an untrusted create or update (REST, GraphQL, Admin, Local API with access control, bulk,
 * duplicate, drafts and autosave) must be an ID, a populated document or a placeholder, in each locale, and must name
 * a record the requester can read that exists. A parent or cohort already stored on this record (updates only) is
 * kept even when the requester can't read it, but only at the same field path and locale, once for each time it is
 * stored there. Parent rows count as one place, so rows may be reordered or removed; the mother and father pickers
 * are places of their own. Any other shape, or a value nested too deep to read, is refused with the same words as a
 * missing record, so a hidden ID and a made-up one get the same answer. Runs after the keep hooks.
 */
export const checkWrittenReferences =
  (opts: ResolvedOptions, trustedKey: string, skipKey: string): CollectionBeforeValidateHook =>
  async ({ data, originalDoc, req, operation, context }) => {
    if ((operation !== 'create' && operation !== 'update') || !data || context[skipKey] || context[trustedKey] === TRUSTED_ON) return data
    const codes = localeCodes(req.payload)
    const prior = operation === 'update' && originalDoc ? originalDoc : null
    const m = opts.fields.parentage
    const cPath = cohortPath(opts)
    const errors = new Map<string, string>()
    const wanted = { parent: new Map<string, string>(), cohort: new Map<string, string>() }
    const slotPaths = parentSlotPaths(opts)
    const pool = prior ? poolOf(prior, [...slotPaths.map((p) => p.path), ...(cPath ? [cPath] : [])], codes) : new Map()
    const scan = (kind: 'parent' | 'cohort', path: string, errorPath: string) => {
      for (const s of slotsAt(data, path, codes).slots) {
        const { ids, undecided } = idsIn(s.value)
        if (s.undecided || undecided || !isPlainReference(s.value)) {
          errors.set(errorPath, kind === 'parent' ? PARENT_UNRESOLVED : COHORT_UNRESOLVED)
          continue
        }
        for (const id of ids) if (!takeStored(pool, placeOf(path, s), id) && !wanted[kind].has(id)) wanted[kind].set(id, errorPath)
      }
    }
    for (const { path, row } of slotPaths) scan('parent', path, row && m.kind === 'parent-array' ? `${m.path}.parents` : path)
    if (cPath) scan('cohort', cPath, cPath)
    if (wanted.parent.size) {
      // An ID the database can't parse is as unreadable as a made-up one.
      const ok = await readableIds(req, opts, [...wanted.parent.keys()], { exists: true }).catch(() => new Set<string>())
      for (const [id, path] of wanted.parent) if (!ok.has(id)) errors.set(path, PARENT_UNRESOLVED)
    }
    if (wanted.cohort.size) {
      const ok = await readableCohortIds(req, opts, [...wanted.cohort.keys()], { exists: true })
      for (const [id, path] of wanted.cohort) if (!ok.has(id)) errors.set(path, COHORT_UNRESOLVED)
    }
    if (errors.size) throw new ValidationError({ collection: opts.collection, errors: [...errors].map(([path, message]) => ({ path, message })) })
    return data
  }

/**
 * Duplicating a record with access control copies only references the requester can read: a parent, parent row,
 * cohort or birthing parent they can't read is left out of the copy, in every locale. The copy is a new record, so
 * nothing on the original counts as already stored on it. Trusted duplicates (access control overridden) copy all.
 */
export const dropUnreadableOnDuplicate =
  (opts: ResolvedOptions, kind: 'parent' | 'cohort', trustedKey: string, row?: string): FieldHook =>
  async ({ value, req }) => {
    if (!req || (req.context as Record<string, unknown>)[trustedKey] === TRUSTED_ON || value === undefined || value === null) return value
    const readable = async (ids: string[]) => (kind === 'parent' ? readableIds(req, opts, ids) : readableCohortIds(req, opts, ids))
    if (row) {
      if (!Array.isArray(value)) return idsIn(value).ids.length || idsIn(value).undecided ? null : value
      const ids = value.flatMap((r) => idsIn((r as Record<string, unknown>)?.[row]).ids)
      const ok = ids.length ? await readable(ids) : new Set<string>()
      return value.filter((r) => !namesHidden({ value: (r as Record<string, unknown>)?.[row], set: () => {} }, ok))
    }
    const { ids, undecided } = idsIn(value)
    if (undecided) return null
    if (!ids.length) return value
    const ok = await readable(ids)
    return ids.every((id) => ok.has(id)) ? value : null
  }

/**
 * A cohort's birthing parent the reader may not read comes back as `{ private: true }` (or null with
 * `hiddenRecords: 'omit'` and in GraphQL), like a hidden parent on an individual, in every shape and locale. Trusted
 * reads are unchanged.
 */
export const birthParentAfterRead =
  (opts: ResolvedOptions): CollectionAfterReadHook =>
  async ({ doc, req, overrideAccess }) => {
    const field = opts.cohorts?.birthParentField
    if (!field || overrideAccess === true || rawDepth(req) > 0 || !doc || typeof doc !== 'object') return doc
    const { slots } = slotsAt(doc, field, localeCodes(req.payload))
    const ids = slots.flatMap((s) => idsIn(s.value).ids)
    if (!ids.length && !slots.some((s) => s.undecided || idsIn(s.value).undecided)) return doc
    const ok = ids.length ? await readableIds(req, opts, ids) : new Set<string>()
    for (const s of slots) if (namesHidden(s, ok)) s.set(opts.hiddenRecords === 'placeholder' && req.payloadAPI !== 'GraphQL' ? { private: true } : null)
    return doc
  }

/**
 * The write side for a cohort: a new or changed birthing parent must be an ID, a populated document or a placeholder,
 * in each locale, naming an individual the editor can read; a hidden stored one stays as stored, and a placeholder or
 * empty value means unchanged. Only an update has a stored birthing parent.
 */
export const keepHiddenBirthParent =
  (opts: ResolvedOptions, trustedKey: string, skipKey: string): CollectionBeforeValidateHook =>
  async ({ data, originalDoc, req, operation, context }) => {
    const field = opts.cohorts?.birthParentField
    if (!field || (operation !== 'update' && operation !== 'create') || !data || context[skipKey] || context[trustedKey] === TRUSTED_ON) return data
    const codes = localeCodes(req.payload)
    const prior = operation === 'update' && originalDoc ? originalDoc : null
    const stored = prior ? slotsAt(prior, field, codes).slots.flatMap((s) => idsIn(s.value).ids) : []
    const fail = (message: string): never => {
      throw new ValidationError({ collection: opts.cohorts!.collection, errors: [{ path: field, message }] })
    }
    if (prior && stored.length) {
      const ok = await readableIds(req, opts, stored)
      const hidden = new Set(stored.filter((id) => !ok.has(id)))
      if (hidden.size) keepAt(data as Record<string, unknown>, prior, field, codes, (id) => hidden.has(id), () => fail('This parent is private to you, so you can’t change or remove it. Ask someone who can see it.'))
    }
    // A new or changed birthing parent must be one the editor can read; a hidden ID and a made-up one get the same
    // refusal. Only the same locale's stored value counts as stored.
    const pool = prior ? poolOf(prior, [field], codes) : new Map()
    const fresh: string[] = []
    for (const s of slotsAt(data, field, codes).slots) {
      const { ids, undecided } = idsIn(s.value)
      if (s.undecided || undecided || !isPlainReference(s.value)) fail(PARENT_UNRESOLVED)
      for (const id of ids) if (!takeStored(pool, placeOf(field, s), id)) fresh.push(id)
    }
    if (fresh.length) {
      const ok = await readableIds(req, opts, fresh, { exists: true }).catch(() => new Set<string>())
      if (fresh.some((id) => !ok.has(id))) fail(PARENT_UNRESOLVED)
    }
    return data
  }

const REFUSED = 'Parent and cohort fields can’t be filtered or sorted this way.'
export const refused = () => new APIError(REFUSED, 400)

const COMPARE = new Set(['equals', 'in', 'not_equals', 'not_in'])
/** Nesting of and, or and contains beyond this is refused, so a deep or cyclic where fails closed instead of overflowing the stack. */
const MAX_DEPTH = 32
const RELATIONAL = new Set(['relationship', 'upload', 'join'])
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
/** A reference as Payload writes it, `{ relationTo, value }` or `{ id }`, with plain values. */
const simpleRef = (o: unknown): boolean =>
  isObj(o) && Object.entries(o).every(([k, v]) => (k === 'relationTo' || k === 'value' || k === 'id') && (v === null || typeof v === 'string' || typeof v === 'number'))

/** True when the requester's access to the individuals returns exactly `true`: nothing is hidden from them. */
export async function readsEveryIndividual(req: PayloadRequest, opts: ResolvedOptions): Promise<boolean> {
  const read = req.payload.collections[opts.collection as CollectionSlug]?.config.access.read
  return read ? (await read({ req } as never)) === true : Boolean(req.user)
}

/**
 * Filtering or sorting by a parent field answers "is this hidden record the parent?" for any ID, or orders a hidden
 * parent among known ones. This runs on every collection, because a path can reach a parent field through any
 * relationship (`animal.dam`, `mate.dam`, `animal.clutch.mother`), and on joins, which skip the target's own hooks.
 * An individual's cohort reference is guarded the same way, with cohort IDs checked against the cohorts the requester
 * can read.
 * Each key is resolved by Payload's own path resolver, so locale codes, `__`, groups, arrays and blocks mean to the
 * guard what they mean to the database. With access control on, on every read path (find, count, distinct, versions,
 * joins, GraphQL): sorting and paths below a parent field are refused; `equals`, `in`, `not_equals` and `not_in` are
 * allowed only when every ID is one the requester can read, so a hidden ID and a made-up one get the same answer;
 * `exists` and an empty value only with `hiddenRecords: 'placeholder'`, where a hidden parent shows as a placeholder
 * and counts as set. A key that doesn't resolve, or a where that is too deep, is refused. A where object under a
 * relationship is accepted only as Payload's nested `contains` (checked against the related collection) or as a plain
 * reference.
 */
export const guardParentQueries =
  (opts: ResolvedOptions): CollectionBeforeOperationHook =>
  async ({ args, operation, collection, req }) => {
    const a = args as { overrideAccess?: boolean; where?: unknown; sort?: unknown; field?: unknown; joins?: unknown; req?: PayloadRequest }
    const ops = ['read', 'count', 'readDistinct', 'update', 'delete', 'countVersions']
    if (a.overrideAccess === true || !ops.includes(operation)) return args
    const request = a.req ?? req
    const payload = request?.payload
    if (!payload) throw refused()
    const locale = request.locale as string | undefined
    const ids: string[] = []
    const cohortIds: string[] = []

    const resolve = (slug: string, op: string, raw: string) => resolveKey(payload, opts, slug, fieldSetsFor(payload, slug, op), raw, locale)

    const sortKeys = (sort: unknown): string[] =>
      (Array.isArray(sort) ? sort : typeof sort === 'string' ? sort.split(',') : sort === undefined || sort === null ? [] : [sort])
        .map((x) => String(x).trim().replace(/^[-+\s]+/, '').trim())
        .filter(Boolean)

    const check = (slug: string, op: string, where: unknown, sort: unknown): void => {
      for (const k of sortKeys(sort)) if (strongestHit(resolve(slug, op, k))) throw refused()
      const walk = (w: unknown, slug: string, op: string, depth: number): void => {
        if (depth > MAX_DEPTH) throw refused()
        if (Array.isArray(w)) return w.forEach((x) => walk(x, slug, op, depth + 1))
        if (!isObj(w)) return
        for (const [k, v] of Object.entries(w)) {
          if ((k.toLowerCase() === 'and' || k.toLowerCase() === 'or') && Array.isArray(v)) {
            for (const x of v) walk(x, slug, op, depth + 1)
            continue
          }
          const rs = resolve(slug, op, k)
          const hit = strongestHit(rs)
          if (!hit) {
            if (!isObj(v)) continue
            const last = rs.map((r) => r.entries[r.entries.length - 1]!.field as { type?: string; hasMany?: boolean; relationTo?: unknown; collection?: unknown })
            const relational = last.some((f) => RELATIONAL.has(f.type ?? ''))
            // Payload's nested `contains`: one hop, a hasMany relationship or upload with one target, or a join with one target.
            const nested = rs.flatMap((r, i) => {
              const f = last[i]!
              if (r.entries.length !== 1) return []
              if ((f.type === 'relationship' || f.type === 'upload') && f.hasMany && typeof f.relationTo === 'string') return [f.relationTo]
              if (f.type === 'join' && typeof f.collection === 'string') return [f.collection]
              return []
            })
            for (const [o, operand] of Object.entries(v)) {
              if (o === 'contains' && isObj(operand) && nested.length) {
                for (const t of new Set(nested)) walk(operand, t, 'update', depth + 1)
                continue
              }
              if (!relational) continue
              for (const x of Array.isArray(operand) ? operand : [operand]) if (x && typeof x === 'object' && !simpleRef(x)) throw refused()
            }
            continue
          }
          if (hit === 'below' || !isObj(v)) throw refused()
          // An ID is checked as a parent, as a cohort, or as both when the key lands on each in different field sets.
          const lists = [...new Set(rs.filter((r) => r.hit === 'exact').map((r) => r.kind ?? 'parent'))].map((k) => (k === 'cohort' ? cohortIds : ids))
          for (const [op2, operand] of Object.entries(v)) {
            if (op2 === 'exists') {
              if (opts.hiddenRecords !== 'placeholder') throw refused()
              continue
            }
            if (!COMPARE.has(op2)) throw refused()
            for (const o of Array.isArray(operand) ? operand : typeof operand === 'string' && (op2 === 'in' || op2 === 'not_in') ? operand.split(',') : [operand]) {
              const id = idOf(o)
              if (id === null) {
                // Only an empty value or a placeholder is an empty operand; any other object (or a list of them) is refused.
                const empty = o === null || o === undefined || o === '' || (isPrivateParent(o) && Object.keys(o).length === 1)
                if (!empty || opts.hiddenRecords !== 'placeholder') throw refused()
                continue
              }
              for (const list of lists) list.push(id)
            }
          }
        }
      }
      walk(where, slug, op, 0)
    }

    try {
      const slug = collection.slug
      if (typeof a.field === 'string' && strongestHit(resolve(slug, operation, a.field))) throw refused()
      check(slug, operation, a.where, a.sort)
      // Joins: the REST and Local API run them without the target collection's own hooks, so their filter and sort are
      // checked here. Payload keys a join by its path as the caller wrote it, so the name is looked up as given.
      if (a.joins && typeof a.joins === 'object') {
        const config = collection as unknown as { joins?: Record<string, { joinPath: string }[]>; polymorphicJoins?: { joinPath: string; field: { collection: string[] } }[] }
        for (const [name, j] of Object.entries(a.joins as Record<string, unknown>)) {
          if (j === false || j === undefined || j === null) continue
          const targets = [
            ...Object.entries(config.joins ?? {}).filter(([, list]) => list.some((x) => x.joinPath === name)).map(([t]) => t),
            ...(config.polymorphicJoins ?? []).filter((p) => p.joinPath === name).flatMap((p) => p.field.collection),
          ]
          if (!targets.length) throw refused()
          const jq = (isObj(j) ? j : {}) as { where?: unknown; sort?: unknown }
          let checked = 0
          for (const t of new Set(targets))
            try {
              check(t, 'update', jq.where, jq.sort)
              checked++
            } catch (e) {
              // A polymorphic join's key may exist on one target only, as in Payload.
              if (!(e instanceof Unresolved) || new Set(targets).size === 1) throw e
            }
          if (!checked) throw refused()
        }
      }
    } catch (e) {
      if (e instanceof Unresolved) throw refused()
      throw e
    }
    if (ids.length) {
      // An ID the database can't parse is as unreadable as a made-up one.
      const ok = await readableIds(request, opts, ids).catch(() => new Set<string>())
      if (ids.some((id) => !ok.has(id))) throw refused()
    }
    if (cohortIds.length) {
      const ok = await readableCohortIds(request, opts, cohortIds)
      if (cohortIds.some((id) => !ok.has(id))) throw refused()
    }
    return args
  }
