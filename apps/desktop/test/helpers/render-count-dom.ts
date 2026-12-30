/**
 * The smallest document `react-dom/client` needs to mount, update and unmount plain elements in Node, so tests can
 * count how often components render. It keeps a tree, attributes, styles and listeners; it lays out, styles and
 * dispatches nothing.
 */
const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml'

class FakeNode {
  readonly childNodes: FakeNode[] = []
  parentNode: FakeNode | null = null
  nodeValue: string | null = null
  private readonly listeners = new Map<string, Set<unknown>>()

  constructor(
    readonly nodeType: number,
    readonly nodeName: string,
    readonly ownerDocument: FakeDocument | null
  ) {}

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null
  }
  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null
  }
  get nextSibling(): FakeNode | null {
    const siblings = this.parentNode?.childNodes
    return siblings ? (siblings[siblings.indexOf(this) + 1] ?? null) : null
  }
  get textContent(): string {
    return this.nodeType === 3 ? (this.nodeValue ?? '') : this.childNodes.map((child) => child.textContent).join('')
  }
  set textContent(value: string) {
    for (const child of this.childNodes) child.parentNode = null
    this.childNodes.length = 0
    if (value) this.appendChild(this.ownerDocument!.createTextNode(value))
  }
  appendChild<T extends FakeNode>(child: T): T {
    return this.insertBefore(child, null)
  }
  insertBefore<T extends FakeNode>(child: T, before: FakeNode | null): T {
    child.parentNode?.removeChild(child)
    const index = before ? this.childNodes.indexOf(before) : -1
    if (index < 0) this.childNodes.push(child)
    else this.childNodes.splice(index, 0, child)
    child.parentNode = this
    return child
  }
  removeChild<T extends FakeNode>(child: T): T {
    const index = this.childNodes.indexOf(child)
    if (index >= 0) this.childNodes.splice(index, 1)
    child.parentNode = null
    return child
  }
  contains(node: FakeNode | null): boolean {
    for (let current = node; current; current = current.parentNode) if (current === this) return true
    return false
  }
  getRootNode(): FakeNode {
    let root: FakeNode = this
    while (root.parentNode) root = root.parentNode
    return root
  }
  addEventListener(type: string, listener: unknown): void {
    let set = this.listeners.get(type)
    if (!set) this.listeners.set(type, (set = new Set()))
    set.add(listener)
  }
  removeEventListener(type: string, listener: unknown): void {
    this.listeners.get(type)?.delete(listener)
  }
}

class FakeStyle {
  [name: string]: unknown
  setProperty(name: string, value: string): void {
    this[name] = value
  }
  removeProperty(name: string): void {
    delete this[name]
  }
}

class FakeElement extends FakeNode {
  readonly attributes = new Map<string, string>()
  readonly style = new FakeStyle()
  onclick: unknown = null

  constructor(
    readonly tagName: string,
    readonly namespaceURI: string,
    ownerDocument: FakeDocument
  ) {
    super(1, tagName, ownerDocument)
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value))
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name)
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name)
  }
  setAttributeNS(_namespace: string | null, name: string, value: string): void {
    this.setAttribute(name, value)
  }
  removeAttributeNS(_namespace: string | null, name: string): void {
    this.removeAttribute(name)
  }
  focus(): void {}
  blur(): void {}
}

class FakeDocument extends FakeNode {
  readonly documentElement: FakeElement
  readonly body: FakeElement
  activeElement: FakeElement | null = null
  defaultView: unknown = null

  constructor() {
    super(9, '#document', null)
    this.documentElement = this.createElement('html')
    this.body = this.createElement('body')
    this.appendChild(this.documentElement)
    this.documentElement.appendChild(this.body)
  }
  createElement(tag: string): FakeElement {
    return new FakeElement(tag.toUpperCase(), HTML_NAMESPACE, this)
  }
  createElementNS(namespace: string, tag: string): FakeElement {
    return new FakeElement(tag, namespace, this)
  }
  createTextNode(text: string): FakeNode {
    const node = new FakeNode(3, '#text', this)
    node.nodeValue = text
    return node
  }
  createComment(text: string): FakeNode {
    const node = new FakeNode(8, '#comment', this)
    node.nodeValue = text
    return node
  }
  hasFocus(): boolean {
    return true
  }
  getSelection(): null {
    return null
  }
}

class MemoryStorage {
  private readonly items = new Map<string, string>()
  getItem(key: string): string | null {
    return this.items.get(key) ?? null
  }
  setItem(key: string, value: string): void {
    this.items.set(key, String(value))
  }
  removeItem(key: string): void {
    this.items.delete(key)
  }
  clear(): void {
    this.items.clear()
  }
}

const INSTALLED = ['window', 'document', 'localStorage', 'requestAnimationFrame', 'cancelAnimationFrame']

/**
 * Installs a fresh document as the global `document`/`window` (with `extraWindow` members, such as a preload `api`),
 * an in-memory `localStorage` and animation frames on timers. React's act environment flag is set so state updates
 * flush inside `act`. `mount` returns a new container in the document.
 */
export function installRenderCountDom(extraWindow: Record<string, unknown> = {}): {
  mount: () => Element
  restore: () => void
} {
  const keys = [...INSTALLED, 'IS_REACT_ACT_ENVIRONMENT']
  const saved = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const define = (key: string, value: unknown) =>
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true, enumerable: true })
  const fakeDocument = new FakeDocument()
  const listeners = new FakeNode(11, '#window', fakeDocument)
  const storage = new MemoryStorage()
  const requestAnimationFrame = (callback: (time: number) => void) =>
    setTimeout(() => callback(Date.now()), 0) as unknown as number
  const cancelAnimationFrame = (handle: number) => clearTimeout(handle)
  const fakeWindow = {
    document: fakeDocument,
    HTMLIFrameElement: class HTMLIFrameElement {},
    addEventListener: (type: string, listener: unknown) => listeners.addEventListener(type, listener),
    removeEventListener: (type: string, listener: unknown) => listeners.removeEventListener(type, listener),
    dispatchEvent: () => true,
    requestAnimationFrame,
    cancelAnimationFrame,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    localStorage: storage,
    event: undefined,
    ...extraWindow,
  }
  fakeDocument.defaultView = fakeWindow
  define('window', fakeWindow)
  define('document', fakeDocument)
  define('localStorage', storage)
  define('requestAnimationFrame', requestAnimationFrame)
  define('cancelAnimationFrame', cancelAnimationFrame)
  define('IS_REACT_ACT_ENVIRONMENT', true)
  return {
    mount: () => fakeDocument.body.appendChild(fakeDocument.createElement('div')) as unknown as Element,
    restore: () => {
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor)
        else delete (globalThis as Record<string, unknown>)[key]
      }
    },
  }
}
