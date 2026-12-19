# Test audit

Each audit lists what this repo promises, the tests that prove it, and the gaps: those closed in the same pass and those left, with why. Audits run after each feature or fix, and at least every 14 days while the repo has commits. Newest first.

## 2026-12-08: bulk siblings stay apart

- Promises: Payload runs a bulk update's documents in parallel on one request, and nothing the plugin does for one document changes how another is checked or read. The plugin's read of stored parents, its nested reads and writes, and its graph revision bump each run on a child request (`childReq` in `request.ts`), and each operation carries its own access mode (`rememberAccessMode`). Checked in the code: no place sets a flag on the caller's request. The per-operation stores kept under symbols (kept parents, sent data, copied cohorts) are keyed by record id or set once per operation, so siblings don't share an entry.
- Covered by the new `bulk-siblings` (4 tests, real Payload on an in-memory MongoDB, made-up animals). A host hook holds one document inside the plugin's read of its stored parents while the other document runs, and each test runs inside a local copy of the Whitehat context leak check (`test/context-leak.ts`). "keeps a hidden parent hidden from the other sibling, in its result and in a read on the same request" (the hidden parent absent from the bulk result and from a read on the same request while the hold is open, kept as stored, graph revision up by two); "still checks the other sibling as its caller and refuses a loop in it, while saving the held one" (the other document's read of its parents runs with access control on, its loop check runs while the hold is open, it is refused and left as it was, the held one saved, revision up by one); "refuses a hidden parent for the other sibling, as its caller, while saving the held one" (a host hook gives the held document a readable dam, the other is sent the hidden parent, its reference check runs while the hold is open and refuses it, nothing of it written); "refuses the same bulk update from an account that may not write these animals, and writes nothing" (signed out, 403; another account, no document matched; nothing saved, revision unchanged).
- Gaps added: the four tests above. Making the stored-parents read mark the caller's request (with the mark removed afterwards) fails the first three, checked by hand and then put back.
- Gaps skipped (and why): a bulk update reports only "The following field is invalid: dam" per refused document, so the tests pin the exact reason with the same update of that document alone. Cohorts and parent-array mode in a held bulk update are not run: they use the same child request helper. GraphQL, REST and the Admin's Edit many reach the same update operation and are not run here.

## 2026-12-03: a hook's own error taken for a duplicate refusal

