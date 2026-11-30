/* eslint-disable no-console */
/**
 * For command history tracking and undo functionality.
 * @module history
 * @license MIT
 * @copyright 2010 Jeff Schiller
 */

import { NS } from './namespaces.js'
import { getHref, setHref, getRotationAngle, getBBox } from './utilities.js'
import { getTransformList, transformListToTransform, transformPoint } from './math.js'
import { getTextSource, setTextSource, cloneContent, restoreContent, sameContent, LAYOUT_ATTRS } from './text-lines.js'

// Attributes that affect an element's bounding box. Only these require
// recalculating the rotation center when changed.
export const BBOX_AFFECTING_ATTRS = new Set([
  'x', 'y', 'x1', 'y1', 'x2', 'y2',
  'cx', 'cy', 'r', 'rx', 'ry',
  'width', 'height', 'd', 'points'
])

/**
* Relocate rotation center after a bbox-affecting attribute change.
* Uses the transform list API to update only the rotation entry,
* preserving compound transforms (translate, scale, etc.).
* @param {Element} elem - SVG element
* @param {string[]} changedAttrs - attribute names that were changed
*/
function relocateRotationCenter (elem, changedAttrs) {
  const hasBboxChange = changedAttrs.some(attr => BBOX_AFFECTING_ATTRS.has(attr))
  if (!hasBboxChange) return

  const angle = getRotationAngle(elem)
  if (!angle) return

  const tlist = getTransformList(elem)
  let n = tlist.numberOfItems
  while (n--) {
    const xform = tlist.getItem(n)
    if (xform.type === 4) { // SVG_TRANSFORM_ROTATE
      // Compute bbox BEFORE removing the rotation so we can bail out
      // safely if getBBox returns nothing (avoids losing the rotation).
      const box = getBBox(elem)
      if (!box) return

      tlist.removeItem(n)

      // Transform bbox center through only post-rotation transforms.
      // After removeItem(n), what was at n+1 is now at n.
      let centerMatrix
      if (n < tlist.numberOfItems) {
        centerMatrix = transformListToTransform(tlist, n, tlist.numberOfItems - 1).matrix
      } else {
        centerMatrix = elem.ownerSVGElement.createSVGMatrix() // identity
      }
      const center = transformPoint(
        box.x + box.width / 2, box.y + box.height / 2, centerMatrix
      )

      const newrot = elem.ownerSVGElement.createSVGTransform()
      newrot.setRotate(angle, center.x, center.y)
      tlist.insertItemBefore(newrot, n)
      break
    }
  }
}

/**
* Group: Undo/Redo history management.
*/
export const HistoryEventTypes = {
  BEFORE_APPLY: 'before_apply',
  AFTER_APPLY: 'after_apply',
  BEFORE_UNAPPLY: 'before_unapply',
  AFTER_UNAPPLY: 'after_unapply'
}

/**
* Base class for commands.
*/
export class Command {
  /**
  * @returns {string}
  */
  getText () {
    return this.text
  }

  /**
   * @param {module:history.HistoryEventHandler} handler
   * @param {callback} applyFunction
   * @returns {void}
  */
  apply (handler, applyFunction) {
    handler && handler.handleHistoryEvent(HistoryEventTypes.BEFORE_APPLY, this)
    applyFunction(handler)
    handler && handler.handleHistoryEvent(HistoryEventTypes.AFTER_APPLY, this)
  }

  /**
   * @param {module:history.HistoryEventHandler} handler
   * @param {callback} unapplyFunction
   * @returns {void}
  */
  unapply (handler, unapplyFunction) {
    handler && handler.handleHistoryEvent(HistoryEventTypes.BEFORE_UNAPPLY, this)
    unapplyFunction()
    handler && handler.handleHistoryEvent(HistoryEventTypes.AFTER_UNAPPLY, this)
  }

  /**
   * @returns {Element[]} Array with element associated with this command
   * This function needs to be surcharged if multiple elements are returned.
  */
  elements () {
    return [this.elem]
  }

