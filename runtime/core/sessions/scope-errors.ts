// One invalid_params shape for every scope declaration.
//
// write-gate, grant and mark_read all parse caller-supplied scopes. Keeping the
// refusal in one module means a new scope kind or aspect only changes ASPECTS and
// this sentence, not three call sites.
import { ASPECT_NAMES, SCOPE_KINDS, scopeVocabulary } from './scopes.js'
import type { ScopeTokens } from './scopes.js'
import { fail } from './types.js'

/** Where the refused declaration came from (the receipt names the subject). */
export type ScopeSubject = 'write' | 'grant' | 'mark_read'

/**
 * invalid_params for a declaration the grammar refused.
 *
 * The evidence carries the raw spellings plus the full enum, so the caller can fix
 * the typo without reading source. A typo is never "narrower": it used to be
 * dropped, which widened the effective scope to exclusive.
 */
export function invalidScopeFailure(
  tokens: ScopeTokens,
  subject: ScopeSubject,
  sessionId?: string,
) {
  return fail(
    'invalid_params',
    'session',
    'unknown or malformed ' + subject + ' scope: ' + tokens.invalid.join(', '),
    'use ' + scopeVocabulary() + ' (exact spelling; a typo is refused, never widened to exclusive)',
    {
      ...(sessionId ? { sessionId } : {}),
      invalid: tokens.invalid,
      requested: tokens.scopes,
      valid_kinds: [...SCOPE_KINDS],
      valid_aspects: [...ASPECT_NAMES],
    },
  )
}
