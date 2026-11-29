import {
  biologicalParents,
  reproductiveStructure,
  validatePedigree,
  type Individual,
  type ParentReference,
  type PedigreeIssue,
  type ReproductiveModeId,
} from '@extantape/onepedigree-core'
import {
  APIError,
  ValidationError,
  type CollectionBeforeChangeHook,
  type CollectionBeforeDeleteHook,
  type CollectionBeforeOperationHook,
  type CollectionSlug,
  type GlobalSlug,
  isolateObjectProperty,
  type PayloadRequest,
} from 'payload'

import { childrenWhere, getAt, graphSelect, idOf, maternalRoles, readCohort, readMode, readParents, toIndividual } from './mapping.js'
import { readableCohortIds, readableIds, withStoredParents } from './privacy.js'
import { childReq, isTrusted, TRUSTED, TRUSTED_ON } from './request.js'
import type { ResolvedOptions } from './types.js'

/** Context flag for the plugin's own writes (detaching references, internal updates). */
export const SKIP = 'onepedigreeInternal'
export { TRUSTED } from './request.js'
const MAX_DESCENDANTS = 100_000

/** The same words whether or not the line runs through records the editor can't read. */
export const LOOP_MESSAGE = 'This animal can’t be a parent here, because it already descends from this animal in the family line. Some of that line may belong to records you can’t see.'

const err = (code: string, message: string, path?: string, relatedIds?: string[]): PedigreeIssue => ({
  severity: 'error',
  code,
  message,
  ...(path ? { path } : {}),
  ...(relatedIds ? { relatedIds } : {}),
})

const parentsPath = (opts: ResolvedOptions) => (opts.fields.parentage.kind === 'parent-array' ? `${opts.fields.parentage.path}.parents` : Object.values(opts.fields.parentage.roles)[0]!)

/**
 * Checks a proposed parentage for one individual against the stored graph:
 * self-reference, duplicates, parents the requester cannot read (or that do
 * not exist), cycles through the full descendant line (read with full access:
 * integrity must not depend on what the editor can see), host rules, and
 * structural notices.
 */
