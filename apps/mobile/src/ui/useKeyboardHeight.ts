import { useEffect, useState } from 'react'
import { Keyboard, type KeyboardEvent, Platform, useWindowDimensions } from 'react-native'
import { keyboardOverlap } from './composer/composer-layout'

/**
 * Current on-screen keyboard overlap in points (`0` when closed and on the web). Tracks iOS frame changes so
 * suggestion bars, emoji pickers, interactive drags and hardware keyboards stay accurate.
 */
export function useKeyboardHeight(): number {
  const { height: windowHeight } = useWindowDimensions()
  const [height, setHeight] = useState(() =>
    Platform.OS === 'web' ? 0 : keyboardOverlap(Keyboard.metrics(), windowHeight, Platform.OS)
  )

  useEffect(() => {
    if (Platform.OS === 'web') return
    const update = (event: KeyboardEvent) => setHeight(keyboardOverlap(event.endCoordinates, windowHeight, Platform.OS))
    const clear = () => setHeight(0)
    const subscriptions =
      Platform.OS === 'ios'
        ? [
            Keyboard.addListener('keyboardWillShow', update),
            Keyboard.addListener('keyboardWillChangeFrame', update),
            Keyboard.addListener('keyboardWillHide', clear),
            Keyboard.addListener('keyboardDidHide', clear),
          ]
        : [Keyboard.addListener('keyboardDidShow', update), Keyboard.addListener('keyboardDidHide', clear)]
    return () => {
      for (const subscription of subscriptions) subscription.remove()
    }
  }, [windowHeight])

  return height
}
