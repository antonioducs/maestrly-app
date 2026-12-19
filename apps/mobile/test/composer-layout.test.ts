import { describe, expect, it } from 'vitest'
import { COMPOSER_MIN_HEIGHT, composerInputMaxHeight, keyboardOverlap } from '../src/ui/composer/composer-layout'

describe('composer layout', () => {
  it('measures keyboard overlap accurately across platforms and iOS frame transitions', () => {
    // Full iOS software keyboard covering the bottom of an 852pt screen.
    expect(keyboardOverlap({ height: 336, screenY: 516 }, 852, 'ios')).toBe(336)
    // iOS keyboardWillChangeFrame firing as the keyboard dismisses off the bottom of the screen.
    expect(keyboardOverlap({ height: 336, screenY: 852 }, 852, 'ios')).toBe(0)
    expect(keyboardOverlap({ height: 336, screenY: 900 }, 852, 'ios')).toBe(0)
    // Hardware keyboard shortcut bar on iOS.
    expect(keyboardOverlap({ height: 55, screenY: 797 }, 852, 'ios')).toBe(55)
    // Android reports the keyboard height directly on keyboardDidShow.
    expect(keyboardOverlap({ height: 300, screenY: 540 }, 800, 'android')).toBe(300)
    // Web never reports native keyboard overlap.
    expect(keyboardOverlap({ height: 336, screenY: 516 }, 852, 'web')).toBe(0)
    expect(keyboardOverlap(undefined, 852, 'ios')).toBe(0)
  })

  it('keeps the action bar and conversation visible above the keyboard on every phone size', () => {
    // Routine run lane chrome above the keyboard: header (56) + strip (38) + hint (36) + composer chrome without
    // bottom safe area (outer 10 + box 18 + action bar 44) = 202pt.
    const laneChrome = 202
    const phones = [
      { name: 'iPhone SE', windowHeight: 667, keyboardHeight: 260, topInset: 20, bottomInset: 0 },
      { name: 'iPhone 13 mini', windowHeight: 812, keyboardHeight: 336, topInset: 50, bottomInset: 34 },
      { name: 'iPhone 14', windowHeight: 844, keyboardHeight: 336, topInset: 47, bottomInset: 34 },
      { name: 'iPhone 15 / 16', windowHeight: 852, keyboardHeight: 336, topInset: 59, bottomInset: 34 },
      { name: 'iPhone 16 Pro', windowHeight: 874, keyboardHeight: 336, topInset: 62, bottomInset: 34 },
      { name: 'iPhone 15 Pro Max', windowHeight: 932, keyboardHeight: 346, topInset: 59, bottomInset: 34 },
      { name: 'iPhone 16 Pro Max', windowHeight: 956, keyboardHeight: 346, topInset: 62, bottomInset: 34 },
      { name: 'Android compact', windowHeight: 740, keyboardHeight: 280, topInset: 28, bottomInset: 24 },
    ]
    for (const phone of phones) {
      const maxHeight = composerInputMaxHeight(phone)
      const aboveKeyboard = phone.windowHeight - phone.keyboardHeight - phone.topInset
      const remainingConversation = aboveKeyboard - laneChrome - maxHeight
      expect(maxHeight, phone.name).toBeGreaterThanOrEqual(COMPOSER_MIN_HEIGHT * 2)
      // At least 60pt of conversation stays visible above the composer so the user can read context and drag-dismiss.
      expect(remainingConversation, phone.name).toBeGreaterThanOrEqual(60)
    }
  })

  it('never shrinks below one line even in an extremely tight viewport', () => {
    expect(composerInputMaxHeight({ windowHeight: 500, keyboardHeight: 320, topInset: 40, bottomInset: 0 })).toBe(
      COMPOSER_MIN_HEIGHT
    )
    expect(composerInputMaxHeight({ windowHeight: 0, keyboardHeight: 0, topInset: 0, bottomInset: 0 })).toBe(
      COMPOSER_MIN_HEIGHT
    )
  })

  it('gives more room to review a long draft once the keyboard is dismissed', () => {
    const open = composerInputMaxHeight({ windowHeight: 852, keyboardHeight: 336, topInset: 59, bottomInset: 34 })
    const closed = composerInputMaxHeight({ windowHeight: 852, keyboardHeight: 0, topInset: 59, bottomInset: 34 })
    expect(closed).toBeGreaterThan(open)
    expect(closed).toBeLessThanOrEqual(320)
  })
})