  /**
    * @returns {string} Name of the class of this command
  */
  type () {
    // Written out: a minifier renames the classes, and the handlers of the
    // history compare this name (lot V5).
    return this.constructor.commandType ?? this.constructor.name
  }
}

// Todo: Figure out why the interface members aren't showing
//   up (with or without modules applied), despite our apparently following
//   http://usejsdoc.org/tags-interface.html#virtual-comments

/**
 * An interface that all command objects must implement.
 * @interface module:history.HistoryCommand
*/
/**
 * Applies.
 *
 * @function module:history.HistoryCommand#apply
 * @param {module:history.HistoryEventHandler} handler
 * @fires module:history~Command#event:history
 * @returns {void|true}
 */
/**
 *
 * Unapplies.
 * @function module:history.HistoryCommand#unapply
 * @param {module:history.HistoryEventHandler} handler
 * @fires module:history~Command#event:history
 * @returns {void|true}
 */
/**
 * Returns the elements.
 * @function module:history.HistoryCommand#elements
 * @returns {Element[]}
 */
/**
 * Gets the text.
 * @function module:history.HistoryCommand#getText
 * @returns {string}
 */
/**
 * Gives the type.
 * @function module:history.HistoryCommand.type
 * @returns {string}
 */

/**
 * @event module:history~Command#event:history
 * @type {module:history.HistoryCommand}
 */

/**
 * An interface for objects that will handle history events.
 * @interface module:history.HistoryEventHandler
 */
/**
 *
 * @function module:history.HistoryEventHandler#handleHistoryEvent
 * @param {string} eventType One of the HistoryEvent types
 * @param {module:history~Command#event:history} command
 * @listens module:history~Command#event:history
 * @returns {void}
 *
 */

/**
 * History command for an element that had its DOM position changed.
 * @implements {module:history.HistoryCommand}
*/
export class MoveElementCommand extends Command {
  /**
  * @param {Element} elem - The DOM element that was moved
  * @param {Element} oldNextSibling - The element's next sibling before it was moved
  * @param {Element} oldParent - The element's parent before it was moved
  * @param {string} [text] - An optional string visible to user related to this change
  */
  constructor (elem, oldNextSibling, oldParent, text) {
    super()
    this.elem = elem
    this.text = text ? `Move ${elem.tagName} to ${text}` : `Move ${elem.tagName}`
    this.oldNextSibling = oldNextSibling
    this.oldParent = oldParent
    this.newNextSibling = elem.nextSibling
    this.newParent = elem.parentNode
  }

  /**
   * Re-positions the element.
   * @param {module:history.HistoryEventHandler} handler
   * @fires module:history~Command#event:history
   * @returns {void}
  */
  apply (handler) {
    super.apply(handler, () => {
      const reference =
        this.newNextSibling && this.newNextSibling.parentNode === this.newParent
          ? this.newNextSibling
          : null
      this.elem = this.newParent.insertBefore(this.elem, reference)
    })
  }

  /**
   * Positions the element back to its original location.
   * @param {module:history.HistoryEventHandler} handler
   * @fires module:history~Command#event:history
   * @returns {void}
  */
  unapply (handler) {
    super.unapply(handler, () => {
      const reference =
        this.oldNextSibling && this.oldNextSibling.parentNode === this.oldParent
          ? this.oldNextSibling
          : null
      this.elem = this.oldParent.insertBefore(this.elem, reference)
    })
  }
}

/**
* History command for an element that was added to the DOM.
* @implements {module:history.HistoryCommand}
*/
export class InsertElementCommand extends Command {
  /**
   * @param {Element} elem - The newly added DOM element
   * @param {string} text - An optional string visible to user related to this change
  */
  constructor (elem, text) {
    super()
    this.elem = elem
    this.text = text || `Create ${elem.tagName}`
    this.parent = elem.parentNode
    this.nextSibling = this.elem.nextSibling
  }

