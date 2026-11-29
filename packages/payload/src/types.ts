import type { LineageRoleConfig, ParentTerms, ParentTermsPreset, PedigreeViewId, ReproductiveModeId, ValidationRule } from '@extantape/onepedigree-core'
import type { Access, CollectionConfig, Field, PayloadRequest } from 'payload'

/** How parentage is stored on the host collection. */
export type ParentageMapping =
  | {
      /** `parents[{ individual, role, kind }]`, `reproductiveMode`, `cohort` in a group (default path `parentage`). */
      kind: 'parent-array'
      path?: string
      /** Names inside each parent row (defaults: `individual`, `role`, `kind`). An empty kind means biological. */
      individualField?: string
      roleField?: string
      kindField?: string
      reproductiveMode?: string
      cohort?: string
    }
  | {
      /** One relationship field per role, e.g. `{ mother: 'dam', father: 'sire' }`. */
      kind: 'role-fields'
      roles: Record<string, string>
      reproductiveMode?: string
      cohort?: string
    }

/** What `cohorts.confirmWrite` is told about a write. Nothing in it names a record the requester can't read. */
export type CohortWriteConfirmArgs = {
  /** The write's own request: same user and transaction. */
  req: PayloadRequest
  /** `member`: an individual's cohort or parents. `birthParent`: a cohort's birthing parent. */
  kind: 'member' | 'birthParent'
  /** `validate` is the validate endpoint, which saves nothing. */
  operation: 'create' | 'update' | 'validate'
  /** The individual (`member`) or the cohort (`birthParent`). Null for a new record, or when the requester can't read it. */
  id: string | null
  /**
   * A cohort the write involves: the individual's cohort in any locale, or the cohort being changed. A `member` write
   * that involves several readable cohorts asks once for each. Null only when it involves no cohort the requester can read.
   */
  cohort: string | null
}

/**
 * The host's say on cohort writes, with access control on and `birthParentField` set. It is asked, after the
 * plugin's own checks pass:
 *
 * - `member`: on every create of an individual, on every update that changes its parents, reproductive mode or
 *   cohort (in any locale), and on every validate call, whether or not the individual is or was in a cohort.
 * - `birthParent`: on every create of a cohort with a birthing parent, and on every update that sets, changes or
 *   clears one (in any locale).
 *
 * Nothing else asks it: deletes, and updates that change none of those fields, don't. Whether it is asked and what
 * it receives never depend on a stored value the requester can't read. Only a return value of exactly `true` lets
 * the write go ahead; anything else, a throw, a rejected promise or no answer within `confirmWriteTimeout` refuses
 * it with one fixed message. A write that involves more than 32 readable cohorts, or a cohort value nested too
 * deeply to check, is refused without asking. Trusted operations (`overrideAccess: true`) never call it.
 *
 * It should only read. In a bulk update, anything it writes on the shared request stays written even when the
 * document it was asked about is refused, so don't rely on rollback.
 */
export type CohortWriteConfirm = (args: CohortWriteConfirmArgs) => unknown

