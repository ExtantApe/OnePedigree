import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** The installed Payload version, as [major, minor, patch]. CI runs the suite on the lowest and the highest supported one. */
const version = (JSON.parse(readFileSync(fileURLToPath(new URL('../node_modules/payload/package.json', import.meta.url)), 'utf8')) as { version: string }).version.split('.').map((n) => parseInt(n, 10))

/**
 * Before 3.95, Payload's `getLocalizedPaths` skipped one segment too many after a locale code on a relationship, so
 * `lherd.en.dam` resolved to `lherd` alone. From 3.95 it resolves on to `dam`, and the guard treats it like any other
 * path to a parent field.
 */
export const localeSegmentKept = version[0]! > 3 || (version[0] === 3 && version[1]! >= 95)