  /**
  * Re-inserts the new element.
  * @param {module:history.HistoryEventHandler} handler
  * @fires module:history~Command#event:history
  * @returns {void}
  */
  apply (handler) {
    super.apply(handler, () => {
      const reference =
        this.nextSibling && this.nextSibling.parentNode === this.parent
          ? this.nextSibling
          : null
      this.elem = this.parent.insertBefore(this.elem, reference)
    })
  }

  /**
  * Removes the element.
  * @param {module:history.HistoryEventHandler} handler
  * @fires module:history~Command#event:history
  * @returns {void}
  */
  unapply (handler) {
    super.unapply(handler, () => {
      this.parent = this.elem.parentNode
      this.elem.remove()
    })
  }
}

/**
* History command for an element removed from the DOM.
* @implements {module:history.HistoryCommand}
*/
export class RemoveElementCommand extends Command {
  /**
  * @param {Element} elem - The removed DOM element
  * @param {Node} oldNextSibling - The DOM element's nextSibling when it was in the DOM
  * @param {Element} oldParent - The DOM element's parent
  * @param {string} [text] - An optional string visible to user related to this change
  */
  constructor (elem, oldNextSibling, oldParent, text) {
    super()
    this.elem = elem
    this.text = text || `Delete ${elem.tagName}`
    this.nextSibling = oldNextSibling
    this.parent = oldParent
  }

  /**
  * Re-removes the new element.
  * @param {module:history.HistoryEventHandler} handler
  * @fires module:history~Command#event:history
  * @returns {void}
  */
  apply (handler) {
    super.apply(handler, () => {
      this.parent = this.elem.parentNode
      this.elem.remove()
    })
  }

  /**
  * Re-adds the new element.
  * @param {module:history.HistoryEventHandler} handler
  * @fires module:history~Command#event:history
  * @returns {void}
  */
  unapply (handler) {
    super.unapply(handler, () => {
      const reference =
        this.nextSibling && this.nextSibling.parentNode === this.parent
          ? this.nextSibling
          : null
      this.parent.insertBefore(this.elem, reference) // Don't use `before` or `prepend` as `reference` may be `null`
    })
  }
}

/**
* @typedef {"#text"|"#href"|string} module:history.CommandAttributeName
*/
/**
* @typedef {PlainObject<module:history.CommandAttributeName, string>} module:history.CommandAttributes
*/

/**
* Sets the content of an element: the lines of a text are laid out.
* @param {Element} elem
* @param {string|null} value
* @returns {void}
*/
const setText = (elem, value) => {
  const content = value === null || value === undefined ? '' : String(value)
  if (elem.localName === 'text') {
    setTextSource(elem, content)
  } else {
    elem.textContent = content
  }
}

/**
* History command to make a change to an element.
* Usually an attribute change, but can also be textcontent.
* @implements {module:history.HistoryCommand}
*/
export class ChangeElementCommand extends Command {
  /**
  * @param {Element} elem - The DOM element that was changed
  * @param {module:history.CommandAttributes} attrs - Attributes to be changed with the values they had *before* the change
  * @param {string} text - An optional string visible to user related to this change
  * @param {{nodes: Node[], attrs: Array<string|null>}} [oldContent] - The
  *   content of the element before the change (from `cloneContent`), when
  *   the change laid it out again (a text of several lines): the step puts
  *   back that content and the one after, exactly
   */
  constructor (elem, attrs, text, oldContent) {
    super()
    this.elem = elem
    this.text = text ? `Change ${elem.tagName} ${text}` : `Change ${elem.tagName}`
    this.newValues = {}
    this.oldValues = attrs
    if (oldContent) {
      this.oldContent = oldContent
      this.newContent = cloneContent(elem)
    }
    for (const attr in attrs) {
      if (attr === '#text') {
        // The content as typed: the lines of a text separated by "\n"
        this.newValues[attr] = (elem) ? getTextSource(elem) : ''
      } else if (attr === '#href') {
        this.newValues[attr] = getHref(elem)
      } else {
        this.newValues[attr] = elem.getAttribute(attr)
      }
    }
  }