export type OnePedigreePluginOptions = {
  /** Collection holding individuals (e.g. `animals`). */
  collection: string
  /**
   * `managed`: the plugin creates the collection (and cohorts) with standard fields.
   * `standard-fields`: inject the standard parentage group into your existing collection.
   * `mapped`: use your existing fields as described by `fields.parentage`.
   * Default `standard-fields`.
   */
  mode?: 'managed' | 'standard-fields' | 'mapped'
  fields?: {
    /** Display label field (default `name`, falling back to the ID). */
    label?: string
    /**
     * A host identifier shown beside the label, e.g. "Mead (REG-AQCR6T)": a field path, or a function of the
     * requester returning one (so each user can choose, say, a registry ID or their own studbook number).
     * Never shown for records the requester can't read.
     */
    identifier?: string | ((args: { user: unknown }) => string | null | undefined)
    sex?: string
    parentage?: ParentageMapping
    /** Extra fields copied into projections as display data (explicitly approved; never everything). */
    display?: readonly string[]
  }
  /**
   * Cohort collection: birthing events (a clutch, a litter, twins). `managed: true` creates it.
   * `birthParentField`: the cohort's field naming the birthing parent; members whose recorded
   * mother (maternal role) differs are refused. Fathers may differ per member. False: no cohorts.
   * `confirmWrite`: optional, with `birthParentField`; the host's own say on cohort writes by a requester with access
   * control on (see `CohortWriteConfirm`). Unset, nothing changes. `confirmWriteTimeout`: milliseconds to wait for
   * its answer before refusing the write (default 10000).
   */
  cohorts?: { collection: string; label?: string; managed?: boolean; birthParentField?: string; confirmWrite?: CohortWriteConfirm; confirmWriteTimeout?: number } | false
  reproductiveModes?: { default?: ReproductiveModeId | null }
  /** Mother/Father pickers above the parents list (standard fields; labels from `terminology.parents`). False hides them. */
  selectors?: boolean
  /** Role options in the parent editor (extend the built-ins). */
  roles?: readonly string[]
  /** Kind options in the parent editor, beyond biological, donor, surrogate, legal, adoptive and social. Empty means biological. */
  kinds?: readonly string[]
  lineageRoles?: LineageRoleConfig
  navigation?: { individualUrl?: string; cohortUrl?: string }
  views?: { enabled?: readonly PedigreeViewId[]; default?: PedigreeViewId }
  /** Bounds for public traversal (requests are clamped to them). */
  limits?: { maxDepth?: number; maxNodes?: number }
  /**
   * A related record the requester cannot read: `omit` (default) leaves it out;
   * `placeholder` shows an anonymous "private record" without its ID or name.
   */
  hiddenRecords?: 'omit' | 'placeholder'
  /** Deleting an individual that is someone's parent: refuse (default) or remove the references. */
  onReferencedIndividualDelete?: 'restrict' | 'detach'
  /** Host biological rules (e.g. taxonomy). Errors block the write. */
  rules?: readonly ValidationRule[]
  /** Labels only; stored keys never change. */
  terminology?: {
    individual?: string
    individuals?: string
    cohort?: string
    cohorts?: string
    /** Default words for the parent roles: a preset ('mother-father', 'dam-sire', 'female-male-parent') or custom. Default Mother/Father. */
    parents?: ParentTermsPreset | ParentTerms
    /** Path on the signed-in user's document holding their own choice (see `createParentTermsPreferenceField`). */
    userPreference?: string
  }
  admin?: {
    /** Pedigree preview, relatives and notices on the individual's edit view (default true). */
    panel?: boolean
    /** A "Pedigree settings" global with the color theme editor (default true). */
    settings?: boolean
    /** Who may change the settings (default: any signed-in user; restrict this in apps with member accounts). */
    settingsAccess?: Access
  }
  /** Access, fields or hooks to add to collections the plugin creates (managed mode). */
  overrides?: {
    individuals?: (c: CollectionConfig) => CollectionConfig
    cohorts?: (c: CollectionConfig) => CollectionConfig
    parentageField?: (f: Field) => Field
  }
  /** Turn off everything but the fields (e.g. for migrations). */
  disabled?: boolean
}

export type ResolvedOptions = Required<Pick<OnePedigreePluginOptions, 'collection' | 'mode' | 'hiddenRecords' | 'onReferencedIndividualDelete'>> &
  Omit<OnePedigreePluginOptions, 'fields' | 'cohorts' | 'limits'> & {
    fields: { label: string; identifier: NonNullable<OnePedigreePluginOptions['fields']>['identifier'] | null; sex: string | null; parentage: Required<Extract<ParentageMapping, { kind: 'parent-array' }>> | Extract<ParentageMapping, { kind: 'role-fields' }>; display: readonly string[] }
    cohorts: { collection: string; label: string; managed: boolean; birthParentField: string | null; confirmWrite: CohortWriteConfirm | null; confirmWriteTimeout: number } | null
    limits: { maxDepth: number; maxNodes: number }
    graphGlobal: string
    settingsGlobal: string
  }
