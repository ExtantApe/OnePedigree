import { isolateObjectProperty, type PayloadRequest } from 'payload'

/** Set per operation: whether access control is overridden (trusted server code), so parent readability is not checked. */
export const TRUSTED = 'onepedigreeOverrideAccess'
/** The value of `TRUSTED` for a trusted operation. Only the plugin holds it, so a value a caller puts in `context` reads as untrusted. */
export const TRUSTED_ON = Symbol('onepedigree.trusted')
export const isTrusted = (context: Record<string, unknown> | undefined): boolean => context?.[TRUSTED] === TRUSTED_ON

/**
 * A request for one of the plugin's own nested reads or writes. It shares the caller's user, headers, locale and
 * transaction, and has its own `context` (a copy of the caller's, plus `context`) and its own data loader.
 *
 * Payload merges a nested call's `context` into the request it's given and leaves it there, and it runs the documents
 * of a bulk update in parallel on one request. A flag the plugin set on the caller's request would therefore reach
 * sibling documents and later calls, and switch their checks or redaction off. The fresh data loader keeps documents
 * read with stored parent IDs out of the caller's cache.
 */
export function childReq(req: PayloadRequest, context: Record<string, unknown> = {}): PayloadRequest {
  const child = isolateObjectProperty(req, ['context', 'payloadDataLoader'])
  child.context = { ...req.context, ...context }
  ;(child as { payloadDataLoader?: unknown }).payloadDataLoader = undefined
  OWN_REQUESTS.add(child)
  return child
}

/**
 * Requests that belong to one create, update, delete or nested call of their own: every `childReq` and the request
 * `rememberAccessMode` gives each write. A version restore's marks (see `markRestore`) never apply on these, even
 * though they share the restore's request underneath.
 */
const OWN_REQUESTS = new WeakSet<object>()
export const markOwnRequest = (req: object): void => void OWN_REQUESTS.add(req)
export const isOwnRequest = (req: unknown): boolean => Boolean(req && typeof req === 'object' && OWN_REQUESTS.has(req))
