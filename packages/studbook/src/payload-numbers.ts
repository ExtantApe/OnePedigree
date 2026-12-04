import { commitTransaction, initTransaction, killTransaction, type CollectionSlug, type CompoundIndex, type Endpoint, type Payload, type PayloadRequest, type Where } from 'payload'
import { isPermanentNumber, isTemporaryNumber, nextStudbookNumber, renumber, usedNumbers, type NumberedAnimal } from './numbers.js'
import type { Studbook } from './types.js'

/**
 * Studbook numbers kept in a Payload collection, one document per (studbook, animal) (docs/architecture/studbook.md):
 *
 * - `POST /studbook/:studbook/numbers { animal, temporary?, number? }` gives an animal its first number: the next
 *   unused permanent (or T) number, or a given unused one such as the international number.
 * - `POST /studbook/:studbook/numbers/renumber { animal, to? }` moves it to a new number (by default the next
 *   permanent one, which confirms a T number) and keeps the old one. Only offered with `oldNumbersField`, because
 *   without a record of old numbers they could be given again.
 *
 * Who may number is the platform's call twice over: the animal must be in what `source` gives this reader, and the
 * write runs with the reader's own access (`overrideAccess: false`), so the number collection's access rules decide.
 * Which numbers are taken is read with full access, so a number held by an animal this reader can't see is still
 * never given again. The response names only the animal asked about.
 *
 * What keeps one number off two animals when requests overlap (docs/architecture/decisions.md, 2026-12-02):
 *
 * - The database. The number collection must have two unique indexes, (studbook, number) and (studbook, animal),
 *   which `studbookNumberIndexes` declares. Declaring them is only a request: the database may never have built
 *   them, so every request asks the database which indexes it has, and refuses to write unless both are there. A
 *   write that meets a number someone else just took fails in the database, and the request reads again and takes
 *   the next number.
 * - One at a time in this process. Requests for one studbook wait for each other, so each reads what the one before
 *   wrote. Requests on one shared transaction wait for each other too, which is how several assigns in one
 *   transaction get different numbers.
 * - Old numbers. The index entry goes when an animal moves off a number, so the number stays reserved by its place
 *   in `oldNumbers`: every request reads the old numbers before it writes and once more after, and gives its number
 *   back if another animal held it before.
 * - A renumber reads and writes in one transaction where the database has them, so a second change to the same
 *   animal from another process fails with a write conflict and is tried again from a fresh read.
 */
export type StudbookNumbersOptions = {
  collection: string
  studbookField: string
  animalField: string
  numberField: string
  oldNumbersField?: string
  /**
   * For databases other than MongoDB, where this package can't list the indexes itself: answer `true` only when the
   * database has both unique indexes right now. Anything else, or a throw, counts as no. Without it, numbering on
   * such a database is refused. Never asked on MongoDB.
   */
  indexesInDatabase?: (args: { payload: Payload; collection: string }) => boolean | Promise<boolean>
}

type Doc = Record<string, unknown> & { id: string | number }
const idOf = (v: unknown) => String(v && typeof v === 'object' && 'id' in v ? (v as { id: unknown }).id : v)

/**
 * The two unique indexes the number collection needs. Spread them into its `indexes`:
 * `indexes: [...studbookNumberIndexes(numbers)]`. The first keeps one current number off two animals, the second
 * keeps one animal to one document per studbook.
 */
export function studbookNumberIndexes(numbers: Pick<StudbookNumbersOptions, 'studbookField' | 'animalField' | 'numberField'>): CompoundIndex[] {
  return [
    { fields: [numbers.studbookField, numbers.numberField], unique: true },
    { fields: [numbers.studbookField, numbers.animalField], unique: true },
  ]
}

type StoredIndex = { key?: Record<string, unknown>; unique?: boolean; partialFilterExpression?: unknown }
type NativeCollection = { indexes: () => Promise<StoredIndex[]>; aggregate: (pipeline: object[]) => { toArray: () => Promise<{ _id: { studbook: unknown; value: unknown }; count: number }[]> } }

