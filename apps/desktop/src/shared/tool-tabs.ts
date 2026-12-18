export const FLOAT_TABS = ['browser', 'computer', 'vscode', 'terminal', 'files', 'plan', 'review', 'notes'] as const

export type FloatTab = (typeof FLOAT_TABS)[number]

/** Tabs the window renders in its own DOM: they never float, detach or open as a native view. */
export const DOM_TABS = ['orchestra'] as const

export type DomTab = (typeof DOM_TABS)[number]

export type DrawerTab = FloatTab | DomTab

/** A tab of the drawer: a native tool or one the window renders itself. */
export function isDrawerTab(v: unknown): v is DrawerTab {
  return isFloatTab(v) || (typeof v === 'string' && (DOM_TABS as readonly string[]).includes(v))
}

export function isFloatTab(v: unknown): v is FloatTab {
  return typeof v === 'string' && (FLOAT_TABS as readonly string[]).includes(v)
}
