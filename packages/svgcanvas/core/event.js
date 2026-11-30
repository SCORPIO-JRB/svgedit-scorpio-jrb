/**
 * Tools for event.
 * @module event
 * @license MIT
 * @copyright 2011 Jeff Schiller
 */
import {
  assignAttributes, cleanupElement, getElement, getRotationAngle, snapToGrid, walkTree,
  preventClickDefault, setHref, getBBox
} from './utilities.js'
import {
  convertAttrs, getTypeMap
} from './units.js'
import {
  transformPoint, hasMatrixTransform, getMatrix, snapToAngle, getTransformList, normalizeRotationAngle
} from './math.js'
import { withStartTransform } from './recalculate.js'
import * as draw from './draw.js'
import * as hstry from './history.js'
import { findPos } from '../common/util.js'
import { isMac } from '../common/browser.js'
import { isDeepClick } from './selection-nav.js'
import { SnapIndex, SNAP_THRESHOLD, measureGuides, snapMove, snapPoint, snapResize, snapPorts } from './snap.js'
import { FRAME_PRESETS, DEFAULT_PRESET, frameSnapBoxes } from './frames.js'
import {
  beginGroupResize,
  updateGroupResize,
  commitGroupResize,
  beginGroupRotate,
  updateGroupRotate,
  commitGroupRotate,
  beginGroupScale,
  updateGroupScale,
  commitGroupScale,
  isGroupScaling,
  cancelGroupGesture,
  isGroupGesture,
  isGroupResizing,
  isGroupRotating,
  drawingBoxOf,
  parentDelta,
  parentToDrawing
} from './multi-transform.js'
import { isFidelityOn } from './fidelity.js'
import { NS } from './namespaces.js'
import { startTextBoxResize, resizeTextBox, restoreContent } from './text-lines.js'

// The tools whose points snap while drawing (lot V2). The grid keeps its own
// snapping there, as before.
const DRAW_SNAP_MODES = new Set(['rect', 'square', 'image', 'foreignObject', 'line', 'ellipse'])
/** The tools that add an object to the current layer (lot V7: not a locked one). */
const DRAWING_MODES = new Set(['rect', 'square', 'circle', 'ellipse', 'line', 'fhellipse', 'fhrect', 'fhpath',
  'path', 'text', 'image', 'foreignObject', 'star', 'polygon', 'shapelib', 'connector'])

const {
  InsertElementCommand,
  BatchCommand,
  ChangeElementCommand
} = hstry

let svgCanvas = null
let moveSelectionThresholdReached = false
// Snapping of the move or resize in progress (lot V2): the visible
// neighbours, indexed once at its start, and the box that moves.
let snapSession = null
// Alt was held when the drag started on a selected element: duplicate the
// selection once the drag really starts, and move the copies.
let duplicateOnDrag = false
// Insertion of the Alt+drag copies, recorded with their move as one undo step
// when the mouse is released, and the selection it replaced.
let pendingCloneCmd = null
let selectionBeforeClone = null
// Elements that stay selected during a Shift+drag rubber band.
let rubberBandBase = new Set()
// The box of a single text changed by a grip (Figma): its lines break again,
// its font stays. The Scale tool scales a text.
let textBoxResize = null
// Rotation of a single element started from a zone outside a corner: the
// difference between its angle and the pointer's, so that it does not jump.
// Null for the handle above the frame, whose behaviour is unchanged.
let rotateOffset = null
// A single circle resized with free proportions: the scale the gesture
// really applies, put back before the release writes the circle (see
// mouseMoveEvent).
let circleResize = null

/**
 * Puts back the scale of a circle's resize gesture, replaced during the
 * gesture by the preview of the circle it gives.
 * @param {Element} elem
 * @param {{ox: number, oy: number, sx: number, sy: number}} gesture
 * @returns {void}
 */
const restoreCircleScale = (elem, { ox, oy, sx, sy }) => {
  const tlist = getTransformList(elem)
  const N = tlist?.numberOfItems || 0
  if (N < 3) { return }
  const svgRoot = svgCanvas.getSvgRoot()
  const back = svgRoot.createSVGTransform()
  const scale = svgRoot.createSVGTransform()
  const origin = svgRoot.createSVGTransform()
  back.setTranslate(ox, oy)
  scale.setScale(sx, sy)
  origin.setTranslate(-ox, -oy)
  tlist.replaceItem(back, N - 3)
  tlist.replaceItem(scale, N - 2)
  tlist.replaceItem(origin, N - 1)
}

/**
 * Pointer angle about an element's centre, as the rotation handle measures it:
 * 0 when the pointer is straight above the centre.
 * @param {Element} elem
 * @param {number} x - Pointer, in the drawing's coordinates
 * @param {number} y
 * @returns {number} Degrees
 */
const pointerAngleAbout = (elem, x, y) => {
  const box = getBBox(elem)
  const center = transformPoint(box.x + box.width / 2, box.y + box.height / 2, getMatrix(elem))
  return ((Math.atan2(center.y - y, center.x - x) * (180 / Math.PI)) - 90) % 360
}

/** Where the pointer was last seen over the canvas, for refreshHover. */
let lastHoverPoint = null

/**
 * Outlines again what a click would select, after Ctrl (Cmd on macOS) was
 * pressed or released without moving the pointer.
 * @function module:event.SvgCanvas#refreshHover
 * @param {KeyboardEvent} evt Gives the modifiers held
 * @returns {void}
 */
const refreshHover = (evt) => {
  if (!lastHoverPoint) { return }
  updateHover({
    ...lastHoverPoint,
    buttons: 0,
    ctrlKey: Boolean(evt?.ctrlKey),
    metaKey: Boolean(evt?.metaKey),
    altKey: Boolean(evt?.altKey)
  })
}

// Whether the guides show a measure (and not the snapping of a gesture).
let measuring = false

/**
 * Alt held over an object, or over the page, with a selection: the
 * distances from the selection to it (lot V2).
 * @param {MouseEvent} evt
 * @param {Element|null} target The object under the pointer, if any
 * @returns {void}
 */
const updateMeasure = (evt, target) => {
  const mgr = svgCanvas.selectorManager
  const selected = svgCanvas.getSelectedElements().filter(Boolean)
  if (!evt.altKey || !selected.length || !mgr?.showGuides) {
    if (measuring) { mgr?.hideGuides?.() }
    measuring = false
    return
  }
  let from = null
  let to = null
  try {
    from = drawingBoxOf(selected)
    to = target ? drawingBoxOf([target]) : null
  } catch (err) {
    from = null
  }
  if (!to) {
    const res = svgCanvas.getResolution?.()
    to = { x: 0, y: 0, width: res?.w ?? svgCanvas.contentW, height: res?.h ?? svgCanvas.contentH }
  }
  if (!from) { return }
  mgr.showGuides(measureGuides(from, to))
  measuring = true
}

/**
 * Outlines the element a click would select: the one getMouseTarget returns,
 * unless it is already selected. Only in the selection tool, when no button
 * is down.
 * @param {MouseEvent} evt
 * @returns {void}
 */
const updateHover = (evt) => {
  const mgr = svgCanvas.selectorManager
  if (!mgr?.showHover) { return }
  lastHoverPoint = { target: evt.target, clientX: evt.clientX, clientY: evt.clientY }
  if (svgCanvas.getCurrentMode() !== 'select' || evt.buttons || svgCanvas.spaceKey) {
    mgr.hideHover()
    if (measuring) { mgr.hideGuides?.() }
    measuring = false
    return
  }
  let target = null
  try {
    // With Ctrl (Cmd on macOS), the deepest object: what a Ctrl+click takes.
    target = (isDeepClick(evt, isMac()) && svgCanvas.getDeepTarget?.(evt)?.elem) ||
      svgCanvas.getMouseTarget(evt)
  } catch (e) {
    target = null
  }
  // As on mousedown, a link around a single element selects that element.
  if (target?.tagName === 'a' && target.childNodes.length === 1) {
    target = target.firstChild
  }
  if (!target || target.nodeType !== 1 || target === svgCanvas.getSvgRoot() ||
    target === mgr.selectorParentGroup || svgCanvas.getSelectedElements().includes(target)) {
    mgr.hideHover()
    // Over the canvas, the page or the selection itself: the distances to
    // the page.
    updateMeasure(evt, null)
    return
  }
  mgr.showHover(target)
  updateMeasure(evt, target)
}

/**
* @function module:undo.init
* @param {module:undo.eventContext} eventContext
* @returns {void}
*/
export const init = (canvas) => {
  svgCanvas = canvas
  svgCanvas.mouseDownEvent = mouseDownEvent
  svgCanvas.mouseMoveEvent = mouseMoveEvent
  svgCanvas.dblClickEvent = dblClickEvent
  svgCanvas.mouseUpEvent = mouseUpEvent
  svgCanvas.mouseOutEvent = mouseOutEvent
  svgCanvas.DOMMouseScrollEvent = DOMMouseScrollEvent
  svgCanvas.cancelGesture = cancelGesture
  svgCanvas.refreshHover = refreshHover
}

const getBsplinePoint = (t) => {
  const spline = { x: 0, y: 0 }
  const p0 = { x: svgCanvas.getControllPoint2('x'), y: svgCanvas.getControllPoint2('y') }
  const p1 = { x: svgCanvas.getControllPoint1('x'), y: svgCanvas.getControllPoint1('y') }
  const p2 = { x: svgCanvas.getStart('x'), y: svgCanvas.getStart('y') }
  const p3 = { x: svgCanvas.getEnd('x'), y: svgCanvas.getEnd('y') }
  const S = 1.0 / 6.0
  const t2 = t * t
  const t3 = t2 * t

  const m = [
    [-1, 3, -3, 1],
    [3, -6, 3, 0],
    [-3, 0, 3, 0],
    [1, 4, 1, 0]
  ]

  spline.x = S * (
    (p0.x * m[0][0] + p1.x * m[0][1] + p2.x * m[0][2] + p3.x * m[0][3]) * t3 +
    (p0.x * m[1][0] + p1.x * m[1][1] + p2.x * m[1][2] + p3.x * m[1][3]) * t2 +
    (p0.x * m[2][0] + p1.x * m[2][1] + p2.x * m[2][2] + p3.x * m[2][3]) * t +
    (p0.x * m[3][0] + p1.x * m[3][1] + p2.x * m[3][2] + p3.x * m[3][3])
  )
  spline.y = S * (
    (p0.y * m[0][0] + p1.y * m[0][1] + p2.y * m[0][2] + p3.y * m[0][3]) * t3 +
    (p0.y * m[1][0] + p1.y * m[1][1] + p2.y * m[1][2] + p3.y * m[1][3]) * t2 +
    (p0.y * m[2][0] + p1.y * m[2][1] + p2.y * m[2][2] + p3.y * m[2][3]) * t +
    (p0.y * m[3][0] + p1.y * m[3][1] + p2.y * m[3][2] + p3.y * m[3][3])
  )

  return {
    x: spline.x,
    y: spline.y
  }
}