const HOW_TO_BUILD = "Start the server once with the database adapter's ensureIndexes on, or build the two unique indexes by hand."

/**
 * What is wrong with the number collection's unique indexes in the database itself, as a message for the server log,
 * or `null` when both are there. The collection config is not what is read: an index can be declared and never
 * built, because index building is off, or because the stored numbers already hold a duplicate. Anything that can't
 * be checked counts as missing.
 *
 * The endpoints run this before every write. A host can also run it in `onInit` and refuse to start on a message.
 */
export async function studbookNumberIndexProblem(payload: Payload, n: StudbookNumbersOptions): Promise<string | null> {
  const start = `studbookNumberEndpoints: collection "${n.collection}"`
  const model = (payload.db as unknown as { collections?: Record<string, { collection?: NativeCollection } | undefined> }).collections?.[n.collection]
  if (payload.db.name !== 'mongoose' || !model?.collection) {
    let yes: unknown = false
    try {
      yes = await n.indexesInDatabase?.({ payload, collection: n.collection })
    } catch {
      yes = false
    }
    if (yes === true) return null
    return `${start} can't be checked for its two unique indexes on this database. Give studbookNumberEndpoints an indexesInDatabase function that answers true once the database has both.`
  }
  let stored: StoredIndex[]
  try {
    stored = await model.collection.indexes()
  } catch (e) {
    // MongoDB has no such collection until its first document or index (NamespaceNotFound), so it has no indexes.
    if ((e as { code?: unknown })?.code !== 26) return `${start} could not be asked for its indexes (${(e as Error)?.message ?? 'unknown error'}).`
    stored = []
  }
  const needed = [
    { fields: [n.studbookField, n.numberField], what: 'number' },
    { fields: [n.studbookField, n.animalField], what: 'animal' },
  ]
  const missing = needed.filter(({ fields }) => !stored.some((have) => have.unique === true && !have.partialFilterExpression && Object.keys(have.key ?? {}).length === fields.length && fields.every((f) => f in (have.key ?? {}))))
  if (!missing.length) return null
  const names = missing.map(({ fields }) => `(${fields.join(', ')})`).join(' and ')
  const problem = `${start} has no unique index on ${names} in the database, whatever its config declares.`
  // A stored duplicate is the usual reason the database refused to build an index that was asked for.
  const found: string[] = []
  try {
    for (const { fields, what } of missing) {
      const twice = await model.collection.aggregate([{ $group: { _id: { studbook: `$${fields[0]}`, value: `$${fields[1]}` }, count: { $sum: 1 } } }, { $match: { count: { $gt: 1 } } }, { $limit: 3 }]).toArray()
      for (const d of twice) found.push(`studbook "${String(d._id.studbook)}" stores ${what} "${String(d._id.value)}" ${d.count} times`)
    }
  } catch {
    return `${problem} The stored numbers could not be searched for duplicates. ${HOW_TO_BUILD}`
  }
  if (found.length) return `${problem} The database can't build ${missing.length > 1 ? 'them' : 'it'} while duplicates are stored: ${found.join('; ')}. Clear the duplicates first (the README shows how to list them all). Then: ${HOW_TO_BUILD}`
  return `${problem} ${HOW_TO_BUILD}`
}

async function allNumbers(req: PayloadRequest, n: StudbookNumbersOptions, studbook: string) {
  const { docs } = await req.payload.find({
    collection: n.collection as CollectionSlug,
    where: { [n.studbookField]: { equals: studbook } } as Where,
    pagination: false,
    depth: 0,
    overrideAccess: true,
    req,
  })
  return (docs as Doc[]).map((d) => ({
    doc: d,
    animal: { id: idOf(d[n.animalField]), studbookNumber: String(d[n.numberField] ?? ''), oldNumbers: n.oldNumbersField ? ((d[n.oldNumbersField] as unknown[]) ?? []).map(String) : [] } as NumberedAnimal,
  }))
}