  /**
  * Performs the stored change action.
  * @param {module:history.HistoryEventHandler} handler
  * @fires module:history~Command#event:history
  * @returns {void}
  */
  apply (handler) {
    super.apply(handler, () => {
      let bChangedTransform = false
      Object.entries(this.newValues).forEach(([attr, value]) => {
        const isNullishOrEmpty = value === null || value === undefined || value === ''
        if (attr === '#text') {
          if (!this.newContent) setText(this.elem, value)
        } else if (attr === '#href') {
          if (isNullishOrEmpty) {
            this.elem.removeAttribute('href')
            this.elem.removeAttributeNS(NS.XLINK, 'href')
          } else {
            setHref(this.elem, String(value))
          }
        } else if (isNullishOrEmpty) {
          // Removed, as undo does: an empty value written first was an
          // error of the browser for a length (rx="" on a redo).
          this.elem.removeAttribute(attr)
        } else if (attr.startsWith('se:') && !this.elem.hasAttribute(attr)) {
          // An attribute of the editor namespace (a lock, lot V7) is created
          // in that namespace, as the parser of a saved file would.
          this.elem.setAttributeNS(NS.SE, attr, value)
        } else {
          this.elem.setAttribute(attr, value)
        }

        if (attr === 'transform') { bChangedTransform = true }
      })
      if (this.newContent) restoreContent(this.elem, this.newContent)

      // relocate rotational transform, if necessary
      if (!bChangedTransform) {
        relocateRotationCenter(this.elem, Object.keys(this.newValues))
      }
    })
  }

  /**
  * Reverses the stored change action.
  * @param {module:history.HistoryEventHandler} handler
  * @fires module:history~Command#event:history
  * @returns {void}
  */
  unapply (handler) {
    super.unapply(handler, () => {
      let bChangedTransform = false
      Object.entries(this.oldValues).forEach(([attr, value]) => {
        const isNullishOrEmpty = value === null || value === undefined || value === ''
        if (attr === '#text') {
          if (!this.oldContent) setText(this.elem, value)
        } else if (attr === '#href') {
          if (isNullishOrEmpty) {
            this.elem.removeAttribute('href')
            this.elem.removeAttributeNS(NS.XLINK, 'href')
          } else {
            setHref(this.elem, String(value))
          }
        } else if (isNullishOrEmpty) {
          this.elem.removeAttribute(attr)
        } else if (attr.startsWith('se:') && !this.elem.hasAttribute(attr)) {
          this.elem.setAttributeNS(NS.SE, attr, value)
        } else {
          this.elem.setAttribute(attr, value)
        }
        if (attr === 'transform') { bChangedTransform = true }
      })
      if (this.oldContent) restoreContent(this.elem, this.oldContent)
      // relocate rotational transform, if necessary
      if (!bChangedTransform) {
        relocateRotationCenter(this.elem, Object.keys(this.oldValues))
      }
    })
  }
}

// TODO: create a 'typing' command object that tracks changes in text
// if a new Typing command is created and the top command on the stack is also a Typing
// and they both affect the same element, then collapse the two commands into one

/**
* History command that can contain/execute multiple other commands.
* @implements {module:history.HistoryCommand}
*/
export class BatchCommand extends Command {
  /**
  * @param {string} [text] - An optional string visible to user related to this change
  */
  constructor (text) {
    super()
    this.text = text || 'Batch Command'
    this.stack = []
  }

  /**
  * Runs "apply" on all subcommands.
  * @param {module:history.HistoryEventHandler} handler
  * @fires module:history~Command#event:history
  * @returns {void}
  */
  apply (handler) {
    super.apply(handler, () => {
      this.stack.forEach((stackItem) => {
        console.assert(stackItem, 'stack item should not be null')
        stackItem && stackItem.apply(handler)
      })
    })
  }

  /**
  * Runs "unapply" on all subcommands.
  * @param {module:history.HistoryEventHandler} handler
  * @fires module:history~Command#event:history
  * @returns {void}
  */
  unapply (handler) {
    super.unapply(handler, () => {
      [...this.stack].reverse().forEach((stackItem) => {
        console.assert(stackItem, 'stack item should not be null')
        stackItem && stackItem.unapply(handler)
      })
    })
  }

