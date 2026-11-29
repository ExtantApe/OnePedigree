import { cohortReadabilityTests } from './cohort-readability.shared'

// With filterOptions on the cohort field, so Payload's own relationship check runs as the editor too.
cohortReadabilityTests('placeholder', { filterOptions: true })
