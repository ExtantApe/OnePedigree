import { APIError, NotFound, validations, ValidationError, type CollectionAfterOperationHook, type CollectionAfterReadHook, type CollectionBeforeOperationHook, type CollectionBeforeValidateHook, type CollectionSlug, type FieldHook, type PayloadRequest, type Where } from 'payload'

import { isBiologicalKind } from '@extantape/onepedigree-core'

import { getAt, idOf, idsIn, isLocaleMap, isPlainReference, localeCodes, slotsAt, type Slot } from './mapping.js'
import { fieldSetsFor, resolveKey, strongestHit, Unresolved } from './parentPaths.js'
import { childReq, isOwnRequest, TRUSTED_ON } from './request.js'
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
 * Thrown by `readableCohortIds` when the cohort lookup fails, for example on a value the database can't take as an ID.
 * Never an empty answer: each caller decides what a failed lookup means for it, and must fail closed.
 */
export class CohortLookupFailed extends Error {
  constructor() {
    super('OnePedigree could not look up these cohorts.')
    this.name = 'CohortLookupFailed'
  }
}

/**
 * For callers where no readable cohort is the safe answer to a failed lookup: a read hides every cohort, a kept
 * cohort stays as stored, and a new one is refused. Any other error is passed on.
 */
export const noCohortsOnFailure = (e: unknown): Set<string> => {
  if (e instanceof CohortLookupFailed) return new Set()
  throw e
}

/**
 * The IDs among `ids` that are cohorts the request's user may read. With `exists`, each must also exist, so a hidden
 * cohort and a made-up ID get the same answer (writes). Without it, a requester whose cohort access is exactly `true`
 * gets every ID back: nothing is hidden from them, so a stored ID shows as stored (reads). An access check that errors
 * counts as not `true`. When the lookup itself fails, this throws `CohortLookupFailed` and caches nothing, so a
 * failure is never read as an answer. Confirmed answers are cached on the request.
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
      // Not cached, and never answered from the cache: the whole lookup failed, so the caller refuses or hides.
      throw new CohortLookupFailed()
    }
    for (const id of unknown) cache.set(id, found.has(id))
  }
  return new Set(ids.filter((id) => cache.get(id)))
}

/** The stored cohort reference on an individual, where the mapping keeps it (null when cohorts are off). */
const cohortPath = (opts: ResolvedOptions): string | null => (opts.cohorts && opts.fields.parentage.cohort) || null

const notAnObject = (group: string) => new APIError(`This write can’t be saved: ${group} must be an object. Send it as an object, or leave it out.`, 400)

/**
 * Refuses a write in which a group on the way to one of `paths` is something other than an object (an array, a
 * string, a number), in what the caller sent or after the host's own hooks. Called before any stored value is looked
 * at, so the answer is the same whether or not the record stores something the requester can't read.
 */
const refuseNonObjectGroups = (docs: unknown[], paths: string[]): void => {
  for (const path of paths) {
    const keys = path.split('.')
    for (let i = 1; i < keys.length; i++) {
      const group = keys.slice(0, i).join('.')
      for (const doc of docs) {
        const v = getAt(doc, group)
        if (v != null && (typeof v !== 'object' || Array.isArray(v))) throw notAnObject(group)
      }
    }
  }
}

/**
 * Writes `value` at `path`. A group missing on the way (left out, or set to null by a host hook) is made, so a kept
 * value is never dropped with its group; removing a value (`undefined`) makes nothing. Anything else in the way of a
 * value to keep stops the write.
 */
