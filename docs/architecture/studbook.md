# Studbook: package and platform contract

`@extantape/onepedigree-studbook` is the species-neutral studbook layer (owner, 2026-11-10; [decisions](decisions.md)). The platform turns it on inside Assurance Projects, where each project is one studbook. This page is the contract agreed with the platform, drawn from the professional requirements for studbooks.

## Parent codes

| Studbook code | OnePedigree |
| --- | --- |
| A studbook ID | `parentage.parents[]` |
| MULT, MULTn | `uncertainParents[]` with `candidates` and probabilities |
| WILD | an uncertain slot with `kind: 'wild'` and no candidates |
| WILDn | the same, with a `shared` key across clutchmates |
| UNK | an uncertain slot with no candidates (`kind` `unknown` or absent) |
| UNKn | the same, with a `shared` key |

A foster dam, surrogate or any other non-genetic parent is a link with a `kind` (`social`, `surrogate`, …); a gamete donor (`donor`) is genetic and counts. The analysis, the rows' sire and dam, and PMx use biological links only (`biologicalParents`), so such a link never reaches PMx.

## Shapes the platform supplies

- **`StudbookAnimal`:**
  - `id` and `studbookNumber` (permanent, or `T…`), with `oldNumbers`;
  - both IDs, `coId` and `animalId`;
  - `sex`: female, male, unknown, abnormal or hermaphrodite;
  - `birthType`: wild, captive or unknown;
  - `birth` as a `StudbookDate`;
  - OnePedigree `parentage`;
  - `status`: alive, dead or lost-to-follow-up;
  - `selected`, and `private`. A private animal is counted in every analysis but drawn only as a placeholder.
- **`StudbookDate`:** a `yyyy-mm-dd` midpoint plus `precision` (exact, day, month, year, range, unknown). Analysis treats estimates as exact and says so.
- **`StudbookEvent`:**
  - the eight types: birth, capture, transfer, release, recapture, death, lost-to-follow-up, return-from-ltf;
  - the date;
  - `location` and `owner` as **opaque holder codes**, never names;
  - `localId`, `cause`, `notes`, and `sourceId` for traceability.
  - **Housing moves:** a host that tracks where animals are housed maps only moves that happened, dated by when the animal moved. A move to another holder is a `transfer`, with `location` and `owner` set to the new holder's codes. A move between enclosures or groups under the same holder is left out of the studbook and of PMx, because a studbook location is the holder.
- **`CensusYear`:** yearly counts by sex and origin.

## Plugin options

- `source({ studbook, req })`: the platform's data for one studbook, read with the request's user (`overrideAccess: false`).
- `geneticsVisibleFor({ studbook, animal, req })`: the coordinator sees every animal's numbers, members their own (owner, 2026-11-10). It's asked about private animals too: their rows stay placeholders either way, but the population summary appears only if it says yes for every animal, private ones included (test audit, 2026-11-10).
- `canExport({ studbook, req })`: the coordinator and the studbook keeper may export PMx and the full CSV.
- `holderLabel(code, req)`: a holder's name, or "Private holder". Names never appear in the analysis payload, and appear in PMx only for those who may export.
- `numbers: { collection, studbookField, animalField, numberField, oldNumbersField? }`: numbers are kept per (studbook, animal), never reused, with renumbering logged.

## Analysis

`kinshipAnalysis` (built) gives F, kinship, MK, GD, FGE, founder representation and Known, all labelled **pedigree-based**. The rules are in its source comment. `toPed` (built) writes PMx's primary input as a `.ped` file, following the PMx User Manual v1.0, pages 138–141:

- the analysis date and animal-count header lines;
- one record per animal (`ID; SireID; DamID; Sex; Selected; Dead; Birth Date; Death Date; Location; Local ID; Other ID`), with the keeper's Animal ID as a UDF so both IDs travel;
- MULT with `*SIRE`/`*DAM` probability lines; WILD, UNK, and shared `WLDn`/`UNKn` codes, which PMx inserts as one founder per clutch;
- `*MOVE` lines built from the event ledger, with PMx's estimate codes;
- sex codes 0–7, all fertile until reproductive status arrives (Tier B).

Not built: the census file. The manual names `exchcens.txt` but doesn't give its columns, so it waits until its layout can be confirmed. Numbering is built: `nextStudbookNumber`, `renumber` (old numbers kept, never reused) and `checkStudbookNumbers`. The studbook table is built in the React package (`StudbookTable`). The pedigree views draw MULT, WILD and UNK parents: the projection adds one placeholder per uncertain slot (`uncertain: true` on the occurrence, `data.uncertain` on a made-up individual), labelled "Possible mothers", "Wild father" or "Unknown mother", with visible candidates and their chances on the node, private candidates only counted, the unrecorded remainder, and "shared by clutchmates" for WILDn/UNKn. Placeholders are never followed further and never link anywhere. Candidates' own ancestry isn't drawn, and the Ahnentafel and fan numbering skip placeholders. A view can opt in to candidates drawn as alternative branches (asked for by OneLineage, 2026-11-11): the projection option `uncertainParents: 'branches'` (default `'placeholder'`, which is everything above) draws each candidate the reader can see as its own occurrence of the real individual, marked `candidate` with the slot's role, its chance and basis, so it links like any individual. Its connector is marked `uncertain` with its `probability`, and React draws it long-dashed (a pattern no reproductive mode uses) with the percentage beside it. Private and missing candidates stay one placeholder for the slot ("1 private, 20%"), and the unrecorded remainder is another ("other, 5%", or "wild" when the slot says so). A slot with no visible candidates, a WILD or UNK, and a shared key look exactly as by default. Candidates' own ancestry still isn't followed: each would bring a whole tree, the view would multiply with every uncertain slot above it, and lines from different hypotheses would be drawn together as if all were true. A candidate occurrence is never merged with the same animal drawn as a known ancestor, so that ancestor is still expanded. It's display only: kinship reads the document, never a projection. The Payload endpoint is built: `studbookEndpoint` from `@extantape/onepedigree-studbook/payload`, with the options above (`numbers` aside). Rows give parents as codes (a number, Private, MULT, WILD or UNK), and a MULT parent's candidates in `mult` with their probabilities: a private or unrecorded candidate is `{ private: true, probability }`, the same rule as for parents (agreed with the platform, 2026-11-10). The population summary appears only when the reader may see every animal's numbers, because GD is 1 − mean MK. The numbering endpoints are built: `studbookNumberEndpoints` with the `numbers` option gives `POST …/numbers` (first number: next permanent or T, or a given unused one) and `POST …/numbers/renumber` (only with `oldNumbersField`, so old numbers are kept and never given again). Writes run with the reader's access, and the animal must be in what `source` gives them. Taken numbers are read with full access, so a hidden animal's number is never reused. The number collection declares two unique indexes, (studbook, number) and (studbook, animal), from `studbookNumberIndexes`, and the endpoints ask the database itself whether it has both before every write, and refuse to write without them. A write that meets a taken number fails in the database and the request reads again. Requests for one studbook run one at a time in a process, and a renumber reads and writes in one transaction (decisions.md, 2026-12-02). The main payload plugin doesn't serve `uncertainParents` at all, and a test holds it to that (`packages/payload/test/uncertain-parents.test.ts`), so the studbook endpoint is the only place candidates are served. If the pedigree views ever get them from the main plugin, that plugin must drop the candidates a reader can't see, as it does for known parents.
