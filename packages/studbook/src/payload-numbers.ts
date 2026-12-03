import { commitTransaction, initTransaction, killTransaction, type CollectionSlug, type CompoundIndex, type Endpoint, type PayloadRequest, type Where } from 'payload'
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
 * - The database. The number collection must declare two unique indexes, (studbook, number) and (studbook, animal),
 *   which `studbookNumberIndexes` builds. Without them the endpoints refuse to write. A write that meets a number
 *   someone else just took fails in the database, and the request reads again and takes the next number.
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

/** True when the number collection declares both unique indexes. */
function declaresIndexes(req: PayloadRequest, n: StudbookNumbersOptions) {
  const declared = (req.payload.collections[n.collection as CollectionSlug]?.config.indexes ?? []) as CompoundIndex[]
  return studbookNumberIndexes(n).every((need) => declared.some((have) => have.unique === true && have.fields.length === need.fields.length && need.fields.every((f) => have.fields.includes(f))))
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
   * What every request passes before it writes: the animal is one this reader may see, and the collection declares
   * its indexes. Work on one studbook then runs one at a time, among the requests on one shared transaction or among
   * those that brought none. On a shared transaction the checks wait their turn too, because they read on it.
   */
  const numbering = async (req: PayloadRequest, animal: string, work: (studbook: string, outer: boolean) => Promise<Response>) => {
    const studbook = String(req.routeParams?.studbook ?? '')
    const refusal = async () => {
      if (!(await visibleAnimal(req, studbook, animal))) return problem(404, 'Not found')
      if (declaresIndexes(req, n)) return null
      req.payload.logger.error(`studbookNumberEndpoints: collection "${n.collection}" needs the unique indexes from studbookNumberIndexes(). No number was written.`)
      return problem(500, 'Studbook numbering is not set up: the number collection needs its unique indexes')
    }
    const transaction = await req.transactionID
    const refused = transaction ? null : await refusal()
    if (refused) return refused
    return oneAtATime(`${n.collection}\n${studbook}\n${transaction ? String(transaction) : ''}`, async () => (transaction ? await refusal() : null) ?? work(studbook, Boolean(transaction)))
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
            if (now.some((x) => x.animal.id === animal) || usedNumbers(now.map((x) => x.animal)).has(number)) continue
            throw e
          }
          if (!(await taken(req, studbook, created.id, animal, number))) return Response.json({ animal, studbookNumber: number, oldNumbers: [] }, { status: 201 })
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
          let notices: string[]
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
            const mine = now.find((x) => x.animal.id === animal)?.animal
            if (!before || !after || !mine || mine.studbookNumber !== before.studbookNumber || !sameList(mine.oldNumbers, before.oldNumbers)) continue
            if (usedNumbers(now.map((x) => x.animal)).has(after.studbookNumber)) continue
            throw e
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