const setAt = (doc: Record<string, unknown>, path: string, value: unknown) => {
  const keys = path.split('.')
  let o: Record<string, unknown> = doc
  for (const k of keys.slice(0, -1)) {
    if (o[k] == null) {
      if (value === undefined) return
      o[k] = {}
    } else if (typeof o[k] !== 'object' || Array.isArray(o[k])) {
      if (value === undefined) return
      // A backstop: `refuseNonObjectGroups` answers this before any stored value is looked at.
      throw notAnObject(keys.slice(0, keys.indexOf(k) + 1).join('.'))
    }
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
      const ok = ids.length ? await readableCohortIds(req, opts, ids).catch(noCohortsOnFailure) : new Set<string>()
      for (const s of slots) if (namesHidden(s, ok)) s.set(placeholder ? { private: true } : graphQL ? null : undefined)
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
        else s.set(graphQL ? null : undefined)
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
 * Records being restored from a version, per request: the stored version, in every locale, by collection and record.
 * Only `markRestore` adds to it, from the restore's own `beforeOperation`, so nothing a caller passes (Payload's own
 * `isRestoringVersion` flag included) can stand in for it. Held on the restore's request under a symbol only this
 * module has: Payload hands the restore's validation hooks a proxy of that request, which reads it through, and its
 * context object can be replaced by nested reads. An ordinary create, update or delete, and every nested call of the
 * plugin's, gets a request of its own (see `isOwnRequest`) and never matches, even when it wraps the restore's.
 *
 * One record restored twice at once on one request can't be told apart, so the second marks a conflict: both are
 * then refused (see `checkRestoredReferences`). A successful restore removes its mark (`releaseRestore`). A failed one
 * leaves it, so a later restore of that record on the same request is refused too; a new request restores normally.
 */
type RestoreMark = { version: unknown; live: number; conflict: boolean }
const RESTORING = Symbol('onepedigree.restoring')
/** On the restore's arguments, so its `afterOperation` knows which mark is its own. */
const RESTORE_KEY = Symbol('onepedigree.restoreKey')
const restoreKey = (slug: string, id: unknown) => `${slug}\u0000${String(id)}`
const restoreMarks = (req: unknown): Map<string, RestoreMark> | undefined =>
  req && typeof req === 'object' ? ((req as { [RESTORING]?: Map<string, RestoreMark> })[RESTORING] ?? undefined) : undefined
const restoreMark = (req: unknown, slug: string, id: unknown): RestoreMark | undefined =>
  id != null && !isOwnRequest(req) ? restoreMarks(req)?.get(restoreKey(slug, id)) : undefined
/** The version being restored, or undefined when this is no restore, or one that can't be told apart from another. */
const restoredVersion = (req: unknown, slug: string, id: unknown): unknown => {
  const mark = restoreMark(req, slug, id)
  return mark && !mark.conflict ? mark.version : undefined
}
const restoring = (req: unknown, slug: string, id: unknown): boolean => restoredVersion(req, slug, id) !== undefined

/** The refusal for a restore that overlaps another restore of the same record on the same request. */
export const RESTORE_OVERLAP = 'Another restore of this record is running on the same request, so this one can’t be saved. Try again.'
/** The refusal for a restore whose version couldn't be read before it ran. */
export const RESTORE_UNREAD = 'This version couldn’t be checked right now, so it can’t be restored. Try again.'

/**
 * Notes a version restore on the individuals or cohorts, so the keep hooks accept the stored IDs the version carries
 * and `checkRestoredReferences` can check the version in every locale. Reads the version the restore is about to read;
 * if it can't, the restore is refused.
 */
export const markRestore: CollectionBeforeOperationHook = async ({ args, operation, collection }) => {
  if (operation !== 'restoreVersion') return args
  const { id, req } = args as { id?: unknown; req?: PayloadRequest }
  if (id === undefined || id === null || id === '' || !req?.payload) return args
  let v: { parent?: unknown; version?: unknown } | undefined
  try {
    const { docs } = await req.payload.db.findVersions({ collection: collection.slug, limit: 1, locale: 'all', pagination: false, req, where: { id: { equals: id } } as Where })
    v = docs[0] as typeof v
  } catch {
    // A restore that can't be noted can't be checked in every locale, so it doesn't go ahead.
    throw new APIError(RESTORE_UNREAD, 409)
  }
  if (!v) throw new NotFound(req.t)
  if (v.parent == null || !v.version || typeof v.version !== 'object') throw new APIError(RESTORE_UNREAD, 409)
  const key = restoreKey(collection.slug, v.parent)
  let marks = restoreMarks(req)
  const prior = marks?.get(key)
  if (prior) {
    // Another restore of this record on this request is running, or failed: neither can be told apart, so both refuse.
    prior.conflict = true
    prior.live += 1
    return { ...args, [RESTORE_KEY]: key }
  }
  if (!marks) {
    marks = new Map<string, RestoreMark>()
    Object.defineProperty(req, RESTORING, { value: marks, enumerable: false, configurable: true })
  }
  marks.set(key, { version: v.version, live: 1, conflict: false })
  return { ...args, [RESTORE_KEY]: key }
}

/** Removes a finished restore's mark once no other restore of that record on the request is running. */
export const releaseRestore: CollectionAfterOperationHook = ({ args, operation, result }) => {
  if (operation !== 'restoreVersion') return result
  const a = args as { req?: unknown; [RESTORE_KEY]?: string }
  const key = a[RESTORE_KEY]
  const marks = key ? restoreMarks(a.req) : undefined
  const mark = key ? marks?.get(key) : undefined
  if (key && mark && (mark.live -= 1) <= 0) marks!.delete(key)
  return result
}

/**
 * What the caller sent to an update, per operation, before Payload fills the fields they left out with the stored
 * values. The keep hooks judge a hidden value by what was sent, so a stored ID Payload copied in means "unchanged"
 * while the same ID sent by the caller is refused like any other. Only `noteSentData` adds to it, keyed by the
 * operation's own request object (see `rememberAccessMode`), so nothing a caller passes can stand in for it.
 */
const SENT = new WeakMap<object, unknown>()

/**
 * The cohort IDs a duplicate copies from the original, in every locale, keyed like `SENT`. Payload hands the
 * collection's `beforeChange` hooks only the request locale, so `confirmWrite` learns the other locales' cohorts from
 * here. Cleared when each create starts.
 */
const COPIED = new WeakMap<object, string[]>()

/** The cohort IDs the current duplicate copies (see `COPIED`); empty for any other create. */
export const copiedCohorts = (req: unknown): string[] => (req && typeof req === 'object' ? (COPIED.get(req) ?? []) : [])

/** A copy of plain objects and arrays, so Payload's later changes to the write don't show in it. */
const copyPlain = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(copyPlain)
  if (v && typeof v === 'object') {
    const proto = Object.getPrototypeOf(v)
    if (proto !== Object.prototype && proto !== null) return v
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, copyPlain(x)]))
  }
  return v
}

