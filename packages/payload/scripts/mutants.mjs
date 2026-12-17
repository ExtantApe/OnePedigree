// Mutation check for the hidden-parents guard. Not shipped. Run: node scripts/mutants.mjs [id ...]
// Each mutant changes one line of src, runs the tests that must notice, and restores the file. A mutant that
// passes every test is a gap. Every id below is killed by the named files (see the CHANGELOG for the mapping).
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const T = {
  omit: 'test/hidden-parent-differential-omit.test.ts',
  placeholder: 'test/hidden-parent-differential-placeholder.test.ts',
  installed: 'test/guard-installed.test.ts',
  limits: 'test/guard-limits.test.ts',
  noinit: 'test/guard-noinit.test.ts',
  noinitKv: 'test/guard-noinit-kv.test.ts',
  adapter: 'test/adapter-options.test.ts',
  std: 'test/differential-standard-omit.test.ts',
  cohortOmit: 'test/cohort-readability-omit.test.ts',
  cohortPlaceholder: 'test/cohort-readability-placeholder.test.ts',
  refOmit: 'test/reference-checks-omit.test.ts',
  refPlaceholder: 'test/reference-checks-placeholder.test.ts',
  refStd: 'test/reference-checks-standard.test.ts',
  oracle: 'test/hidden-parent-oracle.test.ts',
  privateParents: 'test/private-parents.test.ts',
  isolation: 'test/context-isolation.test.ts',
  confirm: 'test/cohort-confirm.test.ts',
  host: 'test/host-hooks.test.ts',
  rowsOmit: 'test/rows-left-out-omit.test.ts',
  rowsPlaceholder: 'test/rows-left-out-placeholder.test.ts',
}
const both = [T.omit, T.placeholder]
const cohort = [T.cohortOmit, T.cohortPlaceholder]
const refs = [T.refOmit, T.refStd]
const E = 'src/endpoints.ts'
const N = 'src/integrity.ts'
const P = 'src/parentPaths.ts'
const V = 'src/privacy.ts'
const G = 'src/globalGuard.ts'
const L = 'src/plugin.ts'
const I = 'src/install.ts'
const M = 'src/mapping.ts'
const R = 'src/request.ts'
// The adapter option check, whole, for the mutant that caches its verdict.
const CHECK = `export function assertAdapterOptions(adapter: unknown): void {
  if (!adapter || (typeof adapter !== 'object' && typeof adapter !== 'function')) return
  let v: unknown
  try {
    v = Reflect.get(adapter as object, 'allowAdditionalKeys')
  } catch {
    throw new Error(OPTION_ON)
  }
  if (v !== undefined && v !== false) throw new Error(OPTION_ON)
}`
const QUERY_CHECK = `          assertAdapterOptions(this)
          assertAdapterOptions(db)
          if (!isGuarded(p?.config, own)) {
            ensureGuarded(p, own, ownGuard)`