const beginDragTransform = (svgRoot, selectedElements) => {
  svgCanvas.dragStartTransforms = new Map()
  // Elements under a group that scales or turns them take the move in its
  // coordinates: their group's matrix is read once, here.
  svgCanvas.dragParentMatrices = new Map()
  const layer = svgCanvas.getCurrentDrawing?.()?.getCurrentLayer?.()
  for (const selectedElement of selectedElements) {
    if (!selectedElement || selectedElement.parentNode === layer) { continue }
    const P = parentToDrawing(selectedElement)
    if (P.a !== 1 || P.b !== 0 || P.c !== 0 || P.d !== 1) { svgCanvas.dragParentMatrices.set(selectedElement, P) }
  }
  // A translation does not change an element's own bounding box, so every
  // selection box is read once here, before any write, and reused on each
  // mousemove. Reading it inside the move loop forced one layout per element.
  svgCanvas.dragStartBBoxes = new Map()
  const measure = svgCanvas.getSelector?.()?.getSelectionBBox
  for (const selectedElement of selectedElements) {
    if (!selectedElement || !measure) { continue }
    svgCanvas.dragStartBBoxes.set(selectedElement, measure(selectedElement))
  }
  // Box of the dragged elements, read before the drag transform is added:
  // its top left corner is the position the dimension label shows.
  const dragged = selectedElements.filter(Boolean)
  svgCanvas.dragStartFrame = measure
    ? drawingBoxOf(dragged, dragged.map((elem) => svgCanvas.dragStartBBoxes.get(elem)))
    : null
  // The translation of each element, kept to be set again on each move
  // rather than replaced (lot V5).
  svgCanvas.dragTransforms = new Map()
  for (const selectedElement of selectedElements) {
    if (!selectedElement) { continue }
    svgCanvas.dragStartTransforms.set(
      selectedElement,
      selectedElement.getAttribute('transform') || ''
    )
    const tlist = getTransformList(selectedElement)
    if (!tlist) { continue }
    const xform = svgRoot.createSVGTransform()
    xform.setTranslate(0, 0)
    if (tlist.numberOfItems) {
      tlist.insertItemBefore(xform, 0)
    } else {
      tlist.appendItem(xform)
    }
    // The item of the list itself, which writes the attribute when it changes.
    svgCanvas.dragTransforms.set(selectedElement, tlist.getItem(0))
  }
  svgCanvas.hasDragStartTransform = true
}

/**
 * Ends the aggregated drag of the interaction layer (lot V5): the frames of
 * the selection lose their common translation, and the translations of the
 * elements are no longer kept.
 * @returns {void}
 */
const endDragOffset = () => {
  svgCanvas.selectorManager?.clearDragOffset?.()
  svgCanvas.dragTransforms = null
}

/**
 * The snapping options of a pointer event, or null when nothing snaps:
 * neither the objects nor the grid are on, or Ctrl (Cmd) is held.
 * @param {MouseEvent} evt
 * @returns {{tolerance: number, grid: number, objects: boolean}|null}
 */
const snapOptions = (evt) => {
  const config = svgCanvas.getCurConfig()
  const objects = config.objectSnapping !== false
  let grid = 0
  if (config.gridSnapping) {
    // The step is in the base unit (see snapToGrid).
    const unit = config.baseUnit && config.baseUnit !== 'px' ? (getTypeMap()[config.baseUnit] || 1) : 1
    grid = (Number(config.snappingStep) || 10) * unit
  }
  if ((!objects && !grid) || evt.ctrlKey || evt.metaKey) { return null }
  return { tolerance: SNAP_THRESHOLD / svgCanvas.getZoom(), grid, objects }
}

/**
 * The boxes the gesture can snap to: the visible elements of the visible
 * layers (and of the group being edited) that are not moving, in the view,
 * and the page.
 * @param {Element[]} moving
 * @returns {module:snap.Box[]}
 */
const snapTargets = (moving) => {
  const content = svgCanvas.getSvgContent()
  // What moves, and the groups that hold it, are no neighbours.
  const excluded = new Set()
  moving.filter(Boolean).forEach((elem) => {
    for (let node = elem; node && node !== content; node = node.parentNode) { excluded.add(node) }
  })
  // Nor the connectors joined to it: they follow the gesture.
  const moves = (id) => {
    const end = id && content.querySelector(`[id="${CSS.escape(id)}"]`)
    return Boolean(end) && moving.some((elem) => elem?.contains?.(end))
  }
  const follows = (elem) => (elem.getAttributeNS(NS.SE, 'connector') ?? '').split(' ').some(moves)
  const candidates = []
  const visible = (elem) => elem.getAttribute('display') !== 'none' && elem.style?.display !== 'none'
  const take = (parent) => {
    for (const elem of parent.children) {
      if (!excluded.has(elem) && elem.getBBox && visible(elem) && !['title', 'defs', 'desc', 'metadata', 'style'].includes(elem.tagName) &&
        !follows(elem)) {
        candidates.push(elem)
      }
    }
  }
  for (const layer of content.children) {
    if (layer.tagName === 'g' && visible(layer) && !layer.classList.contains('temp')) { take(layer) }
  }
  const group = svgCanvas.getCurrentGroup?.()
  if (group) { take(group) }
  const view = svgCanvas.getVisibleRect?.()
  const boxes = []
  for (const elem of candidates) {
    let box = null
    try { box = drawingBoxOf([elem]) } catch (err) { box = null }
    if (!box || (!box.width && !box.height)) { continue }
    if (view && (box.x > view.x + view.width || box.y > view.y + view.height ||
      box.x + box.width < view.x || box.y + box.height < view.y)) { continue }
    boxes.push(box)
  }
  const res = svgCanvas.getResolution?.()
  const origin = svgCanvas.getPageOrigin?.() ?? { x: 0, y: 0 }
  boxes.push({ x: origin.x, y: origin.y, width: res?.w ?? svgCanvas.contentW, height: res?.h ?? svgCanvas.contentH, page: true })
  // The frames to export, as the page (lot V5).
  boxes.push(...frameSnapBoxes())
  return boxes
}

/**
 * The ports of the symbols that move, and those of the symbols that do not
 * (lot V7): the magnets of the move. Only the ports the symbols declare.
 * @param {Element[]} moving
 * @returns {{moving: Array<{x: number, y: number}>, targets: Array<{x: number, y: number}>}|null}
 */
const portMagnets = (moving) => {
  if (!svgCanvas.portsOf || !svgCanvas.hasDeclaredPorts) { return null }
  const content = svgCanvas.getSvgContent()
  const list = moving.filter(Boolean)
  const movingUses = list.flatMap((elem) => (elem.localName === 'use' ? [elem] : [...elem.querySelectorAll?.('use') ?? []]))
    .filter((use) => svgCanvas.hasDeclaredPorts(use))
  if (!movingUses.length) { return null }
  const declared = (use) => svgCanvas.portsOf(use).filter((port) => !port.implicit)
  const targets = [...content.querySelectorAll('use')]
    .filter((use) => !list.some((elem) => elem === use || elem.contains?.(use)) && svgCanvas.hasDeclaredPorts(use) &&
      use.getAttribute('display') !== 'none')
    .flatMap(declared)
  if (!targets.length) { return null }
  return { moving: movingUses.flatMap(declared), targets }
}

/**
 * Starts the snapping of a gesture.
 * @param {Element[]} moving
 * @param {module:snap.Box|null} frame
 * @returns {void}
 */
const startSnap = (moving, frame) => {
  const config = svgCanvas.getCurConfig()
  if (!frame || (config.objectSnapping === false && !config.gridSnapping)) {
    snapSession = { index: null, frame: null }
    return
  }
  const start = performance.now()
  const boxes = config.objectSnapping === false ? [] : snapTargets(moving)
  snapSession = { index: new SnapIndex(boxes), frame, ports: portMagnets(moving) }
  // For the bench: the start of a gesture reads every visible box once.
  svgCanvas.snapTiming = { index: performance.now() - start, boxes: boxes.length, search: 0 }
}

/**
 * A point being drawn, snapped to the visible objects and the page.
 * @param {MouseEvent} evt
 * @param {number} x
 * @param {number} y
 * @returns {{x: number, y: number}}
 */
const snapDrawnPoint = (evt, x, y) => {
  if (!snapSession) { startSnap([], { x, y, width: 0, height: 0 }) }
  const options = snapSession.index ? snapOptions(evt) : null
  if (!options || !options.objects) {
    svgCanvas.selectorManager.hideGuides?.()
    return { x, y }
  }
  const snapped = snapPoint(snapSession.index, x, y, { ...options, grid: 0 })
  svgCanvas.selectorManager.showGuides?.(snapped.guides)
  return { x: snapped.x, y: snapped.y }
}

/**
 * Ends the snapping of a gesture and takes its guides away.
 * @returns {void}
 */
const endSnap = () => {
  snapSession = null
  svgCanvas.selectorManager?.hideGuides?.()
}

/**
 * The pointer of a resize, moved so that the dragged edges come to the
 * neighbours, to their sizes or to the grid. Only for boxes that follow the
 * pointer one for one: neither turned nor in a scaled group.
 * @param {MouseEvent} evt
 * @param {Element[]} elements
 * @param {number} x The pointer, in units of the drawing
 * @param {number} y
 * @returns {{x: number, y: number}}
 */
const snapResizePointer = (evt, elements, x, y) => {
  if (!snapSession) {
    const elems = elements.filter(Boolean)
    const plain = elems.every((elem) => {
      const P = parentToDrawing(elem)
      return P.a === 1 && P.d === 1 && !P.b && !P.c && !getRotationAngle(elem)
    })
    startSnap(elems, plain ? drawingBoxOf(elems) : null)
  }
  const snapping = snapSession.index ? snapOptions(evt) : null
  if (!snapping) {
    svgCanvas.selectorManager.hideGuides?.()
    return { x, y }
  }
  const startX = svgCanvas.getRStartX()
  const startY = svgCanvas.getRStartY()
  const snapped = snapResize(snapSession.index, snapSession.frame, svgCanvas.getCurrentResizeMode(),
    x - startX, y - startY, { ...snapping, centered: evt.altKey, proportional: evt.shiftKey })
  svgCanvas.selectorManager.showGuides?.(snapped.guides)
  return { x: startX + snapped.dx, y: startY + snapped.dy }
}

/**
 * Resizes the selectors of the given elements. Every selection box is read
 * first, then every selector is written, so the browser lays out once instead
 * of once per element.
 * @param {Element[]} elements - Stops at the first empty slot
 * @returns {void}
 */
const resizeSelectors = (elements) => {
  const measure = svgCanvas.getSelector?.()?.getSelectionBBox
  const boxes = []
  for (const element of elements) {
    if (!element) { break }
    boxes.push([element, measure ? measure(element) : undefined])
  }
  boxes.forEach(([element, bbox]) => {
    svgCanvas.selectorManager.requestSelector(element).resize(bbox, Boolean(bbox))
  })
}

/**
 * Records Alt+drag copies that no move was recorded with, so that they can
 * still be undone.
 * @returns {void}
 */
const flushPendingClone = () => {
  if (pendingCloneCmd) {
    svgCanvas.addCommandToHistory(pendingCloneCmd)
  }
  pendingCloneCmd = null
  selectionBeforeClone = null
}

/**
 * Cancels the gesture in progress, for Escape while the mouse button is down:
 * a move, an Alt+drag duplicate, a resize, a rotation or a rubber band.
 * Everything returns to its state at the start of the drag and nothing is
 * added to the history. The coming mouseup is then ignored.
 * @function module:svgcanvas.SvgCanvas#cancelGesture
 * @returns {boolean} True when a gesture was cancelled
 */
