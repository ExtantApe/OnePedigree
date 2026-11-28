# @extantape/payload-plugin-onepedigree

[OnePedigree](../../README.md) for Payload CMS 3: parentage on your own collection, cycle-safe
writes, deletion policies, permission-aware pedigree endpoints for all 13 views, and Admin
components (pedigree preview, relatives, color theme settings).

```ts
import { onePedigree } from '@extantape/payload-plugin-onepedigree'

export default buildConfig({
  collections: [Animals, Clutches],
  plugins: [
    onePedigree({
      collection: 'animals',
      mode: 'standard-fields', // or 'managed' (creates the collections) or 'mapped' (your fields)
      cohorts: { collection: 'clutches' },
      hiddenRecords: 'placeholder', // a private relative shows as an anonymous "private record"
      navigation: { individualUrl: '/animals/{id}' },
    }),
  ],
})
```

## Identifiers beside names

`fields.identifier` shows a host identifier after each name in every view, relatives list and
spoken name, e.g. "Mead (REG-AQCR6T)". Give a field path, or a function of the requester so each
person can choose, for example a registry ID or their own studbook number:

```ts
fields: { identifier: ({ user }) => (user?.showStudbook ? 'studbookNo' : 'coId') }
```

A record the requester can't read never shows its identifier: its placeholder carries none.
React's `Terminology.identifierFormat` (default `{label} ({id})`) changes how the two are joined.

## Modes

- **`managed`**: creates `individuals`-style and cohort collections from the factories
  (`createIndividualsCollection`, `createCohortsCollection`).
- **`standard-fields`** (default): adds the `parentage` group (`parents[{ individual, role, kind }]`,
  `reproductiveMode`, `cohort`) to your existing collection.
- **`mapped`**: uses your fields, e.g. `{ kind: 'role-fields', roles: { mother: 'dam', father: 'sire' }, cohort: 'clutch' }`
  or `{ kind: 'parent-array', path: 'lineage', individualField: 'animal', roleField: 'role' }`.
  A row's kind is read from `kindField` (default `kind`); without one, every link is biological.

Each parents row has an optional `kind`: empty means biological, or donor (a gamete donor, also genetic), surrogate, legal, adoptive or social (add your own
with `kinds`). Only biological links count for siblings, relatedness and genetics; the others, such as a foster dam,
are shown dotted and labelled. The Mother/Father pickers edit only the biological rows.

The plugin never creates collections for parents, roles, modes, graph edges or occurrences.

## Parent labels

Stored roles stay `mother` / `father`; only the words change. `terminology.parents` sets the
default (`'mother-father'` (default), `'dam-sire'`, `'female-male-parent'`, or custom
`{ maternal, paternal }`). Add `createParentTermsPreferenceField()` to your users collection
and pass its path as `terminology.userPreference`: each user then sees their own choice in the
Mother/Father pickers and in relatives.

## Cohorts are birthing events