/** Runs work for one key one at a time, in the order it was asked for, whether the work before it passed or failed. */
const queues = new Map<string, Promise<unknown>>()
function oneAtATime<T>(key: string, work: () => Promise<T>): Promise<T> {
  const run = (queues.get(key) ?? Promise.resolve()).then(work, work)
  const tail = run.catch(() => undefined)
  queues.set(key, tail)
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key)
  })
  return run
}

/** A write that lost to another transaction: MongoDB's write conflict, or a serialization failure or deadlock in SQL. */
function writeConflict(e: unknown) {
  type Raised = { code?: unknown; codeName?: unknown; cause?: unknown; hasErrorLabel?: (label: string) => boolean }
  for (let x = e as Raised | undefined, depth = 0; x && typeof x === 'object' && depth < 4; x = x.cause as Raised | undefined, depth++) {
    if (x.code === 112 || x.codeName === 'WriteConflict' || x.code === '40001' || x.code === '40P01') return true
    if (typeof x.hasErrorLabel === 'function' && x.hasErrorLabel('TransientTransactionError')) return true
  }
  return false
}

/**
 * What `duplicateRefusal` needs to know about this request and this database: the words Payload uses for "must be
 * unique" in the reader's language, and the collection's full name in MongoDB (`database.collection`) when known.
 */
export type RefusalContext = { uniqueMessages?: readonly string[]; namespace?: string }

/** Reads that context from a request. Anything that can't be read is left out, which makes the check refuse to count. */
export function refusalContext(req: Pick<PayloadRequest, 't' | 'payload'>, n: Pick<StudbookNumbersOptions, 'collection'>): RefusalContext {
  const uniqueMessages = ['Value must be unique']
  try {
    const said = (req.t as unknown as ((key: string) => unknown) | undefined)?.('error:valueMustBeUnique')
    if (typeof said === 'string' && said) uniqueMessages.push(said)
  } catch {
    // Without a translator only Payload's English wording is known.
  }
  // A Mongoose model has no `namespace`. Its database is `model.db.name` and its collection `collection.collectionName`.
  const model = (req.payload.db as unknown as { collections?: Record<string, { db?: { name?: unknown }; collection?: { collectionName?: unknown } } | undefined> }).collections?.[n.collection]
  const database = model?.db?.name
  const name = model?.collection?.collectionName
  const namespace = typeof database === 'string' && database && typeof name === 'string' && name ? `${database}.${name}` : undefined
  return { uniqueMessages, namespace }
}

/**
 * A write to the number collection that the database refused because one of its two unique indexes already held the
 * value. Such a write was never stored. Only two shapes count:
 *
 * - Payload's validation error for the number collection itself, with every path it names being the studbook field
 *   and every message being Payload's own "must be unique" wording in the reader's language. The MongoDB adapter
 *   names the first field of the index that refused, and both indexes start with the studbook field as
 *   `studbookNumberIndexes` declares them. A host hook on the number collection can raise a validation error for the
 *   same collection and path, but it doesn't carry that message unless the hook copies it.
 * - MongoDB's own duplicate-key error (11000), when its message names this collection and its key is exactly the
 *   studbook and number fields, or the studbook and animal fields.
 *
 * Anything else is not counted: a unique error from another collection, as a host hook's own write may raise after
 * the numbering write was stored, a validation error from a hook of the number collection, or one that names
 * another field. Exported for the tests; it is not part of the package's entry points.
 */
