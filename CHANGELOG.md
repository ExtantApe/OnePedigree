# Changelog

## 0.1.0-alpha.25

**This is a security release. Upgrade all four packages to 0.1.0-alpha.25.** If you pass `allowAdditionalKeys` to `mongooseAdapter()`, remove it or set it to `false` before upgrading. With it on, Payload refuses to start or to answer queries, on every supported Payload version.

- **Payload plugin:** the plugin reads the live database adapter's `allowAdditionalKeys` at start and on every query, and refuses while it is anything but unset or `false`. A host that turns it on after start gets every query refused until it is off again.
- **Payload plugin:** the peer range for `payload` and `@payloadcms/ui` widens from `~3.92.1` to `~3.92.1 || ~3.93.0 || ~3.94.2`. Each minor starts at the release that was tested. On 3.94.2, Payload itself needs Next.js 16.4.5 or later on the 16 line.
- **CI:** a second job runs typecheck, tests and build with `payload` and the `@payloadcms` packages moved to 3.94.2. The existing job keeps testing the locked 3.92.1.
- **Mutant script:** M05, M29 and M30 match the current code again, and M28 is retired because the start-time pass repeats what it removed. A new test, `guard-noinit-kv`, checks that the database start alone guards a late collection. M36 to M46 cover the adapter option check, with the new `adapter-options` test.

Tested on 3.92.1 (the locked version), 3.93.0 and 3.94.2, with every `payload` and `@payloadcms` dev dependency on that version: typecheck, the full suite twice, the shape test, the differential tests and the mutant script, all with made-up data on a throwaway MongoDB; the build and the leak check on 3.92.1. Not tested: 3.93.x patches after 3.93.0, 3.94.x patches after 3.94.2, databases other than MongoDB, a dev reload in a real Next.js app, and a real Next.js app on any of the three releases.

## 0.1.0-alpha.24

**This is a security release. Upgrade all four packages to 0.1.0-alpha.24.** The [Payload plugin README](packages/payload/README.md) has the full rules. The changes below are for the Payload plugin unless they say otherwise. "Access control on" means REST, GraphQL, the Admin, and the Local API with `overrideAccess: false`.

Before you upgrade:

- **Payload 3.92:** the peer range for `payload` and `@payloadcms/ui` is now `~3.92.1`.
- **Plugin order:** a cohorts collection named in `cohorts.collection` must be in the config before OnePedigree, or managed by it. Otherwise the config fails to build. Later plugins must keep the individuals and cohorts collections, their hooks, their read access (field read access included), the database adapter and the key-value store. Hook lists on collections and globals they add must stay changeable. If these checks fail, Payload refuses to start or refuses queries.
- **Your own read hooks:** `afterRead` hooks on the individuals or cohorts collection must not read the record again with `overrideAccess: true` and return that result.

What changes with access control on (trusted Local API queries are unaffected):

- **Queries on parent fields:** on every collection, including paths through relationships and joins, you can't sort by a parent field, list its distinct values or filter below it. `equals`, `in`, `not_equals` and `not_in` work when the requester can read every ID given, and other operators are refused. `exists` and empty values need `hiddenRecords: 'placeholder'`. In standard-fields installs this covers the `parents` array and every field in its rows, including `role` and `id`. This applies to find, count, versions, distinct values, and bulk update and delete. Refusals are a 400. Check saved Admin filters, column sorts and your own front-end queries.
- **Other refused queries, on any collection:** keys Payload can't resolve, keys over 100 segments, paths through more than eight relationships, a `where` nested over 32 levels, unknown join names, and objects under a relationship other than nested `contains` or a plain `{ relationTo, value }` reference.
- **Global version history:** a global that refers to individuals or cohorts, directly or through other relationships, allows version reads only to requesters who can read every individual.
- **Cohort birthing parent:** if the requester can't read it, it comes back as `{ "private": true }` (null in GraphQL or with `hiddenRecords: 'omit'`) and stays as stored when they save. They can't change or remove it. A cohort can't be saved with a new birthing parent the editor can't read. Server code that needs the stored ID should read with trusted access or `withStoredParents`.
- **Cohort mother checks:** they compare only records the requester can read, so a limited editor's save can leave a member's mother and the cohort's birthing parent different. If they must agree, check in trusted server code.