const cancelGesture = () => {
  if (!svgCanvas.getStarted()) { return false }
  // The handle of a corner (lot Coins): the corners as they were.
  if (svgCanvas.cornerActions?.isDragging()) {
    svgCanvas.cornerActions.cancel()
    svgCanvas.setStarted(false)
    return true
  }
  // A click of the pen on a path (lot Plume): the path, or the shape it was.
  if (svgCanvas.pathActions.cancelPen?.()) {
    svgCanvas.setStarted(false)
    return true
  }
  const mode = svgCanvas.getCurrentMode()
  if (!['select', 'resize', 'rotate', 'multiselect'].includes(mode)) { return false }
  endSnap()

  const restoreTransform = (elem, value) => {
    // The drag edited the transform list through the SVG DOM, and the browser
    // writes such changes to the attribute lazily: without this read,
    // removeAttribute() found no attribute and the drag transform stayed.
    elem.getAttribute('transform')
    if (value) {
      elem.setAttribute('transform', value)
    } else {
      elem.removeAttribute('transform')
    }
  }
  const selectedElements = svgCanvas.getSelectedElements().filter(Boolean)

  switch (mode) {
    case 'select':
      svgCanvas.dragStartTransforms?.forEach((value, elem) => restoreTransform(elem, value))
      if (pendingCloneCmd) {
        // Alt+drag: remove the copies and select the originals again.
        const originals = selectionBeforeClone || []
        svgCanvas.clearSelection(true)
        pendingCloneCmd.elements().forEach((elem) => elem.remove())
        svgCanvas.addToSelection(originals)
      }
      break
    case 'resize':
    case 'rotate':
      if (isGroupGesture()) {
        cancelGroupGesture()
        break
      }
      // Otherwise the handles belong to a single element.
      if (selectedElements[0]) {
        restoreTransform(selectedElements[0], svgCanvas.getStartTransform())
      }
      if (textBoxResize) {
        // The width, the place and the lines the text had
        const { text, before, content } = textBoxResize
        for (const [name, value] of Object.entries(before)) {
          if (value === null) {
            text.removeAttribute(name)
          } else {
            text.setAttribute(name, value)
          }
        }
        restoreContent(text, content)
      }
      if (mode === 'rotate') {
        // Drop the undoable change opened on mousedown.
        svgCanvas.undoMgr.finishUndoableChange()
      }
      break
    case 'multiselect': {
      svgCanvas.getRubberBox()?.setAttribute('display', 'none')
      svgCanvas.setCurBBoxes([])
      // Back to the selection kept when the band started (Shift+drag).
      const toRemove = selectedElements.filter((elem) => !rubberBandBase.has(elem))
      if (toRemove.length) {
        svgCanvas.removeFromSelection(toRemove)
      }
      const toAdd = [...rubberBandBase].filter((elem) => !selectedElements.includes(elem))
      if (toAdd.length) {
        svgCanvas.addToSelection(toAdd)
      }
      break
    }
  }

  svgCanvas.dragStartTransforms = null
  endDragOffset()
  svgCanvas.dragStartBBoxes = null
  svgCanvas.dragParentMatrices = null
  svgCanvas.dragStartFrame = null
  svgCanvas.hasDragStartTransform = false
  svgCanvas.selectorManager.hideDimension?.()
  rotateOffset = null
  circleResize = null
  duplicateOnDrag = false
  moveSelectionThresholdReached = false
  pendingCloneCmd = null
  selectionBeforeClone = null
  textBoxResize = null
  svgCanvas.setStarted(false)
  svgCanvas.setCurrentMode('select')

  const selection = svgCanvas.getSelectedElements()
  resizeSelectors(selection)
  const remaining = selection.filter(Boolean)
  if (remaining.length === 1) {
    svgCanvas.selectorManager.requestSelector(remaining[0]).showGrips(true)
  }
  svgCanvas.call('selected', selection)
  return true
}

// Update only the temporary drag transform inserted at index 0.
const updateTransformList = (svgRoot, element, dx, dy) => {
  const xform = svgRoot.createSVGTransform()
  // A move on the drawing, in the coordinates of the element's group (read
  // once per drag, see beginDragTransform).
  const parent = svgCanvas.dragParentMatrices?.get(element)
  const move = parent ? parentDelta(element, dx, dy, parent) : { dx, dy }
  xform.setTranslate(move.dx, move.dy)
  const tlist = getTransformList(element)
  if (!tlist) { return }
  if (tlist.numberOfItems) {
    if (typeof tlist.replaceItem === 'function') {
      tlist.replaceItem(xform, 0)
    } else {
      tlist.removeItem(0)
      tlist.insertItemBefore(xform, 0)
    }
  } else {
    tlist.appendItem(xform)
  }
}

/**
 *
 * @param {MouseEvent} evt
 * @fires module:svgcanvas.SvgCanvas#event:transition
 * @fires module:svgcanvas.SvgCanvas#event:ext_mouseMove
 * @returns {void}
 */