  /**
  * Iterate through all our subcommands.
  * @returns {Element[]} All the elements we are changing
  */
  elements () {
    const elems = new Set()
    let cmd = this.stack.length
    while (cmd--) {
      if (!this.stack[cmd]) continue
      const thisElems = this.stack[cmd].elements()
      let elem = thisElems.length
      while (elem--) {
        elems.add(thisElems[elem])
      }
    }
    return [...elems]
  }

  /**
  * Adds a given command to the history stack.
  * @param {Command} cmd - The undo command object to add
  * @returns {void}
  */
  addSubCommand (cmd) {
    console.assert(cmd !== null, 'cmd should not be null')
    this.stack.push(cmd)
  }

  /**
  * @returns {boolean} Indicates whether or not the batch command is empty
  */
  isEmpty () {
    return !this.stack.length
  }
}

/**
 * Sets the text of a style sheet. A sheet written as one text or CDATA node
 * keeps that node: a CDATA section stays one when saved.
 * @function module:history.setStyleSheetText
 * @param {Element} style - A `<style>` element
 * @param {string} text
 * @returns {void}
 */
export const setStyleSheetText = (style, text) => {
  const [node] = style.childNodes
  if (style.childNodes.length === 1 && (node.nodeType === 3 || node.nodeType === 4)) {
    node.nodeValue = text
  } else {
    style.textContent = text
  }
}

/**
* History command for a change of the text of a style sheet: a rule of the
* drawing rewritten (lot S2 of the simplification audit).
* @implements {module:history.HistoryCommand}
*/
export class ChangeStyleSheetCommand extends Command {
  /**
  * @param {Element} style - The `<style>` element, its new text already set
  * @param {string} oldText - Its text before the change
  * @param {string} [text] - An optional string visible to user related to this change
  */
  constructor (style, oldText, text) {
    super()
    this.elem = style
    this.oldText = oldText
    this.newText = style.textContent
    this.text = text || 'Change style sheet'
  }

  /**
  * @param {module:history.HistoryEventHandler} handler
  * @returns {void}
  */
  apply (handler) {
    super.apply(handler, () => setStyleSheetText(this.elem, this.newText))
  }

  /**
  * @param {module:history.HistoryEventHandler} handler
  * @returns {void}
  */
  unapply (handler) {
    super.unapply(handler, () => setStyleSheetText(this.elem, this.oldText))
  }
}

/**
* @param {Command} step
* @param {Command} cmd
* @returns {boolean} Whether the step is the command or holds it
*/
const holds = (step, cmd) => step === cmd ||
  (step instanceof BatchCommand && step.stack.some((sub) => holds(sub, cmd)))

for (const [cls, name] of [
  [MoveElementCommand, 'MoveElementCommand'],
  [InsertElementCommand, 'InsertElementCommand'],
  [RemoveElementCommand, 'RemoveElementCommand'],
  [ChangeElementCommand, 'ChangeElementCommand'],
  [ChangeStyleSheetCommand, 'ChangeStyleSheetCommand'],
  [BatchCommand, 'BatchCommand']
]) {
  Object.defineProperty(cls, 'commandType', { value: name })
}

/**
 * Two steps of the same kind on the same elements, added closer than this
 * (in ms), form a single step: nudges with the arrows, characters typed in a
 * text (lot V5, S4).
 */
export const MERGE_DELAY = 1000

/** Steps kept by default; the oldest go first. */
export const HISTORY_LIMIT = 1000

/**
 * @param {Element[]} a
 * @param {Element[]} b
 * @returns {boolean} The same elements, in any order
 */
const sameElements = (a, b) => {
  if (!a || !b || a.length !== b.length) return false
  const set = new Set(a)
  return b.every((elem) => set.has(elem))
}