/**
 * Notes what the caller sent to an update of the individuals or cohorts, for the keep hooks. Must run after
 * `rememberAccessMode`, which gives the operation its own request. Without the note (for example a host that removed
 * this hook), the keep hooks judge the filled-in write and refuse a hidden value even where it was left out.
 */
export const noteSentData: CollectionBeforeOperationHook = ({ args, operation }) => {
  const a = args as { data?: unknown; req?: PayloadRequest }
  if (operation === 'create' && a.req) COPIED.delete(a.req)
  if (operation !== 'update' && operation !== 'updateByID') return args
  if (a.req && a.data && typeof a.data === 'object') SENT.set(a.req, copyPlain(a.data))
  return args
}

/**
 * The write to judge: on a restore, the version itself (Payload fills nothing in there); on an update, what the caller
 * sent; without either, the filled-in write, which fails closed.
 */
const sentFor = (req: unknown, restore: boolean, d: Record<string, unknown>): Record<string, unknown> => {
  if (restore || !req || typeof req !== 'object') return d
  const s = SENT.get(req)
  return s && typeof s === 'object' && !Array.isArray(s) ? (s as Record<string, unknown>) : d
}

/**
 * Keeps hidden stored values at one path that isn't an array row (a role field, the cohort, a birthing parent). A
 * value left out, a placeholder, an empty value or (per locale) a missing value means "unchanged"; anything else is
 * refused, the stored ID itself included. A version restore
 * (`restore`) carries the stored IDs themselves, so there the same ID also means unchanged. `sent` is what the caller
 * sent (see `sentFor`); the kept values are written into `d`. Handles the plain value and, for a `locale: 'all'`
 * write, each locale. When the caller left the value out, the merged write `d` is judged instead, after the host's own
 * hooks: Payload filled the stored value in there, which counts as unchanged, while a host hook that cleared it is
 * undone and one that replaced it is refused.
 */