const mouseMoveEvent = (evt) => {
  // Without a gesture, the mouse only shows what a click would select.
  if (!svgCanvas.getStarted()) {
    if (svgCanvas.getCurrentMode() === 'path') {
      // The pen shows the end of a path it would extend (lot Chemins).
      const pt = transformPoint(evt.clientX, evt.clientY, svgCanvas.getrootSctm())
      svgCanvas.pathActions.showEndAt(pt.x, pt.y)
    }
    // Its cursor says what a click does: delete a node, add one (lot Plume).
    if (['path', 'pathedit'].includes(svgCanvas.getCurrentMode())) {
      svgCanvas.pathActions.penHover?.(evt)
    }
    updateHover(evt)
    return
  }
  if (evt.button === 1 || svgCanvas.spaceKey) { return }

  // The drag of the handle of a corner (lot Coins).
  if (svgCanvas.cornerActions?.isDragging()) {
    evt.preventDefault()
    svgCanvas.cornerActions.move(evt)
    return
  }

  svgCanvas.textActions.init()

  evt.preventDefault()

  const selectedElements = svgCanvas.getSelectedElements()
  const zoom = svgCanvas.getZoom()
  const svgRoot = svgCanvas.getSvgRoot()
  const selected = selectedElements[0]

  let i
  let xya
  let cx
  let cy
  let dx
  let dy
  let angle
  let box

  const pt = transformPoint(evt.clientX, evt.clientY, svgCanvas.getrootSctm())
  const mouseX = pt.x * zoom
  const mouseY = pt.y * zoom
  const shape = getElement(svgCanvas.getId())

  let realX = mouseX / zoom
  let x = realX
  let realY = mouseY / zoom
  let y = realY

  if (svgCanvas.getCurConfig().gridSnapping) {
    x = snapToGrid(x)
    y = snapToGrid(y)
  }
  if (DRAW_SNAP_MODES.has(svgCanvas.getCurrentMode())) {
    ({ x, y } = snapDrawnPoint(evt, x, y))
  }

  let tlist
  switch (svgCanvas.getCurrentMode()) {
    case 'select': {
      // we temporarily use a translate on the element(s) being dragged
      // this transform is removed upon mousing up and the element is
      // relocated to the new location
      if (selected) {
        // The move asked by the pointer; the snapping below brings the
        // edges and middles of what moves to the neighbours and the grid.
        dx = realX - svgCanvas.getRStartX()
        dy = realY - svgCanvas.getRStartY()

        // Enable moving selection only if the pointer moved more than 3 screen
        // pixels, whatever the zoom. This prevents objects from being
        // accidentally moved when (initially) selected.
        const deltaThreshold = 3
        const deltaThresholdReached = Math.abs(dx * zoom) > deltaThreshold || Math.abs(dy * zoom) > deltaThreshold
        moveSelectionThresholdReached = moveSelectionThresholdReached || deltaThresholdReached

        if (moveSelectionThresholdReached) {
          let dragged = selectedElements
          if (!svgCanvas.hasDragStartTransform) {
            if (duplicateOnDrag) {
              // Alt+drag: copy what is being dragged, then move the copies.
              // The copies enter the history with their move, on mouse up.
              duplicateOnDrag = false
              selectionBeforeClone = selectedElements.filter(Boolean)
              pendingCloneCmd = svgCanvas.cloneSelectedElements(0, 0, { addToHistory: false }) || null
              dragged = svgCanvas.getSelectedElements()
            }
            beginDragTransform(svgRoot, dragged)
          } else {
            dragged = svgCanvas.getSelectedElements()
          }
          if (!snapSession) { startSnap(dragged, svgCanvas.dragStartFrame) }
          const snapping = snapSession.index ? snapOptions(evt) : null
          // A port within reach of another wins (lot V7).
          const onPort = snapping && snapSession.ports
            ? snapPorts(snapSession.ports.moving, snapSession.ports.targets, dx, dy, snapping.tolerance * 1.5)
            : null
          if (onPort) {
            dx = onPort.dx
            dy = onPort.dy
            svgCanvas.selectorManager.showGuides?.(onPort.guides)
          } else if (snapping) {
            const searchStart = performance.now()
            const snapped = snapMove(snapSession.index, snapSession.frame, dx, dy, snapping)
            if (svgCanvas.snapTiming) { svgCanvas.snapTiming.search = performance.now() - searchStart }
            dx = snapped.dx
            dy = snapped.dy
            svgCanvas.selectorManager.showGuides?.(snapped.guides)
          } else {
            svgCanvas.selectorManager.hideGuides?.()
          }
          // The interaction layer moves as one (lot V5, S1): the frames of
          // the selection take a single translation, and each element its
          // own, set again rather than replaced. 5 000 objects moved in
          // 77 ms a move, mostly computing each frame again.
          const manager = svgCanvas.selectorManager
          const aggregated = typeof manager.setDragOffset === 'function'
          dragged.forEach((el) => {
            if (!el) { return }
            const xform = svgCanvas.dragTransforms?.get(el)
            if (xform) {
              const parent = svgCanvas.dragParentMatrices?.get(el)
              const move = parent ? parentDelta(el, dx, dy, parent) : { dx, dy }
              xform.setTranslate(move.dx, move.dy)
            } else {
              updateTransformList(svgRoot, el, dx, dy)
            }
            if (!aggregated) {
              const bbox = svgCanvas.dragStartBBoxes?.get(el)
              manager.requestSelector(el).resize(bbox, Boolean(bbox))
            }
          })
          if (aggregated) { manager.setDragOffset(dx * zoom, dy * zoom) }
          const frame = svgCanvas.dragStartFrame
          if (frame) {
            svgCanvas.selectorManager.showPosition?.(frame.x + dx, frame.y + dy)
          }
          svgCanvas.call('transition', dragged)
        }
      }
      break
    }
    case 'multiselect': {
      realX *= zoom
      realY *= zoom
      assignAttributes(svgCanvas.getRubberBox(), {
        x: Math.min(svgCanvas.getRStartX(), realX),
        y: Math.min(svgCanvas.getRStartY(), realY),
        width: Math.abs(realX - svgCanvas.getRStartX()),
        height: Math.abs(realY - svgCanvas.getRStartY())
      }, 100)

      // for each selected:
      // - if newList contains selected, do nothing
      // - if newList doesn't contain selected, remove it from selected
      // - for any newList that was not in selectedElements, add it to selected
      // Elements selected before a Shift+drag always stay selected.
      const newList = svgCanvas.getIntersectionList()
      const current = new Set(selectedElements.filter(Boolean))
      const wanted = new Set(newList)
      rubberBandBase.forEach((elem) => wanted.add(elem))
      const elemsToRemove = [...current].filter((elem) => !wanted.has(elem))
      const elemsToAdd = newList.filter((elem) => !current.has(elem))

      if (elemsToRemove.length > 0) {
        svgCanvas.removeFromSelection(elemsToRemove)
      }

      if (elemsToAdd.length > 0) {
        svgCanvas.addToSelection(elemsToAdd)
      }

      break
    }
    case 'resize': {
      if (isGroupScaling()) {
        // The Scale tool: one uniform factor, strokes included.
        updateGroupScale(x, y, {
          alt: evt.altKey,
          snap: svgCanvas.getCurConfig().gridSnapping ? snapToGrid : undefined
        })
        svgCanvas.call('transition', selectedElements)
        break
      }
      if (isGroupResizing()) {
        // The common frame of a multi-selection: one matrix for all. Its
        // dragged edges follow the pointer, which snaps for them.
        const pointer = snapResizePointer(evt, selectedElements, realX, realY)
        updateGroupResize(pointer.x, pointer.y, {
          alt: evt.altKey,
          shift: evt.shiftKey
        })
        svgCanvas.call('transition', selectedElements)
        break
      }
      // we track the resize bounding box and translate/scale the selected element
      // while the mouse is down, when mouse goes up, we use this to recalculate
      // the shape's coordinates
      tlist = getTransformList(selected)
      if (!tlist) { break }
      const hasMatrix = hasMatrixTransform(tlist)
      box = hasMatrix ? svgCanvas.getInitBbox() : getBBox(selected)
      const left = box.x
      const top = box.y
      const { width, height } = box
      // The dragged edges follow the pointer, which snaps for them (lot V2).
      const pointer = !hasMatrix && !getRotationAngle(selected)
        ? snapResizePointer(evt, [selected], realX, realY)
        : { x: realX, y: realY }
      dx = pointer.x - svgCanvas.getRStartX()
      dy = pointer.y - svgCanvas.getRStartY()

      // if rotated, adjust the dx,dy values
      angle = getRotationAngle(selected)
      if (angle) {
        const r = Math.sqrt(dx * dx + dy * dy)
        const theta = Math.atan2(dy, dx) - angle * Math.PI / 180.0
        dx = r * Math.cos(theta)
        dy = r * Math.sin(theta)
      }

      // if not stretching in y direction, set dy to 0
      // if not stretching in x direction, set dx to 0
      if (!svgCanvas.getCurrentResizeMode().includes('n') && !svgCanvas.getCurrentResizeMode().includes('s')) {
        dy = 0
      }
      if (!svgCanvas.getCurrentResizeMode().includes('e') && !svgCanvas.getCurrentResizeMode().includes('w')) {
        dx = 0
      }
      if (textBoxResize?.text === selected) {
        // A grip of a text sets its box (Figma): the lines break again as
        // the pointer moves, the font stays.
        const { width, height } = resizeTextBox(textBoxResize, dx, dy, svgCanvas.getCurrentResizeMode(),
          { symmetric: evt.altKey, proportional: evt.shiftKey })
        svgCanvas.selectorManager.requestSelector(selected).resize()
        const shownHeight = /[ns]/.test(svgCanvas.getCurrentResizeMode()) ? height : getBBox(selected).height
        svgCanvas.selectorManager.showSize?.(width * textBoxResize.scale, shownHeight * textBoxResize.scale)
        svgCanvas.call('transition', selectedElements)
        break
      }

      let // ts = null,
        tx = 0; let ty = 0
      let sy = height ? (height + dy) / height : 1
      let sx = width ? (width + dx) / width : 1
      // if we are dragging on the north side, then adjust the scale factor and ty
      if (svgCanvas.getCurrentResizeMode().includes('n')) {
        sy = height ? (height - dy) / height : 1
        ty = height
      }

      // if we dragging on the east side, then adjust the scale factor and tx
      if (svgCanvas.getCurrentResizeMode().includes('w')) {
        sx = width ? (width - dx) / width : 1
        tx = width
      }

      // Alt: resize from the center, so the opposite side moves symmetrically.
      if (evt.altKey) {
        const mode = svgCanvas.getCurrentResizeMode()
        if (mode.includes('e')) { sx = width ? (width + 2 * dx) / width : 1 }
        if (mode.includes('w')) { sx = width ? (width - 2 * dx) / width : 1 }
        if (mode.includes('s')) { sy = height ? (height + 2 * dy) / height : 1 }
        if (mode.includes('n')) { sy = height ? (height - 2 * dy) / height : 1 }
        tx = width / 2
        ty = height / 2
      }

      // update the transform list with translate,scale,translate
      const translateOrigin = svgRoot.createSVGTransform()
      const scale = svgRoot.createSVGTransform()
      const translateBack = svgRoot.createSVGTransform()

      translateOrigin.setTranslate(-(left + tx), -(top + ty))
      // Shift keeps the proportions, for every kind of element
      const maintainAspectRatio = evt.shiftKey
      if (maintainAspectRatio) {
        if (sx === 1) {
          sx = sy
        } else { sy = sx }
      }
      scale.setScale(sx, sy)

      translateBack.setTranslate(left + tx, top + ty)
      // Factors the dimension label applies to the element's own size.
      let labelSx = sx
      let labelSy = sy
      circleResize = null
      if (selected.tagName === 'circle' && !hasMatrix && !angle && Math.abs(Math.abs(sx) - Math.abs(sy)) > 1e-12) {
        // A circle stays a circle, of radius scaled by the smaller factor
        // (see coords.js): the preview shows that circle instead of an
        // ellipse, and the release puts the real scale back before writing.
        const ox = left + tx
        const oy = top + ty
        const c = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
        const s = Math.min(Math.abs(sx), Math.abs(sy))
        circleResize = { elem: selected, ox, oy, sx, sy }
        translateOrigin.setTranslate(-c.x, -c.y)
        scale.setScale(s, s)
        translateBack.setTranslate(ox + (c.x - ox) * sx, oy + (c.y - oy) * sy)
        labelSx = s
        labelSy = s
      }
      if (hasMatrix) {
        const diff = angle ? 1 : 0
        tlist.replaceItem(translateOrigin, 2 + diff)
        tlist.replaceItem(scale, 1 + diff)
        tlist.replaceItem(translateBack, Number(diff))
      } else {
        const N = tlist.numberOfItems
        tlist.replaceItem(translateBack, N - 3)
        tlist.replaceItem(scale, N - 2)
        tlist.replaceItem(translateOrigin, N - 1)
      }

      svgCanvas.selectorManager.requestSelector(selected).resize()
      svgCanvas.selectorManager.showSize?.(Math.abs(box.width * labelSx), Math.abs(box.height * labelSy))
      svgCanvas.call('transition', selectedElements)

      break
    }
    case 'zoom':
    case 'frame': {
      realX *= zoom
      realY *= zoom
      assignAttributes(svgCanvas.getRubberBox(), {
        x: Math.min(svgCanvas.getRStartX() * zoom, realX),
        y: Math.min(svgCanvas.getRStartY() * zoom, realY),
        width: Math.abs(realX - svgCanvas.getRStartX() * zoom),
        height: Math.abs(realY - svgCanvas.getRStartY() * zoom)
      }, 100)
      break
    }
    case 'text': {
      assignAttributes(shape, {
        x,
        y
      }, 1000)
      break
    }
    case 'line': {
      if (svgCanvas.getCurConfig().gridSnapping) {
        x = snapToGrid(x)
        y = snapToGrid(y)
      }

      let x2 = x
      let y2 = y

      if (evt.shiftKey) {
        xya = snapToAngle(svgCanvas.getStartX(), svgCanvas.getStartY(), x2, y2)
        x2 = xya.x
        y2 = xya.y
      }

      shape.setAttribute('x2', x2)
      shape.setAttribute('y2', y2)
      break
    }
    case 'foreignObject': // fall through
    case 'square':
    case 'rect':
    case 'image': {
      // For images, we maintain aspect ratio by default and relax when shift pressed
      const maintainAspectRatio = (svgCanvas.getCurrentMode() === 'square') ||
        (svgCanvas.getCurrentMode() === 'image' && !evt.shiftKey) ||
        (svgCanvas.getCurrentMode() !== 'image' && evt.shiftKey)

      let
        w = Math.abs(x - svgCanvas.getStartX())
      let h = Math.abs(y - svgCanvas.getStartY())
      let newX; let newY
      if (maintainAspectRatio) {
        w = h = Math.max(w, h)
        newX = svgCanvas.getStartX() < x ? svgCanvas.getStartX() : svgCanvas.getStartX() - w
        newY = svgCanvas.getStartY() < y ? svgCanvas.getStartY() : svgCanvas.getStartY() - h
      } else {
        newX = Math.min(svgCanvas.getStartX(), x)
        newY = Math.min(svgCanvas.getStartY(), y)
      }

      if (svgCanvas.getCurConfig().gridSnapping) {
        w = snapToGrid(w)
        h = snapToGrid(h)
        newX = snapToGrid(newX)
        newY = snapToGrid(newY)
      }

      assignAttributes(shape, {
        width: w,
        height: h,
        x: newX,
        y: newY
      }, 1000)

      break
    }
    case 'circle': {
      cx = Number(shape.getAttribute('cx'))
      cy = Number(shape.getAttribute('cy'))
      let rad = Math.sqrt((x - cx) * (x - cx) + (y - cy) * (y - cy))
      if (svgCanvas.getCurConfig().gridSnapping) {
        rad = snapToGrid(rad)
      }
      shape.setAttribute('r', rad)
      break
    }
    case 'ellipse': {
      cx = Number(shape.getAttribute('cx'))
      cy = Number(shape.getAttribute('cy'))
      if (svgCanvas.getCurConfig().gridSnapping) {
        x = snapToGrid(x)
        cx = snapToGrid(cx)
        y = snapToGrid(y)
        cy = snapToGrid(cy)
      }
      shape.setAttribute('rx', Math.abs(x - cx))
      const ry = Math.abs(evt.shiftKey ? (x - cx) : (y - cy))
      shape.setAttribute('ry', ry)
      break
    }
    case 'fhellipse':
    case 'fhrect': {
      svgCanvas.setFreehand('minx', Math.min(realX, svgCanvas.getFreehand('minx')))
      svgCanvas.setFreehand('maxx', Math.max(realX, svgCanvas.getFreehand('maxx')))
      svgCanvas.setFreehand('miny', Math.min(realY, svgCanvas.getFreehand('miny')))
      svgCanvas.setFreehand('maxy', Math.max(realY, svgCanvas.getFreehand('maxy')))
    }
    // Fallthrough
    case 'fhpath': {
      // dAttr += + realX + ',' + realY + ' ';
      // shape.setAttribute('points', dAttr);
      svgCanvas.setEnd('x', realX)
      svgCanvas.setEnd('y', realY)
      if (svgCanvas.getControllPoint2('x') && svgCanvas.getControllPoint2('y')) {
        for (i = 0; i < svgCanvas.getStepCount() - 1; i++) {
          svgCanvas.setParameter(i / svgCanvas.getStepCount())
          svgCanvas.setNextParameter((i + 1) / svgCanvas.getStepCount())
          svgCanvas.setbSpline(getBsplinePoint(svgCanvas.getNextParameter()))
          svgCanvas.setNextPos({ x: svgCanvas.getbSpline('x'), y: svgCanvas.getbSpline('y') })
          svgCanvas.setbSpline(getBsplinePoint(svgCanvas.getParameter()))
          svgCanvas.setSumDistance(
            svgCanvas.getSumDistance() + Math.sqrt((svgCanvas.getNextPos('x') -
              svgCanvas.getbSpline('x')) * (svgCanvas.getNextPos('x') -
                svgCanvas.getbSpline('x')) + (svgCanvas.getNextPos('y') -
                  svgCanvas.getbSpline('y')) * (svgCanvas.getNextPos('y') - svgCanvas.getbSpline('y')))
          )
          if (svgCanvas.getSumDistance() > svgCanvas.getThreSholdDist()) {
            svgCanvas.setSumDistance(svgCanvas.getSumDistance() - svgCanvas.getThreSholdDist())

            // Faster than completely re-writing the points attribute.
            const point = svgCanvas.getSvgContent().createSVGPoint()
            point.x = svgCanvas.getbSpline('x')
            point.y = svgCanvas.getbSpline('y')
            shape.points.appendItem(point)
          }
        }
      }
      svgCanvas.setControllPoint2('x', svgCanvas.getControllPoint1('x'))
      svgCanvas.setControllPoint2('y', svgCanvas.getControllPoint1('y'))
      svgCanvas.setControllPoint1('x', svgCanvas.getStart('x'))
      svgCanvas.setControllPoint1('y', svgCanvas.getStart('y'))
      svgCanvas.setStart({ x: svgCanvas.getEnd('x'), y: svgCanvas.getEnd('y') })
      break
      // update path stretch line coordinates
    }
    case 'path': // fall through
    case 'pathedit': {
      x *= zoom
      y *= zoom

      if (svgCanvas.getCurConfig().gridSnapping) {
        x = snapToGrid(x)
        y = snapToGrid(y)
        svgCanvas.setStartX(snapToGrid(svgCanvas.getStartX()))
        svgCanvas.setStartY(snapToGrid(svgCanvas.getStartY()))
      }
      // Shift keeps 45° steps: from the last point of the drawing, from the
      // point being placed for its handle, or from where a drag of nodes
      // started. The path actions know these points, not the click.
      if (svgCanvas.getRubberBox()?.getAttribute('display') !== 'none') {
        realX *= zoom
        realY *= zoom
        assignAttributes(svgCanvas.getRubberBox(), {
          x: Math.min(svgCanvas.getRStartX() * zoom, realX),
          y: Math.min(svgCanvas.getRStartY() * zoom, realY),
          width: Math.abs(realX - svgCanvas.getRStartX() * zoom),
          height: Math.abs(realY - svgCanvas.getRStartY() * zoom)
        }, 100)
      }
      svgCanvas.pathActions.mouseMove(x, y, { shift: evt.shiftKey })

      break
    }
    case 'textedit': {
      x *= zoom
      y *= zoom
      svgCanvas.textActions.mouseMove(mouseX, mouseY)

      break
    }
    case 'rotate': {
      if (isGroupRotating()) {
        // The handle of the common frame: the whole selection turns.
        updateGroupRotate(x, y, {
          shift: evt.shiftKey,
          snap: svgCanvas.getCurConfig().gridSnapping ? snapToGrid : undefined
        })
        svgCanvas.call('transition', selectedElements)
        break
      }
      box = getBBox(selected)
      cx = box.x + box.width / 2
      cy = box.y + box.height / 2
      const m = getMatrix(selected)
      const center = transformPoint(cx, cy, m)
      cx = center.x
      cy = center.y
      angle = ((Math.atan2(cy - y, cx - x) * (180 / Math.PI)) - 90) % 360
      if (rotateOffset !== null) {
        // From a corner: the angle turned since the mouse went down.
        angle = normalizeRotationAngle(angle + rotateOffset)
      }
      if (svgCanvas.getCurConfig().gridSnapping) {
        angle = snapToGrid(angle)
      }
      if (evt.shiftKey) { // restrict rotations to nice angles (WRS)
        const snap = 15
        angle = Math.round(angle / snap) * snap
      }

      angle = angle < -180 ? (360 + angle) : angle
      svgCanvas.setRotationAngle(angle, true)
      svgCanvas.selectorManager.showAngle?.(angle)
      svgCanvas.call('transition', selectedElements)
      break
    }
    default:
      // A mode can be defined by an extenstion
      break
  }

  /**
  * The mouse has moved on the canvas area.
  * @event module:svgcanvas.SvgCanvas#event:ext_mouseMove
  * @type {PlainObject}
  * @property {MouseEvent} event The event object
  * @property {Float} mouse_x x coordinate on canvas
  * @property {Float} mouse_y y coordinate on canvas
  * @property {Element} selected Refers to the first selected element
  */
  svgCanvas.runExtensions('mouseMove', /** @type {module:svgcanvas.SvgCanvas#event:ext_mouseMove} */ {
    event: evt,
    mouse_x: mouseX,
    mouse_y: mouseY,
    selected
  })
} // mouseMove()

