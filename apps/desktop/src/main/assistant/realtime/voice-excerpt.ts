import { botPublicText } from '../../bot/projection'
import { redactTokens } from '../../pii-scrub'

/** Redact before clipping, including free text in titles, questions and Maestro notes. */
export function voiceExcerpt(value: string, limit: number): string {
  if (!(limit >= 1)) return ''
  const safe = redactTokens(botPublicText(value.slice(0, Math.max(4096, limit))))
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*/gi, '[redacted]')
    .replace(
      /(?:password|passwd|pwd|senha|secret|token|api[ _-]?key|authorization|credential|cookie)["']?\s*(?:[:=]|is\b|é(?=\s))[\s\S]*/i,
      '[redacted]'
    )
    .replace(/\b(?:gh[pousr]_|github_pat_|xox[baprs]-|AKIA|eyJ)[\w.=-]+/g, '[redacted]')
    .replace(/\b[A-Za-z0-9_+/-]{40,}={0,2}/g, '[redacted]')
    .replace(/[\s\p{Cc}\p{Cf}\p{Cs}]+/gu, ' ')
    .trim()
  return safe.length > limit ? safe.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…' : safe
}