function keepAt(d: Record<string, unknown>, sent: Record<string, unknown>, original: unknown, path: string, codes: readonly string[], hidden: (id: string) => boolean, onRefuse: () => never, restore = false): void {
  const before = getAt(original, path)
  let next = getAt(sent, path)
  let filledIn = false
  if (next === undefined) {
    if (sent === d) return
    next = getAt(d, path)
    filledIn = true
    // Removed from the merged write by a host hook: written back as stored, so Payload doesn't drop it.
    if (next === undefined) next = null
  }
  const unchanged = (n: unknown, b: string) => n === null || n === '' || isPrivateParent(n) || ((restore || filledIn) && idOf(n) === b)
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
  const map = isLocaleMap(next, codes) ? next : null
  const out: Record<string, unknown> = map ? { ...map, ...(isLocaleMap(getAt(d, path), codes) ? (getAt(d, path) as Record<string, unknown>) : {}) } : {}
  for (const [loc, value] of Object.entries(stored)) {
    const b = idOf(value)
    if (!b || !hidden(b)) continue
    if (!map) {
      if (unchanged(next, b)) setAt(d, path, { ...stored })
      else onRefuse()
      return
    }
    if (map[loc] === undefined || unchanged(map[loc], b)) out[loc] = b
    else onRefuse()
  }
  if (map) setAt(d, path, out)
}

/**
 * The write side of the redaction: on an update with access control, parents the editor may not read are kept as
 * stored. A placeholder, an empty value or a missing row means "unchanged", so saving a form that showed a private
 * parent never erases it; replacing one with another parent is refused. The stored ID itself, sent by an editor who
 * can't read it, is refused. A parent row naming it is refused. A version restore
 * carries the stored IDs, so there they mean unchanged. Runs before field validation. With `locale: 'all'`, role
 * fields are kept per locale; parent rows in a localized group or array can't be matched up per locale, so such a
 * write is refused while a hidden parent is stored. Only a trusted operation (access control overridden) skips this.
 * `skipKey` is kept for callers of the old signature and no longer switches anything off.
 */
