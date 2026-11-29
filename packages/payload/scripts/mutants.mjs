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
  ['M03 compare by key text, not field identity (no locale clean-up)', P, 'if (e.field && guarded.has(e.field)) hit = strongest(hit, i === entries.length - 1 ? \'exact\' : \'below\')', "if (guardedPaths(opts, e.collectionSlug ?? slug).includes(raw)) hit = strongest(hit, 'exact')", [...both, T.std]],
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
  ['M49 reads show an unreadable cohort', V, 'if (namesHidden(s, ok)) s.set(placeholder ? { private: true } : null)', 'if (false && namesHidden(s, ok)) s.set(placeholder ? { private: true } : null)', cohort],
  ['M50 a cohort access check that errors counts as readable', V, '.catch(() => false)\n    if (all)', '.catch(() => true)\n    if (all)', cohort],
  ['M51 a stored unreadable cohort may be replaced', V, 'keepAt(data as Record<string, unknown>, originalDoc, path, codes, (id) => hidden.has(id), () => {', 'keepAt(data as Record<string, unknown>, originalDoc, path, codes, () => false, () => {', cohort],
  ['M52 relatives and pedigree keep an unreadable cohort', E, '(ind.parentage?.cohort && !ok.has(ind.parentage.cohort) ?', '(false ?', cohort],
  ['M53 the cohort view loads an unreadable cohort', E, "    if (cohortId && !(await readableCohortIds(req, opts, [cohortId])).has(cohortId)) cohortId = undefined\n", '', cohort],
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