/**
*
* @returns {void}
*/
const mouseOutEvent = (evt) => {
  const { $id } = svgCanvas
  svgCanvas.selectorManager?.hideHover?.()
  lastHoverPoint = null
  if (svgCanvas.getCurrentMode() !== 'select' && svgCanvas.getStarted()) {
    const event = new MouseEvent('mouseup', {
      bubbles: true,
      cancelable: true,
      clientX: evt?.clientX ?? 0,
      clientY: evt?.clientY ?? 0,
      button: evt?.button ?? 0,
      buttons: evt?.buttons ?? 0,
      altKey: evt?.altKey ?? false,
      ctrlKey: evt?.ctrlKey ?? false,
      metaKey: evt?.metaKey ?? false,
      shiftKey: evt?.shiftKey ?? false
    })
    $id('svgcanvas').dispatchEvent(event)
  }
}

// - in create mode, the element's opacity is set properly, we create an InsertElementCommand
// and store it on the Undo stack
// - in move/resize mode, the element's attributes which were affected by the move/resize are
// identified, a ChangeElementCommand is created and stored on the stack for those attrs
// this is done in when we recalculate the selected dimensions()
/**
*
* @param {MouseEvent} evt
* @fires module:svgcanvas.SvgCanvas#event:zoomed
* @fires module:svgcanvas.SvgCanvas#event:changed
* @fires module:svgcanvas.SvgCanvas#event:ext_mouseUp
* @returns {void}
*/
const mouseUpEvent = (evt) => {
  evt.preventDefault()
  const didMoveSelection = moveSelectionThresholdReached || Boolean(svgCanvas.dragStartTransforms)
  moveSelectionThresholdReached = false
  if (evt.button === 2) { return }
  if (!svgCanvas.getStarted()) { return }

  if (svgCanvas.cornerActions?.isDragging()) {
    svgCanvas.setStarted(false)
    svgCanvas.cornerActions.end()
    return
  }

  svgCanvas.textActions.init()

  const selectedElements = svgCanvas.getSelectedElements()
  const zoom = svgCanvas.getZoom()

  const tempJustSelected = svgCanvas.getJustSelected()
  svgCanvas.setJustSelected(null)

  const pt = transformPoint(evt.clientX, evt.clientY, svgCanvas.getrootSctm())
  const mouseX = pt.x * zoom
  const mouseY = pt.y * zoom
  const x = mouseX / zoom
  const y = mouseY / zoom

  let element = getElement(svgCanvas.getId())
  let keep = false

  const realX = x
  const realY = y

  // TODO: Make true when in multi-unit mode
  const useUnit = false // (svgCanvas.getCurConfig().baseUnit !== 'px');
  svgCanvas.setStarted(false)
  svgCanvas.selectorManager.hideDimension?.()
  endSnap()
  svgCanvas.dragStartFrame = null
  rotateOffset = null
  let t
  const mouseUpMode = svgCanvas.getCurrentMode()
  if ((mouseUpMode === 'resize' && (isGroupResizing() || isGroupScaling())) ||
    (mouseUpMode === 'rotate' && isGroupRotating())) {
    // Resize or rotation of a multi-selection, or a drag with the Scale
    // tool: one undo step for all the elements.
    let batch
    if (mouseUpMode === 'rotate') {
      batch = commitGroupRotate()
    } else {
      batch = isGroupScaling() ? commitGroupScale() : commitGroupResize()
    }
    svgCanvas.setCurrentMode('select')
    if (batch) {
      svgCanvas.addCommandToHistory(batch)
      svgCanvas.call('changed', selectedElements.filter(Boolean))
    }
    resizeSelectors(selectedElements)
    return
  }
  switch (mouseUpMode) {
    // intentionally fall-through to select here
    case 'resize':
    case 'multiselect':
      if (svgCanvas.getRubberBox()) {
        svgCanvas.getRubberBox().setAttribute('display', 'none')
        svgCanvas.setCurBBoxes([])
      }
      svgCanvas.setCurrentMode('select')
    // Fallthrough
    case 'select':
      if (selectedElements[0]) {
        // if we only have one selected element
        if (!selectedElements[1]) {
          // set our current stroke/fill properties to the element's
          const selected = selectedElements[0]
          switch (selected.tagName) {
            case 'g':
            case 'use':
            case 'image':
            case 'foreignObject':
              break
            case 'text':
              svgCanvas.setCurText('font_size', selected.getAttribute('font-size'))
              svgCanvas.setCurText('font_family', selected.getAttribute('font-family'))
            // fallthrough
            default:
              svgCanvas.setCurProperties('fill', selected.getAttribute('fill'))
              svgCanvas.setCurProperties('fill_opacity', selected.getAttribute('fill-opacity'))
              svgCanvas.setCurProperties('stroke', selected.getAttribute('stroke'))
              svgCanvas.setCurProperties('stroke_opacity', selected.getAttribute('stroke-opacity'))
              svgCanvas.setCurProperties('stroke_width', selected.getAttribute('stroke-width'))
              svgCanvas.setCurProperties('stroke_dasharray', selected.getAttribute('stroke-dasharray'))
              svgCanvas.setCurProperties('stroke_linejoin', selected.getAttribute('stroke-linejoin'))
              svgCanvas.setCurProperties('stroke_linecap', selected.getAttribute('stroke-linecap'))
          }
          svgCanvas.selectorManager.requestSelector(selected).showGrips(true)
        }
        // The frames are drawn again below, without the drag translation.
        svgCanvas.selectorManager?.clearDragOffset?.()
        // if it was being dragged/resized
        const hasPointerDelta = realX !== svgCanvas.getRStartX() || realY !== svgCanvas.getRStartY()
        // A selection rectangle moves nothing, and is no click either: it
        // recorded a "position" step whose undo took the translation of a
        // dragged text away.
        const rubberBand = mouseUpMode === 'multiselect' && hasPointerDelta
        const shouldCommitTransform = mouseUpMode === 'select'
          ? didMoveSelection
          : hasPointerDelta && !rubberBand
        if (shouldCommitTransform) {
          // Only recalculate dimensions after actual dragging/resizing to avoid
          // unwanted transform flattening on simple clicks

          // Create a single batch command for all moved elements; a grip
          // resizes them ("size": the history says Resize, not Move).
          const batchCmd = new BatchCommand(mouseUpMode === 'resize' ? 'size' : 'position')
          const changedElements = []

          selectedElements.forEach((elem) => {
            if (!elem) return

            const tlist = getTransformList(elem)
            if (!tlist || tlist.numberOfItems === 0) return

            // Get the transform from BEFORE this interaction started. `dragStartTransforms`
            // is only populated for 'select'-mode (move) drags; 'resize'/'rotate' drags fall
            // through to this same code with dragStartTransforms left null, so fall back to
            // the value captured at mousedown via setStartTransform, which correctly reflects
            // the prior transform (e.g. a matrix left by an earlier move) regardless of mode.
            const oldTransform = svgCanvas.dragStartTransforms?.has(elem)
              ? svgCanvas.dragStartTransforms.get(elem)
              : (svgCanvas.getStartTransform() || '')

            if (mouseUpMode === 'resize' && elem === circleResize?.elem) {
              restoreCircleScale(elem, circleResize)
            }
            if (mouseUpMode === 'resize' && elem === textBoxResize?.text) {
              // The grip set the box: the transforms of the gesture go, the
              // box, the place and the lines are one step.
              if (oldTransform) {
                elem.setAttribute('transform', oldTransform)
              } else {
                elem.removeAttribute('transform')
              }
              const { before, content } = textBoxResize
              const name = elem.getAttribute('se:height') !== before['se:height'] ? 'se:height' : 'se:width'
              batchCmd.addSubCommand(new ChangeElementCommand(elem, before, name, content))
              changedElements.push(elem)
              return
            }

            // recalculateDimensions uses startTransform when building its undo command.
            // Set it per element so multi-selection preserves every original transform.
            const cmd = withStartTransform(
              svgCanvas,
              oldTransform,
              () => svgCanvas.recalculateDimensions(elem)
            )
            if (cmd) {
              batchCmd.addSubCommand(cmd)
              changedElements.push(elem)
            } else {
              const newTransform = elem.getAttribute('transform') || ''
              if (newTransform !== oldTransform) {
                batchCmd.addSubCommand(new ChangeElementCommand(elem, { transform: oldTransform }))
                changedElements.push(elem)
              }
            }
          })

          if (pendingCloneCmd) {
            // Alt+drag: the copies and their move form a single undo step.
            const duplicateCmd = new BatchCommand('Duplicate')
            duplicateCmd.addSubCommand(pendingCloneCmd)
            if (!batchCmd.isEmpty()) {
              duplicateCmd.addSubCommand(batchCmd)
            }
            // Mod+D on the copies repeats the offset of the drag (M7).
            svgCanvas.rememberDuplicate?.(svgCanvas.getSelectedElements(), selectionBeforeClone || [])
            pendingCloneCmd = null
            selectionBeforeClone = null
            svgCanvas.addCommandToHistory(duplicateCmd)
          } else if (!batchCmd.isEmpty()) {
            svgCanvas.addCommandToHistory(batchCmd)
          }
          if (changedElements.length) {
            svgCanvas.call('changed', changedElements)
          }

          // Clear the stored transforms AND reset the flag together
          svgCanvas.dragStartTransforms = null
          endDragOffset()
          svgCanvas.dragStartBBoxes = null
          svgCanvas.dragParentMatrices = null
          svgCanvas.hasDragStartTransform = false

          resizeSelectors(selectedElements)
          // no change in position/size, so maybe we should move to pathedit
        } else if (!rubberBand) {
          if (mouseUpMode === 'resize') {
            // A click on a grip, without a move: the three transforms that
            // the press added for the gesture go, or the file keeps them
            const startTransform = svgCanvas.getStartTransform()
            if (startTransform) {
              selectedElements[0].setAttribute('transform', startTransform)
            } else {
              selectedElements[0].removeAttribute('transform')
            }
          }
          // The clicked element as selected at mousedown (the top element in
          // the current layer or group), not the raw event target.
          t = svgCanvas.getMouseTarget(evt)
          if (t?.tagName === 'a' && t.childNodes.length === 1) {
            t = t.firstChild
          }
          if (selectedElements[0].nodeName === 'path' && !selectedElements[1]) {
            // Alt+click on the outline of a path already selected adds a
            // node there, in node editing (lot Chemins, as in Vecta).
            const addNode = evt.altKey && tempJustSelected !== t && t === selectedElements[0] &&
              svgCanvas.pathActions.addPointOnPath(t, realX, realY)
            if (!addNode) svgCanvas.pathActions.select(selectedElements[0])
            // if it was a path
            // else, if it was selected and this is a shift-click, remove it from selection
          } else if (evt.shiftKey && tempJustSelected !== t) {
            svgCanvas.removeFromSelection([t])
          } else if (!evt.shiftKey && selectedElements[1] && tempJustSelected !== t &&
            selectedElements.includes(t)) {
            // A click without drag on a member of a multi-selection keeps only that member.
            svgCanvas.selectOnly([t], true)
          }
        } // no change in mouse position

        // Remove non-scaling stroke. The editor no longer writes it in a
        // style, and a style may hold an animation or a transform-origin:
        // since V6 (section 7, option fidelity.styleProperties), it stays.
        const elem = selectedElements[0]
        if (elem && !isFidelityOn(svgCanvas.getCurConfig(), 'styleProperties')) {
          elem.removeAttribute('style')

          // we don't remove the style elements for contents of foreignObjects
          // because that is a valid way to style them
          if (elem.localName === 'foreignObject') {
            walkTree(elem, (el) => {
              el.style.removeProperty('pointer-events')
            })
          } else {
            walkTree(elem, (el) => {
              el.removeAttribute('style')
            })
          }
        }
      }
      if (mouseUpMode === 'multiselect' && selectedElements.some(Boolean)) {
        svgCanvas.call('selected', selectedElements)
      }
      return
    case 'zoom': {
      svgCanvas.getRubberBox()?.setAttribute('display', 'none')
      const factor = evt.shiftKey ? 0.5 : 2
      svgCanvas.call('zoomed', {
        x: Math.min(svgCanvas.getRStartX(), realX),
        y: Math.min(svgCanvas.getRStartY(), realY),
        width: Math.abs(realX - svgCanvas.getRStartX()),
        height: Math.abs(realY - svgCanvas.getRStartY()),
        factor
      })
      return
    } case 'frame': {
      // A frame to export (lot V5): the box drawn, or for a click a frame of
      // the default format from that point; whole units.
      svgCanvas.getRubberBox()?.setAttribute('display', 'none')
      const x0 = svgCanvas.getRStartX()
      const y0 = svgCanvas.getRStartY()
      let box = {
        x: Math.min(x0, realX),
        y: Math.min(y0, realY),
        width: Math.abs(realX - x0),
        height: Math.abs(realY - y0)
      }
      if (box.width * zoom < 4 && box.height * zoom < 4) {
        const [width, height] = FRAME_PRESETS[DEFAULT_PRESET]
        box = { x: x0, y: y0, width, height }
      }
      const round = (value) => Math.round(value)
      const x1 = round(box.x)
      const y1 = round(box.y)
      box = { x: x1, y: y1, width: Math.max(1, round(box.x + box.width) - x1), height: Math.max(1, round(box.y + box.height) - y1) }
      svgCanvas.setMode('select')
      const frame = svgCanvas.addFrame(box)
      svgCanvas.call('frameCreated', frame)
      return
    } case 'fhpath': {
      // Check that the path contains at least 2 points; a degenerate one-point path
      // causes problems.
      // Webkit ignores how we set the points attribute with commas and uses space
      // to separate all coordinates, see https://bugs.webkit.org/show_bug.cgi?id=29870
      svgCanvas.setSumDistance(0)
      svgCanvas.setControllPoint2('x', 0)
      svgCanvas.setControllPoint2('y', 0)
      svgCanvas.setControllPoint1('x', 0)
      svgCanvas.setControllPoint1('y', 0)
      svgCanvas.setStart({ x: 0, y: 0 })
      svgCanvas.setEnd('x', 0)
      svgCanvas.setEnd('y', 0)
      const coords = element.getAttribute('points')
      const commaIndex = coords.indexOf(',')
      keep = commaIndex >= 0 ? coords.includes(',', commaIndex + 1) : coords.includes(' ', coords.indexOf(' ') + 1)
      if (keep) {
        element = svgCanvas.pathActions.smoothPolylineIntoPath(element)
      }
      break
    } case 'line': {
      const x1 = element.getAttribute('x1')
      const y1 = element.getAttribute('y1')
      const x2 = element.getAttribute('x2')
      const y2 = element.getAttribute('y2')
      keep = (x1 !== x2 || y1 !== y2)
    }
      break
    case 'foreignObject':
    case 'square':
    case 'rect':
    case 'image': {
      const width = element.getAttribute('width')
      const height = element.getAttribute('height')
      // Image should be kept regardless of size (use inherit dimensions later)
      const widthNum = Number(width)
      const heightNum = Number(height)
      keep = widthNum >= 1 || heightNum >= 1 || svgCanvas.getCurrentMode() === 'image'
      // A radius no larger than the rectangle takes (lot Coins).
      if (keep && element.tagName === 'rect' && element.hasAttribute('rx')) {
        const radius = Math.min(Number(element.getAttribute('rx')) || 0, widthNum / 2, heightNum / 2)
        if (radius > 0) {
          element.setAttribute('rx', Math.round(radius * 100) / 100)
          element.setAttribute('ry', element.getAttribute('rx'))
        } else {
          element.removeAttribute('rx')
          element.removeAttribute('ry')
        }
      }
    }
      break
    case 'circle':
      keep = (element.getAttribute('r') !== '0')
      break
    case 'ellipse': {
      const rx = Number(element.getAttribute('rx'))
      const ry = Number(element.getAttribute('ry'))
      keep = (rx || ry)
    }
      break
    case 'fhellipse':
      if ((svgCanvas.getFreehand('maxx') - svgCanvas.getFreehand('minx')) > 0 &&
        (svgCanvas.getFreehand('maxy') - svgCanvas.getFreehand('miny')) > 0) {
        element = svgCanvas.addSVGElementsFromJson({
          element: 'ellipse',
          curStyles: true,
          attr: {
            cx: (svgCanvas.getFreehand('minx') + svgCanvas.getFreehand('maxx')) / 2,
            cy: (svgCanvas.getFreehand('miny') + svgCanvas.getFreehand('maxy')) / 2,
            rx: (svgCanvas.getFreehand('maxx') - svgCanvas.getFreehand('minx')) / 2,
            ry: (svgCanvas.getFreehand('maxy') - svgCanvas.getFreehand('miny')) / 2,
            id: svgCanvas.getId()
          }
        })
        svgCanvas.call('changed', [element])
        keep = true
      }
      break
    case 'fhrect':
      if ((svgCanvas.getFreehand('maxx') - svgCanvas.getFreehand('minx')) > 0 &&
        (svgCanvas.getFreehand('maxy') - svgCanvas.getFreehand('miny')) > 0) {
        element = svgCanvas.addSVGElementsFromJson({
          element: 'rect',
          curStyles: true,
          attr: {
            x: svgCanvas.getFreehand('minx'),
            y: svgCanvas.getFreehand('miny'),
            width: (svgCanvas.getFreehand('maxx') - svgCanvas.getFreehand('minx')),
            height: (svgCanvas.getFreehand('maxy') - svgCanvas.getFreehand('miny')),
            id: svgCanvas.getId()
          }
        })
        svgCanvas.call('changed', [element])
        keep = true
      }
      break
    case 'text':
      keep = true
      svgCanvas.selectOnly([element])
      svgCanvas.textActions.start(element)
      break
    case 'path': {
      // set element to null here so that it is not removed nor finalized
      element = null
      // continue to be set to true so that mouseMove happens
      svgCanvas.setStarted(true)

      const res = svgCanvas.pathActions.mouseUp(evt, element, mouseX, mouseY);
      ({ element } = res);
      ({ keep } = res)
      break
    } case 'pathedit':
      keep = true
      element = null
      svgCanvas.pathActions.mouseUp(evt)
      break
    case 'textedit':
      keep = false
      element = null
      svgCanvas.textActions.mouseUp(evt, mouseX, mouseY)
      break
    case 'rotate': {
      svgCanvas.hasDragStartTransform = false
      svgCanvas.dragStartTransforms = null
      endDragOffset()
      keep = true
      element = null
      svgCanvas.setCurrentMode('select')
      const batchCmd = svgCanvas.undoMgr.finishUndoableChange()
      if (!batchCmd.isEmpty()) {
        svgCanvas.addCommandToHistory(batchCmd)
      }
      // perform recalculation to weed out any stray identity transforms that might get stuck
      svgCanvas.recalculateAllSelectedDimensions()
      svgCanvas.call('changed', selectedElements)
      break
    } default:
      // This could occur in an extension
      svgCanvas.hasDragStartTransform = false
      svgCanvas.dragStartTransforms = null
      endDragOffset()
      break
  }
  // Reset drag flag after any mouseUp
  svgCanvas.hasDragStartTransform = false
  svgCanvas.dragStartTransforms = null
  endDragOffset()
  textBoxResize = null
  flushPendingClone()

  /**
* The main (left) mouse button is released (anywhere).
* @event module:svgcanvas.SvgCanvas#event:ext_mouseUp
* @type {PlainObject}
* @property {MouseEvent} event The event object
* @property {Float} mouse_x x coordinate on canvas
* @property {Float} mouse_y y coordinate on canvas
*/
  const extResult = svgCanvas.runExtensions('mouseUp', {
    event: evt,
    mouse_x: mouseX,
    mouse_y: mouseY
  }, true)

  extResult.forEach((r) => {
    if (r) {
      keep = r.keep || keep;
      ({ element } = r)
      svgCanvas.setStarted(r.started || svgCanvas.getStarted())
    }
  })

  if (!keep && element) {
    svgCanvas.getCurrentDrawing().releaseId(svgCanvas.getId())
    element.remove()
    element = null

    t = evt.target

    // if this element is in a group, go up until we reach the top-level group
    // just below the layer groups
    // TODO: once we implement links, we also would have to check for <a> elements
    while (t?.parentNode?.parentNode?.tagName === 'g') {
      t = t.parentNode
    }
    // if we are not in the middle of creating a path, and we've clicked on some shape,
    // then go to Select mode.
    // WebKit returns <div> when the canvas is clicked, Firefox/Opera return <svg>
    if ((svgCanvas.getCurrentMode() !== 'path' || !svgCanvas.getDrawnPath()) &&
      t &&
      t.parentNode?.id !== 'selectorParentGroup' &&
      t.id !== 'svgcanvas' && t.id !== 'svgroot'
    ) {
      // switch into "select" mode if we've clicked on an element
      svgCanvas.setMode('select')
      svgCanvas.selectOnly([t], true)
    }
  } else if (element) {
    /**
* @name module:svgcanvas.SvgCanvas#addedNew
* @type {boolean}
*/
    svgCanvas.addedNew = true

    if (useUnit) { convertAttrs(element) }

    let aniDur = 0.2
    let cAni
    const curShape = svgCanvas.getStyle()
    const opacAni = svgCanvas.getOpacAni()
    if (opacAni.beginElement && Number.parseFloat(element.getAttribute('opacity')) !== curShape.opacity) {
      cAni = opacAni.cloneNode(true)
      cAni.setAttribute('to', curShape.opacity)
      cAni.setAttribute('dur', aniDur)
      element.appendChild(cAni)
      try {
        // Fails in FF4 on foreignObject
        cAni.beginElement()
      } catch (e) { /* empty fn */ }
    } else {
      aniDur = 0
    }

    // The tool the element was drawn with: the one in use when the fade in
    // ends may be another, chosen meanwhile.
    const drawnWith = svgCanvas.getCurrentMode()
    // Ideally this would be done on the endEvent of the animation,
    // but that doesn't seem to be supported in Webkit
    setTimeout(() => {
      if (cAni) { cAni.remove() }
      element.setAttribute('opacity', curShape.opacity)
      element.setAttribute('style', 'pointer-events:inherit')
      cleanupElement(element)
      if (svgCanvas.getCurrentMode() === 'path') {
        // A path the pen ended goes to node editing, unless the pen has
        // started the next one. A shape drawn just before the pen was
        // chosen does not: it is no path, and this threw.
        if (drawnWith === 'path' && element.tagName === 'path' && !svgCanvas.getDrawnPath()) {
          svgCanvas.pathActions.toEditMode(element)
        }
      } else if (svgCanvas.getCurConfig().selectNew) {
        const modes = ['circle', 'ellipse', 'square', 'rect', 'fhpath', 'line', 'fhellipse', 'fhrect', 'star', 'polygon', 'shapelib']
        // Not when another tool was chosen during the fade in (E just after
        // a rectangle): the next gesture is its own.
        if (modes.includes(drawnWith) && svgCanvas.getCurrentMode() === drawnWith && !evt.altKey) {
          svgCanvas.setMode('select')
        }
        svgCanvas.selectOnly([element], true)
      }
      // we create the insert command that is stored on the stack
      // undo means to call cmd.unapply(), redo means to call cmd.apply()
      const insert = new InsertElementCommand(element)
      const { undoMgr } = svgCanvas
      const last = undoMgr.getSteps?.().at(-1)
      if (element.tagName === 'text' && svgCanvas.getCurrentMode() === 'textedit') {
        // The text typed into a new text is part of its creation (lot V5).
        insert.mergeKey = 'text'
        insert.mergeElements = [element]
      }
      // Typed before the end of the fade in, even if the editing ended: the
      // creation goes first, in the same step.
      const folded = element.tagName === 'text' && last?.mergeElements?.length === 1 &&
        last.mergeElements[0] === element && undoMgr.prependToLast(insert)
      if (!folded) { svgCanvas.addCommandToHistory(insert) }
      svgCanvas.call('changed', [element])
    }, aniDur * 1000)
  }
  svgCanvas.setStartTransform(null)
}

