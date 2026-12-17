# OnePedigree

<picture><source media="(prefers-color-scheme: dark)" srcset="brand/oneorigin/marks/onepedigree-dark.svg"><img src="brand/oneorigin/marks/onepedigree-light.svg" alt="" width="96" height="96"></picture>

A species-neutral pedigree framework for humans and other animals (and plants): a portable
data model, graph validation, bounded ancestry traversal, view projections, automatic
layout, server-renderable React components and a Payload CMS plugin.

Part of the [OneOrigin suite](https://github.com/ExtantApe/OnePhylogeny/blob/main/docs/oneorigin/README.md): independent tools, with no subscriptions, that work alone or together.

> **Status: early alpha.** The packages are on npm as `0.1.0-alpha` versions, and the Mac app is on GitHub Releases. 862 automated tests pass:
> 112 in core, 57 in the React views, 608 in the Payload plugin, 69 in studbook and 16 in the Mac app. The studbook numbers
> are checked against textbook values, not yet against a real studbook or PMx run. The schema-version-1 file format is
> meant to stay; package APIs may still change. The Mac app isn't notarized.

| Package | Purpose |
|---|---|
| `@extantape/onepedigree-core` | Data model, normalization, validation, traversal, projections, layout, serialization. No React, Payload or database dependency. |
| `@extantape/onepedigree-react` | Server-renderable SVG views (all 13), interactive explorer, headless hooks, CSS-variable styling. |
| `@extantape/onepedigree-studbook` | Studbook records and analysis for managed populations: kinship, inbreeding, mean kinship, gene diversity, founder genome equivalents and studbook numbers, with an optional Payload endpoint. |
| `@extantape/payload-plugin-onepedigree` | Payload plugin: managed, standard or mapped collections, cycle-safe serialized writes, deletion policies, permission-aware endpoints, Admin preview and color settings. |

## Principles

- **Parentage lives on the individual**: `parentage.parents[{ individual, role }]`,
  `reproductiveMode` (`sexual`, `parthenogenesis`, `self`, `asexual`, `cloning`, `other`)
  and `cohort`. Children and siblings are derived, never stored.
- **Unknown stays unknown.** Roles are never inferred from sex; a missing parent or mode is
  not guessed; incomplete pedigrees are valid (they produce notices, not errors).
- **Bounded and cycle-safe.** Every traversal has depth and size limits and reports
  truncation; cycles are rejected.
- **Identity vs occurrence.** One stored individual may appear several times in a view;
  occurrences always map back to the one identity.

## Install

You need Node 22 or later. To use the library in your own project:

```bash
npm install @extantape/onepedigree-core
```

The other packages in the table install the same way. The Mac and Windows apps are under [OnePedigree for Mac](#onepedigree-for-mac) below.

## Use it

The smallest example: check a three-animal pedigree and walk up from one animal.


```ts
import { getAncestors, indexPedigree, validatePedigree, type PedigreeDocument } from '@extantape/onepedigree-core'

const pedigree: PedigreeDocument = {
  schemaVersion: 1,
  individuals: [
    { id: 'atlas', label: 'Atlas', sex: 'male' },
    { id: 'nova', label: 'Nova', sex: 'female' },
    {
      id: 'ember',
      label: 'Ember',
      parentage: {
        parents: [
          { individual: 'nova', role: 'mother' },
          { individual: 'atlas', role: 'father' },
        ],
        reproductiveMode: 'sexual',
      },
    },
  ],
}

const { valid, issues } = validatePedigree(pedigree)
const ancestors = getAncestors(indexPedigree(pedigree), 'ember', { maxGenerations: 4 })
```

`valid` is `true` when no issue has the severity `error`; `issues` may still hold notices about missing data. `ancestors.individuals` holds `nova` and `atlas`, both at generation 1, and `ancestors.truncated` is `false`.

Large datasets: implement `PedigreeRepository` (`getByIds`, `findChildrenOf`) and call
`loadNeighborhood()`; it loads a bounded neighborhood one query per generation.

## Views

`pedigree`, `fan`, `ahnentafel`, `descendants`, `hourglass`, `cohort`, `relationship`,
`timeline`, `inbreeding`, `population`, `compact`, `maternal`, `paternal`: each with a
projection (`projectPedigree`), a built-in deterministic layout (`layoutPedigree`; tree,
layered or radial, vertical or horizontal) and a React renderer. Custom layout engines (e.g.
ELK) plug in through `PedigreeLayoutEngine`.

For a list instead of a chart ("show all relatives"), `relativesByGeneration(projection)`
groups an hourglass projection's relatives by generation (parents, grandparents, …, siblings,
offspring, …); `generationKind()` gives hosts the kind and number of "great"s to translate, and
`generationLabel()` an English label.

## OnePedigree for Mac

A desktop app (`apps/desktop`, Tauri) for anyone, any species:

- **Open** a GEDCOM family tree (people), a OnePedigree `.json` file (any species), or a
  spreadsheet (CSV/TSV with ID, mother/dam and father/sire columns).
- **A GEDCOM is never changed.** Your extra fields and view settings live in a companion
  file beside it (`family.companion.json`), which follows the GEDCOM by its fingerprint.
  If a different file already has that name, the app leaves it alone and asks where else
  to keep your extras, beside the GEDCOM.
- **Build your own tree** for any species and save it as plain OnePedigree JSON (no special
  file type); export to GEDCOM or JSON at any time.
- Every pedigree view, colours, Mother/Father or Dam/Sire wording.
- **No studbook view yet.** The studbook package isn't in the Mac app; it's planned (see `docs/architecture/studbook-mac.md`).
- **Updates itself** from GitHub releases (signed); turn it off in Settings.

### Install

Download the latest `.dmg` from this repository's [Releases](https://github.com/ExtantApe/OnePedigree/releases) page (tags `desktop-v*`) and drag OnePedigree to Applications. The app isn't notarized, so macOS blocks the first launch. Use either way past the warning:

- **System Settings:** try to open the app once, then go to System Settings > Privacy & Security, scroll down, click **Open Anyway**, and click **Open** when the warning comes back. Apple says to do this only for an app you trust.
- **Terminal:** `xattr -dr com.apple.quarantine "/Applications/OnePedigree.app"`

On Windows (64-bit), download the latest `x64-setup.exe` from the same [Releases](https://github.com/ExtantApe/OnePedigree/releases) page and run it. It installs for your account only and doesn't need administrator rights. The installer isn't signed yet, so Windows SmartScreen may say it protected your PC: click **More info**, then **Run anyway**. Do this only for an installer you downloaded from that page. The Windows app updates itself like the Mac app, and you can turn that off in Settings. Uninstall it from Settings > Apps.

Builds: push a `desktop-v*` tag (`.github/workflows/desktop.yml`).

## Develop

From a clone of this repository (Node 22 or later, pnpm):

```bash
pnpm install
pnpm build   # also writes apps/playground/dist (gallery.html, index.html)
```

`apps/playground` shows every view for every fixture: `dist/gallery.html` (static, server-
rendered) and `dist/index.html` (interactive; serve the folder, e.g. `python3 -m http.server`).

## Test it

```bash
pnpm typecheck && pnpm test && pnpm build
```

A pass is every step exiting 0 with no failing test. This is the order CI runs them in. CI also runs a leak check (`bash scripts/leak-check.sh`) and runs the same steps again on the highest Payload version the plugin supports.

## Part of the OneOrigin suite

OnePedigree works on its own or with the other OneOrigin tools: [OneTaxonomy](https://github.com/ExtantApe/OneTaxonomy), [OneLineage](https://github.com/ExtantApe/OneLineage) (not built yet) and [OnePhylogeny](https://github.com/ExtantApe/OnePhylogeny). See [the suite](https://github.com/ExtantApe/OnePhylogeny/blob/main/docs/oneorigin/README.md) and its [guidelines](https://github.com/ExtantApe/OnePhylogeny/blob/main/docs/oneorigin/guidelines.md).

## Documentation

[Architecture](docs/architecture/architecture.md), [scientific invariants](docs/architecture/scientific-invariants.md), [changelog](CHANGELOG.md), [releasing](RELEASING.md).

## Contributing

Work on a branch and open a pull request. CI must pass before it can merge. The project that owns this repo reviews and merges every pull request. Code from outside contributors comes by pull request too. Update this README in the same pull request when a change makes it wrong. Studio standards are at [github.com/ExtantApe/standards](https://github.com/ExtantApe/standards).

## License

AGPL 3.0 only (AGPL-3.0-only). Copyright (C) 2026 EXTANT APE. See [LICENSE](LICENSE) and [NOTICE](NOTICE). This is an open source license.

### What this means for you

A plain summary, not the license itself. The LICENSE file is what counts.

- **Researchers, keepers, students and hobbyists:** use it for anything, free. Changes you keep to yourself stay yours.
- **If you share or sell a copy, changed or not:** give everyone who gets it the full source code under AGPL 3.0, and keep the copyright and license notices.
- **If you run a changed copy that people use over a network,** such as a website, a Payload site or an app that talks to your server: offer those people the source of your changed version under AGPL 3.0. Running it unchanged needs nothing extra.
- **If you build it into a larger program and share or host that:** the larger program generally has to be AGPL 3.0 too.
- **Businesses:** you can use it on these terms, commercial use included. To keep your changes private, ask EXTANT APE about a separate license.
- **Earlier releases:** versions published under PolyForm Noncommercial 1.0.0, and the oldest ones under MIT, stay under those licenses.