export class UndoManager {
  /**
  * @param {module:history.HistoryEventHandler} historyEventHandler
  */
  constructor (historyEventHandler) {
    this.handler_ = historyEventHandler || null
    this.undoStackPointer = 0
    this.undoStack = []
    /** Steps kept; 0 keeps them all. */
    this.limit = HISTORY_LIMIT
    /** Clock of the merges, replaceable in tests. */
    this.now = () => Date.now()
    this.mergeKey_ = null
    this.mergeDelay_ = MERGE_DELAY
    /** The step gathering others, between `beginGroup()` and `endGroup()`. */
    this.group_ = null

    // this is the stack that stores the original values, the elements and
    // the attribute name for begin/finish
    this.undoChangeStackPointer = -1
    this.undoableChangeStack = []
  }

  /**
  * Resets the undo stack, effectively clearing the undo/redo history.
  * @returns {void}
  */
  resetUndoStack () {
    this.undoStack = []
    this.undoStackPointer = 0
    this.handler_?.historyChanged?.()
  }

  /**
  * @returns {Integer} Current size of the undo history stack
  */
  getUndoStackSize () {
    return this.undoStackPointer
  }

  /**
  * @returns {Integer} Current size of the redo history stack
  */
  getRedoStackSize () {
    return this.undoStack.length - this.undoStackPointer
  }

  /**
  * @returns {string} String associated with the next undo command
  */
  getNextUndoCommandText () {
    return this.undoStackPointer > 0 ? this.undoStack[this.undoStackPointer - 1].getText() : ''
  }

  /**
  * @returns {string} String associated with the next redo command
  */
  getNextRedoCommandText () {
    return this.undoStackPointer < this.undoStack.length ? this.undoStack[this.undoStackPointer].getText() : ''
  }

  /**
  * Performs an undo step.
  * @returns {void}
  */
  undo () {
    if (this.undoStackPointer > 0) {
      const cmd = this.undoStack[--this.undoStackPointer]
      try {
        cmd.unapply(this.handler_)
      } finally {
        this.handler_?.flushHistoryEvents?.()
      }
    }
  }

  /**
  * Performs a redo step.
  * @returns {void}
  */
  redo () {
    if (this.undoStackPointer < this.undoStack.length && this.undoStack.length > 0) {
      const cmd = this.undoStack[this.undoStackPointer++]
      try {
        cmd.apply(this.handler_)
      } finally {
        this.handler_?.flushHistoryEvents?.()
      }
    }
  }

  /**
  * Adds a command object to the undo history stack.
  * @param {Command} cmd - The command object to add
  * @returns {void}
  */
  addCommandToHistory (cmd) {
    // TODO: we MUST compress consecutive text changes to the same element
    // (right now each keystroke is saved as a separate command that includes the
    // entire text contents of the text element)
    // TODO: consider limiting the history that we store here (need to do some slicing)

    // A gesture still going on: the step joins the others it made.
    if (this.group_) {
      this.group_.addSubCommand(cmd)
      return
    }
    // if our stack pointer is not at the end, then we have to remove
    // all commands after the pointer and insert the new command
    if (this.undoStackPointer < this.undoStack.length && this.undoStack.length > 0) {
      this.undoStack = this.undoStack.splice(0, this.undoStackPointer)
    }
    const now = this.now()
    const key = this.mergeKey_
    if (key) {
      const elements = cmd.elements()
      const last = this.undoStack[this.undoStack.length - 1]
      if (last && last.mergeKey === key && now - last.addedAt <= this.mergeDelay_ &&
        sameElements(last.mergeElements, elements)) {
        let batch = last
        if (!(last instanceof BatchCommand)) {
          batch = new BatchCommand(last.text)
          batch.addSubCommand(last)
          batch.mergeKey = key
          batch.mergeElements = last.mergeElements
          this.undoStack[this.undoStack.length - 1] = batch
        }
        batch.addSubCommand(cmd)
        batch.addedAt = now
        this.undoStackPointer = this.undoStack.length
        return
      }
      cmd.mergeKey = key
      cmd.mergeElements = elements
    }
    cmd.addedAt = now
    this.undoStack.push(cmd)
    if (this.limit > 0 && this.undoStack.length > this.limit) {
      this.undoStack.splice(0, this.undoStack.length - this.limit)
    }
    this.undoStackPointer = this.undoStack.length
    // A step added after the "changed" event of its change (a field of the
    // inspector) left Undo disabled when the history was empty before.
    this.handler_?.historyChanged?.()
  }