A cohort is one birthing event (a clutch, a litter, twins): one mother, fathers may differ per
member. With `cohorts.birthParentField` (the cohort's field naming the mother), a member whose
recorded mother differs is refused, and so is changing the cohort's mother while members disagree.

These checks compare only records the requester can read. Server code with access overridden is
checked against all records. A save by an editor with limited read access can therefore leave a
member's mother and the cohort's birthing parent different; if your data must always agree, check
it in trusted server code. A birthing parent the requester can't read comes back from cohort reads
as `{ "private": true }` (null in GraphQL, or with `hiddenRecords: 'omit'`) and is kept as stored
when they save the cohort. They can't change or remove it, and a cohort can't be saved with a new
birthing parent the editor can't read.

## Queries on parent fields

These rules apply whenever access control is on (REST, GraphQL, the Admin, and the Local API with
`overrideAccess: false`). Trusted Local API calls are unaffected. They cover every collection in
the host, including paths that reach a parent field through relationships (`animal.dam`,
`animal.clutch.mother`) and joins, on find, count, versions, distinct values, and bulk update and
delete. A refused query gets a 400.

- Parent fields (including the cohort's birthing parent) can't be sorted by, listed as distinct
  values or filtered below (`dam.name`).
- `equals`, `in`, `not_equals` and `not_in` work when the requester can read every ID given. Other
  operators are refused.
- `exists` and empty values work only with `hiddenRecords: 'placeholder'`.
- In a standard-fields install the same rules cover the `parents` rows array and every field in a
  row, including `role` and `id`.
- On any collection, these are also refused: a filter or sort key that Payload can't resolve, a
  key longer than 100 segments, a path through more than eight relationships, a `where` nested
  deeper than 32 levels, an unknown join name, and an object under a relationship other than
  Payload's nested `contains` or a plain `{ relationTo, value }` reference.

Only relationship paths are covered. If you also store a parent ID in a text or JSON field,
restrict it in your own access rules.

A global that refers to individuals or cohorts (directly, or through relationship, upload or join
fields) allows version reads only to requesters who can read every individual. This includes the
version history in the Admin. If others need it, read the versions in your own server code and
return what they may see. Other globals keep your `readVersions` rule.

## Setup requirements

- Use Payload `~3.92.1` (and the same range of `@payloadcms/ui`, if you use it). The range widens
  one minor version at a time.
- Add the individuals and cohorts collections before this plugin. In managed mode, let the plugin
  create the cohorts collection with `cohorts.managed`.
- Plugins that run after this one must keep those two collections, their hooks, their read access
  (field read access included), the database adapter and the key-value store. Collections and
  globals they add are covered, and their hook lists must stay changeable.
- Keep `afterRead` hooks you add to those two collections on the requester's access. Don't read the
  record again with `overrideAccess: true` and return that result.

The plugin wraps the database adapter, the key-value store (`kv`; Payload's default one if you set
none) and your email adapter if you have one, so it can check the running config. No database
change is needed. If the check fails, Payload refuses to start or refuses queries; the error or
your plugin order shows what to fix. If a later plugin replaces the adapter and you start with
`onInit` off, the first query or Admin permissions request may be refused once; retry it.

## Integrity

On every write (Admin, REST, GraphQL, Local API, imports):

- self-parents, duplicated parents and **cycles** are rejected with field-addressable errors;
  the cycle check walks the full stored descendant line, and every loop is refused with the same
  message (match on the code, `PARENT_IS_DESCENDANT`);
- a parent the editor **cannot read** is rejected, with the same message as a missing one;
- host `rules` (e.g. taxonomy) run on the proposed record;
- parentage changes are **serialized**: each updates a graph-revision global in the same
  transaction, so two concurrent edits that would together form a cycle cannot both commit
  (requires a MongoDB replica set or another adapter with transactions). The revision also
  serves as a cache key.

Deleting a recorded parent is refused (`onReferencedIndividualDelete: 'restrict'`, default) or
removes the references (`'detach'`).

## Endpoints

| Route | |
|---|---|
| `GET /api/<collection>/:id/pedigree?view=…` | Projection + layout; `ancestorDepth`, `descendantDepth`, `relatedId`, `cohortId`, `occurrenceMode`, `includeSiblings`, `orientation`, `maxNodes`, `layout=false` |
| `GET /api/<collection>/:id/relatives` | Parents, offspring, siblings (full / partial / unresolved), cohort mates |
| `POST /api/<collection>/:id/pedigree/validate` | Check `{ parents, reproductiveMode, cohort }` without saving (needs update access) |
| `GET /api/<cohorts>/:id/members` | Members the requester may see |

Every read runs as the requester (access control applies), is bounded by `limits`
(`maxDepth`, `maxNodes`) and returns display projections, not documents. A parent the requester
cannot read is left out or shown as an anonymous placeholder.

The same holds for plain collection reads (REST, GraphQL, the Admin, and the Local API with
`overrideAccess: false`), single or list, at any depth. A parent the reader can't read comes back as
`{ "private": true }` with `hiddenRecords: 'placeholder'`, or is left out with `'omit'`. GraphQL
returns `null` for it. Trusted Local API reads (the default `overrideAccess: true`) are unchanged.
When someone saves a record that showed them a private parent, that parent is kept as stored: a
placeholder, an empty picker or a missing row means "unchanged", and replacing it with another
parent is refused. The kept parent also passes the parent field's validation, which would
otherwise look it up with the editor's access whenever the field has `filterOptions` (as the
multi-tenant plugin adds); other values are validated as usual.

Add an index on the parent path (`parentage.parents.individual`, or your
role fields) in production; the standard fields declare it.

## Admin

- A pedigree panel on the edit view: preview of the saved record in any view (pan, zoom,
  selection), relatives, and structural notices.
- A **Pedigree settings** global: color theme (seven presets, per-view accents, hex editing)
  used by the preview; read it in your frontend to match.

## On its own, and with others

**On its own:** the plugin needs only Payload. It doesn't need OnePhylogeny, OneTaxonomy or any EXTANT APE Payload plugin.

**Needs:** Payload `~3.92.1` and React `>=19` as peer dependencies, with `@payloadcms/ui` `~3.92.1` optional. The tilde means Payload 3.92 releases only, so a site on Payload 3.93 or later can't install this version. No other EXTANT APE plugin is required.

**Works with:** no other plugin is wired to it yet.

**Color Theory:** no link yet. The Pedigree settings global keeps its own color presets for the pedigree view, set apart from Color Theory.

## License

[PolyForm Noncommercial 1.0.0](https://polyformproject.org/licenses/noncommercial/1.0.0). Free for noncommercial use, with attribution; commercial use needs a separate license from EXTANT APE. Versions published before this change remain under MIT.
