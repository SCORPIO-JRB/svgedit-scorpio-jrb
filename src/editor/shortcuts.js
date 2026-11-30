/**
 * One normalisation for every keyboard shortcut of the editor.
 *
 * Buttons, menu items and the editor's own shortcut table used three
 * different normalisations: buttons ignored Shift and Alt (so Ctrl+Shift+Z
 * undid instead of redoing, and Shift+D also cloned), Cmd was never treated as
 * the primary modifier on macOS (so Cmd+Z did nothing), and the modifier order
 * of the table did not match the order of the events (so Ctrl+Shift+arrows
 * never fired).
 *
 * The canonical form is `alt+ctrl+mod+shift+key`, lower case, where `mod` is
 * the primary modifier: Cmd on macOS, Ctrl elsewhere. In a shortcut
 * specification, `ctrl`, `cmd`, `meta` and `mod` all mean the primary modifier.
 * @module shortcuts
 */
import { isMac } from '@svgedit/svgcanvas/common/browser'

const MODIFIER_ORDER = ['alt', 'ctrl', 'mod', 'shift']
const PRIMARY_ALIASES = new Set(['ctrl', 'cmd', 'meta', 'mod', 'control', 'command'])
// Keys read by physical position when Shift changes the character they type.
const SHIFTED_CODE_KEYS = { BracketLeft: '[', BracketRight: ']' }

const canonical = (modifiers, key) => [
  ...MODIFIER_ORDER.filter((modifier) => modifiers.has(modifier)),
  key
].join('+')

/**
 * Normalises a shortcut specification such as `ctrl+Z`, `Ctrl+Shift+]` or
 * `shift+D`. A hint written after ` / ` (as in `Z / Alt + wheels`) is ignored.
 * @param {string} spec
 * @returns {string} The canonical shortcut, or an empty string
 */
export const normalizeShortcut = (spec) => {
  if (!spec) return ''
  const text = String(spec).split(' / ')[0].trim().toLowerCase()
  if (!text) return ''
  const parts = text.split('+')
  let key = parts.pop()
  if (key === '' && parts.length && parts[parts.length - 1] === '') {
    // `mod++`: the key itself is "+".
    parts.pop()
    key = '+'
  }
  const modifiers = new Set()
  parts.forEach((part) => {
    const token = part.trim()
    if (PRIMARY_ALIASES.has(token)) {
      modifiers.add('mod')
    } else if (token === 'option') {
      modifiers.add('alt')
    } else if (MODIFIER_ORDER.includes(token)) {
      modifiers.add(token)
    }
  })
  return canonical(modifiers, key.trim() || key)
}

/**
 * Returns the canonical shortcut of a keyboard event. With Shift, digits are
 * read by physical key, so that Shift+1 is the same shortcut on QWERTY (where
 * it types "!") and on AZERTY (where the digits need Shift).
 * @param {KeyboardEvent} event
 * @param {boolean} [mac=isMac()]
 * @returns {string}
 */
export const eventShortcut = (event, mac = isMac()) => {
  const modifiers = new Set()
  if (event.altKey) modifiers.add('alt')
  if (event.shiftKey) modifiers.add('shift')
  if (mac) {
    if (event.metaKey) modifiers.add('mod')
    if (event.ctrlKey) modifiers.add('ctrl')
  } else {
    if (event.ctrlKey) modifiers.add('mod')
    // The Windows key is not used by the editor.
  }
  let key = String(event.key || '').toLowerCase()
  if (event.altKey && !/^[a-z]$/.test(key)) {
    // Alt changes the character of letter keys (Option+C types "ç" on macOS,
    // AltGr+C a letter on some layouts): read them by physical key, so that
    // Mod+Alt+C stays Mod+Alt+C.
    const letter = /^Key([A-Z])$/.exec(event.code || '')
    if (letter) key = letter[1].toLowerCase()
  }
  if ((event.ctrlKey || event.metaKey) && event.code === 'Backslash') {
    // Mod+\ (the right panel, lot V3) by physical key: on AZERTY, "\" needs
    // AltGr; the key at its place, next to Enter, gives the shortcut.
    key = '\\'
  }
  if (event.shiftKey) {
    // Shift changes the character of digit and bracket keys ("!" on QWERTY,
    // "1" on AZERTY): read them by physical key. Without Shift the typed
    // character is kept, so that "-" stays "-" on AZERTY (Digit6).
    const digit = /^(?:Digit|Numpad)(\d)$/.exec(event.code || '')
    if (digit) {
      key = digit[1]
    } else if (SHIFTED_CODE_KEYS[event.code]) {
      key = SHIFTED_CODE_KEYS[event.code]
    }
  }
  return canonical(modifiers, key)
}

/**
 * Keys that keep their meaning on a focused control (next control, press,
 * move in a group of buttons): no shortcut takes them there.
 * @type {Set<string>}
 */
export const NAVIGATION_KEYS = new Set(['Tab', 'Enter', ' ', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'])

/**
 * Elements that read the keys typed in them: fields, menus and dialogs. A
 * keyboard shortcut is not run there. On the other controls (buttons, the
 * tree of the Layers tab, the tabs) only the navigation keys are theirs.
 * @param {EventTarget} node
 * @returns {boolean}
 */
export const readsOwnKeys = (node) => {
  if (node?.nodeType !== 1) return false
  if (node.isContentEditable) return true
  const tag = node.localName
  if (tag === 'textarea' || tag === 'select' || tag === 'dialog' || tag === 'se-popover') return true
  if (tag === 'input') {
    return !['button', 'checkbox', 'radio', 'submit', 'reset', 'image', 'range', 'color', 'file'].includes(node.type)
  }
  return node.matches?.('[role="menu"], [role="listbox"], [role="dialog"], [role="alertdialog"], [role="combobox"], [role="textbox"], [role="spinbutton"]') ?? false
}

/** Undo and redo, in canonical form. */
export const HISTORY_SHORTCUTS = new Set(['mod+z', 'mod+y', 'mod+shift+z'])

/**
 * The numeric field of the panels that has the focus while it shows the
 * value it sent (Enter, its arrows, a drag of its label) and nothing is
 * typed in it. Undo and redo there are those of the drawing: the undo of
 * its text showed a value the object did not have, and sent it on leaving.
 * @param {EventTarget[]} path - From composedPath()
 * @returns {Element|null}
 */
export const committedField = (path) =>
  path.find((node) => node?.localName === 'se-spin-input' && !node.manualEdit) ?? null