const dblClickEvent = (evt) => {
  const selectedElements = svgCanvas.getSelectedElements()
  const evtTarget = evt.target
  const parent = evtTarget.parentNode

  let mouseTarget = svgCanvas.getMouseTarget(evt)
  const { tagName } = mouseTarget

  if (tagName === 'text' && svgCanvas.getCurrentMode() !== 'textedit') {
    const pt = transformPoint(evt.clientX, evt.clientY, svgCanvas.getrootSctm())
    svgCanvas.textActions.select(mouseTarget, pt.x, pt.y)
  }

  // Do nothing if already in current group
  if (parent === svgCanvas.getCurrentGroup()) { return }

  if ((tagName === 'g' || tagName === 'a') && getRotationAngle(mouseTarget)) {
    // TODO: Allow method of in-group editing without having to do
    // this (similar to editing rotated paths)

    // Ungroup and regroup. Entering the group rewrites the children's
    // transforms: record it so that undo stays consistent (it was silent).
    const cmd = svgCanvas.pushGroupProperties(mouseTarget, true)
    if (cmd) {
      svgCanvas.addCommandToHistory(cmd)
    }
    mouseTarget = selectedElements[0]
    svgCanvas.clearSelection(true)
  }
  // Reset context
  if (svgCanvas.getCurrentGroup()) {
    draw.leaveContext()
  }

  if ((parent.tagName !== 'g' && parent.tagName !== 'a') ||
    parent === svgCanvas.getCurrentDrawing().getCurrentLayer() ||
    mouseTarget === svgCanvas.selectorManager.selectorParentGroup
  ) {
    // Escape from in-group edit
    return
  }
  draw.setContext(mouseTarget)
}