  /**
  * Runs `fn`; each step it adds joins the previous step if that one was added
  * under the same key, on the same elements, less than `MERGE_DELAY` ago.
  * @param {string} key - Kind of step, such as "nudge" or "text"
  * @param {() => any} fn
  * @param {number} [delay=MERGE_DELAY] - In ms; Infinity joins the steps
  *   until `endMerge()`
  * @returns {any} What `fn` returns
  */
  merging (key, fn, delay = MERGE_DELAY) {
    const previous = [this.mergeKey_, this.mergeDelay_]
    this.mergeKey_ = key
    this.mergeDelay_ = delay
    try {
      return fn()
    } finally {
      [this.mergeKey_, this.mergeDelay_] = previous
    }
  }

  /**
  * Puts `cmd` before the last step, the two forming one step: a creation
  * recorded once what is typed in it already is (lot V5).
  * @param {Command} cmd
  * @returns {boolean} False when there is no last step, or it was undone
  */
  prependToLast (cmd) {
    const last = this.undoStack[this.undoStack.length - 1]
    if (!last || this.undoStackPointer !== this.undoStack.length) return false
    const batch = new BatchCommand(cmd.text)
    batch.addSubCommand(cmd)
    batch.addSubCommand(last)
    batch.mergeKey = last.mergeKey
    batch.mergeElements = last.mergeElements
    batch.addedAt = last.addedAt
    this.undoStack[this.undoStack.length - 1] = batch
    return true
  }

  /**
  * The next step will not join the last one, whatever its key: the editing
  * of a text ends, for instance.
  * @returns {void}
  */
  endMerge () {
    const last = this.undoStack[this.undoStack.length - 1]
    if (last) last.mergeKey = null
  }

  /**
  * Opens a step that gathers every step added until `endGroup()`, however
  * long it takes: a value dragged on the icon of its field applies it at
  * each move of the pointer, and is undone at once (lot Valeurs glissées).
  * @param {string} [text] - Text of the step; by default that of the first
  *   step it gathers
  * @returns {boolean} False when a group is already open
  */
  beginGroup (text = '') {
    if (this.group_) return false
    this.group_ = new BatchCommand(text)
    this.groupNamed_ = Boolean(text)
    return true
  }

  /**
  * @returns {boolean} Whether a group is open
  */
  isGrouping () {
    return Boolean(this.group_)
  }

  /**
  * Closes the group: its steps go to the history as one step, or as the
  * step itself when there is only one.
  * @returns {Command|null} The step added, or null when there was none
  */
  endGroup () {
    const group = this.group_
    this.group_ = null
    if (!group || group.isEmpty()) return null
    const step = group.stack.length === 1 ? group.stack[0] : group
    if (step === group && !this.groupNamed_) group.text = group.stack[0].text
    this.addCommandToHistory(step)
    return step
  }

  /**
  * Closes the group and undoes its steps, which never reach the history:
  * Escape during the drag gives the value it had back.
  * @returns {boolean} False when there was nothing to undo
  */
  cancelGroup () {
    const group = this.group_
    this.group_ = null
    if (!group || group.isEmpty()) return false
    try {
      group.unapply(this.handler_)
    } finally {
      this.handler_?.flushHistoryEvents?.()
    }
    return true
  }

  /**
  * @returns {Command[]} The steps, oldest first; those from
  *   `getUndoStackSize()` on can be redone
  */
  getSteps () {
    return [...this.undoStack]
  }