Also for hosts:

- **Hooks and `req.context`:** during a create or update on the individuals or cohorts collection, hooks get a copy of `req.context`. Don't rely on values they set there reaching the caller after the operation.
- **Loop message (core and Payload plugin):** the text of `PARENT_IS_DESCENDANT` changed. The code is the same, so match on the code.
- **Startup:** the plugin wraps the database adapter, the key-value store and any email adapter. With no `kv` set, it uses Payload's default. If a later plugin replaces the adapter and you start with `onInit` off, the first query or Admin permissions request may be refused once; retry it.
- **No data migration** and no new settings.
- **Citation file:** the repository now has a `CITATION.cff`.

Tested: the Vitest suite (run twice), type check, build and the leak check, with made-up data on a throwaway MongoDB. Not tested: a published install of these packages, an upgrade of an existing host, a real Next.js server or dev reload, and databases other than MongoDB.

## 0.1.0-alpha.23

- **Security: the Payload plugin's flags stay off the caller's request.** Payload merges a nested call's `context` into the request it is given and leaves it there, and runs a bulk update's docs in parallel on one request. The plugin's skip flag, its trusted flag and its raw-parents counter could stay on that shared request, so a later or sibling write skipped the parentage checks (a record could be saved as its own parent) and a sibling read skipped redaction (a hidden parent's ID could show). Nested reads and writes now run on a child request with their own `context` and data loader. Reported by a host site. **Change for hosts:** `withStoredParents(req, read)` now passes `read` a child request, and `read` must hand that request to Payload. A callback that ignores it still works but gets redacted parents, so it fails closed. Tested: five new Vitest tests, all failing on the old code (a write after a parentage change on one request, a detach on delete, stored-parent reads, a sibling read during `withStoredParents`, and a bulk update with a self-parent doc), the full test suite, typecheck, build and the leak check. Not tested: a host site's own `withStoredParents` callers.

- **Core exports `CORE_VERSION`:** the core package's version as a string, so a host can record which version of the arithmetic produced a result (for example `onepedigree-core@0.1.0-alpha.22` as the method version of a call from `carrierFromOffspring`) without reading `package.json`. It lives in `packages/core/src/version.ts`, is bumped with the other versions at each release (`RELEASING.md` says so), and a test fails if it differs from `package.json` or from the other three packages. Asked for by a host site. Tested: new Vitest tests for the constant, the full test suite, typecheck, build and the leak check. Not tested: a published install of the package, and a release bump, which has not been run with the new step.

- **Release workflow stages the studbook package:** a version tag now checks and stages `@extantape/onepedigree-studbook` with core, react and payload, so the four packages release in lockstep. `RELEASING.md` lists it. The studbook contract also says how a host's housing moves map to events: a move to another holder is a `transfer`, and moves under one holder are left out. Tested: the full test suite, typecheck, build, a local `pnpm pack` of the studbook package, and the leak check. Not tested: the Release workflow itself, which runs only on a tag, and npm trusted publishing for the studbook package, which must be set before the next tag.

- Five-tool OneOrigin palette, 2026-11-15. The brand copy is relocked at OnePhylogeny 37453b0, which adds OneFamily as the fifth tool color and keeps every text color at 4.5:1 or better on white. Tested: the OneOrigin check and the full test suite. Not tested: the app screens by eye.

- **New Mac app identifier:** the desktop app's identifier is now `com.extantape.onepedigree`. macOS treats it as a new app, so the first launch after updating starts with default settings and asks again for any permissions it needs. This happens once. Your files are untouched. The shared OneOrigin guidelines now say every tool's identifier is `com.extantape.<tool>`.

## 0.1.0-alpha.22

