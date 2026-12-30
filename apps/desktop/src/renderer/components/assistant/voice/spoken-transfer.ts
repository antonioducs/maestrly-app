/**
 * Recover explicit call requests misclassified as general actions. Keep the whole destination,
 * including misheard words. Do not infer a transfer from a bare name or a request to relay a message.
 */
const requests = [
  /^chama(?:r)? (?:pra|para) mim (?:o |a )?(.+)$/iu,
  /^chama (?:o |a )?(.+ (?:do|da) .+)$/iu,
  /^me (?:transfere|transfira|conecta|conecte) (?:pra|para|com) (?:o |a )?(.+)$/iu,
  /^(?:transfer|connect) me to (?:the )?(.+)$/iu,
  /^call (?:the )?(?:chat|conversation) (.+)$/iu,
  /^call (?:the )?(\S+ in .+)$/iu,
]

export function spokenTransfer(text: string): string | undefined {
  if (text.length > 400) return
  const request = text
    .trim()
    .replace(/^(?:please |por favor,? )/iu, '')
    .replace(/[.!?]+$/, '')
  for (const pattern of requests) {
    const query = pattern.exec(request)?.[1].trim()
    if (!query || query.length > 300) continue
    if (/\b(?:diz|diga|pede|peça|avisa|tell|ask|send|message|and|e|para|pra)\b/iu.test(query)) return
    // Technical objects can also contain a real branch or conversation name.
    if (/^(?:api|endpoint|função|funcao|function|method|método|branch|banco|database)\s/iu.test(query)) return
    return query
  }
}