export async function checkParentage(
  req: PayloadRequest,
  opts: ResolvedOptions,
  proposal: { id?: string | null; parents: readonly ParentReference[]; reproductiveMode?: ReproductiveModeId | null; cohort?: string | null; doc?: Record<string, unknown> },
  { trusted = false, stored = [], storedCohort = null }: { trusted?: boolean; stored?: readonly string[]; storedCohort?: string | null } = {},
): Promise<PedigreeIssue[]> {
  const issues: PedigreeIssue[] = []
  const path = parentsPath(opts)
  const ids = proposal.parents.map((p) => p.individual)
  if (proposal.id && ids.includes(proposal.id)) issues.push(err('SELF_PARENT', 'An individual cannot be its own parent.', path))
  if (new Set(ids).size !== ids.length) issues.push(err('DUPLICATE_PARENT', 'The same parent is listed more than once.', path))

  const unique = [...new Set(ids)]
  const visible = unique.length
    ? ((
        await withStoredParents(req, (rawReq) =>
          req.payload.find({
            collection: opts.collection as CollectionSlug,
            where: { id: { in: unique } },
            depth: 0,
            pagination: false,
            select: graphSelect(opts) as never,
            overrideAccess: trusted,
            req: rawReq,
          }),
        )
      ).docs as unknown as Record<string, unknown>[])
    : []
  const seen = new Set(visible.map((d) => String(d.id)))
  // Same message whether missing or private: nothing is revealed about records the editor cannot read. A parent
  // already stored on this record is kept even when the editor can't read it (see privacy.ts): they saw a placeholder.
  for (const p of unique) if (!seen.has(p) && !stored.includes(p)) issues.push(err('UNRESOLVED_PARENT', 'A parent does not exist or you cannot access it.', path, [p]))

  // Loops are checked only among parents the editor can read. Others are already refused as unresolved, and saying
  // one would loop would reveal that a private record exists and descends from this one.
  const proposed = new Set(unique.filter((p) => seen.has(p)))
  if (proposal.id && proposed.size) {
    const reached = new Set([proposal.id])
    let frontier = [proposal.id]
    while (frontier.length && !issues.some((i) => i.code === 'PARENT_IS_DESCENDANT')) {
      const { docs } = await req.payload.find({
        collection: opts.collection as CollectionSlug,
        where: childrenWhere(opts, frontier),
        depth: 0,
        pagination: false,
        select: {} as never,
        overrideAccess: true,
        req,
      })
      frontier = []
      for (const d of docs as unknown as { id: string }[]) {
        const c = String(d.id)
        if (reached.has(c)) continue
        reached.add(c)
        if (proposed.has(c)) issues.push(err('PARENT_IS_DESCENDANT', LOOP_MESSAGE, path, [c]))
        frontier.push(c)
      }
      if (reached.size > MAX_DESCENDANTS) {
        issues.push(err('TRAVERSAL_LIMIT', 'Too many descendants to verify this change safely.', path))
        break
      }
    }
  }

  // A new or changed cohort must be one the editor can read. Same message whether missing or private; a cohort already
  // stored on this record is kept even when the editor can't read it (see `keepHiddenCohort`).
  if (proposal.cohort && opts.cohorts && !trusted && proposal.cohort !== storedCohort && !(await readableCohortIds(req, opts, [proposal.cohort], { exists: true })).has(proposal.cohort))
    issues.push(err('UNRESOLVED_COHORT', 'A cohort does not exist or you cannot access it.', opts.fields.parentage.cohort ?? path, [proposal.cohort]))

  // A cohort is one birthing event: the member's recorded mother must be the cohort's birthing parent. For a requester
  // with access control on, only what they can read takes part: an unreadable cohort, birthing parent or mother is
  // skipped, so the answer is the same whether or not a hidden record exists (nothing here is an oracle for IDs).
  if (proposal.cohort && opts.cohorts?.birthParentField) {
    const cohort = await req.payload.findByID({
      collection: opts.cohorts.collection as CollectionSlug,
      id: proposal.cohort,
      depth: 0,
      overrideAccess: trusted,
      disableErrors: true,
      req: childReq(req),
    })
    let birthParent = idOf(cohort ? getAt(cohort, opts.cohorts.birthParentField) : null)
    if (birthParent && !trusted && !(await readableIds(req, opts, [birthParent])).has(birthParent)) birthParent = null
    // The birthing mother: a foster dam is a social link, not the cohort's birthing parent.
    const mothers = biologicalParents(proposal)
      .filter((p) => p.role && maternalRoles(opts).includes(p.role) && seen.has(p.individual))
      .map((p) => p.individual)
    if (birthParent && mothers.some((m) => m !== birthParent))
      issues.push(err('COHORT_BIRTH_PARENT_MISMATCH', 'This mother differs from the mother of the selected birthing event (cohort).', opts.fields.parentage.cohort ?? path))
  }

  // Host rules and structural notices on the proposed record with its visible parents.
  const self: Individual = {
    ...(proposal.doc ? toIndividual({ ...proposal.doc, id: proposal.id ?? '(new)' }, opts) : { id: proposal.id ?? '(new)' }),
    parentage: { parents: proposal.parents, reproductiveMode: proposal.reproductiveMode ?? null, cohort: proposal.cohort ?? null },
  }
  // The record itself is never one of its own parents here (reported above as SELF_PARENT).
  const others = visible.filter((d) => String(d.id) !== self.id).map((d) => toIndividual(d as Record<string, unknown>, opts))
  const document = { schemaVersion: 1 as const, individuals: [self, ...others] }
  const result = validatePedigree(document, { complete: false, rules: opts.rules, birthParentRoles: maternalRoles(opts) })
  for (const i of result.issues)
    if (i.individualId === self.id && !['SELF_PARENT', 'DUPLICATE_PARENT', 'ANCESTRY_CYCLE'].includes(i.code)) issues.push({ ...i, path: i.path ?? path })
  // Rules may report on other records too; only errors about this write block it.
  return issues
}

const same = (a: readonly ParentReference[], b: readonly ParentReference[]) =>
  a.length === b.length && a.every((p, i) => p.individual === b[i]!.individual && (p.role ?? null) === (b[i]!.role ?? null) && (p.kind ?? null) === (b[i]!.kind ?? null))

/**
 * Validates parentage on every write path (Admin, REST, GraphQL, Local API,
 * imports) and serializes parentage changes: the graph revision global is
 * updated in the same transaction, so two concurrent parentage writes cannot
 * both commit (MongoDB write conflict) and jointly create a cycle.
 */
export const parentageBeforeChange =
  (opts: ResolvedOptions): CollectionBeforeChangeHook =>
  async ({ data, originalDoc, req, context, operation }) => {
    if (context[SKIP]) return data
    const merged = { ...(originalDoc ?? {}), ...data } as Record<string, unknown>
    const id = operation === 'update' ? (idOf(originalDoc?.id) ?? null) : null
    const parents = readParents(merged, opts)
    const mode = readMode(merged, opts)
    const cohort = readCohort(merged, opts)
    // Only an update has stored parents. A duplicate's source document is not this record, so nothing on it counts as kept.
    const before = operation === 'update' && originalDoc ? readParents(originalDoc, opts) : []
    if (operation === 'update' && same(parents, before) && mode === readMode(originalDoc, opts) && cohort === readCohort(originalDoc, opts)) return data

    const issues = await checkParentage(req, opts, { id, parents, reproductiveMode: mode, cohort, doc: merged }, {
      trusted: isTrusted(context),
      stored: before.map((p) => p.individual),
      storedCohort: operation === 'update' && originalDoc ? readCohort(originalDoc, opts) : null,
    })
    const errors = issues.filter((i) => i.severity === 'error')
    if (errors.length)
      throw new ValidationError({
        collection: opts.collection,
        errors: errors.map((e) => ({ path: e.path ?? 'parentage', message: e.message })),
      })

    if (!same(parents, before)) {
      const current = (await req.payload.findGlobal({ slug: opts.graphGlobal as GlobalSlug, depth: 0, overrideAccess: true, req })) as { revision?: number }
      await req.payload.updateGlobal({
        slug: opts.graphGlobal as GlobalSlug,
        data: { revision: (current?.revision ?? 0) + 1 } as never,
        overrideAccess: true,
        context: { [SKIP]: true },
        req: childReq(req),
      })
    }
    return data
  }