- Promises: the 409 for a refused duplicate is given only when the refusal is the database's. A validation error counts when it is for the number collection, every path is the studbook field and every message is Payload's "must be unique" wording in the request's language. A MongoDB 11000 counts when its message names the number collection in its database and its key is exactly the studbook and number fields or the studbook and animal fields. Everything else, including a validation error a hook of the number collection raises in its own words, is answered as a failure after the write: 201 or 200 with the notice, and the check for a number held by another animal runs. The README says so.
- Covered: in `payload-numbers-duplicate` (now 10 tests, no database): "does not count a validation error a hook of the number collection raised with its own wording" (also wrapped as a cause, beside a good message, and with no known wording), "counts a validation error worded in the reader's language", "does not count a raw 11000 from another collection, even on the same fields" (another collection, a collection whose name only starts the same, and no known namespace) and "does not count a raw 11000 whose key holds more than the two index fields". The earlier raw 11000 cases now carry a collection name in their message. In `payload-numbers-no-transactions` (now 10 tests): "answers 201 or 200 with the stored notice, and no 409, when a hook of the number collection itself raises a validation error on the studbook field", with the status, the whole body, the one stored document, no number twice and two logged errors.
- Gaps added: the five tests above. The hook test gets a 409 on the code before this change; the unit cases for another collection's 11000 and for extra key fields were true on the old code. The existing real-adapter 409 tests take the validation-error path. The new `payload-numbers-real-driver` (2 tests, real Payload on an in-memory MongoDB) inserts a real duplicate through the driver and checks that a raw 11000 is counted for the number collection on both indexes and not for another collection; the collection name was read from a field a real model doesn't have until this round (it now comes from the model's database name and `collectionName`). A new reuse test in `payload-numbers-no-transactions` runs a real overlap: a stored write whose number another document held as an old number is given back and numbered again.
- Gaps skipped (and why): a hook that copies the adapter's message and path exactly can't be told from a refusal, so it is not tested and the README says so. The reuse check after a hook error that finds the number held by another animal is skipped: it is the same code as the plain stored-anyway path, and the new reuse test covers that code with a real overlap but throws no hook error. A real 11000 reaching the endpoint unwrapped is not run through the endpoint (the real-driver test feeds it to the check directly). SQL adapters are not run.

## 2026-12-03: which errors count as a duplicate refusal

- Promises: the 409 for a write refused as a duplicate is given only for the number collection's own refusal. A validation error counts when it is for the number collection and every path is the studbook field. A MongoDB 11000 counts when its key names the number or animal field. Any other error, a host hook's own unique error included, leaves a stored write answered 201 or 200 with the notice. With transactions on, a renumber refused while another request makes the same move answers 200 with one more move; with them off, 409. The README says both.
- Covered by the new `payload-numbers-duplicate` (6 tests, no database, errors built as Payload's MongoDB adapter and the driver shape them): "counts a validation error for the number collection whose only path is the studbook field", "does not count a validation error from another collection", "does not count a validation error with an extra or a different path", "counts a raw 11000 whose key names the number field", "counts a raw 11000 whose key names the animal field" and "does not count a raw 11000 on an unrelated field, one with no key, or any other error". In `payload-numbers-no-transactions` (now 9 tests): "answers 201 or 200 with the stored notice, and no 409, when a host hook raises a unique error of its own after the write was stored", run once with a validation error from another collection and once with a duplicate-key error on another field, checking the status, the whole body with the notice's full text, the one stored document and four logged errors. In `payload-numbers` (now 17 tests): "answers 200 with one more move, and no 409, when its held renumber is refused and another writer makes the same move before its next read", where the update is held while another animal takes number 2, the next read is held while the other writer removes that document and moves the animal to 2 itself, and the test checks 200, number 3, old numbers 1 and 2, exactly one stored document, no number twice, no 409 message and nothing logged.
- Gaps added: the eight tests above, and `failAfterWrite(animal, error)` in `numbers-harness.ts`, which lets a test choose what the made-up host hook throws. The host-hook test gets a 409 on the code before this change. The held renumber with transactions on passed before too; it had no test, and the earlier entry's skip is closed.
- Gaps skipped (and why): the two existing 409 tests already prove a real refusal from the MongoDB adapter is still recognized, so no second real-database case was added for the matching shapes. A real driver 11000 reaching the endpoint unwrapped is built by hand only, because Payload's adapter always wraps it. SQL adapters are not run, and their codes are no longer read. Indexes built by hand with the studbook field second would have the adapter name another field; that order is not run. Two real server processes are still not started.

## 2026-12-03: a numbering write refused as a duplicate

- Promises: a request whose write the database refused as a duplicate never answers that its number was stored. When the animal is found standing at the number the request meant to write, the answer is 409 with one fixed message, for a first number and for a renumber. A write that was stored before a later step failed still answers 201 or 200 with a notice. The README says one stored duplicate blocks numbering in every studbook of the collection.
- Covered by `payload-numbers` (16 tests) and `payload-numbers-no-transactions` (8 tests): "answers 409, and no stored-anyway 201, when another writer gives the same animal the same number between its read and its write" in both files, where the endpoint's create is held, another writer stores the same number for the same animal, and the test checks the 409, the whole response body, the one stored document and that nothing was logged as stored; "answers 409, and no stored-anyway 200, when its renumber is refused as a duplicate and another writer makes the same move before its fresh read" with transactions off, where the update is held while another animal takes the number, the fresh read after the refusal is held too while the other writer removes that document and moves the animal itself, and the test checks the 409, the body and the stored document. The existing "says the number was stored, and moves the animal once, when a host hook throws after the write" still passes unchanged, and the one-duplicate README line is covered in `payload-numbers-indexes`, where "refuses after a start with ensureIndexes off when a stored duplicate kept the database from building the index" now also asks for a number in a studbook with no duplicate and gets a 500 with nothing stored.
- Gaps added: the three tests above, the second-studbook check, and `holdNextRead` in `numbers-harness.ts`, which holds the endpoint's next read of the gated collection. On the code before this change the assign tests get a 201 and the renumber test a 200, each with the stored notice.
- Gaps skipped (and why): the held renumber with transactions on has no test, because there the refused write starts the renumber again from a fresh read and it answers 200, which the existing held-renumber test already covers. The duplicate refusal is recognized by the adapter's unique-value error in the request's language and by the MongoDB, Postgres and SQLite codes; only the MongoDB adapter in English is run, and an unrecognized refusal falls back to the old answer. Two real server processes are still not started.

## 2026-12-02: the indexes the database really has, and a host hook that fails after a write

- Promises: the numbering endpoints write nothing unless the database itself has both unique indexes, whatever the collection config declares, and anything that can't be checked counts as missing. The server log says which index is missing and names stored duplicates when they are the reason; the response doesn't. `studbookNumberIndexProblem` gives a host the same answer at startup. With database transactions off, a write that is stored is answered as stored, and a renumber moves the animal once.
- Covered by the new `payload-numbers-indexes` (5 tests, a database started with `ensureIndexes` and `autoIndex` both false, so the config declares the indexes and nothing builds them): an assign and a renumber refused with 500, the log naming both indexes, the stored documents unchanged and a hidden animal still 404; a partial unique index not counted, then both indexes built by hand on a collection that declares none and a number given; a number stored twice and an animal stored twice named in the log and absent from the response, still refused after the database's own build fails with its duplicate-key error, then a number given once the duplicates are cleared and the build passes; a second Payload started with the adapter's defaults on a database that already holds a duplicate, where the background build fails without a word and the first request is refused with the duplicate named; a stand-in for another database, refused without `indexesInDatabase` and with any answer but an exact `true`, and the function never asked on MongoDB. `payload-numbers-no-transactions` gains one test (6 now): a host `afterChange` hook that throws after a first number, a default renumber and a named renumber, each answered as stored with a notice, one move each, one error logged each. `payload-numbers` gains one (15 now): the same hook with transactions on stores nothing and passes the error on.
- Gaps added: all seven tests. The existing 500 test for a collection with no index or half of them now passes through the database check. On the code before this change the declared-but-unbuilt and the duplicate tests get a 201, and the hook test gets a 409 for a first number that was stored.
- Gaps skipped (and why): the startup failure with `ensureIndexes` on and duplicates stored is Payload's own connect error and isn't run here; the README describes it from the adapter's code. An index dropped while the server runs isn't tested; the check runs before every write, so it is the same path as an index never built. `indexesInDatabase` isn't run against a real SQL database, since none is in this repo's test setup. A host hook that fails during the step back after a freed number isn't tested. Two real server processes are still not started. This entry replaces the line below that says a declared index the database failed to build isn't tested.

## 2026-12-02: studbook numbers kept apart by the database

- Promises: no number is stored twice in a studbook, as a current or an old number, and an animal has one number document, however requests overlap. Every answer names what is stored for that animal. The endpoints write nothing unless the number collection declares both unique indexes. Assigns inside one outer transaction get different numbers. A number an animal moved off is never given again. A second change to one animal can't drop a number from its history.
- Covered by `payload-numbers` (14 tests, MongoDB with transactions) and the new `payload-numbers-no-transactions` (5 tests, the same endpoints on a connection with transactions off), sharing `numbers-harness.ts`. The parallel cases run five rounds each and check the stored documents and every answer: eight animals at once; one animal given four first numbers at once (one 201, three 409, one document); one animal renumbered four times at once (four different numbers, all in the stored history, each answer's old numbers matching it); assigns and renumbers together; four assigns and a renumber on one shared transaction, with nothing visible outside until the commit. The held-write cases stand in for a second server process: the endpoint's write is held after its read while a write through the Local API takes its number, numbers the same animal, renumbers the same animal (held once before Payload reads the document and once just before the write), or takes the number and moves off it, for an assign, a default renumber and a renumber to a named number. A collection with no indexes and one with only the first index both get a 500 with nothing written, and a hidden animal still gets its 404 there. The refusal test now checks that nothing stored changed.
- Gaps added: every test above except the first four and the last is new. Five guards were turned off one at a time and each failed at least one test: the one-at-a-time queue (renumbers of one animal, the outer transaction, eight animals), the look after each write (both freed-number tests), the renumber's own transaction (the held renumber), the index check (the 500 test) and the retry after a refused write (the three taken-in-between tests).
- Gaps skipped (and why): two real server processes aren't started; the held-write tests make the same interleavings on one process, and the queue is bypassed in them because the second writer goes through the Local API. SQL adapters aren't run: no SQL database is in this repo's test setup, and the README says the renumber case isn't guarded between processes there. A collection that declares the indexes while the database failed to build them isn't tested; the look after each write still catches a second holder, but that is a second guard only. More than five colliding requests from different processes answer 409 and ask to try again, which isn't tested. This entry replaces the numbering lines of the entry below: the wait of about 300 ms is gone.

## 2026-12-02: hidden values in omit mode, groups that aren't objects, studbook numbers at the same moment

- Promises: with `hiddenRecords: 'omit'`, a record with a parent, cohort or birthing parent the reader can't read gives the same output as a record where it was never set, in a single-locale read and in a `locale: 'all'` read of localized fields. With access control on, an update whose parentage group isn't an object gets one refusal for every record, and its message says nothing about what the record stores. A cohort's birthing parent is checked against its members' mothers in every locale a write carries. Two studbook numbering requests never both answer with the same number.
- Covered by the new `hidden-like-no-value-omit` (10 tests, localized `dam`, `sire`, `clutch` and a localized birthing parent: a value hidden in every locale against one never set, hidden in one locale against one set only in the other, a cleared locale beside a hidden one against a cleared locale beside a never-set one, no empty locale map anywhere, each in `en`, `fr` and `all` reads as the same reader, with the stored value still there for trusted code); `cohort-readability-*` (a hidden dam and cohort on plain fields, omit and placeholder); `rows-left-out-*` (a parentage group that is an array, a string or a number, sent by the requester and set by a host hook, on a record with a hidden parent and one without: status 400, the same message, rows and name unchanged, in plain, localized-row and localized-group shapes and both modes); `cohort-birth-parent-locales` (3 tests); `payload-numbers` in studbook (a write held after its ID is set, so the earlier document lands after the later request answered, plus the two parallel requests already there).
- Gaps added: the hidden, cleared and never-set comparison in `locale: 'all'` reads, which failed with an empty locale map before the fix (5 of the 10 tests fail on the old code); the omitted birthing parent on cohort reads, which read as `null` before; the non-object group on a record without a hidden parent, where the old code saved the write (all 18 tests per mode fail on the old code); the held-write numbering test, which gets one number on two animals with the old check.
- Gaps skipped (and why): a cleared value reads as `null` and a never-set value as absent in Payload itself with nothing hidden, so the three can't all be equal; a hidden value takes the never-set form, and one test pins that difference. Parent rows in a localized array, where a hidden row is dropped from its list, aren't compared with a never-set record here. A non-object group on the way to a nested role field or a nested birthing parent field runs the same check and has no install with such a mapping. Numbering across two server processes isn't run; the check reads the collection after each write, so it doesn't depend on shared memory. The 300 ms wait is not tested against a slow database.

## 2026-11-29: confirmWrite per cohort, host hooks and trusted restores

- Promises: `cohorts.confirmWrite` is asked once for each cohort the requester can read that an individual will be in, in every locale a `locale: 'all'` write or a duplicate covers, every answer must be `true`, and `cohort: null` means only that the record will be in no cohort the requester can read. A hidden cohort changes neither the number of calls nor their arguments. More than 32 readable cohorts, or a value nested too deep to read, refuses without asking. When an editor leaves a hidden stored parent, cohort or birthing parent out of a write, a host `beforeValidate` hook that clears or removes it is undone, one that replaces it is refused, and a hidden parent row it changes or removes is kept. A trusted `restoreVersion` with no user is checked against what nobody can read (documented, unchanged).
- Covered by `cohort-confirm` (a `locale: 'all'` update naming two readable cohorts asked twice, either refusal refusing; a hidden cohort kept in another locale asked the same as an empty one; create, draft, bulk and validate with a cohort per locale; a duplicate asked about the cohorts of every locale it copies, and not about a hidden one; a validate body with 33 cohorts or a deep value refused without asking, and 32 asked; a cohort created with a birthing parent per locale asked once) and the new `host-hooks` (role fields, a localized cohort, a birthing parent and parent rows, with a host hook clearing, emptying, removing or replacing the value, and trusted code still able to change it).
- Gaps added: M105 to M117, all listed in the mutant script, each remove one of these rules.
- Gaps skipped (and why): clearing the noted duplicate cohorts at each create is a second guard, since every operation gets its own request. The count check for hidden parents in localized parent rows that a host hook changes has no test install with localized rows; it refuses, so it fails closed. The trusted `restoreVersion` refusal is documented only, since widening what counts as trusted was ruled out.

## 2026-11-29: keeping hidden references, restores, the context key and confirmWrite

- Promises: with access control on, a stored hidden parent or cohort is kept when left out or sent as the placeholder or empty value, and a parent row without its parent keeps its role and kind; the stored ID sent back is refused, and the validate endpoint answers the same. A restore is checked in every locale, including when the caller reuses one request for the restore and a later write; two restores of one record at once on one request are both refused, and so is a restore whose version can't be read. `onepedigreeInternal` works only on trusted operations. `cohorts.confirmWrite`, when set, is asked about every individual create, every individual update that changes parents, mode or cohort in any locale, every cohort create with a birthing parent, every birthing parent set, change or clear in any locale, and the validate endpoint. Whether it is asked, what it gets and the answer the requester sees are the same for hidden, missing and readable records, and it never gets the ID of a record the requester can't read. Only an exact `true` allows, a hook that doesn't answer in time is refused, and trusted operations never call it.
- Covered by `private-parents` (a parent row keeping its role and kind), `hidden-parent-oracle` and `cohort-readability-*` (the stored ID sent back, validate on a stored cohort), `reference-checks-*` (restore in every locale, and a write on the restore's own request), `context-isolation` (the context key with and without `overrideAccess`) and the new `cohort-confirm`, in both `hiddenRecords` modes with localized cohort and birthing parent fields: create with and without a cohort, update, joining and leaving a cohort, a `locale: 'all'` cohort change, bulk, a draft, a version restore, validate, setting, creating with and clearing a birthing parent, and a `locale: 'all'` birthing parent change all asked; a hidden cohort and no cohort asked with the same arguments and answered the same over the Local API and REST; false, `'true'`, `1`, `{}`, undefined, a resolved string, a throw, a rejection and a hook that never answers all refused the same, the last within the configured time; not asked for a rename, a cohort created without a birthing parent, a delete or trusted code. Restores of one record on one shared request: two at once both refused, a hidden value in another locale never brought back in either order or in an unheld race, an unreadable version refused with nothing changed, a write made during a restore on its request checked as an ordinary write, and one after another still working. M81 and M82 are killed by these, since a finished restore now releases its mark before any later write on the request. The documented way to find individuals by birthing parent is covered in `hidden-parent-queries` for a limited reader over REST and the Local API, with the path below the cohort refused for the same reader.
- Gaps added: M03 matches `src` again. M74 to M104 each remove one rule: a hidden ID sent to a role field, cohort, picker or parent row is refused; the keep hooks judge what the caller sent; the validate endpoint judges the sent cohort; a restore is checked in every locale; the restore mark, its lookup and the plugin's own requests; the internal flag works only on trusted operations; `confirmWrite` is asked for members and birthing parents, on creates, clears and changes in any locale, only with readable IDs, never for trusted code, only an exact `true` allows, a throw, rejection or timeout refuses, and the timeout option is used; overlapping restores and unreadable versions are refused and a finished restore releases its mark. All are killed. M51, M64 and M73 were updated to match the current code and are killed.
- Gaps skipped (and why): the mark added to child requests is a second guard behind the isolated write request, which M82 covers. Dropping delete from the isolated request fails closed. The two `noteSentData` hook registrations aren't mutated apart, because M77 removes the snapshot they feed. `confirmWrite` isn't asked on deletes. The README says a host function should only read and not rely on rollback in bulk updates; one that writes inside the same transaction isn't tested. Databases other than MongoDB aren't tested.

## 2026-11-28: reference shapes, duplicates and cohort queries

- Promises: with access control on, every parent and cohort reference written takes an ID, a populated document, null or the placeholder, in each locale, through create, update, bulk, duplicate, drafts, autosave, REST and GraphQL; any other shape, and a hidden or made-up record, get the same answer. A stored reference is kept at its own field and locale, once for each time it is stored there; in another field, picker or locale it gets the same answer as a made-up ID. Parent rows may be reordered or removed. Duplicates copy only readable references unless trusted. `locale: 'all'` reads are redacted per locale. The cohort field takes only `equals`, `in`, `not_equals` and `not_in` with readable cohort IDs (`exists` and empty in placeholder mode only); sort, distinct and paths below it are refused, on find, count, versions, REST and GraphQL. Plugin context keys a caller passes have no effect. Trusted code and full readers are unchanged.
- Covered by `reference-checks-omit` and `reference-checks-placeholder` (role fields, a localized parent and cohort, drafts with autosave) and `reference-checks-standard` (parent rows, pickers, both modes): every shape refused the same for a hidden and a made-up ID, the readable plain ID accepted, drafts, autosave, bulk, `locale: 'all'` writes kept and refused per locale, GraphQL, trusted writes, Local and REST duplicates and a trusted duplicate, `locale: 'all'` and REST draft reads, REST and Local restore of a version with a hidden cohort, the README's trusted restore of a localized version (and a trusted `restoreVersion` of it refused), a hidden parent or cohort sent in another field, picker or locale, or in more rows than it is stored in, refused like a made-up ID (birthing parent included), an editor saving back what they read in one locale and in all, reordered or with a row removed, a full reader moving a parent between fields, locales, rows and pickers, a reference whose `id` reads differently each time (getter and Proxy, create and update, one locale and all) never storing an unchecked value, seeded context on reads, duplicates and restores, and every cohort filter form both refused and allowed, including the cohort view, members and relatives. Each refusal test fails with its fix turned off. Existing tests were updated where a path below the cohort is now refused and where a host hook moved to `beforeValidate`.
- Gaps added: M56 to M73 in `scripts/mutants.mjs`, one per part (shape check, cohort existence, duplicate hooks and rows, cohort filter readability, cohort path guard, distinct field, the trusted marker, the raw read marker, the private cohort cache key, locale maps, the stored cohort on create, stored references counted by field, by locale and by count, slot locales, the birthing parent's locale). All are killed. A direct test of the parentage check on a create was added for M68, because the write check in front of it already refuses the same values. A direct test of the reference check was added for M70 and M72, because the keep step in front of it already holds a stored hidden value in its own locale. M47 is killed by an admin check of a made-up cohort on the validate endpoint. Turning the trusted comparisons alone into a truthy check is not caught, because the plugin rewrites its marker before each write; M64 covers the marker itself.
- Gaps skipped (and why): version restores of localized parent and cohort fields, and trusted `restoreVersion`, are left for a separate change; the README says to restore localized versions in trusted code by reading the version and writing its values with `overrideAccess: true`, and a test proves that way works. The cohort birthing-parent member check reads members with the requester's access, as documented. `onepedigreeInternal` stays a context key that hosts set from trusted code. No separate snapshot guard was added for a reference whose `id` changes between reads; the test shows only a checked value is stored, and stays to catch a change in Payload. Databases other than MongoDB, a real Next.js app and the Admin UI aren't tested.

## 2026-11-28: cohort readability

- Promises: with access control on, a new or changed cohort on an individual must be readable by the editor, and a hidden cohort and a made-up one get the same words and status. A stored cohort the editor can't read is kept when they save, and replacing it is refused. A cohort access check that errors counts as unreadable. A cohort the reader can't read shows no ID in reads (Local, REST, GraphQL, versions), in relatives or in pedigree responses, and the cohort view treats it as no cohort. Readers who can read the cohort, and trusted code, see it as stored. The pedigree `revision` is a string fingerprint of what that requester received, so it stays the same when only records they can't read change.
- Covered by `cohort-readability-omit` and `cohort-readability-placeholder` (the second with `filterOptions` on the cohort field, so Payload's own relationship check runs as the editor): create, update, bulk update and the validate endpoint, hidden against missing; a full reader setting a made-up cohort; the readable case; a name save, a null, the placeholder, the same ID and a parent change all keeping the stored cohort, through Local and REST; a readable or made-up replacement refused with the same words; trusted writes; a throwing access check on reads and writes; reads at depth 0 and 1, REST, GraphQL and versions; relatives and pedigree as a limited reader and as a full reader; the pedigree revision staying put when a record the reader can't read changes, moving when a visible one does, and coming back when that change is undone. Every test that checks a refusal or a redaction fails with the change turned off.
- Gaps added: M47 to M55 in `scripts/mutants.mjs` each remove one part (existence for full readers, the stored-cohort exemption, read redaction, the error rule, keeping the stored cohort, the endpoint redaction, the cohort view check, the kept-cohort field validation, the per-reader revision). All are killed by the two new files.
- Gaps skipped (and why): the validate endpoint and a save accept the stored cohort's own ID as unchanged, the same as for stored parents. Databases other than MongoDB aren't tested.

## 2026-11-28: database adapter options

- Promises: the plugin refuses to run while the MongoDB adapter's `allowAdditionalKeys` is anything but unset or `false`. The live adapter is checked at start and on every query, so a value set after start is refused from then on and answered again once it is off.
- Covered by `adapter-options`: each of `true`, `1`, `'yes'`, `''`, `null` and `0` refuses the start before the host's `onInit` runs; refusal at start with `onInit` off, with the adapter replaced by a later plugin, and with the adapter and key-value store replaced (at `onInit`, and at the email adapter); with both replaced, `onInit` off and no email adapter, the start goes ahead and every Local API and REST query is refused, twice; turning the option on after start refuses Local API and adapter queries until it is off again; the adapter's `init` refuses while it is on; an object derived from the adapter that turns it on is refused; a later plugin that hands Payload a proxy or a derived object reporting it on is refused, and so is a value that throws when read; two instances from one config are checked apart. Controls: an explicit `false` starts and answers over the Local API, the adapter and REST, and adapters without the option (or values that aren't objects) pass.
- Gaps added: M36 to M46 in `scripts/mutants.mjs` each remove or weaken one part of the check (on queries, on `init`, at checkpoints, which values count as on, reading through the prototype chain, unreadable values, caching, the object a query runs on, and checking after the config is guarded). Every one is killed by `adapter-options`. Each new test except the two controls fails with the check turned off.
- Gaps skipped (and why): an outer adapter that hands queries to a separate inner adapter instance isn't seen by the check, and is stated in the design notes. A value changed while a query is running isn't covered. Databases other than MongoDB have no such option and aren't tested.

## 2026-12-19: Payload 3.95, 3.96 and 3.97

- Promises: the peer range (`~3.92.1 || ~3.93.0 || ~3.94.2 || ~3.95.0 || ~3.96.0 || ~3.97.0`) only names minors where the full suite, the differential tests and the mutants pass. The lockfile now holds the top of the range (3.97.0, mongoose 9, mongodb 7), which clears the `mongodb` 6.x alerts in the test setup.
- Covered: typecheck and the full suite (613) on 3.95.0, 3.96.0 and 3.97.0; `scripts/mutants.mjs` on 3.97.0 (121 of 121 killed); `resolver-shape` and both differential files on 3.95.0, 3.97.0 and the lowest, 3.92.1. CI now runs the suite on the locked 3.97.0 and again with 3.92.1 installed.
- Gaps added: Payload 3.95 fixed `getLocalizedPaths`, which used to skip one segment too many after a locale code, so `lherd.en.dam` now resolves on to `dam`. The guard reads the same function, so it now treats that key like any other path to a parent field: omit refuses it, exactly as it refuses `lgrp.en.herd.dam`. `resolver-shape` and the K8 differential test now pin the old answer before 3.95 and the new one from 3.95 (`test/payload-version.ts`).
- Gaps skipped (and why): the mutants ran on 3.97.0 only, not on 3.95.0 or 3.96.0. Patches after 3.95.0, 3.96.0 and 3.97.0 are inside the range and untested.

## 2026-11-28: Payload 3.93 and 3.94

- Promises: the peer range (`~3.92.1 || ~3.93.0 || ~3.94.2`) only names minors where the full suite, the differential tests and the mutants pass.
- Covered: on 3.93.0 and on 3.94.2, typecheck, the full suite twice, `resolver-shape`, the four differential files, `scripts/mutants.mjs` and the build. CI runs the suite on the locked 3.92.1 and again with 3.94.2 installed.
- Gaps added: the mutant script had drifted from `src`. M05 matched two lines, M29 and M30 pointed at code that moved to `install.ts` or changed shape, and M28 survived. M05, M29 and M30 now match one line each and are killed. `guard-noinit-kv` is new: with `onInit` off, the key-value store replaced and no email adapter, the database start alone guards a collection a later plugin adds. M30 now removes that whole start point and this file kills it.
- Gaps skipped (and why): M28 is retired. It removed the config-time wrap on globals, which the start-time pass in `install.ts` repeats, so removing it changes nothing a test can see; M29 covers the start-time pass. Patch releases between the tested ones (3.94.0, 3.94.1) are left out of the range. 3.93.x patches after 3.93.0 and 3.94.x after 3.94.2 are inside the range and untested, as 3.92.x after 3.92.1 already was.

## 2026-11-26: hidden-parents resolver

- Promises: with access control on, a requester who can't read a parent gets the same answer for its ID and for a made-up ID on every filter, sort, distinct, join and version read; a requester who can read it still gets real answers; the guard covers collections, globals, plugin-added entities and internal collections.
- Covered: `hidden-parent-differential-{omit,placeholder}` (169 rows from the review probes r3 to r7, the `below` rows, exists rows, sort and distinct, readable-parent answers), `differential-standard-*` (standard-fields install, `__` spellings), `resolver-shape` (Payload's resolver shape), `guard-installed` (every entity kind by behavior), `guard-noinit`, `guard-limits`, and `scripts/mutants.mjs` (35 mutants, all killed).
- Gaps added: sort and distinct had no rows, so deleting the sort check survived; `below` paths with a readable ID; a plain `-name` sort; an unknown join name; a hidden field; a global reached through another collection and one a later plugin adds.
- Base-probe cases: B, C, E, G and A.validate are intended (relabeled outputs are equal); R3.cycle is a deliberate trade-off, pinned by `loop-message-*`. Older entries that quote the previous loop message are historical.
- Gaps skipped (and why): the 100-segment limit (the hop limit refuses the same keys first); `onInit` as a second install point (the database start already installs and nothing separates the two); a real Next.js route handler and a database other than MongoDB (no harness here).

## 2026-11-22: CORE_VERSION and the new app identifier

- Promises: the core exports `CORE_VERSION`, equal to its package version, so a host can record which method version made a result; the Mac app's identifier is `com.extantape.onepedigree`, and the changelog says plainly that settings and permissions reset once while files are untouched.
- Covered: `packages/core/test/version.test.ts` keeps `CORE_VERSION` equal to `package.json`.
- Gaps skipped (and why): the identifier is one line of config with no logic. A search of the app found no data stored under the identifier, so nothing can be stranded; the reset of settings is said in the changelog.

## 2026-11-11: OneOrigin brand source

Owner decision (2026-11-11): "A: send it, accept guidelines (Recommended)". Tests went from 281 to 282: Mac app 15 to 16 (`apps/desktop/test/theme.test.ts`). The rest are unchanged.

- **Promises:** `brand/oneorigin/` matches `brand/oneorigin.lock` byte for byte, and CI fails on a hand edit; `apps/desktop/src/oneorigin.css` is what `build` writes from the copy's tokens; the app's shell colors are the suite's tokens; nothing that was drawn changes color.
- **Covered:** `node scripts/oneorigin.mjs check` in CI (11 files and the built CSS). `theme.test.ts` (1 new): `--bg`, `--panel`, `--text`, `--muted`, `--border`, `--accent` and `--focus` in `app.css` equal the built `--op-` tokens in light, system dark and a chosen Dark. The script itself is tested in OnePhylogeny, where it comes from (`scripts/oneorigin.test.mjs`, 19 tests: build output, lock and check passing, a hand edit failing, the warning paths); this repo carries the same file.
- **Gaps left:** the built CSS hasn't been looked at in the running app. The check downloads the locked files from OnePhylogeny's main branch to see whether the source differs; that only warns, and until OnePhylogeny's PR lands it warns that the files aren't there yet.
- **Left out as overkill:** repeating the script's tests here; they'd test the same file.

## 2026-11-11: focus ring colour

Owner decision (2026-11-11, option A): "keep the brand orange everywhere else, but use the darker orange #a65f20 for focus rings on light backgrounds (4.6 to 1 or better). Dark mode keeps the lighter orange, which already passes." Tests went from 277 to 281: react 55 to 57 (`themes.test.tsx`), desktop 13 to 15 (`apps/desktop/test/theme.test.ts`, new). Core, studbook and payload are unchanged.

- **Promises:** `brand/README.md`, "Focus ring": light focus rings are `#a65f20` and pass 3:1 on every light background (WCAG 2.2 1.4.11, 2.4.13); dark rings stay `#e7a066`; the brand orange stays for everything else.
- **Before and after (focus colour on the background it sits on):** light, toolbar and quick-view buttons: `#cf8137` 3.07:1 on the white card, now `#a65f20` 4.91:1. Light, a focused person in the chart: the default theme's selection colour `#f0b35a`, 1.86:1 on the white card, now 4.91:1 (4.83:1 on Terracotta's `#fffdfa`; 3.55:1 on Midnight's `#161a22` when the system is light). Light, studbook controls: the `#2563eb` fallback, 5.17:1 on white, now 4.91:1, in the family's colour. Light, Mac app controls: the browser default, now 4.91:1 on the page and fields, 4.62:1 on the panel (`#f7f8fa`). Dark, unchanged: `#e7a066` 7.98:1 on the dark card (`#161a22`), 8.37:1 on the app page, 7.82:1 on the panel, 7.11:1 on fields.
- **Covered:** `themes.test.tsx` (2 new): the stylesheet's light `--op-focus` is `#a65f20` and dark `#e7a066`; the light ring passes 3:1 on every light preset's card, and both rings pass on Midnight; every `:focus-visible` outline or stroke uses `var(--op-focus)`, and no fixed `#cf8137` is left. `apps/desktop/test/theme.test.ts` (2 new): `--focus` is `#a65f20` in light with the accent still `#cf8137`, `#e7a066` in both dark blocks, 3:1 or better on page, panel and fields in each; a chosen appearance sets `--op-focus`; app controls use `var(--focus)`.
- **Gaps left:** not looked at in the built app or a browser; the ratios are computed from the CSS. An explicit light preset on a dark system (a host passing `theme="classic"` while the system is dark) gets the dark ring, `#e7a066`, on a white card: 2.18:1, up from 1.86:1 before. The Mac app avoids it by choosing Midnight in dark and setting `--op-focus` for a chosen appearance; a theme token for focus would fix it for every host, and is a bigger change to the theme format.
- **Left out as overkill:** a rendered test per focusable control. They share the rules the test reads.

## 2026-11-11: a recorded parent who is also a candidate

- **Promise (asked for by OneLineage):** in the `both` view, a man recorded as the legal father who is also a DNA candidate reads as one person, not two.
- **Covered** (`packages/react/test/uncertain.test.tsx`, 2 tests): it already held. Both occurrences carry the same `data-individual`, are marked repeated (the repeat marker and "repeated" in the spoken name), and selecting him selects both. No code change was needed.

## 2026-11-11: parent kinds

The optional `kind` on a parent link and the `parentLinks` projection option. Tests went from 236 to 275: core 86 to 109, react 46 to 53, studbook 45 to 49, payload 46 to 51. Desktop is unchanged (13).

- **Promises:** documents without kinds normalize, validate, project and render exactly as before; no kind means biological; every calculation follows biological links only, through `biologicalParents`; two biological links in a single role are a notice, and a biological plus a non-biological link to one parent is the existing duplicate-parent error; views draw non-biological links dotted, labelled and spoken by kind, in three modes; a hidden parent on a kind-bearing link is redacted as before.
- **Covered** (`packages/core/test/parent-kinds.test.ts`, 23 tests): exact serialized output for a document without kinds, and null or empty kinds giving the same; kinds kept, non-text refused with its path; the JSON Schema entry; the helper (every built-in kind, an unknown one, null, and the same array back when nothing is filtered); siblings, relationship paths, common and repeated ancestors identical with every link marked biological, and identical for the foster-dam fixture and the same document without the foster link; reproductive structure and GEDCOM export ignore the foster link; validation: the foster-dam fixture is clean, the new notice and where it doesn't fire (legal beside biological, generic roles), the duplicate-parent message, a legal father beside or among an uncertain father slot, a cohort with a foster dam, a cycle through a legal link; views: all three modes identical to the default across twelve views without kinds, the `kind` on edges and layout, `biological` and `recorded` membership, the inbreeding and relationship views following biological links in every mode, Ahnentafel numbering and its notice, link wording. (`packages/studbook/test/parent-kinds.test.ts`, 4 tests): F and MK unchanged without kinds (Opal's F = 1/16) and with every link marked biological; the foster link changes no F, kinship, MK, GD, FGE or founder number; PMx writes only biological sire and dam; studbook rows and genetics match the document without the foster link. (`packages/react/test/parent-kinds.test.tsx`, 7 tests): byte-identical markup in every mode without kinds; one dotted connector with its visible kind label and its own dash pattern; the spoken text on the connector and the parent node; the three modes; the explorer's focusable node, quick view and mode chooser, which only shows when asked for. (`packages/payload/test/parent-kinds.test.ts`, 5 tests, real Payload on in-memory MongoDB): the kind is stored; a hidden legal father is `{ private: true }` with role and kind in plain REST reads, an anonymous placeholder on a legal edge in the pedigree endpoint and private in the relatives endpoint, with its ID nowhere; the Father picker shows and replaces the biological father and keeps the legal row.
- **Gaps left:** not looked at in a browser: whether the round dots read well on real layouts and themes, and where the kind label sits on crowded connectors. No VoiceOver run. `hiddenRecords: 'omit'` with a kind-bearing hidden parent isn't tested separately: it drops the row by the same code path the existing omit tests cover. GraphQL reads of the new `kind` field aren't tested. CSV and GEDCOM import don't read kinds (GEDCOM's adopted and foster families are still kept as data), and GEDCOM export writes biological families only. `validateParentageChange` and the payload write checks treat a kind-bearing link like any other for cycles and duplicates, by design; core genetics (`checkOffspring`, `carrierFromOffspring`) take the parents a caller gives it, so a caller must pass biological ones; nothing in this repo calls them with pedigree parents yet.

## 2026-11-11: uncertain parents as alternative branches

The opt-in `uncertainParents: 'branches'` projection option. Tests went from 220 to 236: core 77 to 86, react 40 to 46, studbook 44 to 45. Payload and desktop are unchanged.

- **Promises:** the default draws exactly as before; visible candidates become real, linkable parent occurrences on dashed, labelled connectors; private candidates are only counted, never named, linked or drawn; the remainder is one placeholder; slots without visible candidates and shared WILD/UNK keys look as by default; candidates' ancestry isn't followed; spoken names give role, chance and basis; nothing is calculated from it.
- **Covered** (`packages/core/test/uncertain-views.test.ts`, 9 tests): the default and `'placeholder'` give identical projections across seven views with no new fields; 2 visible + 1 private + remainder gives two candidate occurrences, a private placeholder ("1 private, 25%") and a remainder ("other, 5%"), with uncertain edges whose chances add to 1; the private candidate appears nowhere the view adds; a candidate who is also a known ancestor is still expanded there, in separate and merge modes, and its own parents aren't drawn as a candidate; a slot of only private or missing candidates and a shared WILD1 project identically in both modes; maternal and paternal lines keep their role; layout carries the marks only in branches mode; candidate wording; the document is unchanged after projecting. (`packages/react/test/uncertain.test.tsx`, 6 tests): byte-identical default markup; four dashed connectors marked `data-uncertain` and `data-branch` with "70%", "5%", "20%", "5%" labels; candidates link and placeholders and the private candidate never do; spoken names for candidates and both placeholders; only-private slot unchanged; the explorer's quick view for a candidate. (`packages/studbook/test/kinship.test.ts`, 1 test): kinship, F, MK, GD, FGE and founders are identical after projecting in either mode, and the document is unchanged. Kinship shares no code path with the projection, so this guards against a projection that changes its input.
- **Gaps left:** not looked at in a browser, so how the branches and their labels sit on real layouts, and whether labels overlap in crowded generations, is unchecked. The fan chart gives candidates segments but has no connectors, so its chances are only in spoken names; the Ahnentafel ignores uncertain parents in both modes. No VoiceOver run. No contrast measurement of the label colour beyond reusing the sublabel colour.

## 2026-11-11: basis on uncertain parents

- **Promise:** `basis` is display only, optional, and changes nothing for documents without it.
- **Covered** (`packages/core/test/uncertain-views.test.ts`, 2 tests): kept by the normalizer, carried to the placeholder and its sublabel; absent when not recorded.
- **Gaps left:** the JSON Schema entry is covered by code reading only.

## 2026-11-11: foreign companion files and temporary-file cleanup in the desktop app

Closes the two desktop gaps left by the full audit of 2026-11-10. Desktop tests went from 5 to 13, the repo from 210 to 218. The packages are unchanged.

- **Fixed: a file at `<family>.companion.json` that isn't a companion was replaced on the next save.** Before writing a companion, the app now reads what's there; anything that isn't valid JSON in the companion format, or can't be read, counts as foreign and is never overwritten. Opening the GEDCOM warns about it (a non-JSON file there used to make opening fail). Saving refuses with `ForeignCompanionError`, says why in the status line (now a `role="status"` region), and asks whether to keep the extras in another companion file. That file must sit beside the GEDCOM, because a companion names its GEDCOM by file name only, and opening it brings the extras back. A chosen file that isn't a companion, the GEDCOM itself included, is refused the same way. Tests (`files.test.ts`, 6): non-companion JSON and non-JSON are left byte for byte, a foreign file that appears after opening is still refused, saving elsewhere keeps the foreign file and reopens the extras, a chosen GEDCOM or other folder is refused, and a companion the app wrote is still replaced.
- **Fixed: a failed rename left `<file>.tmp`.** A failed write or rename now removes the temporary file and reports the original error unchanged, as the OnePhylogeny CLI store has done since 2026-11-09. If removing fails too, the error says so and names the file, with the original as its `cause`. The capabilities grant `fs:allow-remove` (`files.test.ts`, 2 tests).
- **Gaps left:** Tauri's file calls and dialogs are mocked. The "Choose a file…" prompt in `App.tsx` isn't tested, since the app has no component tests; it's a thin wrapper over the tested `saveProject`. A real save in a built app, and how VoiceOver reads the status line, need a check by hand.

## 2026-11-10: screen-reader review of the studbook table and uncertain-parent placeholders

A code-level review, not a run with a screen reader.

- **Fixed:** the MK and F sort buttons showed "MK" and "F" but were named "Sort by Mean kinship" and "Sort by Inbreeding", so voice control couldn't use the visible words (WCAG 2.5.3). Names now include both. `studbook.test.tsx` checks that every sort button's name contains its visible text.
- **Checked and fine:** the table has a caption and a labelled, focusable scroll region; the search has a label and a hint; sort state is on the header (`aria-sort`); dashes carry visually hidden words ("Not shown to you", "None recorded"); private rows say what they are; the count is a status. Placeholders carry their candidates and chances in their names; they're never links; in the explorer they can be selected to read them, by design (#21), and offer nothing to open.
- **Gaps left:** no VoiceOver or NVDA run yet, and no automated contrast check of the dashed placeholder border. The count announces on every keystroke, which some may find chatty; left as is until someone uses it.

## 2026-11-10: full audit

Scope: every package and the desktop app, against the README, the invariants (I1 to I7), `studbook.md`, `decisions.md` and the dated audits below. No coverage output exists in the repo, so this maps promises to tests by reading them. Tests went from 206 to 210: studbook 42 to 44, desktop 3 to 5. Core (75), react (40) and payload (46) are unchanged.

### Fixed in this pass

- **The studbook endpoint gave a member the population summary when the only animals they couldn't see were private ones.** `seesAll` was worked out over non-private animals only, so a member whose own animal was the only public one got GD, FGE and the founders. GD is 1 − mean MK, so with their own MK they could work out the private animal's MK. That breaks the owner's rule of 2026-11-10 (a member sees their own animal's numbers only). `geneticsVisibleFor` is now asked about private animals too, and the summary appears only if every answer is yes. Private rows stay `{ private: true }` either way, and the coordinator still gets the summary. Test: `payload.test.ts`, "gives no population summary when the only animals a member can't see are private ones". It failed before the fix (`size: 2, meanKinship: 0.25` came back). The studbook package is unpublished, so no released version has this bug.

### Covered

- **Invariants I1 to I7** each name passing tests in [scientific-invariants.md](architecture/scientific-invariants.md).
- **Private parents and hidden records in the Payload plugin:** plain REST, GraphQL and Local API reads, writes that keep or refuse a private parent, the loop check that can't reveal a private animal, private offspring and cohort members left out of lists and counts, and `hiddenRecords: 'omit'` (`private-parents.test.ts`, `private-parents-omit.test.ts`, `mapped.test.ts`). Uncertain parents are never served by the main plugin (`uncertain-parents.test.ts`).
- **Who sees genetics and exports in the studbook:** private animals counted but never named (as a row, parent, MULT candidate, founder or holder), 404 alike for no access and no studbook, genetics per `geneticsVisibleFor`, the summary only for readers who may see every animal's numbers, PMx only for `canExport`, and any callback that throws or answers anything but `true` counted as no (`studbook/test/payload.test.ts`).
- **Numbering:** hidden animals' numbers never reused or named, 403 and 404 refusals, and the race (`payload-numbers.test.ts`).
- **The studbook table:** a private animal is a placeholder, never matches a search, and stays in the count (`react/test/studbook.test.tsx`).
- **Files that must not be lost or changed:** a GEDCOM is never changed (I5), saves are atomic and a failed write leaves the old file (I6), and a changed GEDCOM is noticed (`apps/desktop/test/files.test.ts`, Tauri mocked).

### Gaps added (with the tests)

- **The population-summary leak above** (`studbook/test/payload.test.ts`, 1 test).
- **A PMx request for a studbook the platform gives nothing for** gets 404 and no file, even from someone allowed to export (`studbook/test/payload.test.ts`, 1 test).
- **Desktop: a JSON project keeps every animal, parent and display setting through a save and reopen.** Nothing tested the round trip before (`files.test.ts`).
- **Desktop: an imported spreadsheet is never saved over.** The project has no path, so saving asks where, and cancelling writes nothing (`files.test.ts`).

### Gaps left

- **A file named `<family>.companion.json` that isn't a companion is replaced on the next save.** The app treats it as missing and starts a fresh companion. The name makes a clash unlikely, but refusing or renaming instead is a behaviour change for the lead, not an audit.
- **A failed rename leaves `<file>.tmp` beside the chosen file** (desktop). The old file is safe and the error is shown. Minor.
- **If `holderLabel` throws, the studbook request fails** with a server error instead of leaving the holder out. Nothing leaks, so this fails closed, but the whole page is lost. Worth deciding with the platform.
- Still open from earlier audits: the Admin pickers with a private parent haven't been seen in a browser; `/versions` reads aren't covered; a simultaneous renumber race isn't tested on its own; the studbook endpoints haven't run inside the platform; the `.ped` file hasn't been loaded into PMx; and there's been no full keyboard and screen-reader audit of the React package.
- The desktop app's dialogs and file calls are mocked. Saving on a real disk is only checked by hand.

### Left out as overkill

- Payload's own internals, such as relationship validation and admin rendering.
- How good a layout looks, which the playground gallery checks by eye.
- The playground app, which is a demo.

## 2026-11-10: uncertain parents stay out of the main plugin

- **Promise:** MULT candidates name other animals, and only the studbook endpoint serves them, with private candidates counted but never named. The main plugin has no step that would drop candidates a reader can't see.
- **Covered now:** `packages/payload/test/uncertain-parents.test.ts` shows the main plugin's mapping leaves stored `uncertainParents` and their candidates out, with parent arrays and with role fields. It passed on the current code: no fix was needed.
- **Gap kept:** if the main plugin ever serves uncertain parents, it needs candidate redaction and real-Payload tests for it. This test has to change in the same PR.

## 2026-11-10: studbook numbering endpoints

`packages/studbook/test/payload-numbers.test.ts` (6 tests) runs on a real Payload with an in-memory MongoDB and made-up animals:

- the next permanent number, a T number, a given unused number, and the next after it;
- **hidden animals:** a number held by an animal the reader can't see is never given, and the response doesn't name that animal;
- **refusals:** a reader without write access to the number collection gets 403; anonymous readers, private animals and unknown animals get 404; a malformed number gets 400; a taken number, or an animal already numbered, gets 409;
- renumbering confirms a T number, keeps old numbers, refuses an old or taken number, notes a changed permanent number, and refuses a reader without update access;
- **race:** two animals numbered at the same moment get different numbers, and no number ends up on two animals;
- no renumber endpoint without `oldNumbersField`.

Gaps left: a simultaneous renumber race isn't tested separately (it uses the same check as numbering). Not run inside the platform yet; its wiring gets its tests there.

## 2026-11-10: studbook endpoint for Payload

`packages/studbook/test/payload.test.ts` (9 tests) calls the endpoint handler with a stand-in request; it reads no database, because the platform's `source` does that:

- **privacy:** a private animal is counted (population size) but appears only as `{ private: true }`. Its number, IDs, its use as a parent ("Private") and as a founder (counted, unnamed), and its holder code are all absent from the response;
- **refusals:** 404 alike for a reader the platform gives nothing, an anonymous reader and a studbook that doesn't exist;
- **genetics:** the coordinator sees every animal's MK, F and Known plus the population summary; a member sees only their own animal and no summary;
- **fails closed:** `geneticsVisibleFor` or `canExport` that throws, or answers a truthy non-`true`, is a no;
- **rows:** both IDs, parent codes (number, MULT, WILD, UNK for a parent with no record), holders only through `holderLabel` (per reader, left out without it), studbook order;
- **MULT candidates:** listed with probabilities; private and unrecorded candidates counted, never numbered (added in a follow-up PR, 1 test);
- **PMx:** the coordinator gets the `.ped` file with holder names and an attachment name; a member and an anonymous reader get 403;
- 400 for an unknown format, 422 for a pedigree the analysis refuses.

Gaps left: not run inside a real Payload app yet. The platform's wiring (`source` reading with `overrideAccess: false`) gets its tests there. The numbering endpoints aren't built.

## 2026-11-10: uncertain parents in the views

`packages/core/test/uncertain-views.test.ts` (6 tests) and `packages/react/test/uncertain.test.tsx` (3 tests):

- one placeholder per uncertain slot, linked to the child by role, never followed further, and candidates are listed on it, not drawn as parents (I7);
- visible candidates with their chances, private candidates only counted (the placeholder names nothing private), and the unrecorded remainder;
- a shared WILD1 is one placeholder identity for clutchmates and says so; maternal and paternal lines keep only their role;
- documents without uncertain parents project exactly as before; placeholders lay out like any node; a placeholder never takes a real individual's ID;
- React: drawn by kind (`data-uncertain`), candidates in the spoken name, and **never linked**, in the static view or the explorer (with a control showing a real animal still links).

Gaps left: the payload plugin doesn't store or serve `uncertainParents` yet. When its studbook module does, it must drop candidates the reader can't see, with a test, as for known parents. Fan and Ahnentafel numbering ignore placeholders by design. Left out as overkill: candidates' own ancestry, which isn't drawn.

## 2026-11-10: studbook table

`packages/react/test/studbook.test.tsx` (6 tests) covers what the table promises:

- both IDs and old numbers on every row (decision 2026-11-09);
- search by studbook number, old number, Registry ID or Animal ID;
- **privacy:** a private animal is a placeholder with no number, ID or name in the markup, never matches a search (by its number, Registry ID or Animal ID), and stays in the count whether or not "living only" is on, so the filter doesn't reveal its status;
- MK and F shown only where given, "Not shown to you" elsewhere, the pedigree-based note, and no genetics columns at all when nothing is given;
- sorting by number (permanent, then T), mean kinship and birth, unknowns last, with `aria-sort`;
- opening an animal from its number; the labelled scroll region and caption.

Gaps left: no screen-reader pass yet (the same accessibility gap as the rest of the React package). Who may see genetics or private animals is decided by the payload plugin, and gets its tests there.

## 2026-11-10: studbook numbers

`packages/studbook/test/numbers.test.ts` (12 tests) covers each numbering rule in docs/architecture/studbook.md:

- format: permanent numbers are digits with no leading zero; temporary are T and digits (both checked with bad cases);
- the next number continues past every number ever used, old ones included, compares as numbers, and counts permanent and temporary apart;
- renumbering keeps the old number, takes a given unused number (a regional book using the international one), and refuses a used, retired or malformed number without changing the animal;
- changing a permanent number gives a notice, and that number is never given again;
- a whole-book check finds malformed, duplicate and reused numbers, and reports gaps only as a notice.

Gaps left: storing numbers per (studbook, animal) and logging who renumbered belong to the payload plugin, and get their tests there. Left out as overkill: permanent numbers above 2^53, which the gap check skips.

## 2026-11-10: PMx export

`packages/studbook/test/pmx.test.ts` (7 tests) checks the writer against the PMx manual's format:

- the header lines and studbook order;
- known parents, sex codes, flags, dates and both IDs;
- a MULT sire with `*SIRE` lines;
- a shared clutch father;
- `*MOVE` lines through birth, transfer and death, and an open stay closed as alive;
- holder names only through `holderLabel`, and refusal of `;` and `:` and of role-less parents;
- estimate codes.

Gap: not yet loaded into PMx itself, which runs on Windows and isn't available here.

## 2026-11-10: studbook kinship

`packages/studbook/test/kinship.test.ts` (7 tests) checks the maths against textbook values:

- inbreeding from full-sib (0.25), half-sib (0.125), parent-offspring (0.25) and first-cousin (0.0625) matings;
- gene diversity 1 − 1/(2N) and FGE N for N unrelated founders;
- mean kinship including self;
- a MULT parent by expectation, with the unknown remainder;
- a shared unknown parent making clutchmates related;
- founder shares and the unknown share summing to 1;
- refusal of more than two parents, cycles and an unknown population member.

Gap: not yet compared with a real PMx run on the same data, which needs PMx and a real studbook. The kinship matrix is n² in memory, which is fine for thousands of animals and noted for larger ones.

## 2026-11-10: uncertain parents

`core.test.ts` ("uncertain parents", 5 tests) covers what the field promises:

- **Candidates and probabilities are kept**, and documents without them are unchanged.
- **An explicit unknown and an unknown remainder are valid.**
- **Candidates are never counted as parents.**
- **Each inconsistency is refused**, with its own code.
- **Malformed input is refused when reading.**

Gap: CSV and GEDCOM can't carry candidates yet, and no test claims they do.

## 2026-11-09: identifiers beside names

**New tests:** the name and identifier format, and its fallbacks when one is missing, normalization, and node width (`views.test.ts`); the visible and spoken name, and no identifier on a placeholder even when the source data has one (`render.test.tsx`); and in Payload, the identifier per requester (the keeper sees their studbook number, others the registry ID), the private parent's ID absent for readers who can't see it and present for its owner, and relatives carrying identifiers (`private-parents.test.ts`, identifiers beside names).

## 2026-11-09: tree shapes for the demo tour

The demo will show line breeding, a backcross, half-siblings and several generations, and a private ancestor. These were rendered in every view and checked by eye in the light and dark themes (headless Chrome screenshots of the playground gallery).

- **Covered:** each shape is in the layout test (no overlapping nodes, deterministic positions, every view and orientation). The backcross was already there (`reptileBreeding`).
- **Fixed in this pass:** a private placeholder's label was cut off. **New:** a test that it's sized for its text (`views.test.ts`), and that it's marked `data-private` and drawn as "Private record" (`render.test.tsx`). Both failed before.
- **New:** the plugin never writes parent terms or the pedigree settings (`private-parents.test.ts`, parent terms and settings). The brief reported an overwritten maternal label; the cause was the host's seed.
- **Left by eye only:** how good a layout looks can't be tested by a rule. The gallery is the check.

## 2026-11-09: saving past a private parent with filterOptions (alpha.17)

alpha.16's tests saved a record with a kept private parent, but their parent fields had no `filterOptions`. On a host with the multi-tenant plugin they do, and Payload then validates each parent with the editor's access, so the save was refused. The setups in `private-parents.test.ts` and `mapped.test.ts` now put `filterOptions` on every parent field, as that plugin does. 4 tests failed without the fix: saving what you read, an empty picker or missing row, changing another parent, and the dam/sire save.

**New:** `filterOptions` still apply to every parent the plugin didn't keep (still applies the field's own filterOptions …), and a parent the editor can't read is still refused when it's new to the record (REST writes check readability …).

## 2026-11-09: private parents in plain reads (alpha.16)

A hosted site found that a plain REST read of a public animal returned its private mother's ID, to anyone. The audit of 2026-11-08 covered the pedigree endpoints but not the collection's own reads, and its write tests all used the Local API with `overrideAccess: false`. That hid a second bug: REST, GraphQL and the Admin leave `overrideAccess` unset, and the plugin counted that as trusted, so the readability and loop checks never ran there.

### Covered now (`packages/payload/test/private-parents.test.ts` unless named)

| Promise | Test |
| --- | --- |
| **New:** a private parent's ID never appears in a plain read, for anonymous readers or an unrelated member: REST single at depth 0 and 1, REST list at depth 2 through a populated parent, Local API with access control | REST, single …; REST, list …; an unrelated signed-in member …; Local API with access control |
| **New:** the same over GraphQL, where the parent is `null` | GraphQL: the private parent is null … (it passed before the fix too: Payload's resolver already returned null) |
| **New:** the private parent's owner and admins still see it; trusted server reads are unchanged | the private parent's owner and admins see it; trusted server reads … |
| **New:** saving what you read, an empty picker or a missing row keeps the private parent; other parents can still change | keeps the private parent when the keeper saves what they read …; treats an empty Mother picker …; lets the keeper change the parents they can see … |
| **New:** replacing a private parent is refused | refuses replacing the private parent with another |
| **New:** REST updates and creates refuse a parent the editor can't read; the owner may | REST writes check readability … |
| **New:** the same with role fields (dam/sire) | `mapped.test.ts`: plain reads give a placeholder for a private dam or sire … |
| **New:** with `hiddenRecords: 'omit'` the parent is left out, and saving keeps it | `private-parents-omit.test.ts` |

11 of these failed before the fix. The pedigree endpoints' own tests still pass: they read stored IDs internally and draw their own placeholders.

### Gaps left

- **The Admin UI itself** (how the edit form shows a `{ private: true }` value in the Mother/Father pickers) hasn't been seen in a browser. The tests send what the Admin sends: the document as read, back as the update. It needs a look on a test site.
- **Versions and drafts** (`/versions` reads) aren't covered: the plugin's collections don't enable versions, and a host that does should check them.

## 2026-11-08: first audit

Scope: every package and the desktop app, with the Payload plugin's access rules first. Coverage numbers weren't collected; this maps promises to tests by reading them.

### Where the promises are

- Invariants I1 to I6 in [scientific-invariants.md](architecture/scientific-invariants.md). This audit added the test for each.
- The Payload plugin's security rules (spec §42.4), listed below.

### Payload plugin: access and data (always covered)

| Promise | Test (`packages/payload/test/mapped.test.ts`, security) |
| --- | --- |
| A private animal is "not found" to the public, in the pedigree and in relatives | denies a private animal to the public |
| A private parent of a public animal shows as an anonymous placeholder: no ID, name or link | discloses nothing about a private parent |
| Private offspring and cohort members don't show in lists or counts | does not reveal private offspring or cohort members |
| Traversal depth and size are capped, whatever the request asks | bounds excessive traversal requests |
| Users without update access can't edit, or use the validate endpoint | refuses edits by users without update access |
| An unreadable parent is refused with the same message as a missing one | rejects a parent the editor cannot read |
| **New:** that stays true even when the private parent would make a loop | answers the same for a private parent as for one that does not exist |
| **New:** a related animal the reader can't see is ignored in the relationship view | ignores a related animal the reader may not see |
| A recorded parent can't be deleted (restrict policy), or is detached cleanly (detach policy) | refuses to delete a recorded parent; `managed.test.ts` detaches references |
| Two concurrent edits can't together form a loop | commits at most one of two concurrent edits |

### Fixed in this pass

- **The loop check revealed private records.** It ran with full access over every proposed parent, including ones the editor can't read. An editor could propose a private animal as a parent and learn from "this parent already descends from the individual" that the animal exists and descends from theirs. A made-up ID gave only "does not exist or you cannot access it". Loops are now checked only among parents the editor can read. The others are already refused as unresolved, so a loop still can't be saved. The test failed before the fix.
- **The desktop app had no tests.** Tests now show that saving a GEDCOM project writes only its companion file and leaves the GEDCOM unchanged (I5), that saves are atomic (I6), and that the app warns when a GEDCOM changed since its companion was saved. The Tauri file calls are mocked.

### Gaps left

- **Accessibility of the React package.** Rendering, themes, the explorer and spoken names (alpha.13) are tested, but there has been no full keyboard and screen-reader audit. That's a separate job.

### Left out as overkill

- Payload's own internals, such as relationship validation and admin rendering.
- The playground app, which is a demo.

## 2026-11-26: hidden records in the parentage and cohort checks

Promises: the parentage check and the cohort check give the same answer with or without a record the requester cannot read; a hidden birthing parent never shows in a cohort read or filter; each write carries its own access mode.

Covered (`packages/payload/test/hidden-parent-oracle.test.ts`, `operation-isolation.test.ts`), each run both ways, with the refusals that must stay:
- A hidden birthing parent, a made-up ID, a hidden or missing cohort and hidden members all give the same reply. A visible conflict and trusted server code are still refused.
- A host hook that writes with access overridden on the same request, on individuals and on cohorts, does not turn the checks off for the outer write.
- A cohort's hidden birthing parent shows as a placeholder on single and list reads, is kept when an editor saves the cohort, can't be replaced, and can't be probed with a filter.

Accepted and documented (README): the loop check walks descendants with full access but reports only through readable parents; the restrict-mode 409 on deleting a recorded parent does not depend on whether children are readable.

Skipped: live REST and GraphQL requests for the cohort redaction (the Local API path runs the same hook; the individuals' redaction is covered over both).

### 2026-11-26 round 4: queries from other collections, other paths and joins

Promise: a hidden parent can't be probed through queries.

Covered (`packages/payload/test/hidden-parent-queries.shared.ts`, run in `omit` and `placeholder` modes), each with hidden vs made-up IDs giving the same answer:
- A collection other than the individuals and cohorts filtering or sorting by `animal.dam`, `animal.sire`, `animal.clutch.mother`, and counting by them (REST); `animal.dam.name` refused even with a readable ID.
- `mate.dam`, a parent field reached through a relationship that is not a parent field.
- REST and Local API joins: `joins[members][where][dam]`, `joins[kids][where][sire]` and join sorts; GraphQL join filter and a GraphQL filter through another collection.
- The operator allow-list: `greater_than`, `greater_than_equal`, `less_than`, `less_than_equal`, `like`, `contains` and `all` are refused on a parent field with a readable ID, on three collections.
- Readable parents still work, and so do ordinary fields and sorts.
Mutants (guard code changed one way at a time) that the suite kills: no `version.` stripping, no `below` check, no count, no distinct, no sort, `exists` always allowed, no update or delete, other operators allowed, no ID check, no relationship walk, no joins, no join sort, no join where, no join field map. One survives on purpose: dropping the explicit cohort path, because the relationship walk reaches it anyway.

Still not covered: a real Next.js GraphQL handler, a parent ID held in a plain text or JSON field (the guard follows relationship and join fields only), and block or array fields holding relationships beyond the dotted-path walk's reach. The README says so.

### 2026-11-26 round 5: long paths, later plugins, odd operands

Covered (same shared file, both modes): paths of 8, 9 and 12 hops on find, count, sort and Local find; a collection added by a plugin after OnePedigree (filter, count, sort); object operands without an ID in `in`, `equals` and `not_in`, and a 1001-item Local list ending in one; `exists` on the individuals, cohorts, a related collection and a later one (mutant "exists always allowed" is now killed by two tests). Mutants killed: depth limit returns null, empty-operand check removed, late guard removed, `exists` always allowed.

Not covered: a database other than MongoDB, and a real Next.js handler.

### 2026-11-26 round 6: double underscore paths

Promise: a hidden parent can't be probed through a `__` spelling of a path.

Covered (`hidden-parent-queries.shared.ts` and `hidden-parent-underscore-standard.shared.ts`, both modes), hidden vs made-up IDs giving the same answer: `__` in REST filters, counts and sorts (role fields, other collections, a later plugin's collection, mixed `.` and `__`); versions, REST join filters and sorts, bulk PATCH and DELETE; Local find, count, countVersions, update, delete, joins and distinct; GraphQL filters, count, sort; `exists` through `__` only with placeholders; on a standard-fields install, `parentage__parents__individual`, `parentage__mother` over REST, count, sort, versions, bulk, Local and GraphQL; a placeholder-shaped operand with extra keys. Readable IDs and ordinary `__` fields still work.

Not covered: a real Next.js handler, and a database other than MongoDB.

### 2026-11-26 round 7: nested filters on relationships

Covered (`hidden-parent-queries.shared.ts`, both modes), hidden vs made-up IDs giving the same answer: `herd[contains][dam|sire|clutch.mother|mate.dam][equals]` on find, count, versions (`version.herd`), bulk PATCH, `or`/`and` nesting, `in`, `not_equals`, and `exists` (only with placeholders); Local find, count, countVersions and update; readable IDs and ordinary inner fields still work; a join filter on a parent field is still refused.

Not covered: a real Next.js handler, and a database other than MongoDB.

## 2026-11-27: first query on a late collection

Promise: when a later plugin replaces the database adapter and `onInit` is off, a query on a collection that plugin added can't tell a hidden parent from a made-up id, even as the first operation of the process.

Covered: `guard-late-install-first-query-{find,count,sort,distinct}.test.ts` (one start each, seeded through the adapter so no guard hook has run; asserts the guard is absent before, the hidden and made-up answers are identical and are a refusal, and the guard is present after). All four failed on a9b7b69 and pass now. The full payload package suite passes (224 tests).

Gaps skipped (and why): a late global's versions and a join from a late collection as the first operation (the same trip point, not exercised; each needs its own start); the admin permissions request before install (refused once, by design).

## 2026-11-27: configured collections and refusal clean-up

Promise: a hidden birth parent is never read out of a cohorts collection that a later plugin added, dropped or replaced; the plugin refuses instead. Refusal tests leave no temp folders behind.

Covered: `guard-configured-collections.test.ts`: a missing cohorts collection throws at config time; a later plugin adding it is refused in a normal start and with the adapter replaced and `onInit` off; a later plugin dropping it, or replacing the cohorts or individuals collection, is refused at start; in the replaced-adapter start, a replaced cohorts collection makes the first guarded operation (and the next) refuse; `assertResolverGuards` throws for each configured slug that isn't running. The round 1 `late-cohorts` probe now gets a refused start. `differential.fixture.ts` removes its uploads folder when the start throws, so `guard-late-install-locked` and `guard-resolver-copy` no longer leave one; checked by comparing the temp folder before and after two full runs.

Gaps skipped (and why): a read of a replaced individuals or cohorts collection as the very first operation in the replaced-adapter start (no plugin code runs there, so there is nothing to test; the README states the limit); the Admin permissions request refused once in that start mode (by design, stated in the README, not exercised through the Admin panel).

Round 2 (key-value store as install point): `guard-late-install-kv.test.ts`, with the adapter replaced and `onInit` off: a later plugin that overwrites the individuals' read access and adds a collection gets the same refusal for a hidden and a made-up id, twice; a replaced cohorts or individuals collection and a frozen late collection refuse the start; with no store set, Payload's default store, its `payload-kv` collection and the guard on it are there at start and it reads and writes; a host's in-memory store works and still refuses a replaced collection; with a later plugin replacing the store too, the host's email adapter refuses the start; a late collection has the guard before the first operation, and that query gets the same answer for a hidden and a made-up id. All seven failed on 9e7ea53. The `first-query` tests and the replaced-collection case in `guard-configured-collections.test.ts` now replace the store as well, so the first-operation fallback stays covered for the case that's left. `helpers.ts` now gives each start its own getPayload key, because a second start in one file got the first, stopped instance back.

Gaps skipped (and why): a later plugin that replaces the adapter and the store, with no email adapter and `onInit` off (no plugin code runs there, so there is nothing to test; the README states the limit); the Admin permissions request refused once in that case (stated in the README, not exercised through the Admin panel). `guard-late-install-fails-after-start` failed once under load in review; the cause wasn't clear from the code, so it's unchanged. A later `afterRead` hook that reads the record again with `overrideAccess: true` (round 2 `hook-append` probe) still shows the hidden parent: that is host code that bypasses access on purpose, so it's stated in the README as the host's to avoid, not tested.

## 2026-11-27: guard checked against the running config

Promise: the guard holds for whatever config Payload is running, including one a dev reload builds by running every plugin again, and a query on a config that hasn't been checked is refused. A host's key-value store keeps its own members.

Covered: `guard-live-config.test.ts`, which rebuilds the plugin with `buildConfig` before each `reload()`: a normal start reloads without error, the late collection has the guard again, a hidden and a made-up id get the same refusal and a hidden dam reads as null, before and after; the same with the adapter replaced and `onInit` on, and with an `onInit` that doesn't chain; with the adapter and store replaced, `onInit` off and the individuals' read access overwritten, the field trip point refuses the first filter alike for both ids, before and after a reload; a reload whose new config lost the redaction throws, and every query after it is refused, overrides included; a config put in place without any start hook is refused at the adapter, and is guarded after that; a store given as a class instance keeps its prototype getter, its private state and one `init` call. A limit test pins the case the README states. Six of the eight failed on 9329bba (the lost-redaction case and the limit pass on both). Every earlier security test is unchanged and passes.

Gaps skipped (and why): a later plugin that replaces the adapter and the store and overwrites the read access of the individuals or cohorts collection, field read access included, with no email adapter and `onInit` off (no plugin code runs there; the limit test pins it by replacing the individuals collection wholesale, a review probe showed that overwriting the read access alone is enough, and the README states it); a reload through a real Next.js dev server (the tests call Payload's `reload()` the way it does); a database other than MongoDB.
