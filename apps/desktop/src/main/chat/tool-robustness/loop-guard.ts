/**
 * Tracks consecutive model steps whose tool calls were all invalid (unknown tool or unrepairable arguments) so the
 * BYOK runners can stop a broken model without blocking valid tool execution.
 */

interface StepToolCalls {
  toolCalls: ReadonlyArray<{ invalid?: boolean }>
}

/** Consecutive final steps whose tool calls were all invalid (unknown tool or unrepairable arguments). */
export function trailingInvalidToolSteps(steps: readonly StepToolCalls[]): number {
  let count = 0
  for (let index = steps.length - 1; index >= 0; index--) {
    const calls = steps[index].toolCalls
    if (!calls.length || calls.some((call) => call.invalid !== true)) break
    count++
  }
  return count
}

export const MAX_INVALID_TOOL_STEPS = 3