export function duplicateRefusal(n: Pick<StudbookNumbersOptions, 'collection' | 'studbookField' | 'animalField' | 'numberField'>, e: unknown, context: RefusalContext = {}): boolean {
  type Raised = { name?: unknown; code?: unknown; message?: unknown; cause?: unknown; keyPattern?: unknown; keyValue?: unknown; data?: { collection?: unknown; errors?: unknown } }
  const keys = (v: unknown) => (v && typeof v === 'object' ? Object.keys(v) : [])
  const same = (have: string[], want: string[]) => have.length === want.length && want.every((k) => have.includes(k))
  for (let x = e as Raised | undefined, depth = 0; x && typeof x === 'object' && depth < 4; x = x.cause as Raised | undefined, depth++) {
    if (x.name === 'ValidationError') {
      const errors = x.data?.errors
      if (
        x.data?.collection === n.collection &&
        Array.isArray(errors) &&
        errors.length > 0 &&
        errors.every((f: { path?: unknown; message?: unknown } | null) => f?.path === n.studbookField && typeof f.message === 'string' && Boolean(context.uniqueMessages?.includes(f.message)))
      )
        return true
    }
    if (x.code === 11000 && context.namespace && typeof x.message === 'string' && x.message.includes(`collection: ${context.namespace} `)) {
      const named = keys(x.keyPattern).length ? keys(x.keyPattern) : keys(x.keyValue)
      if (same(named, [n.studbookField, n.numberField]) || same(named, [n.studbookField, n.animalField])) return true
    }
  }
  return false
}

/** The 409 for a write the database refused as a duplicate while the animal already stands as this request meant to leave it. */
const NUMBERED_MEANWHILE = "The number collection refused a write as a duplicate, and this animal already holds the number this request meant to give it. Either another request stored it at the same moment, or a hook of yours refused its own write to the number collection after this request stored it. Read the animal's current number before trying again."

const sameList = (a: readonly string[] = [], b: readonly string[] = []) => a.length === b.length && a.every((x, i) => x === b[i])

type Body = { animal?: unknown; temporary?: unknown; number?: unknown; to?: unknown }
const body = async (req: PayloadRequest): Promise<Body> => {
  try {
    return ((req.data as Body | undefined) ?? (await req.json?.()) ?? {}) as Body
  } catch {
    return {}
  }
}
const problem = (status: number, error: string) => Response.json({ error }, { status })
const forbidden = (e: unknown) => (e as { status?: number })?.status === 403 || (e as Error)?.name === 'Forbidden'