/** [id, file, find, replace, tests] */
const mutants = [
  ['M01 no _id and __ normalizing (raw key lookup)', P, "const normalize = (raw: string): string => (raw === '_id' ? 'id' : raw.replace(/__/g, '.'))", 'const normalize = (raw: string): string => raw', [...both, T.std]],
  ['M02 only _id normalized, __ left alone', P, "raw.replace(/__/g, '.'))", 'raw)', [...both, T.std]],
  ['M03 compare by key text, not field identity (no locale clean-up)', P, 'if (e.field && guarded.has(e.field)) {', 'if (guardedPaths(opts, e.collectionSlug ?? slug).includes(raw)) {', [...both, T.std]],
  ['M04 version fields left out of the field sets', P, "if (v && (operation === 'read' || operation === 'countVersions')) sets.push", 'if (false && v) sets.push', [T.omit, T.installed]],
  ['M05 version prefix not applied to the guarded fields', P, "e.fields ?? set.fields, set.version ? ['version'] : []", 'e.fields ?? set.fields, []', [T.omit, T.installed]],
  ['M06 invalid entries accepted', P, 'if (entries.some((e) => e.invalid || !e.field)) continue', 'if (entries.some((e) => !e.field)) continue', [T.limits]],
  ['M07 hop limit removed', P, 'entries.length > MAX_ENTRIES', 'false', [T.limits]],
  ['M08 below treated as exact', P, "i === entries.length - 1 ? 'exact' : 'below'", "'exact'", both],
  ['M09 exact treated as below', P, "i === entries.length - 1 ? 'exact' : 'below'", "'below'", both],
  ['M10 unresolved key not refused', V, 'if (e instanceof Unresolved) throw refused()', 'if (e instanceof Unresolved) return args', [T.limits, ...both]],
  ['M11 sort not checked', V, 'for (const k of sortKeys(sort)) if (strongestHit(resolve(slug, op, k))) throw refused()', '', both],
  ['M12 distinct field not checked', V, "if (typeof a.field === 'string' && strongestHit(resolve(slug, operation, a.field))) throw refused()", '', both],
  ['M13 sort keys keep their leading minus', V, ".replace(/^[-+\\s]+/, '')", '', both],
  ['M14 and/or matched in lower case only', V, "(k.toLowerCase() === 'and' || k.toLowerCase() === 'or')", "(k === 'and' || k === 'or')", both],
  ['M15 nesting depth not limited', V, 'if (depth > MAX_DEPTH) throw refused()', '', [T.limits]],
  ['M16 nested contains not walked', V, "if (o === 'contains' && isObj(operand) && nested.length) {", 'if (false) {', both],
  ['M17 object operands on relationships accepted', V, "!simpleRef(x)) throw refused()", 'false) throw refused()', both],
  ['M18 relationship fields not recognised as relational', V, "const relational = last.some((f) => RELATIONAL.has(f.type ?? ''))", 'const relational = false', both],
  ['M19 joins not checked', V, "if (a.joins && typeof a.joins === 'object') {", 'if (false) {', both],
  ['M20 join name rewritten like a where key (dotted join name)', V, 'list.some((x) => x.joinPath === name)', "list.some((x) => x.joinPath === name.replace(/__/g, '.'))", both],
  ['M21 unknown join name accepted', V, 'if (!targets.length) throw refused()', 'if (!targets.length) continue', both],
  ['M22 join where not checked against its target', V, "check(t, 'update', jq.where, jq.sort)", 'void t', both],
  ['M23 exists allowed in omit mode', V, "if (opts.hiddenRecords !== 'placeholder') throw refused()\n              continue", 'continue', [T.omit]],
  ['M24 hidden ids not checked', V, 'if (ids.some((id) => !ok.has(id))) throw refused()', '', both],
  ['M25 countVersions not guarded', V, "'readDistinct', 'update', 'delete', 'countVersions'", "'readDistinct', 'update', 'delete'", [T.installed]],
  ['M26 bulk update and delete not guarded', V, "'count', 'readDistinct', 'update', 'delete'", "'count', 'readDistinct'", both],
  ['M27 trusted callers checked too', V, 'a.overrideAccess === true || ', '', [T.installed]],
  // M28 (config-time global wrap removed) is retired: the start-time pass in install.ts wraps every global again, so
  // that line is a second layer by design and its removal is unobservable. M29 removes the start-time wrap instead.
  ['M29 late globals not guarded', I, 'guardGlobalVersions(g, opts, true)', 'void g', [T.installed, T.noinit]],
  ['M30 late collections not guarded at database start', L, 'ensureGuarded(args.payload, opts, guard)\n              const adapter = host.init!(args)\n              anchorAdapter(args.payload, adapter, opts, guard)', 'const adapter = host.init!(args)', [T.noinit, T.noinitKv]],
  ['M31 no global is exposed', G, 'if (exposed(req.payload, opts, config as never) && ', 'if (false && ', [T.installed, ...both]],
  ['M32 every global is exposed', G, 'if (exposed(req.payload, opts, config as never) && ', 'if (true && ', [T.installed]],
  ['M33 callers who read everything are refused too', G, '&& !(await readsEveryIndividual(req, opts))', '', [T.installed]],
  ['M34 callers who read part are let through', G, '&& !(await readsEveryIndividual(req, opts))', '&& false', [T.installed, ...both]],
  ['M35 exposure only direct, never through other collections', G, 'const r = [...targetsOf(config.flattenedFields, payload)].some((t) => collectionReaches(t, next))', 'const r = false', [T.installed]],
  ['M36 adapter options not checked on queries', I, QUERY_CHECK, '          if (!isGuarded(p?.config, own)) {\n            ensureGuarded(p, own, ownGuard)', [T.adapter]],
  ['M37 adapter options not checked on init', I, '      assertAdapterOptions(this)\n      assertAdapterOptions(db)\n      ensureGuarded(running(), own, ownGuard)', '      ensureGuarded(running(), own, ownGuard)', [T.adapter]],
  ['M38 adapter options not checked at checkpoints', I, '  assertAdapterOptions(payload?.db)\n', '', [T.adapter]],
  ['M39 only truthy values count as on', I, 'if (v !== undefined && v !== false) throw', 'if (v) throw', [T.adapter]],
  ['M40 only true counts as on', I, 'if (v !== undefined && v !== false) throw', 'if (v === true) throw', [T.adapter]],
  ['M41 false counts as on too', I, 'if (v !== undefined && v !== false) throw', 'if (v !== undefined) throw', [T.adapter]],
  ['M42 only an own property of the adapter is read', I, "v = Reflect.get(adapter as object, 'allowAdditionalKeys')", "v = Object.getOwnPropertyDescriptor(adapter as object, 'allowAdditionalKeys')?.value", [T.adapter]],
  ['M43 a value that cannot be read counts as off', I, '  } catch {\n    throw new Error(OPTION_ON)\n  }', '  } catch {\n    return\n  }', [T.adapter]],
  ['M44 the first passing verdict is kept', I, CHECK, 'let passed = false\n' + CHECK.replace('{\n', '{\n  if (passed) return\n').replace(/\n}$/, '\n  passed = true\n}'), [T.adapter]],
  ['M45 queries check only the wrapped adapter, not the object they run on', I, '          assertAdapterOptions(this)\n          assertAdapterOptions(db)\n', '          assertAdapterOptions(db)\n', [T.adapter]],
  ['M46 adapter options checked only until the config is guarded', I, QUERY_CHECK, '          if (!isGuarded(p?.config, own)) {\n            assertAdapterOptions(this)\n            assertAdapterOptions(db)\n            ensureGuarded(p, own, ownGuard)', [T.adapter]],
  // Cohort readability.
  ['M47 a write may set a cohort that does not exist when the editor reads every cohort', N, '[proposal.cohort], { exists: true })', '[proposal.cohort])', cohort],
  ['M48 a stored cohort is checked again on every write', N, ' && proposal.cohort !== storedCohort', '', cohort],
  ['M49 reads show an unreadable cohort', V, 'for (const s of slots) if (namesHidden(s, ok)) s.set(placeholder ? { private: true } : graphQL ? null : undefined)', 'for (const s of slots) if (false && namesHidden(s, ok)) s.set(placeholder ? { private: true } : graphQL ? null : undefined)', cohort],
  ['M50 a cohort access check that errors counts as readable', V, '.catch(() => false)\n    if (all)', '.catch(() => true)\n    if (all)', cohort],
  ['M51 a stored unreadable cohort may be replaced', V, 'keepAt(d, sentFor(req, restore, d), originalDoc, path, codes, (id) => hidden.has(id), () => {', 'keepAt(d, sentFor(req, restore, d), originalDoc, path, codes, () => false, () => {', cohort],
  ['M52 relatives and pedigree keep an unreadable cohort', E, '(ind.parentage?.cohort && !ok.has(ind.parentage.cohort) ?', '(false ?', cohort],
  ['M53 the cohort view loads an unreadable cohort', E, "    if (cohortId && !(await readableCohortIds(req, opts, [cohortId]).catch(noCohortsOnFailure)).has(cohortId)) cohortId = undefined\n", '', cohort],
  ['M54 field validation forgets the kept cohort', L, 'cohortField.split(\'.\'), KEPT_COHORT)', "cohortField.split('.'))", [T.cohortPlaceholder]],
  ['M55 the pedigree revision is the shared counter', E, "const revision = createHash('sha256').update(JSON.stringify(result)).digest('hex').slice(0, 32)", 'const revision = ((await req.payload.findGlobal({ slug: opts.graphGlobal as never, depth: 0, overrideAccess: true, req })) as { revision?: number })?.revision ?? 0', cohort],
  ['M56 a written reference may take any shape', V, 'if (s.undecided || undecided || !isPlainReference(s.value)) {', 'if (s.undecided || undecided) {', refs],
  ['M57 a written cohort need not exist or be readable', V, 'for (const [id, path] of wanted.cohort) if (!ok.has(id)) errors.set(path, COHORT_UNRESOLVED)', 'void ok', refs],
  ['M58 a duplicate keeps every reference', V, "if (!req || (req.context as Record<string, unknown>)[trustedKey] === TRUSTED_ON ||", 'if (true ||', refs],
  ['M59 the duplicate hooks are left out', L, 'const fields = duplicateHooks(opts, ', 'const fields = ((_o: unknown, f: Field[]) => f)(opts, ', refs],
  ['M60 a duplicate keeps every parent row', V, 'return value.filter((r) => !namesHidden(', 'return value.filter((r) => true || !namesHidden(', [T.refStd]],
  ['M61 cohort filters skip the readability check', V, 'if (cohortIds.some((id) => !ok.has(id))) throw refused()', 'void ok', [T.refOmit]],
  ['M62 the cohort path is not guarded', P, 'slug === opts.collection && opts.cohorts && opts.fields.parentage.cohort ? [opts.fields.parentage.cohort] : []', '[]', [T.refOmit]],
  ['M63 the distinct field is not checked', V, "if (typeof a.field === 'string' && strongestHit(resolve(slug, operation, a.field))) throw refused()", '', [T.refOmit]],
  ['M64 the trusted marker is a plain true', R, "export const TRUSTED_ON = Symbol('onepedigree.trusted')", 'export const TRUSTED_ON = true as unknown as symbol', [T.refOmit]],
  ['M65 a plain number counts as a raw read', V, 'return v instanceof RawDepth ? v.n : 0', "return v instanceof RawDepth ? v.n : typeof v === 'number' ? v : 0", [T.refOmit]],
  ['M66 the readable cohort cache sits under a string key', V, "const READABLE_COHORTS = Symbol('onepedigree.readableCohorts')", "const READABLE_COHORTS = 'onepedigreeReadableCohorts' as unknown as symbol", [T.refOmit]],
  ['M67 locale maps are not opened', M, 'codes.length > 0 && isPlain(v)', 'false && isPlain(v)', refs],
  ['M68 a create counts the source cohort as stored', N, "storedCohort: operation === 'update' && originalDoc ? readCohort(originalDoc, opts) : null,", 'storedCohort: originalDoc ? readCohort(originalDoc, opts) : null,', refs],
  ['M69 a stored reference counts in any field', V, "const placeOf = (path: string, s: Slot) => `${path}\\u0000${s.locale ?? ''}`", "const placeOf = (path: string, s: Slot) => `${s.locale ?? ''}`", refs],
  ['M70 a stored reference counts in any locale', V, "const placeOf = (path: string, s: Slot) => `${path}\\u0000${s.locale ?? ''}`", 'const placeOf = (path: string, s: Slot) => `${path}`', refs],
  ['M71 a stored reference counts any number of times', V, 'pool.get(place)!.set(id, n - 1)', 'pool.get(place)!.set(id, n)', [T.refStd]],
  ['M72 slots record no locale', M, 'locale ? `${locale}/${k}` : k)', 'locale)', refs],
  ['M73 a stored birthing parent counts in any locale', V, 'if (!takeStored(pool, placeOf(field, s), id)) fresh.push(id)', 'if (!(prior && slotsAt(prior, field, codes).slots.some((p) => idsIn(p.value).ids.includes(id)))) fresh.push(id)', [T.refOmit]],
  ['M74 a hidden ID sent to a role field or cohort is refused', V, '((restore || filledIn) && idOf(n) === b)', '(idOf(n) === b)', [T.oracle, ...cohort]],
  ['M75 a hidden ID sent to the parent picker is refused', V, '(restore && idOf(next) === before)', '(idOf(next) === before)', [T.privateParents]],
  ['M76 a parent row naming a hidden ID is refused', V, 'if (restore && id && hidden.has(id)) {', 'if (id && hidden.has(id)) {', [T.privateParents]],
  ['M77 the keep hooks judge what the caller sent', V, 'const s = SENT.get(req)', 'const s: unknown = undefined', [T.privateParents, T.oracle]],
  ['M78 the validate endpoint treats the sent cohort as stored', E, "}, { operation: 'validate', involvedCohorts: idsIn(body.cohort) })", "}, { operation: 'validate', involvedCohorts: idsIn(body.cohort), storedCohort: typeof body.cohort === 'string' ? body.cohort : null })", cohort],
  ['M79 a restore is checked in every locale', V, 'if (version === undefined) return data', 'if (true) return data', [T.refOmit]],
  ['M80 the restore mark is never found', V, 'id != null && !isOwnRequest(req) ? restoreMarks(req)', 'false ? restoreMarks(req)', [T.refOmit, T.confirm]],
  ['M81 a write on the restore request counts as part of the restore', V, 'id != null && !isOwnRequest(req) ? restoreMarks(req)', 'id != null ? restoreMarks(req)', [T.refOmit, T.confirm]],
  ['M82 a write does not get a request of its own for the restore mark', N, 'markOwnRequest(req)\n  return { ...args, req }', 'return { ...args, req }', [T.refOmit, T.confirm]],
  ['M83 the internal flag works only on trusted operations', N, 'Boolean(context[SKIP]) && isTrusted(context)', 'Boolean(context[SKIP])', [T.isolation]],
  ['M84 confirmWrite is not asked for a member', N, 'const allowed = await confirmMember(', 'const allowed = true || await confirmMember(', [T.confirm]],
  ['M85 confirmWrite allows any truthy answer', N, '.then((v) => v === true, () => false)', '.then((v) => Boolean(v), () => false)', [T.confirm]],
  ['M86 confirmWrite allows when the hook throws or rejects', N, '.then((v) => v === true, () => false)', '.then((v) => v === true, () => true)', [T.confirm]],
  ['M87 confirmWrite is not asked for a birthing parent change', N, "if (!(await confirmCohortWrite(req, opts, { kind: 'birthParent'", "if (false && !(await confirmCohortWrite(req, opts, { kind: 'birthParent'", [T.confirm]],
  ['M88 confirmWrite is asked for trusted server code', N, 'opts.cohorts.confirmWrite && !trusted && !issues.some', 'opts.cohorts.confirmWrite && !issues.some', [T.confirm]],
  ['M89 confirmWrite is told a cohort the requester cannot read', N, 'for (const cohort of readable.length ? readable : [null])', 'for (const cohort of distinct.length ? distinct : [null])', [T.confirm]],
  ['M90 confirmWrite is told an individual the requester cannot read', N, "id: await readableOrNull(req, opts, 'individual', proposal.id),", 'id: proposal.id ?? null,', [T.confirm]],
  ['M91 confirmWrite is asked only for a record in a cohort', N, 'opts.cohorts.confirmWrite && !trusted && !issues.some', 'opts.cohorts.confirmWrite && !trusted && Boolean(proposal.cohort) && !issues.some', [T.confirm]],
  ['M92 confirmWrite waits for an answer with no time limit', N, 'timer = setTimeout(() => resolve(false), limit)', 'void limit', [T.confirm]],
  ['M93 confirmWrite allows when the time limit passes', N, 'setTimeout(() => resolve(false), limit)', 'setTimeout(() => resolve(true as never), limit)', [T.confirm]],
  ['M94 confirmWrite is not asked for a new cohort with a birthing parent', N, 'if (!update || !next.length) {\n      await confirm()', 'if (!update || !next.length) {\n      if (update) await confirm()', [T.confirm]],
  ['M95 confirmWrite is not asked when a birthing parent is cleared', N, 'if (!update || !next.length) {\n      await confirm()', 'if (!update || !next.length) {\n      if (!update) await confirm()', [T.confirm]],
  ['M96 a cohort change in another locale counts as unchanged', N, 'refsAt(merged, cohortPath, codes) === refsAt(originalDoc, cohortPath, codes)', 'cohort === readCohort(originalDoc, opts)', [T.confirm]],
  ['M97 a birthing parent change in another locale counts as unchanged', N, 'if (refsAt(merged, field, codes) === refsAt(update ? originalDoc : {}, field, codes)) return data', 'if (idOf(getAt(merged, field)) === (update ? idOf(getAt(originalDoc, field)) : null)) return data', [T.confirm]],
  ['M98 an empty reference counts as a change', N, '.filter((s) => s.ids.length || s.undecided || s.deep)', '.filter(() => true)', [T.confirm]],
  ['M99 confirmWrite is asked for trusted birthing parent changes', N, 'if (trusted) return\n', 'if (false) return\n', [T.confirm]],
  ['M100 the timeout option is ignored', M, 'confirmWriteTimeout: confirmTimeout(o.cohorts.confirmWriteTimeout)', 'confirmWriteTimeout: 10_000', [T.confirm]],
  ['M101 two restores of one record on one request are not told apart', V, 'if (prior) {', 'if (false) {', [T.confirm]],
  ['M102 overlapping restores of one record go ahead', V, 'if (restoreMark(req, slug, originalDoc.id)?.conflict) throw', 'if (false) throw', [T.confirm]],
  ['M103 a finished restore keeps its mark', V, 'marks!.delete(key)', 'void marks', [T.confirm]],
  ['M104 a restore whose version cannot be read goes ahead unchecked', V, '    throw new APIError(RESTORE_UNREAD, 409)\n  }', '    return args\n  }', [T.confirm]],
  ['M105 confirmWrite is told only the request locale cohort of a write to every locale', N, "involvedCohorts: withCopied(cohortsIn(merged, cohortPath, codes), operation === 'create' ? copiedCohorts(req) : []),", '', [T.confirm]],
  ['M106 confirmWrite is not told the cohorts a duplicate copies in other locales', N, "operation === 'create' ? copiedCohorts(req) : []", '[]', [T.confirm]],
  ['M107 one allowing answer lets a write naming several cohorts through', N, "if (!(await confirmCohortWrite(req, opts, { kind: 'member', operation, id, cohort }))) return false", "return confirmCohortWrite(req, opts, { kind: 'member', operation, id, cohort })", [T.confirm]],
  ['M108 confirmWrite is told cohorts the requester cannot read', N, 'readable = distinct.filter((c) => ok.has(c))', 'readable = distinct', [T.confirm]],
  ['M109 a write naming any number of cohorts is asked about each', N, 'if (readable.length > MAX_CONFIRM_COHORTS) return false', '', [T.confirm]],
  ['M110 a cohort value nested too deep is asked about as no cohort', N, 'if (involved.undecided) return false', '', [T.confirm]],
  ['M111 the validate endpoint ignores a cohort that is not a plain ID', E, 'involvedCohorts: idsIn(body.cohort)', 'involvedCohorts: undefined', [T.confirm]],
  ['M112 a duplicate does not note the cohorts it copies', V, "if (kind === 'cohort') COPIED.set(", "if (false) COPIED.set(", [T.confirm]],
  ['M113 a hidden value a host hook changes after the caller left it out is not checked', V, '    if (sent === d) return\n    next = getAt(d, path)', '    return\n    next = getAt(d, path)', [T.host]],
  ['M114 the stored value Payload filled in counts as a change', V, '((restore || filledIn) && idOf(n) === b)', '(restore && idOf(n) === b)', [T.host]],
  ['M115 a hidden value a host hook removes is not written back', V, 'if (next === undefined) next = null', 'if (next === undefined) return', [T.host]],
  ['M116 parent rows a host hook removes are not put back', V, 'const judged = fromSent ? incoming : getAt(d, rowsPath)', 'const judged = incoming\n    if (!fromSent) return d', [T.host]],
  ['M117 a hidden row Payload filled in is kept twice', V, '      if (same) {', '      if (false) {', [T.host]],
  ['M118 a failed cohort lookup asks the host with no cohort', N, '    } catch {\n      return false\n    }\n    readable =', '    } catch {\n      ok = new Set()\n    }\n    readable =', [T.confirm]],
  ['M119 a failed cohort lookup answers from the cache', V, '      throw new CohortLookupFailed()', '      return new Set(ids.filter((id) => cache.get(id)))', [T.confirm]],
  ['M120 the host is asked about cohorts the database never looked up', N, 'ok = await readableCohortIds(req, opts, distinct, { exists: true })', 'ok = await readableCohortIds(req, opts, distinct)', [T.confirm]],
  ['M121 single-locale parent rows a host hook takes out are not put back', V, '    if (!fromSent && getAt(d, rowsPath) === undefined) {', '    if (false) {', [T.rowsOmit, T.rowsPlaceholder]],
  ['M122 a group a host hook removes is not made again for a kept value', V, '      if (value === undefined) return\n      o[k] = {}', '      return', [T.host, T.rowsOmit]],
]

