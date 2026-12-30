import { normalizeSpeech, similarity } from '../../../shared/wake-phrase'

/** Only a literal or complete spoken match can change the destination without clarification. */
export enum Match {
  None,
  Suggest,
  Partial,
  Exact,
}

const joiner = /^(?:do|da|de|no|na|em|of|in|on|from|workspace|projeto|project)$/

function soundsLike(a: string, b: string) {
  // Limit edit-distance work for long titles and never fuzzy-match a short ID.
  if (Math.min(a.length, b.length) < 4 || Math.max(a.length, b.length) > 64) return false
  const phonetic = (word: string) => word.replace(/ph/g, 'f').replace(/y/g, 'i').replace(/ck/g, 'k')
  return similarity(phonetic(a), phonetic(b)) >= 0.75
}

/** Keep conversation and workspace boundaries. Branches often repeat across unrelated workspaces. */
export function spokenMatcher(query: string) {
  const terms = normalizeSpeech(query).filter((word) => !joiner.test(word))
  const compact = terms.join('')
  const splits = terms.slice(1).map((_, i) => [terms.slice(0, i + 1).join(''), terms.slice(i + 1).join('')])

  return (name: string, workspace: string | null, branch?: string | null): Match => {
    if (!compact) return Match.None
    const title = normalizeSpeech(name)
    const project = normalizeSpeech(workspace ?? '')
    const fields = [title, project, normalizeSpeech(branch ?? '')].map((field) => field.join(''))
    if (fields.includes(compact)) return Match.Exact

    // A workspace suffix may be omitted. Accept either order and letters spoken separately.
    for (const [left, right] of splits) {
      if (left.length < 2 || right.length < 2) continue
      const [chat, ws] = fields
      if ((chat === left && ws.includes(right)) || (chat === right && ws.includes(left))) return Match.Exact
      if ((chat.includes(left) && ws.includes(right)) || (chat.includes(right) && ws.includes(left)))
        return Match.Partial
    }
    if (fields.some((field) => field.includes(compact))) return Match.Partial

    // A damaged workspace can leave only the chat name recognizable. Offer choices even for one hit.
    const clues = [...title, ...project]
    const plausible = [compact, ...terms].some(
      (word) => word.length >= 3 && clues.some((clue) => clue === word || soundsLike(word, clue))
    )
    return plausible ? Match.Suggest : Match.None
  }
}