/**
 * Follows these conditions:
 * - When we are in a create mode, the element is added to the canvas but the
 *   action is not recorded until mousing up.
 * - When we are in select mode, select the element, remember the position
 *   and do nothing else.
 * @param {MouseEvent} evt
 * @fires module:svgcanvas.SvgCanvas#event:ext_mouseDown
 * @returns {void}
 */
const mouseDownEvent = (evt) => {
  const dataStorage = svgCanvas.getDataStorage()
  let selectedElements = svgCanvas.getSelectedElements()
  const zoom = svgCanvas.getZoom()
  const curShape = svgCanvas.getStyle()
  const svgRoot = svgCanvas.getSvgRoot()
  const { $id } = svgCanvas

  if (svgCanvas.spaceKey || evt.button === 1) { return }

  const rightClick = (evt.button === 2)

  // Alt+drag duplicates, but only once the drag starts and only in the
  // selection tool (see mouseMoveEvent): cloning here copied the previous
  // selection, even on a simple Alt+click or while drawing with Alt.
  duplicateOnDrag = false
  flushPendingClone()
  svgCanvas.selectorManager.hideHover?.()
  svgCanvas.selectorManager.hideDimension?.()
  endSnap()
  rotateOffset = null
  circleResize = null

  // Get screenCTM from the first child group of svgcontent
  // Note: svgcontent itself has x/y offset attributes, so we use its first child
  const svgContent = $id('svgcontent')
  const rootGroup = svgContent?.querySelector('g')
  const screenCTM = rootGroup?.getScreenCTM?.()
  if (!screenCTM) { return }
  svgCanvas.setRootSctm(screenCTM.inverse())

  const pt = transformPoint(evt.clientX, evt.clientY, svgCanvas.getrootSctm())
  const mouseX = pt.x * zoom
  const mouseY = pt.y * zoom

  evt.preventDefault()

  if (rightClick) {
    if (svgCanvas.getCurrentMode() === 'path') {
      return
    }
    svgCanvas.setCurrentMode('select')
    svgCanvas.setLastClickPoint(pt)
  }

  let x = mouseX / zoom
  let y = mouseY / zoom
  let mouseTarget = svgCanvas.getMouseTarget(evt)

  if (mouseTarget.tagName === 'a' && mouseTarget.childNodes.length === 1) {
    mouseTarget = mouseTarget.firstChild
  }

  // Ctrl+click (Cmd+click on macOS) in the selection tool takes the deepest
  // object under the pointer, opening the groups that hold it. A selection
  // grip keeps its role.
  if (!rightClick && svgCanvas.getCurrentMode() === 'select' &&
    mouseTarget !== svgCanvas.selectorManager.selectorParentGroup &&
    isDeepClick(evt, isMac())) {
    mouseTarget = svgCanvas.openDeepTarget(evt) ?? mouseTarget
    // Opening a group starts a new selection.
    selectedElements = svgCanvas.getSelectedElements()
  }

  // realX/y ignores grid-snap value
  const realX = x
  svgCanvas.setStartX(x)
  svgCanvas.setRStartX(x)
  const realY = y
  svgCanvas.setStartY(y)
  svgCanvas.setRStartY(y)

  if (svgCanvas.getCurConfig().gridSnapping) {
    x = snapToGrid(x)
    y = snapToGrid(y)
    svgCanvas.setStartX(snapToGrid(svgCanvas.getStartX()))
    svgCanvas.setStartY(snapToGrid(svgCanvas.getStartY()))
  }
  // The first point of a shape snaps to the objects, as the next ones (V2).
  if (!rightClick && DRAW_SNAP_MODES.has(svgCanvas.getCurrentMode())) {
    ({ x, y } = snapDrawnPoint(evt, x, y))
    svgCanvas.setStartX(x)
    svgCanvas.setStartY(y)
  }

  // The handle of a corner (lot Coins), in the selection or node editing.
  if (!rightClick && mouseTarget === svgCanvas.selectorManager.selectorParentGroup &&
    dataStorage.get(evt.target, 'type') === 'corner' &&
    svgCanvas.cornerActions?.begin(evt, dataStorage.get(evt.target, 'dir'))) {
    svgCanvas.setStarted(true)
    return
  }

  // if it is a selector grip, then it must be a single element selected,
  // set the mouseTarget to that and update the mode to rotate/resize

  if (mouseTarget === svgCanvas.selectorManager.selectorParentGroup && selectedElements[0]) {
    const grip = evt.target
    const griptype = dataStorage.get(grip, 'type')
    // rotating
    if (griptype === 'rotate') {
      svgCanvas.setCurrentMode('rotate')
      // A zone outside a corner: a single element turns by the angle the
      // pointer turns, without jumping to the pointer (see mouseMoveEvent).
      if (dataStorage.get(grip, 'dir') && selectedElements.filter(Boolean).length === 1) {
        const elem = selectedElements[0]
        rotateOffset = (getRotationAngle(elem) || 0) - pointerAngleAbout(elem, x, y)
      }
      // resizing
    } else if (griptype === 'resize') {
      svgCanvas.setCurrentMode('resize')
      svgCanvas.setCurrentResizeMode(dataStorage.get(grip, 'dir'))
    }
    mouseTarget = selectedElements[0]
  }
  textBoxResize = null

  // Nothing is drawn into a locked layer or group (lot V7): the editor says
  // why.
  if (!rightClick && DRAWING_MODES.has(svgCanvas.getCurrentMode())) {
    const locked = svgCanvas.lockedDrawingTarget?.()
    if (locked) {
      svgCanvas.call('locked', locked)
      return
    }
  }

  svgCanvas.setStartTransform(mouseTarget.getAttribute('transform'))

  const tlist = getTransformList(mouseTarget)
  switch (svgCanvas.getCurrentMode()) {
    case 'select':
      svgCanvas.setStarted(true)
      svgCanvas.setCurrentResizeMode('none')
      if (rightClick) { svgCanvas.setStarted(false) }

      if (mouseTarget !== svgRoot) {
        // if this element is not yet selected, clear selection and select it
        if (!selectedElements.includes(mouseTarget)) {
          // only clear selection if shift is not pressed (otherwise, add
          // element to selection)
          if (!evt.shiftKey) {
            // No need to do the call here as it will be done on addToSelection
            svgCanvas.clearSelection(true)
          }
          svgCanvas.addToSelection([mouseTarget])
          // A right click opens the menu: the next left click on this
          // element must still be able to keep it alone or, with Shift, take
          // it out (the mouse up of a right click never resets this).
          svgCanvas.setJustSelected(rightClick ? null : mouseTarget)
          svgCanvas.pathActions.clear()
        }
        duplicateOnDrag = evt.altKey && !rightClick
        // else if it's a path, go into pathedit mode in mouseup

        // Note: Dummy transform insertion moved to mouseMove to avoid triggering
        // recalculateDimensions on simple clicks. The dummy transform is only needed
        // when actually starting a drag operation.
      } else if (!rightClick) {
        // Shift+drag adds the rubber band to the current selection.
        if (evt.shiftKey) {
          rubberBandBase = new Set(selectedElements.filter(Boolean))
        } else {
          rubberBandBase = new Set()
          svgCanvas.clearSelection()
        }
        svgCanvas.setCurrentMode('multiselect')
        if (!svgCanvas.getRubberBox()) {
          svgCanvas.setRubberBox(svgCanvas.selectorManager.getRubberBandBox())
        }
        svgCanvas.setRStartX(svgCanvas.getRStartX() * zoom)
        svgCanvas.setRStartY(svgCanvas.getRStartY() * zoom)

        assignAttributes(svgCanvas.getRubberBox(), {
          x: svgCanvas.getRStartX(),
          y: svgCanvas.getRStartY(),
          width: 0,
          height: 0,
          display: 'inline'
        }, 100)
      }
      break
    case 'zoom':
    case 'frame':
      // The frame tool draws its frame as the zoom tool its box (lot V5).
      svgCanvas.setStarted(true)
      if (!svgCanvas.getRubberBox()) {
        svgCanvas.setRubberBox(svgCanvas.selectorManager.getRubberBandBox())
      }
      assignAttributes(svgCanvas.getRubberBox(), {
        x: realX * zoom,
        y: realY * zoom,
        width: 0,
        height: 0,
        display: 'inline'
      }, 100)
      break
    case 'resize': {
      if (svgCanvas.isScaleTool?.()) {
        // The Scale tool: one element or several, proportions kept, strokes
        // scaled.
        svgCanvas.setStarted(true)
        svgCanvas.setStartX(x)
        svgCanvas.setStartY(y)
        beginGroupScale(selectedElements.filter(Boolean), svgCanvas.getCurrentResizeMode(), x, y)
        break
      }
      if (selectedElements.filter(Boolean).length > 1) {
        // A grip of the common frame: the whole selection is resized.
        svgCanvas.setStarted(true)
        svgCanvas.setStartX(x)
        svgCanvas.setStartY(y)
        // From the pointer itself: the snapping of the move works on it.
        beginGroupResize(selectedElements.filter(Boolean), svgCanvas.getCurrentResizeMode(), realX, realY)
        break
      }
      if (!tlist) { break }
      svgCanvas.setStarted(true)
      svgCanvas.setStartX(x)
      svgCanvas.setStartY(y)
      // Every grip of a text sets its box; the Scale tool scales it.
      textBoxResize = mouseTarget?.tagName === 'text' ? startTextBoxResize(mouseTarget) : null

      // Getting the BBox from the selection box, since we know we
      // want to orient around it
      svgCanvas.setInitBbox(getBBox($id('selectedBox0')))
      const bb = {}
      for (const [key, val] of Object.entries(svgCanvas.getInitBbox())) {
        bb[key] = val / zoom
      }
      svgCanvas.setInitBbox(bb)

      // append three dummy transforms to the tlist so that
      // we can translate,scale,translate in mousemove
      const pos = getRotationAngle(mouseTarget) ? 1 : 0

      if (hasMatrixTransform(tlist)) {
        tlist.insertItemBefore(svgRoot.createSVGTransform(), pos)
        tlist.insertItemBefore(svgRoot.createSVGTransform(), pos)
        tlist.insertItemBefore(svgRoot.createSVGTransform(), pos)
      } else {
        tlist.appendItem(svgRoot.createSVGTransform())
        tlist.appendItem(svgRoot.createSVGTransform())
        tlist.appendItem(svgRoot.createSVGTransform())
      }
      break
    }
    case 'fhellipse':
    case 'fhrect':
    case 'fhpath':
      svgCanvas.setStart({ x: realX, y: realY })
      svgCanvas.setControllPoint1('x', 0)
      svgCanvas.setControllPoint1('y', 0)
      svgCanvas.setControllPoint2('x', 0)
      svgCanvas.setControllPoint2('y', 0)
      svgCanvas.setStarted(true)
      svgCanvas.setDAttr(realX + ',' + realY + ' ')
      // Commented out as doing nothing now:
      // strokeW = parseFloat(curShape.stroke_width) === 0 ? 1 : curShape.stroke_width;
      svgCanvas.addSVGElementsFromJson({
        element: 'polyline',
        curStyles: true,
        attr: {
          points: svgCanvas.getDAttr(),
          id: svgCanvas.getNextId(),
          fill: 'none',
          opacity: curShape.opacity / 2,
          'stroke-linecap': 'round',
          style: 'pointer-events:none'
        }
      })
      svgCanvas.setFreehand('minx', realX)
      svgCanvas.setFreehand('maxx', realX)
      svgCanvas.setFreehand('miny', realY)
      svgCanvas.setFreehand('maxy', realY)
      break
    case 'image': {
      svgCanvas.setStarted(true)
      const newImage = svgCanvas.addSVGElementsFromJson({
        element: 'image',
        attr: {
          x,
          y,
          width: 0,
          height: 0,
          id: svgCanvas.getNextId(),
          opacity: curShape.opacity / 2,
          style: 'pointer-events:inherit'
        }
      })
      setHref(newImage, svgCanvas.getLastGoodImgUrl())
      preventClickDefault(newImage)
      break
    } case 'square':
    // TODO: once we create the rect, we lose information that this was a square
    // (for resizing purposes this could be important)
    // Fallthrough
    case 'rect': {
      svgCanvas.setStarted(true)
      svgCanvas.setStartX(x)
      svgCanvas.setStartY(y)
      // The radius given last to a rectangle (lot Coins).
      const radius = svgCanvas.cornerActions?.rememberedRadius() || 0
      svgCanvas.addSVGElementsFromJson({
        element: 'rect',
        curStyles: true,
        attr: {
          x,
          y,
          width: 0,
          height: 0,
          ...(radius > 0 ? { rx: radius, ry: radius } : {}),
          id: svgCanvas.getNextId(),
          opacity: curShape.opacity / 2
        }
      })
      break
    }
    case 'line': {
      svgCanvas.setStarted(true)
      const strokeW = Number(curShape.stroke_width) === 0 ? 1 : curShape.stroke_width
      svgCanvas.addSVGElementsFromJson({
        element: 'line',
        curStyles: true,
        attr: {
          x1: x,
          y1: y,
          x2: x,
          y2: y,
          id: svgCanvas.getNextId(),
          stroke: curShape.stroke,
          'stroke-width': strokeW,
          'stroke-dasharray': curShape.stroke_dasharray,
          'stroke-linejoin': curShape.stroke_linejoin,
          'stroke-linecap': curShape.stroke_linecap,
          'stroke-opacity': curShape.stroke_opacity,
          fill: 'none',
          opacity: curShape.opacity / 2,
          style: 'pointer-events:none'
        }
      })
      break
    } case 'circle':
      svgCanvas.setStarted(true)
      svgCanvas.addSVGElementsFromJson({
        element: 'circle',
        curStyles: true,
        attr: {
          cx: x,
          cy: y,
          r: 0,
          id: svgCanvas.getNextId(),
          opacity: curShape.opacity / 2
        }
      })
      break
    case 'ellipse':
      svgCanvas.setStarted(true)
      svgCanvas.addSVGElementsFromJson({
        element: 'ellipse',
        curStyles: true,
        attr: {
          cx: x,
          cy: y,
          rx: 0,
          ry: 0,
          id: svgCanvas.getNextId(),
          opacity: curShape.opacity / 2
        }
      })
      break
    case 'text':
      svgCanvas.setStarted(true)
      /* const newText = */ svgCanvas.addSVGElementsFromJson({
        element: 'text',
        curStyles: true,
        attr: {
          x,
          y,
          id: svgCanvas.getNextId(),
          fill: svgCanvas.getCurText('fill'),
          'stroke-width': svgCanvas.getCurText('stroke_width'),
          'font-size': svgCanvas.getCurText('font_size'),
          'font-family': svgCanvas.getCurText('font_family'),
          'text-anchor': 'middle',
          'xml:space': 'preserve',
          opacity: curShape.opacity
        }
      })
      // newText.textContent = 'text';
      break
    case 'path':
    // Fall through
    case 'pathedit':
      svgCanvas.setStartX(svgCanvas.getStartX() * zoom)
      svgCanvas.setStartY(svgCanvas.getStartY() * zoom)
      svgCanvas.pathActions.mouseDown(evt, mouseTarget, svgCanvas.getStartX(), svgCanvas.getStartY())
      svgCanvas.setStarted(true)
      break
    case 'textedit':
      svgCanvas.setStartX(svgCanvas.getStartX() * zoom)
      svgCanvas.setStartY(svgCanvas.getStartY() * zoom)
      svgCanvas.textActions.mouseDown(evt, mouseTarget, svgCanvas.getStartX(), svgCanvas.getStartY())
      svgCanvas.setStarted(true)
      break
    case 'rotate':
      svgCanvas.setStarted(true)
      if (selectedElements.filter(Boolean).length > 1) {
        // The handle of the common frame: the whole selection turns, as one
        // undo step written on mouseup.
        beginGroupRotate(selectedElements.filter(Boolean), x, y)
        break
      }
      // we are starting an undoable change (a drag-rotation)
      svgCanvas.undoMgr.beginUndoableChange('transform', selectedElements)
      break
    default:
      // This could occur in an extension
      break
  }

  /**
* The main (left) mouse button is held down on the canvas area.
* @event module:svgcanvas.SvgCanvas#event:ext_mouseDown
* @type {PlainObject}
* @property {MouseEvent} event The event object
* @property {Float} start_x x coordinate on canvas
* @property {Float} start_y y coordinate on canvas
* @property {Element[]} selectedElements An array of the selected Elements
*/
  const extResult = svgCanvas.runExtensions('mouseDown', {
    event: evt,
    start_x: svgCanvas.getStartX(),
    start_y: svgCanvas.getStartY(),
    selectedElements
  }, true)

  extResult.forEach((r) => {
    if (r?.started) {
      svgCanvas.setStarted(true)
    }
  })
}
/**
 * @param {Event} e
 * @fires module:event.SvgCanvas#event:updateCanvas
 * @fires module:event.SvgCanvas#event:zoomDone
 * @returns {void}
 */