- **New home and package names:** the packages now publish under `@extantape`: `@extantape/onepedigree-core`, `@extantape/onepedigree-react`, `@extantape/onepedigree-studbook` and `@extantape/payload-plugin-onepedigree`. The repo now lives at [ExtantApe/OnePedigree](https://github.com/ExtantApe/OnePedigree). The old package names are deprecated, with a pointer to these. To move, change the scope in your `package.json` and imports; nothing else in the API changes. EXTANT APE owns and licenses the tools, and the license is unchanged.
- **Neutral wording:** `StudbookTable`'s default column label and search hint, and the PMx export's error text, now say registry ID. The `coId` field keeps its name, so no code changes.

- **OneOrigin brand copy: the new palette and marks (approved by the owner, 2026-11-12):** `brand/oneorigin/` is copied again from OnePhylogeny's `docs/oneorigin/` and relocked. It adds the suite's own palette (`palette` in `tokens.json`), the five marks in `marks/` (the suite and the four tools, each light, dark and small), and Palette and Marks sections in `brand.md`. This tool's app icon, tile, heart badge and interface colors are unchanged, because they aren't decided yet. The built CSS is unchanged too, because it doesn't read the palette.

- **OneOrigin brand copy: round joins (owner decision, 2026-11-11):** the copy in `brand/oneorigin/` is updated from OnePhylogeny's `docs/oneorigin/` at `189c49f`. The guidelines, the brand text and the shared connector icon part now say connectors have round joins. Only the copied brand files and `brand/oneorigin.lock` change; this tool's own icon and drawings are untouched (only OnePhylogeny's icon was redrawn). Checked with `node scripts/oneorigin.mjs check`.

- **One OneOrigin brand source (owner decision, 2026-11-11):** the brand now has one source, OnePhylogeny's `docs/oneorigin/`, and this repo carries a copy in `brand/oneorigin/`: the accepted suite guidelines, the brand text, `tokens.json` and the shared icon parts. `brand/oneorigin.lock` records the source commit and a sha256 per file, and CI runs `node scripts/oneorigin.mjs check`, which fails on a hand edit or a stale built file and warns when the source differs. `apps/desktop/src/oneorigin.css` is built from the tokens under `--op-` and loaded before `app.css`; it adds variables and changes no color in use. The pedigree's own `--op-` colors (`--op-label`, `--op-focus` and the rest) are set on `.op-root` by the React package, and the app's appearance overrides are set on the same elements, so none was a clean swap; they're unchanged. `brand/README.md` is now a short pointer, identical in the three tools.

- **Focus ring in the darker orange on light backgrounds (owner decision, 2026-11-11):** a new `--op-focus` variable (`#a65f20` in light, `#e7a066` in dark) now draws every focus style in the React package: the toolbar and quick-view buttons (were a fixed `#cf8137`, 3.07:1 on white; now 4.91:1), keyboard focus on a person in the chart (was the theme's selection colour, `#f0b35a` in the default theme, 1.86:1 on white), and the studbook table's controls (were a blue fallback, `#2563eb`). A focused person is still drawn with a dashed stroke, so focus still looks different from selection. The Mac app gains a focus ring on its own buttons, fields, links and disclosure summaries (it had the browser's default), through `--focus`, and sets `--op-focus` for a chosen Light or Dark appearance. Dark mode keeps `#e7a066`. The brand orange stays for fills and accents; the theme's Selection colour still draws the selected person. `brand/README.md` records the rule in all three One tools.

- **Parent kinds:** a parent link can carry an optional `kind`: `biological`, `donor` (a gamete donor), `surrogate`, `legal`, `adoptive`, `social` or any other text. No kind means biological, as before, and documents without kinds are unchanged byte for byte. Only genetic links (none, `biological` or `donor`) are used for relatedness and genetics: siblings, relationship paths, common and repeated ancestors, reproductive structure, kinship, F, MK, GD, FGE, founders, the studbook table's sire and dam, PMx and GEDCOM export. All of them go through one helper, `biologicalParents(parentage)`, so a foster dam, a surrogate or a legal father never changes a number. Validation adds a notice for two biological links in one of the single roles (two biological fathers); a biological and a legal link to the same parent is the existing duplicate-parent error, now saying which. Views take a new projection option, `parentLinks: 'both' | 'biological' | 'recorded'` (default `'both'`, which looks exactly as before when no kind is recorded): `'biological'` draws the genetic pedigree, and `'recorded'` draws the parents of record, where a non-biological link replaces the biological one in the same role. React draws non-biological links as large round dots with the kind on the line, and says the kind in the connector's and the parent's spoken name ("Saffron, social mother of Pip"). The explorer can offer the three modes in its toolbar (`onParentLinksChange`). The Payload plugin stores the kind in a new optional `kind` select on each parents row (empty means biological; extend it with the `kinds` option, or map `kindField`), the Mother/Father pickers edit only biological rows, and a hidden parent on a kind-bearing link is redacted as before, keeping its role and kind. Asked for by OneLineage (agreed 2026-11-10).
- **Uncertain parents as alternative branches (opt-in):** a new projection option, `uncertainParents: 'placeholder' | 'branches'`, default `'placeholder'`, so nothing changes unless asked. With `'branches'`, each candidate parent the reader can see is drawn as its own parent node, side by side, on a long-dashed connector labelled with its chance ("70%"), and links like any individual. Private candidates are one placeholder ("1 private, 20%"), and the unrecorded share another ("other, 5%", or "wild" when recorded as wild). A slot with no visible candidates, and a WILD or UNK shared by clutchmates, look as before. Candidates' own parents aren't drawn. Each candidate's spoken name gives its role, chance and basis ("Sire one, possible father, 70%, multi-sire mating"). Display only: kinship and every other calculation are unchanged. Asked for by OneLineage.
- **Where uncertain parents come from:** an uncertain parent slot can carry an optional `basis`, a few words on where its candidates and chances came from ("multi-sire mating", "parentage test 2026-03"). It's kept, shown after the slot's candidates in the pedigree views and their spoken names, and never used in a calculation. Documents without it are unchanged. Asked for by OneLineage (agreed 2026-11-10).
- **Desktop, saving:** a file at `<name>.companion.json` that isn't a OnePedigree companion is never replaced. Opening the GEDCOM says it's there, and saving refuses and offers to keep your extras in another companion file beside the GEDCOM, which opens them back. A failed save also removes its temporary file, or says it couldn't.
- **React, `StudbookTable`, accessibility:** the MK and F sort buttons' accessible names now include the text shown on them ("Sort by MK (Mean kinship)"), so voice control can use what's on screen (WCAG 2.5.3, label in name).

## 0.1.0-alpha.21

Replaces 0.1.0-alpha.20 before the studbook package's first publish, which will be this version. Core, React and the Payload plugin are unchanged apart from tests.

- **Studbook endpoint, privacy fix:** the population summary (GD, FGE, founders) was given to a member when the only animals they couldn't see were private ones. With their own MK and the summary, they could work out a private animal's MK. `geneticsVisibleFor` is now asked about private animals too, and the summary appears only if it says yes for every animal. Private rows stay placeholders either way. Found by the 2026-11-10 test audit.

## 0.1.0-alpha.20

The first release with these changes. The `v0.1.0-alpha.19` tag's Release run failed before staging, so 0.1.0-alpha.19 was never published. The studbook package didn't typecheck before core was built. It now reads core's source for typecheck and tests, and CI runs in the Release workflow's order.

- **Pedigree views draw MULT, WILD and UNK parents:** the projection adds one placeholder per uncertain parent slot (`uncertain: true` on the occurrence). It's labelled "Possible mothers", "Wild father" or "Unknown mother" and lists the visible candidates with their chances. Private candidates are only counted. A WILD1 shared by clutchmates is one placeholder and says so. Placeholders are never followed further, and React never links them. They have a long-dashed border and an italic label, and their candidates are in the spoken name. Documents without uncertain parents project exactly as before.
- **React, `StudbookTable`:** the studbook as an accessible table, with both IDs and old numbers on every row. It searches by any number or ID, has a living-only filter, and sorts by number, birth, MK or F (unknowns last, with `aria-sort`). Private animals are placeholders that never match a search, and MK and F appear only where given, with a note that they're pedigree-based.
- **Studbook package (still unpublished):**
  - numbering: `nextStudbookNumber`, `renumber` and `checkStudbookNumbers`. Numbers are text; permanent ones run 1, 2, 3 and T numbers are temporary. A number is never given twice, and old numbers are kept.
  - `onepedigree-studbook/payload`:
    - `studbookEndpoint` serves `GET /studbook/:studbook`, plus `?format=pmx` for those allowed to export. Private animals are counted but never named. Genetics appear only where `geneticsVisibleFor` allows, and the population summary only for readers who may see every animal's numbers. MULT candidates are listed per row.
    - `studbookNumberEndpoints` gives and changes numbers with the reader's own access. Numbers held by hidden animals are never reused, and two people numbering at once can't get the same number. Payload is an optional peer dependency.
- **Studbook PMx export:** `toPed(studbook)` writes PMx's primary input `.ped` file to the manual's format (v1.0, pp. 138–141): MULT probability lines, WILD, UNK and shared clutch codes, `*MOVE` lines from events, both IDs, and holder codes unless `holderLabel` names them. IDs PMx can't read are refused. The census file isn't written yet, because its layout couldn't be confirmed. The contract's studbook types are in the package too.
- **New package, `onepedigree-studbook` (unreleased; its first publish is by hand):** `kinshipAnalysis` gives pedigree-based kinship, inbreeding, mean kinship, gene diversity, founder genome equivalents, founder representation and pedigree completeness, following PMx's definitions. MULT parents count by expectation, unknown and wild parents are unique founders unless shared by clutchmates, and every result is labelled pedigree-based. It's tested against textbook values. The platform contract is in `docs/architecture/studbook.md`.
- **Uncertain parents (studbook MULT and UNK):** `Parentage.uncertainParents` holds parent slots known only as candidates with probabilities, or explicitly unknown (no candidates). The rest of a probability up to 1 is an unrecorded individual. Candidates are never parents (invariant I7). Validation refuses probabilities outside (0, 1] or summing above 1, duplicate candidates, the child itself, a recorded parent, a missing individual, a descendant, and a role recorded both as known and as uncertain. The JSON Schema includes the field, and documents without it are unchanged. Each slot also says what its unknown part is: `kind: 'wild'` (WILD, a wild-caught founder) or `'unknown'` (UNK). A `shared` key marks one unknown parent shared by clutchmates (WILD1, UNK1). WILD mixed with UNK on one animal is a notice. This matches the studbook research's parent codes, which map onto it one to one: a studbook ID is a parent, MULTn is candidates, WILD/WILDn and UNK/UNKn are kinds with optional shared keys. CSV and GEDCOM can't carry candidates yet: they're left out on export. First step of the studbook package (owner, 2026-11-10; `docs/architecture/decisions.md`).

## 0.1.0-alpha.18

- **Identifiers beside names:** a host identifier, such as a registry ID, can show after each name: "Mead (REG-AQCR6T)". Core has `Individual.identifier`, `PedigreeAdapter.getIdentifier` and `nameWithIdentifier`, and the default layout sizes nodes for the longer name. React shows it in every view, list, quick view and spoken name, with the format set by `Terminology.identifierFormat`. In Payload, `fields.identifier` is a path or a function of the requester (so each person can choose, say, a studbook number), and relatives and cohort members carry `identifier`. A private placeholder never has one.
- **Core, fixes a cut-off label:** a private placeholder was sized for its internal ID, so its "Private record" text was cut to "Private reco…" in the pedigree, Ahnentafel, compact, inbreeding and population views, including in the layouts the Payload endpoint returns. The default layout now sizes it for that text. A host that translates it can pass `nodeWidthFor`.
- **React:** a private placeholder has `data-private` and its own look (a dotted border and an italic, muted label) in both themes, so it never reads as a real individual.
- **Fixtures** for the tree shapes a demo needs: line breeding (an ancestor at two depths), half-siblings both ways, six generations and a private ancestor. They're in the layout tests (no overlaps in any view or orientation) and the playground gallery, and were checked by eye in the light and dark themes.
- **Payload, test:** the plugin never writes parent terms or the pedigree settings; it only reads them.

## 0.1.0-alpha.17

- **Payload, lets keepers save past a private parent:** where a parent field has `filterOptions` (the multi-tenant plugin adds them to every relationship to a tenant collection), Payload's own validation looks each parent up with the editor's access. So an editor whose record has a parent private to them couldn't save it at all, not even a rename, even though alpha.16 kept that parent. The plugin now wraps its parent fields' validation (rows, Mother/Father pickers, or mapped role fields): a stored parent it kept for that record passes; every other value goes through the field's own validation, `filterOptions` included. Found on a hosted site. The new tests reproduce it with `filterOptions` on the parent fields, and 4 failed before the fix.

## 0.1.0-alpha.16

**Hosts on 0.1.0-alpha.15 or earlier should upgrade.** Both bugs below let a site reveal or attach private records: plain reads exposed a private parent's ID, and writes through REST, GraphQL or the Admin skipped the checks on parents the editor can't read.

- **Payload, fixes a leak:** plain collection reads returned the ID of a parent the reader can't read. A public animal read anonymously over REST, at depth 0 or 1, listed its private mother's ID, although reading the mother gave "not found". The pedigree endpoints already hid it. Now, on every read through access control (REST, GraphQL, the Admin, the Local API with `overrideAccess: false`; single or list; any depth), such a parent comes back as `{ "private": true }` (`hiddenRecords: 'placeholder'`) or is left out (`'omit'`). GraphQL returns `null` for it, as it already did. This includes the Mother/Father pickers.
- **Payload, keeps hidden parents on save:** an editor who sees a placeholder can save the record without erasing the private parent. A placeholder, an empty picker or a missing row counts as "unchanged". Replacing the private parent with another one is refused, with a message saying it is private to them.
- **Payload, fixes a check that never ran over REST:** REST, GraphQL and the Admin leave `overrideAccess` unset, and the plugin counted that as trusted. So writes through them skipped the "does not exist or you cannot access it" check, and the private-safe loop check fixed in alpha.14, which only ever took effect through the Local API. Only an explicit `overrideAccess: true` is trusted now.
- Tests: plain reads and writes for anonymous readers, an unrelated member, the keeper, the owner and an admin, over real REST requests (with sign-in), GraphQL and the Local API, in standard-fields, mapped and `omit` setups. 11 of them failed before the fix. Not tested on a hosted site.

## 0.1.0-alpha.15

The same changes as 0.1.0-alpha.14, which was tagged but never staged: its release run failed because a new desktop test needed core built first.

## 0.1.0-alpha.14 (not published)

- **Payload, fixes a leak:** the loop check ran with full access over every proposed parent, including ones the editor can't read. Proposing a private animal as a parent could reveal that it exists and descends from the animal being edited. Loops are now checked only among parents the editor can read; others are already refused as "does not exist or you cannot access it", so a loop still can't be saved. Tested with made-up animals.
- Tests: a related animal the reader can't see is ignored in the relationship view; the desktop app saves only a GEDCOM's companion file and saves atomically. First test audit in `docs/test-audit.md`, and each invariant now names its tests.

## 0.1.0-alpha.13

- React: each node's spoken name says its sex in words ("male", "female" or "sex unknown") instead of the host's raw value, which a screen reader read as a letter or skipped. Other host labels are spoken as written. The visible ♂/♀ is unchanged. New `Terminology` keys `male`, `female` and `sexUnknown` translate the words, and `sexWord` is exported. The Explorer quick view uses the same words.

## Mac app 0.3.0

- Mac app: saves are now atomic, so a crash can't leave a half-written project file.
- Mac app: uses the OneOrigin suite accent color.
- Mac app: error messages now say what to do next.
- Core: compiles without Node types, so it can't pick up Node-only code by accident.
- Documentation: architecture, invariants and this changelog. Names the OneOrigin suite.

## 0.1.0-alpha.12

- License: PolyForm Noncommercial 1.0.0. Earlier versions remain under MIT.