export function studbookNumberEndpoints(options: {
  source: (args: { studbook: string; req: PayloadRequest }) => Promise<Studbook | null> | Studbook | null
  numbers: StudbookNumbersOptions
  path?: string
}): Endpoint[] {
  const n = options.numbers
  const base = options.path ?? '/studbook/:studbook/numbers'
  const MAX_TRIES = 5

  /** The animal, if this reader may see it in this studbook (private ones can't be numbered through the API). */
  const visibleAnimal = async (req: PayloadRequest, studbook: string, animal: string) => {
    if (!req.user) return false
    try {
      const book = await options.source({ studbook, req })
      return Boolean(book?.animals.some((a) => a.id === animal && !a.private))
    } catch {
      return false
    }
  }

  /**
   * What every request passes before it writes: the animal is one this reader may see, and the database has both
   * unique indexes. Work on one studbook then runs one at a time, among the requests on one shared transaction or among
   * those that brought none. On a shared transaction the checks wait their turn too, because they read on it.
   */
  const numbering = async (req: PayloadRequest, animal: string, work: (studbook: string, outer: boolean) => Promise<Response>) => {
    const studbook = String(req.routeParams?.studbook ?? '')
    const refusal = async () => {
      if (!(await visibleAnimal(req, studbook, animal))) return problem(404, 'Not found')
      const wrong = await studbookNumberIndexProblem(req.payload, n)
      if (!wrong) return null
      req.payload.logger.error(`${wrong} No number was written.`)
      return problem(500, 'Studbook numbering is not set up: the number collection needs its unique indexes')
    }
    const transaction = await req.transactionID
    const refused = transaction ? null : await refusal()
    if (refused) return refused
    return oneAtATime(`${n.collection}\n${studbook}\n${transaction ? String(transaction) : ''}`, async () => (transaction ? await refusal() : null) ?? work(studbook, Boolean(transaction)))
  }

  /** A write that is in the database although the call that made it threw, as happens when a host hook fails after it. */
  const storedAnyway = (req: PayloadRequest, e: unknown) => {
    req.payload.logger.error({ err: e, msg: `studbookNumberEndpoints: a write to "${n.collection}" was stored, and something that ran after it failed. The answer says the number was stored.` })
    return 'This number was stored, but a step that runs after saving failed on the server. Check the record before relying on anything that step does.'
  }

  /** Looked at after a write: true when another document holds this number, held it before, or is for this animal. */
  const taken = async (req: PayloadRequest, studbook: string, mine: string | number, animal: string, number: string) =>
    (await allNumbers(req, n, studbook)).some((x) => String(x.doc.id) !== String(mine) && (x.animal.id === animal || x.animal.studbookNumber === number || x.animal.oldNumbers?.includes(number)))

  const assign: Endpoint = {
    path: base,
    method: 'post',
    handler: async (req) => {
      const b = await body(req)
      const animal = typeof b.animal === 'string' ? b.animal : ''
      if (!animal) return problem(400, 'Give the animal to number')
      const wanted = typeof b.number === 'string' ? b.number : null
      return numbering(req, animal, async (studbook, outer) => {
        if (wanted !== null && !isPermanentNumber(wanted) && !isTemporaryNumber(wanted)) return problem(400, `"${wanted}" isn't a studbook number: use digits with no leading zero, or T and digits`)
        for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
          const all = await allNumbers(req, n, studbook)
          if (all.some((x) => x.animal.id === animal)) return problem(409, 'This animal already has a studbook number; renumber it instead')
          const animals = all.map((x) => x.animal)
          if (wanted !== null && usedNumbers(animals).has(wanted)) return problem(409, `${wanted} has already been used in this studbook, and numbers are never reused`)
          const number = wanted ?? nextStudbookNumber(animals, { temporary: b.temporary === true })
          let created: Doc
          const notices: string[] = []
          try {
            created = (await req.payload.create({
              collection: n.collection as CollectionSlug,
              data: { [n.studbookField]: studbook, [n.animalField]: animal, [n.numberField]: number, ...(n.oldNumbersField ? { [n.oldNumbersField]: [] } : {}) } as never,
              overrideAccess: false,
              user: req.user,
              req,
            })) as unknown as Doc
          } catch (e) {
            if (forbidden(e)) return problem(403, 'You may not number animals in this studbook')
            // A failed write ends the caller's transaction, so inside one there is nothing left to read or try again.
            if (outer) throw e
            // The database refuses a number or an animal that was taken while this request worked. If a fresh read
            // shows either, go round again: the animal gets its 409, or the request takes the next number.
            const now = await allNumbers(req, n, studbook)
            // Without database transactions a host hook that throws after the write leaves the number stored. Say so
            // rather than answer that the animal had a number already.
            const kept = now.find((x) => x.animal.id === animal && x.animal.studbookNumber === number && !x.animal.oldNumbers?.length)
            if (!kept) {
              if (now.some((x) => x.animal.id === animal) || usedNumbers(now.map((x) => x.animal)).has(number)) continue
              throw e
            }
            // The animal has this very number, and the database refused this write as a duplicate: another request
            // stored it, or a hook's own write was refused after this request stored it; the two can't be told apart. Only a failure after the write means this request's was kept.
            if (duplicateRefusal(n, e, refusalContext(req, n))) return problem(409, NUMBERED_MEANWHILE)
            created = kept.doc
            notices.push(storedAnyway(req, e))
          }
          if (!(await taken(req, studbook, created.id, animal, number))) return Response.json({ animal, studbookNumber: number, oldNumbers: [], ...(notices.length ? { notices } : {}) }, { status: 201 })
          // The number was another animal's before, or the animal was numbered meanwhile: give ours back and read again.
          await req.payload.delete({ collection: n.collection as CollectionSlug, id: created.id, overrideAccess: true, req })
        }
        return problem(409, 'Numbers are being given out too quickly to pick one; try again')
      })
    },
  }

  const move: Endpoint = {
    path: `${base}/renumber`,
    method: 'post',
    handler: async (req) => {
      const oldField = n.oldNumbersField!
      const b = await body(req)
      const animal = typeof b.animal === 'string' ? b.animal : ''
      if (!animal) return problem(400, 'Give the animal to renumber')
      const to = typeof b.to === 'string' ? b.to : undefined
      return numbering(req, animal, async (studbook, outer) => {
        for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
          // Read and write in one transaction, so a change to this animal from another process fails this write.
          const own = !outer && (await initTransaction(req))
          let before: NumberedAnimal | undefined
          let after: NumberedAnimal | undefined
          let id: string | number
          let notices: string[] = []
          try {
            const all = await allNumbers(req, n, studbook)
            const mine = all.find((x) => x.animal.id === animal)
            const r = mine ? renumber(all.map((x) => x.animal), animal, to) : null
            const error = r?.issues.find((i) => i.severity === 'error')
            if (!mine || !r || error) {
              if (own) await killTransaction(req)
              return error ? Response.json({ error: error.message, code: error.code }, { status: 409 }) : problem(409, 'This animal has no studbook number yet; give it one first')
            }
            before = mine.animal
            after = r.animal
            id = mine.doc.id
            notices = r.issues.map((i) => i.message)
            await req.payload.update({
              collection: n.collection as CollectionSlug,
              id,
              data: { [n.numberField]: after.studbookNumber, [oldField]: after.oldNumbers } as never,
              overrideAccess: false,
              user: req.user,
              req,
            })
            if (own) await commitTransaction(req)
          } catch (e) {
            if (own) await killTransaction(req)
            if (forbidden(e)) return problem(403, 'You may not renumber animals in this studbook')
            if (outer) throw e
            if (writeConflict(e)) continue
            // The database refuses a number another animal just took. Go round again if a fresh read shows that, or
            // shows this animal's own document changed since it was read.
            const now = await allNumbers(req, n, studbook)
            const current = now.find((x) => x.animal.id === animal)
            const mine = current?.animal
            // Without database transactions a host hook that throws after the write leaves the move stored. Going
            // round again would move the animal once more, so say the move was stored.
            if (current && before && after && mine && mine.studbookNumber === after.studbookNumber && sameList(mine.oldNumbers, after.oldNumbers)) {
              // The database refused this write as a duplicate, so the move now stored is another request's.
              if (duplicateRefusal(n, e, refusalContext(req, n))) return problem(409, NUMBERED_MEANWHILE)
              id = current.doc.id
              notices = [...notices, storedAnyway(req, e)]
            } else {
              if (!before || !after || !mine || mine.studbookNumber !== before.studbookNumber || !sameList(mine.oldNumbers, before.oldNumbers)) continue
              if (usedNumbers(now.map((x) => x.animal)).has(after.studbookNumber)) continue
              throw e
            }
          }
          if (!(await taken(req, studbook, id, animal, after.studbookNumber)))
            return Response.json({ animal, studbookNumber: after.studbookNumber, oldNumbers: after.oldNumbers, notices })
          // The new number was another animal's before. Step back to the number this animal had, from a fresh read.
          const undo = !outer && (await initTransaction(req))
          try {
            const mine = (await allNumbers(req, n, studbook)).find((x) => String(x.doc.id) === String(id))?.animal
            if (mine && mine.studbookNumber === after.studbookNumber && mine.oldNumbers?.at(-1) === before.studbookNumber)
              await req.payload.update({ collection: n.collection as CollectionSlug, id, data: { [n.numberField]: before.studbookNumber, [oldField]: mine.oldNumbers.slice(0, -1) } as never, overrideAccess: true, req })
            if (undo) await commitTransaction(req)
          } catch (e) {
            if (undo) await killTransaction(req)
            throw e
          }
          if (to !== undefined) return problem(409, `${to} has already been used in this studbook, and numbers are never reused`)
        }
        return problem(409, 'Numbers are being given out too quickly to pick one; try again')
      })
    },
  }

  return n.oldNumbersField ? [assign, move] : [assign]
}