/**
 * Records whether this create/update bypasses access control, for the readability check. Only an explicit `true`
 * does (the Local API's default): REST, GraphQL and the Admin leave it unset, and Payload then enforces access.
 */
export const rememberAccessMode: CollectionBeforeOperationHook = ({ args, operation }) => {
  if (operation !== 'create' && operation !== 'update' && operation !== 'updateByID') return args
  const a = args as { overrideAccess?: boolean; req?: PayloadRequest }
  // The flag belongs to this operation. Payload merges a nested call's context into the request it is handed, so a
  // host hook that writes with access overridden on this request would otherwise switch the checks off for the
  // outer write. This operation gets its own request (same user and transaction), and its hooks read the flag there.
  if (!a.req) return args
  const req = isolateObjectProperty(a.req, ['context'])
  req.context = { ...a.req.context, [TRUSTED]: a.overrideAccess === true ? TRUSTED_ON : false }
  return { ...args, req }
}

/** Deleting a recorded parent: refuse (archive instead) or remove the references, per the plugin option. */
export const parentBeforeDelete =
  (opts: ResolvedOptions): CollectionBeforeDeleteHook =>
  async ({ id, req, context }) => {
    if (context[SKIP]) return
    const { docs } = await req.payload.find({
      collection: opts.collection as CollectionSlug,
      where: childrenWhere(opts, [String(id)]),
      depth: 0,
      pagination: false,
      limit: opts.onReferencedIndividualDelete === 'restrict' ? 1 : 0,
      overrideAccess: true,
      req,
    })
    if (!docs.length) return
    if (opts.onReferencedIndividualDelete === 'restrict')
      throw new APIError('This individual is a recorded parent. Archive it instead, or remove it from its offspring first.', 409)
    const m = opts.fields.parentage
    for (const child of docs) {
      const data =
        m.kind === 'role-fields'
          ? Object.fromEntries(Object.values(m.roles).filter((p) => idOf(getAt(child, p)) === String(id)).map((p) => [p, null]))
          : {
              [m.path]: {
                ...((getAt(child, m.path) as object) ?? {}),
                parents: ((getAt(child, `${m.path}.parents`) as Record<string, unknown>[]) ?? []).filter((r) => idOf(r[m.individualField]) !== String(id)),
              },
            }
      await req.payload.update({ collection: opts.collection as CollectionSlug, id: child.id, data: data as never, overrideAccess: true, context: { [SKIP]: true }, req: childReq(req) })
    }
  }

/** Structure of a document's recorded parentage (for Admin notices). */
export const structureOf = (doc: Record<string, unknown>, opts: ResolvedOptions) => reproductiveStructure(toIndividual(doc, opts))


/**
 * Cohorts: setting or changing the birthing parent is refused while members
 * record a different mother (fix the members first, or move them to their own cohort).
 */
export const cohortBirthParentBeforeChange =
  (opts: ResolvedOptions): CollectionBeforeChangeHook =>
  async ({ data, originalDoc, req, operation, context }) => {
    const field = opts.cohorts?.birthParentField
    if (!field || operation !== 'update' || context[SKIP]) return data
    const next = idOf(getAt({ ...originalDoc, ...data }, field))
    if (!next || next === idOf(getAt(originalDoc, field))) return data
    // With access control on, only members the requester can read count, and a hidden mother is already left out of
    // what they read. A conflict among hidden members then cannot show in the answer (same reply with or without one).
    const trusted = isTrusted(context)
    const { docs } = await req.payload.find({
      collection: opts.collection as CollectionSlug,
      where: { [opts.fields.parentage.cohort!]: { equals: originalDoc!.id } },
      depth: 0,
      pagination: false,
      select: graphSelect(opts) as never,
      overrideAccess: trusted,
      req: childReq(req),
    })
    const conflicting = (docs as unknown as Record<string, unknown>[]).filter((d) =>
      biologicalParents({ parents: readParents(d, opts) }).some((p) => p.role && maternalRoles(opts).includes(p.role) && p.individual !== next),
    ).length
    if (conflicting)
      throw new ValidationError({
        collection: opts.cohorts!.collection,
        errors: [{ path: field, message: `${conflicting} member(s) of this birthing event record a different mother.` }],
      })
    return data
  }
