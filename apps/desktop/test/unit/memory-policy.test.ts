import { describe, expect, it } from 'vitest'
import { classifyMemoryPressure, memoryPressureLimits } from '../../src/shared/memory-policy'

const GiB = 1024 ** 3

describe('desktop memory pressure limits', () => {
  it.each([Number.NaN, Infinity, -Infinity, -1, 0, 1, 4 * GiB, 8 * GiB])(
    'keeps the small-device floors for %s bytes of RAM',
    (ram) => {
      expect(memoryPressureLimits(ram)).toEqual({ soft: GiB, hard: 1.5 * GiB })
    }
  )

  it.each([16, 32, 48, 64])('scales both thresholds on a %i GiB machine', (ram) => {
    expect(memoryPressureLimits(ram * GiB)).toEqual({
      soft: Math.round(ram * GiB * 0.12),
      hard: Math.round(ram * GiB * 0.18),
    })
  })

  it.each([128 * GiB, Number.MAX_VALUE])('bounds the thresholds for %s bytes of RAM', (ram) => {
    expect(memoryPressureLimits(ram)).toEqual({ soft: 8 * GiB, hard: 12 * GiB })
  })

  it('keeps 3 GiB normal at 48 GiB and changes pressure at the exact byte thresholds', () => {
    const limits = memoryPressureLimits(48 * GiB)
    expect(classifyMemoryPressure(3 * GiB, limits)).toBe('normal')
    expect(classifyMemoryPressure(limits.soft - 1, limits)).toBe('normal')
    expect(classifyMemoryPressure(limits.soft, limits)).toBe('soft')
    expect(classifyMemoryPressure(limits.hard - 1, limits)).toBe('soft')
    expect(classifyMemoryPressure(limits.hard, limits)).toBe('hard')
  })
})