  /**
  * Takes back the last step, when it holds `cmd`, as if it had never been
  * added: it is undone without the history handler (the selection stays)
  * and cannot be redone. A change the user did not confirm goes this way
  * (lot S2). In a step that merged others, only the last of them goes.
  * @param {Command} cmd
  * @returns {boolean} False when the last step does not hold it, or was undone
  */
  withdraw (cmd) {
    const last = this.undoStack[this.undoStack.length - 1]
    if (!last || this.undoStackPointer !== this.undoStack.length) return false
    if (last.mergeKey && last instanceof BatchCommand && last.stack.length > 1) {
      const sub = last.stack[last.stack.length - 1]
      if (!holds(sub, cmd)) return false
      last.stack.pop()
      sub.unapply(null)
      return true
    }
    if (!holds(last, cmd)) return false
    this.undoStack.pop()
    this.undoStackPointer = this.undoStack.length
    last.unapply(null)
    return true
  }

  /**
  * Adds a command to the change being recorded between
  * `beginUndoableChange()` and `finishUndoableChange()`: the batch that
  * the latter returns holds it, after the changes of the attribute. A rule
  * of a style sheet rewritten instead of an attribute goes this way (lot S2).
  * @param {Command} cmd
  * @returns {boolean} False when no change is being recorded
  */
  recordInChange (cmd) {
    const changeset = this.undoableChangeStack[this.undoChangeStackPointer]
    if (!changeset) return false
    changeset.extra.push(cmd)
    return true
  }

  /**
  * @returns {boolean} Whether a change is being recorded, between
  *   `beginUndoableChange()` and `finishUndoableChange()`
  */
  isRecordingChange () {
    return Boolean(this.undoableChangeStack[this.undoChangeStackPointer])
  }

  /**
  * This function tells the canvas to remember the old values of the
  * `attrName` attribute for each element sent in.  The elements and values
  * are stored on a stack, so the next call to `finishUndoableChange()` will
  * pop the elements and old values off the stack, gets the current values
  * from the DOM and uses all of these to construct the undo-able command.
  * @param {string} attrName - The name of the attribute being changed
  * @param {Element[]} elems - Array of DOM elements being changed
  * @returns {void}
  */
  beginUndoableChange (attrName, elems) {
    const p = ++this.undoChangeStackPointer
    let i = elems.length
    const oldValues = new Array(i); const elements = new Array(i)
    // The content of a text, which its lines make: a change of it, or of
    // its font, lays it out again (texts of several lines).
    const contents = new Array(i)
    const layout = attrName === '#text' || LAYOUT_ATTRS.has(attrName)
    while (i--) {
      const elem = elems[i]
      if (!elem) { continue }
      elements[i] = elem
      oldValues[i] = attrName === '#text' ? getTextSource(elem) : elem.getAttribute(attrName)
      if (layout && elem.localName === 'text') contents[i] = cloneContent(elem)
    }
    this.undoableChangeStack[p] = {
      attrName,
      oldValues,
      elements,
      contents,
      // Commands added by recordInChange()
      extra: []
    }
  }

  /**
  * This function returns a `BatchCommand` object which summarizes the
  * change since `beginUndoableChange` was called.  The command can then
  * be added to the command history.
  * @returns {BatchCommand} Batch command object with resulting changes
  */
  finishUndoableChange () {
    const p = this.undoChangeStackPointer--
    const changeset = this.undoableChangeStack[p]
    const { attrName } = changeset
    const batchCmd = new BatchCommand(`Change ${attrName}`)
    let i = changeset.elements.length
    while (i--) {
      const elem = changeset.elements[i]
      if (!elem) { continue }
      const changes = {}
      changes[attrName] = changeset.oldValues[i]
      // The content of a text is not an attribute: typing it was never
      // recorded (lot V5).
      const current = attrName === '#text' ? getTextSource(elem) : elem.getAttribute(attrName)
      if (changes[attrName] !== current) {
        const content = changeset.contents?.[i]
        const laidOut = content && !sameContent(content, elem)
        batchCmd.addSubCommand(new ChangeElementCommand(elem, changes, attrName, laidOut ? content : undefined))
      }
    }
    changeset.extra.forEach((cmd) => batchCmd.addSubCommand(cmd))
    this.undoableChangeStack[p] = null
    return batchCmd
  }
}