const DOMMouseScrollEvent = (e) => {
  const zoom = svgCanvas.getZoom()
  const { $id } = svgCanvas
  if (!e.shiftKey || svgCanvas.getCurConfig().shiftWheelZoom === false) { return }

  e.preventDefault()

  // Get screenCTM from the first child group of svgcontent
  // Note: svgcontent itself has x/y offset attributes, so we use its first child
  const svgContent = $id('svgcontent')
  const rootGroup = svgContent?.querySelector('g')
  const screenCTM = rootGroup?.getScreenCTM?.()
  if (!screenCTM) { return }
  svgCanvas.setRootSctm(screenCTM.inverse())

  const workarea = document.getElementById('workarea')
  const scrbar = 15
  const rulerwidth = svgCanvas.getCurConfig().showRulers ? 16 : 0

  // mouse relative to content area in content pixels
  const pt = transformPoint(e.clientX, e.clientY, svgCanvas.getrootSctm())

  // full work area width in screen pixels
  const editorFullW = parseFloat(getComputedStyle(workarea, null).width.replace('px', ''))
  const editorFullH = parseFloat(getComputedStyle(workarea, null).height.replace('px', ''))

  // work area width minus scroll and ruler in screen pixels
  const editorW = editorFullW - scrbar - rulerwidth
  const editorH = editorFullH - scrbar - rulerwidth

  // work area width in content pixels
  const workareaViewW = editorW * svgCanvas.getrootSctm().a
  const workareaViewH = editorH * svgCanvas.getrootSctm().d

  // content offset from canvas in screen pixels
  const wOffset = findPos(workarea)
  const wOffsetLeft = wOffset.left + rulerwidth
  const wOffsetTop = wOffset.top + rulerwidth

  const delta = (e.wheelDelta) ? e.wheelDelta : (e.detail) ? -e.detail : 0
  if (!delta) { return }

  let factor = Math.max(3 / 4, Math.min(4 / 3, (delta)))

  let wZoom; let hZoom
  if (factor > 1) {
    wZoom = Math.ceil(editorW / workareaViewW * factor * 100) / 100
    hZoom = Math.ceil(editorH / workareaViewH * factor * 100) / 100
  } else {
    wZoom = Math.floor(editorW / workareaViewW * factor * 100) / 100
    hZoom = Math.floor(editorH / workareaViewH * factor * 100) / 100
  }
  let zoomlevel = Math.min(wZoom, hZoom)
  zoomlevel = Math.min(10, Math.max(0.01, zoomlevel))
  if (zoomlevel === zoom) {
    return
  }
  factor = zoomlevel / zoom

  // top left of workarea in content pixels before zoom
  const topLeftOld = transformPoint(wOffsetLeft, wOffsetTop, svgCanvas.getrootSctm())

  // top left of workarea in content pixels after zoom
  const topLeftNew = {
    x: pt.x - (pt.x - topLeftOld.x) / factor,
    y: pt.y - (pt.y - topLeftOld.y) / factor
  }

  // top left of workarea in canvas pixels relative to content after zoom
  const topLeftNewCanvas = {
    x: topLeftNew.x * zoomlevel,
    y: topLeftNew.y * zoomlevel
  }

  // new center in canvas pixels
  const newCtr = {
    x: topLeftNewCanvas.x - rulerwidth + editorFullW / 2,
    y: topLeftNewCanvas.y - rulerwidth + editorFullH / 2
  }

  svgCanvas.setZoom(zoomlevel)
  document.getElementById('zoom').value = ((zoomlevel * 100).toFixed(1))

  svgCanvas.call('updateCanvas', { center: false, newCtr })
  svgCanvas.call('zoomDone')
}