export const keepHiddenParents =
  (opts: ResolvedOptions, trustedKey: string, skipKey?: string): CollectionBeforeValidateHook =>
  async ({ data, originalDoc, req, operation, context, collection }) => {
    void skipKey
    if (operation !== 'update' || !data || !originalDoc || context[trustedKey] === TRUSTED_ON) return data
    const restore = restoring(req, collection?.slug ?? opts.collection, originalDoc.id)
    const codes = localeCodes(req.payload)
    // Before anything stored is looked at: a group that isn't an object gets one answer for every record. The paths
    // are the ones values are written at: role fields, the rows (the path without the row's own field), pickers, cohort.
    const cohort = cohortPath(opts)
    refuseNonObjectGroups([data, sentFor(req, restore, data as Record<string, unknown>)], [...parentSlotPaths(opts).map((p) => (p.row ? p.path.slice(0, p.path.lastIndexOf('.')) : p.path)), ...(cohort ? [cohort] : [])])
    const stored = storedIds(originalDoc, opts, codes)
    if (!stored.length) return data
    const ok = await readableIds(req, opts, stored)
    const hidden = new Set(stored.filter((id) => !ok.has(id)))
    if (!hidden.size) return data
    // For `keptParentValidate`: these stored parents stay on this record, so field validation lets them through.
    own(req, KEPT, () => new Map<string, Set<string>>()).set(String(originalDoc.id), hidden)
    const d = data as Record<string, unknown>
    const sent = sentFor(req, restore, d)
    const m = opts.fields.parentage

    if (m.kind === 'role-fields') {
      for (const path of Object.values(m.roles)) keepAt(d, sent, originalDoc, path, codes, (id) => hidden.has(id), () => refuse(opts, path), restore)
      return d
    }

    const rowsPath = `${m.path}.parents`
    if (localizedOnPath(sent, rowsPath, codes) || localizedOnPath(originalDoc, rowsPath, codes)) {
      if (getAt(sent, m.path) !== undefined) refuse(opts, rowsPath)
      // Left out by the caller and missing from the merged write (a host hook took the group or its rows out): put
      // back as stored, every locale, so the hidden rows aren't dropped. The count below then finds them all.
      const group = getAt(d, m.path)
      if (group == null || (!isLocaleMap(group, codes) && getAt(d, rowsPath) === undefined)) {
        const storedGroup = getAt(originalDoc, m.path)
        if (isLocaleMap(storedGroup, codes)) setAt(d, m.path, copyPlain(storedGroup))
        else setAt(d, rowsPath, copyPlain(getAt(originalDoc, rowsPath)))
      }
      // Left out by the caller: the merged write must still hold every hidden stored parent, as often as stored.
      if (sent !== d && getAt(d, m.path) !== undefined) {
        const count = (doc: unknown) => {
          const n = new Map<string, number>()
          for (const sl of slotsAt(doc, `${rowsPath}.${m.individualField}`, codes).slots) {
            const r = idsIn(sl.value)
            if (sl.undecided || r.undecided) refuse(opts, rowsPath)
            for (const id of r.ids) if (hidden.has(id)) n.set(id, (n.get(id) ?? 0) + 1)
          }
          return n
        }
        const now = count(d)
        for (const [id, n] of count(originalDoc)) if ((now.get(id) ?? 0) < n) refuse(opts, rowsPath)
      }
      return d
    }

    for (const k of Object.keys(SELECTOR_ROLES) as (keyof typeof SELECTOR_ROLES)[]) {
      const path = `${m.path}.${k}`
      const rows = (getAt(originalDoc, rowsPath) ?? []) as Record<string, unknown>[]
      // The picker shows the biological row with its role (see `createRoleSelectorField`).
      const before = idOf(rows.find((r) => r?.[m.roleField] === SELECTOR_ROLES[k] && isBiologicalKind(r?.[m.kindField] as string | null | undefined))?.[m.individualField])
      if (!before || !hidden.has(before)) continue
      const next = getAt(sent, path)
      // Leave the picker out of the write: the rows below keep the private parent.
      if (next === undefined || next === null || isPrivateParent(next) || (restore && idOf(next) === before)) {
        if (getAt(d, path) !== undefined) setAt(d, path, undefined)
      } else refuse(opts, path)
    }

    const incoming = getAt(sent, rowsPath)
    // Rows the caller didn't send as an array are judged as they stand in the merged write, after the host's own hooks:
    // the stored rows Payload filled in stay, and a hidden row a host hook removed or changed is put back.
    const fromSent = Array.isArray(incoming)
    // Left out by the caller and missing from the merged write (a host hook took the group or its rows out, or the
    // caller sent the group empty): the stored rows of this locale are put back, and judged below as filled in.
    if (!fromSent && getAt(d, rowsPath) === undefined) {
      const storedRows = getAt(originalDoc, rowsPath)
      if (Array.isArray(storedRows)) setAt(d, rowsPath, (copyPlain(storedRows) as Record<string, unknown>[]).map((r) => (r && typeof r === 'object' ? { ...r, [m.individualField]: idOf(r[m.individualField]) ?? r[m.individualField] } : r)))
    }
    const judged = fromSent ? incoming : getAt(d, rowsPath)
    // Hidden parents are stored, so rows that still can't be found here can't be kept: refused.
    if (judged === undefined) refuse(opts, rowsPath)
    // Payload drops rows that aren't objects and fills each sent row's missing fields from the stored row with its ID.
    const sentRows = (Array.isArray(judged) ? judged : []).filter((r) => r != null && typeof r === 'object' && !Array.isArray(r)) as Record<string, unknown>[]
    const filled = !fromSent || sent === d ? sentRows : getAt(d, rowsPath)
    if (!Array.isArray(filled) || filled.length !== sentRows.length) refuse(opts, rowsPath)
    const originals = ((getAt(originalDoc, rowsPath) ?? []) as Record<string, unknown>[]).filter((r) => hidden.has(idOf(r?.[m.individualField]) ?? ''))
    const used = new Set<Record<string, unknown>>()
    const keep = (row: Record<string, unknown>) => {
      const match = originals.find((o) => !used.has(o) && row?.id != null && o.id === row.id) ?? originals.find((o) => !used.has(o))
      if (!match) return null
      used.add(match)
      return { ...match, [m.individualField]: idOf(match[m.individualField]) }
    }
    const rows: Record<string, unknown>[] = []
    for (const [i, sentRow] of sentRows.entries()) {
      const row = (filled as Record<string, unknown>[])[i] ?? sentRow
      const v = sentRow[m.individualField]
      // A placeholder, or a row naming no parent on a stored private row's ID, keeps that stored row as it is.
      const leftOut = v === undefined && sentRow.id != null && originals.some((o) => !used.has(o) && o.id === sentRow.id)
      if (isPrivateParent(v) || leftOut) {
        const r = keep(sentRow)
        if (r) rows.push(r)
        continue
      }
      const id = idOf(v)
      // A stored hidden row Payload filled in, unchanged: kept as stored.
      const same = !fromSent && id && hidden.has(id) ? originals.find((o) => !used.has(o) && sentRow.id != null && o.id === sentRow.id && idOf(o[m.individualField]) === id) : undefined
      if (same) {
        used.add(same)
        rows.push({ ...same, [m.individualField]: id })
        continue
      }
      // Outside a restore, the row is left as sent and the stored row stays as well, so `checkWrittenReferences` finds
      // one more copy of the ID than is stored and refuses it, as it would any ID the editor can't read.
      if (restore && id && hidden.has(id)) {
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
 * kept, per locale with `locale: 'all'`. A placeholder or an empty value means "unchanged"; any cohort ID, the stored
 * one included, is refused (a version restore carries the stored ID, so there it means unchanged). Runs before field
 * validation. A new or changed cohort is checked in `checkWrittenReferences`. Only a trusted operation skips this;
 * `skipKey` no longer switches anything off.
 */
export const keepHiddenCohort =
  (opts: ResolvedOptions, trustedKey: string, skipKey?: string): CollectionBeforeValidateHook =>
  async ({ data, originalDoc, req, operation, context, collection }) => {
    void skipKey
    const path = cohortPath(opts)
    if (!path || operation !== 'update' || !data || !originalDoc || context[trustedKey] === TRUSTED_ON) return data
    const restore = restoring(req, collection?.slug ?? opts.collection, originalDoc.id)
    const codes = localeCodes(req.payload)
    const stored = slotsAt(originalDoc, path, codes).slots.flatMap((s) => idsIn(s.value).ids)
    if (!stored.length) return data
    // A failed lookup: every stored cohort counts as hidden, so it is kept and nothing replaces it.
    const ok = await readableCohortIds(req, opts, stored).catch(noCohortsOnFailure)
    const hidden = new Set(stored.filter((id) => !ok.has(id)))
    if (!hidden.size) return data
    // For `keptParentValidate`: this stored cohort stays on this record, so field validation lets it through.
    own(req, KEPT_COHORT, () => new Map<string, Set<string>>()).set(String(originalDoc.id), hidden)
    const d = data as Record<string, unknown>
    keepAt(d, sentFor(req, restore, d), originalDoc, path, codes, (id) => hidden.has(id), () => {
      throw new ValidationError({ collection: opts.collection, errors: [{ path, message: 'This cohort is private to you, so you can’t change or remove it. Ask someone who can see it.' }] })
    }, restore)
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
 * missing record, so a hidden ID and a made-up one get the same answer. Runs after the keep hooks. Only a trusted
 * operation skips this; `skipKey` no longer switches anything off.
 */
export const checkWrittenReferences =
  (opts: ResolvedOptions, trustedKey: string, skipKey?: string): CollectionBeforeValidateHook =>
  async ({ data, originalDoc, req, operation, context }) => {
    void skipKey
    if ((operation !== 'create' && operation !== 'update') || !data || context[trustedKey] === TRUSTED_ON) return data
    const prior = operation === 'update' && originalDoc ? originalDoc : null
    const errors = await unresolvedReferences(req, opts, data, prior, individualPlaces(opts), localeCodes(req.payload))
    if (errors.size) throw new ValidationError({ collection: opts.collection, errors: [...errors].map(([path, message]) => ({ path, message })) })
    return data
  }

/** A place a record holds references: what they name, the field path, and the path a refusal is reported at. */
type RefPlace = { kind: 'parent' | 'cohort'; path: string; errorPath: string }

/** The individuals' reference places: parent slots (parent rows report at the rows) and the cohort. */
const individualPlaces = (opts: ResolvedOptions): RefPlace[] => {
  const m = opts.fields.parentage
  const cPath = cohortPath(opts)
  return [
    ...parentSlotPaths(opts).map(({ path, row }): RefPlace => ({ kind: 'parent', path, errorPath: row && m.kind === 'parent-array' ? `${m.path}.parents` : path })),
    ...(cPath ? [{ kind: 'cohort' as const, path: cPath, errorPath: cPath }] : []),
  ]
}

/**
 * The refusals for the references in `doc`, by error path: each must be a plain reference, and each ID must be stored
 * at the same place and locale in `prior` (once per stored copy) or name a record the requester can read that exists.
 */
async function unresolvedReferences(req: PayloadRequest, opts: ResolvedOptions, doc: unknown, prior: unknown, places: readonly RefPlace[], codes: readonly string[]): Promise<Map<string, string>> {
  const errors = new Map<string, string>()
  const wanted = { parent: new Map<string, string>(), cohort: new Map<string, string>() }
  const pool: Pool = prior ? poolOf(prior, places.map((p) => p.path), codes) : new Map()
  for (const { kind, path, errorPath } of places)
    for (const s of slotsAt(doc, path, codes).slots) {
      const { ids, undecided } = idsIn(s.value)
      if (s.undecided || undecided || !isPlainReference(s.value)) {
        errors.set(errorPath, kind === 'parent' ? PARENT_UNRESOLVED : COHORT_UNRESOLVED)
        continue
      }
      for (const id of ids) if (!takeStored(pool, placeOf(path, s), id) && !wanted[kind].has(id)) wanted[kind].set(id, errorPath)
    }
  if (wanted.parent.size) {
    // An ID the database can't parse is as unreadable as a made-up one.
    const ok = await readableIds(req, opts, [...wanted.parent.keys()], { exists: true }).catch(() => new Set<string>())
    for (const [id, path] of wanted.parent) if (!ok.has(id)) errors.set(path, PARENT_UNRESOLVED)
  }
  if (wanted.cohort.size) {
    const ok = await readableCohortIds(req, opts, [...wanted.cohort.keys()], { exists: true }).catch(noCohortsOnFailure)
    for (const [id, path] of wanted.cohort) if (!ok.has(id)) errors.set(path, COHORT_UNRESOLVED)
  }
  return errors
}

/** The latest stored state of a record in every locale: its newest version when the collection keeps drafts, else the document. */
async function storedWithLocales(req: PayloadRequest, slug: string, id: unknown): Promise<unknown> {
  const config = req.payload.collections[slug as CollectionSlug]?.config
  const where = { id: { equals: id } } as Where
  if (config?.versions && typeof config.versions === 'object' && config.versions.drafts) {
    const { docs } = await req.payload.db.findVersions({
      collection: slug,
      limit: 1,
      locale: 'all',
      pagination: false,
      req,
      sort: '-updatedAt',
      where: { and: [{ parent: { equals: id } }, { latest: { equals: true } }] } as Where,
    })
    if (docs[0]) return (docs[0] as { version?: unknown }).version
  }
  return req.payload.db.findOne({ collection: slug, locale: 'all', req, where })
}

/**
 * Checks a restore in every locale. Each reference must be a plain reference, and each ID must still be stored on the
 * record at the same place and locale, or name a record the requester can read that exists; otherwise the restore is
 * refused with the same words as any write naming a missing record. Runs for every restore, with access control
 * overridden or not. A restore with no user is checked against what nobody can read, so it can bring back only
 * references still stored; a restore is never treated as trusted. A restore that overlaps another of the same record
 * on the same request is refused.
 */
export const checkRestoredReferences =
  (opts: ResolvedOptions, kind: 'individuals' | 'cohorts'): CollectionBeforeValidateHook =>
  async ({ data, originalDoc, req, operation, context, collection }) => {
    if (operation !== 'update' || !originalDoc) return data
    const slug = collection?.slug ?? (kind === 'cohorts' ? opts.cohorts?.collection : opts.collection)
    if (!slug) return data
    if (restoreMark(req, slug, originalDoc.id)?.conflict) throw new APIError(RESTORE_OVERLAP, 409)
    const version = restoredVersion(req, slug, originalDoc.id)
    if (version === undefined) return data
    const field = opts.cohorts?.birthParentField
    const places: RefPlace[] = kind === 'individuals' ? individualPlaces(opts) : field ? [{ kind: 'parent', path: field, errorPath: field }] : []
    if (!places.length) return data
    const current = await storedWithLocales(req, slug, originalDoc.id)
    const errors = await unresolvedReferences(req, opts, version, current ?? null, places, localeCodes(req.payload))
    if (errors.size) throw new ValidationError({ collection: slug, errors: [...errors].map(([path, message]) => ({ path, message })) })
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
    const readable = async (ids: string[]) => (kind === 'parent' ? readableIds(req, opts, ids) : readableCohortIds(req, opts, ids).catch(noCohortsOnFailure))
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
    if (!ids.every((id) => ok.has(id))) return null
    if (kind === 'cohort') COPIED.set(req, [...copiedCohorts(req), ...ids])
    return value
  }

/**
 * A cohort's birthing parent the reader may not read comes back as `{ private: true }`, is left out of the record with
 * `hiddenRecords: 'omit'`, and is null in GraphQL, like a hidden parent on an individual, in every shape and locale.
 * Trusted reads are unchanged.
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
    const graphQL = req.payloadAPI === 'GraphQL'
    for (const s of slots) if (namesHidden(s, ok)) s.set(opts.hiddenRecords === 'placeholder' && !graphQL ? { private: true } : graphQL ? null : undefined)
    return doc
  }

/**
 * The write side for a cohort: a new or changed birthing parent must be an ID, a populated document or a placeholder,
 * in each locale, naming an individual the editor can read; a hidden stored one stays as stored, and a placeholder or
 * empty value means unchanged. The stored ID itself, sent by an editor who can't read it, is refused (a version restore carries it, so there it means unchanged). Only an update has a stored birthing parent. Only a
 * trusted operation skips this; `skipKey` no longer switches anything off.
 */
export const keepHiddenBirthParent =
  (opts: ResolvedOptions, trustedKey: string, skipKey?: string): CollectionBeforeValidateHook =>
  async ({ data, originalDoc, req, operation, context, collection }) => {
    void skipKey
    const field = opts.cohorts?.birthParentField
    if (!field || (operation !== 'update' && operation !== 'create') || !data || context[trustedKey] === TRUSTED_ON) return data
    const codes = localeCodes(req.payload)
    const prior = operation === 'update' && originalDoc ? originalDoc : null
    // Before anything stored is looked at: a group that isn't an object gets one answer for every record.
    refuseNonObjectGroups([data, prior ? sentFor(req, restoring(req, collection?.slug ?? opts.cohorts!.collection, prior.id), data as Record<string, unknown>) : data], [field])
    const stored = prior ? slotsAt(prior, field, codes).slots.flatMap((s) => idsIn(s.value).ids) : []
    const fail = (message: string): never => {
      throw new ValidationError({ collection: opts.cohorts!.collection, errors: [{ path: field, message }] })
    }
    if (prior && stored.length) {
      const ok = await readableIds(req, opts, stored)
      const hidden = new Set(stored.filter((id) => !ok.has(id)))
      const restore = restoring(req, collection?.slug ?? opts.cohorts!.collection, prior.id)
      const d = data as Record<string, unknown>
      if (hidden.size) keepAt(d, sentFor(req, restore, d), prior, field, codes, (id) => hidden.has(id), () => fail('This parent is private to you, so you can’t change or remove it. Ask someone who can see it.'), restore)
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
      const ok = await readableCohortIds(request, opts, cohortIds).catch(noCohortsOnFailure)
      if (cohortIds.some((id) => !ok.has(id))) throw refused()
    }
    return args
  }
