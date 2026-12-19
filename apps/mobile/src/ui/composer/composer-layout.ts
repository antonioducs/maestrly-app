export const COMPOSER_MIN_HEIGHT = 44

/** With the keyboard closed, the field grows up to this share of the usable screen height, then scrolls. */
const CLOSED_SHARE = 0.38
const CLOSED_MAX_HEIGHT = 320

/** With the keyboard open, the field grows up to this share of the space above the keyboard, then scrolls. */
const OPEN_SHARE = 0.32
const OPEN_MAX_HEIGHT = 200

/**
 * Room reserved above the keyboard for the screen header, optional strips or hints, the composer's action bar and a
 * visible slice of the conversation so the person can read context and drag to dismiss the keyboard.
 */
const OPEN_RESERVED_HEIGHT = 270

export type KeyboardCoordinates = {
  height: number
  screenY?: number
}

/**
 * How many vertical points of the window the on-screen keyboard currently covers. On iOS, `keyboardWillChangeFrame`
 * also fires while the keyboard is leaving or when an external keyboard shows only the shortcut bar, so `screenY`
 * distinguishes what actually overlaps the window from the full keyboard height.
 */
export function keyboardOverlap(
  coordinates: KeyboardCoordinates | null | undefined,
  windowHeight: number,
  platform: string
): number {
  if (platform === 'web' || !coordinates) return 0
  const height = Number.isFinite(coordinates.height) ? Math.max(0, coordinates.height) : 0
  if (height === 0) return 0
  if (
    platform === 'ios' &&
    typeof coordinates.screenY === 'number' &&
    Number.isFinite(coordinates.screenY) &&
    windowHeight > 0
  ) {
    return Math.max(0, Math.round(Math.min(height, windowHeight - coordinates.screenY)))
  }
  return Math.round(height)
}

/**
 * Maximum height of the composer's multiline text field so long drafts scroll inside it instead of pushing the
 * composer's action buttons beneath the on-screen keyboard or collapsing the conversation above it.
 */
export function composerInputMaxHeight({
  windowHeight,
  keyboardHeight,
  topInset,
  bottomInset,
}: {
  windowHeight: number
  keyboardHeight: number
  topInset: number
  bottomInset: number
}): number {
  if (keyboardHeight > 0) {
    const aboveKeyboard = Math.max(0, windowHeight - keyboardHeight - topInset)
    const target = Math.min(Math.round(aboveKeyboard * OPEN_SHARE), aboveKeyboard - OPEN_RESERVED_HEIGHT)
    return Math.max(COMPOSER_MIN_HEIGHT, Math.min(OPEN_MAX_HEIGHT, target))
  }
  const usable = Math.max(0, windowHeight - topInset - bottomInset)
  return Math.max(COMPOSER_MIN_HEIGHT, Math.min(CLOSED_MAX_HEIGHT, Math.round(usable * CLOSED_SHARE)))
}