const only = process.argv.slice(2)
const tmp = mkdtempSync(join(tmpdir(), 'mutants-'))
let failed = 0
try {
  for (const [id, file, find, replace, tests] of mutants) {
    if (only.length && !only.some((o) => id.startsWith(o))) continue
    const path = join(root, file)
    const original = readFileSync(path, 'utf8')
    const parts = original.split(find)
    if (parts.length !== 2) {
      console.log(`${id}: NOT APPLIED (found ${parts.length - 1} matches)`)
      failed++
      continue
    }
    const backup = join(tmp, 'backup.ts')
    copyFileSync(path, backup)
    try {
      writeFileSync(path, parts.join(replace))
      const out = join(tmp, 'result.json')
      const r = spawnSync('pnpm', ['vitest', 'run', ...tests, '--reporter=json', `--outputFile=${out}`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'ignore', 'ignore'] })
      let names = []
      try {
        const j = JSON.parse(readFileSync(out, 'utf8'))
        names = j.testResults.flatMap((f) => f.assertionResults.filter((a) => a.status === 'failed').map((a) => a.title))
      } catch {}
      const killed = r.status !== 0
      if (!killed) failed++
      console.log(`${id}: ${killed ? 'killed by ' + (names.slice(0, 2).join(' | ').slice(0, 110) || 'a failing test file') : 'SURVIVED'}`)
    } finally {
      copyFileSync(backup, path)
    }
  }
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
process.exit(failed ? 1 : 0)
