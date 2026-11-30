/**
 * @file ext-polystar.js
 *
 *
 * @copyright 2010 CloudCanvas, Inc. All rights reserved
 * @copyright 2021 Optimistik SAS, Inc. All rights reserved
 * @license MIT
 *
 */

const name = 'polystar'

const loadExtensionTranslation = async function (svgEditor) {
  let translationModule
  const lang = svgEditor.configObj.pref('lang')
  try {
    translationModule = await import(`./locale/${lang}.js`)
  } catch (_error) {
    console.warn(`Missing translation (${lang}) for ${name} - using 'en'`)
    translationModule = await import('./locale/en.js')
  }
  svgEditor.i18next.addResourceBundle(lang, name, translationModule.default)
}

export default {
  name,
  async init () {
    const svgEditor = this
    const { svgCanvas } = svgEditor
    const { ChangeElementCommand, BatchCommand } = svgCanvas.history
    const addToHistory = (cmd) => { svgCanvas.undoMgr.addCommandToHistory(cmd) }
    const { $id, $click } = svgCanvas
    let selElems
    let started
    let newFO
    await loadExtensionTranslation(svgEditor)

    /**
     * @param {boolean} on true=display
     * @param {string} tool "star" or "polygone"
     * @returns {void}
     */
    const showPanel = (on, tool) => {
      if (on) {
        $id(`${tool}_panel`).style.removeProperty('display')
      } else {
        $id(`${tool}_panel`).style.display = 'none'
      }
    }

    /**
     * @param {Float} n angle
     * @return {Float} cotangeante
     */
    const cot = (n) => 1 / Math.tan(n)

    /**
     * @param {Float} n angle
     * @returns {Float} sec
     */
    const sec = (n) => 1 / Math.cos(n)

    /**
     * The points of a star: `point` outer vertices at `r` from the centre,
     * and between them inner vertices at `r2`, turned by `radialshift`
     * radians. The first two vertices are repeated at the end.
     * @param {{cx: number, cy: number, point: number, r: number, r2: number, radialshift: number, orient: string}} star
     * @returns {string}
     */
    const starPoints = ({ cx, cy, point, r, r2, radialshift, orient }) => {
      const turn = (angle) => {
        if (orient === 'point') return angle - Math.PI / 2
        if (orient === 'edge') return angle + Math.PI / point - Math.PI / 2
        return angle
      }
      let polyPoints = ''
      for (let s = 0; point >= s; s++) {
        let angle = turn(2.0 * Math.PI * (s / point))
        polyPoints += (r * Math.cos(angle) + cx) + ',' + (r * Math.sin(angle) + cy) + ' '
        if (!isNaN(r2)) {
          angle = turn(2.0 * Math.PI * (s / point) + Math.PI / point) + radialshift
          polyPoints += (r2 * Math.cos(angle) + cx) + ',' + (r2 * Math.sin(angle) + cy) + ' '
        }
      }
      return polyPoints
    }

    /**
     * The points of a regular polygon of `sides` edges of length `edge`. The
     * first vertex is repeated at the end.
     * @param {{cx: number, cy: number, sides: number, edge: number}} polygon
     * @returns {string}
     */
    const polygonPoints = ({ cx, cy, sides, edge }) => {
      const circumradius = (edge / 2) * cot(Math.PI / sides) * sec(Math.PI / sides)
      let points = ''
      for (let s = 0; sides >= s; s++) {
        const angle = (2.0 * Math.PI * s) / sides
        points += (circumradius * Math.cos(angle) + cx) + ',' + (circumradius * Math.sin(angle) + cy) + ' '
      }
      return points
    }

    /**
     * The centre and the radius of a star or a polygon of the tool as it is
     * drawn. A move or a resize (grips, fields, arrows) changes its points,
     * not its attributes cx, cy, r and edge, which keep those of its drawing.
     * @param {SVGPolygonElement} elem
     * @returns {{cx: number, cy: number, radius: number}|null} The radius of
     *   its outer vertices (the points of a star)
     */
    const drawnShape = (elem) => {
      const star = elem.getAttribute('shape') === 'star'
      const list = elem.points
      // Without the vertices repeated at the end: they would pull the centre.
      const count = (list?.numberOfItems ?? 0) - (star ? 2 : 1)
      if (count < 2) return null
      const vertices = []
      for (let i = 0; i < count; i++) {
        const { x, y } = list.getItem(i)
        vertices.push({ x, y })
      }
      const cx = vertices.reduce((sum, v) => sum + v.x, 0) / count
      const cy = vertices.reduce((sum, v) => sum + v.y, 0) / count
      const outer = star ? vertices.filter((_, i) => i % 2 === 0) : vertices
      const radius = outer.reduce((sum, v) => sum + Math.hypot(v.x - cx, v.y - cy), 0) / outer.length
      return Number.isFinite(cx) && Number.isFinite(cy) && radius > 0 ? { cx, cy, radius } : null
    }

    /**
     * Gives the selected stars, or polygons, of the tool new parameters: each
     * is drawn again around its centre at its size, in one step of the
     * history.
     * @param {"star"|"regularPoly"} shape
     * @param {Object<string, string>} changes - Attributes and their new values
     * @returns {void}
     */
    const reshape = (shape, changes) => {
      const elems = (selElems ?? []).filter((elem) => elem?.getAttribute('shape') === shape)
      const batch = new BatchCommand(`Change ${shape === 'star' ? 'star' : 'polygon'}`)
      for (const elem of elems) {
        const drawn = drawnShape(elem)
        if (!drawn) continue
        const value = (attr) => Number(changes[attr] ?? elem.getAttribute(attr))
        const attrs = { ...changes, cx: drawn.cx, cy: drawn.cy }
        if (shape === 'star') {
          const multiplier = value('starRadiusMultiplier') || 3
          attrs.r = drawn.radius
          attrs.r2 = drawn.radius / multiplier
          attrs.points = starPoints({
            cx: drawn.cx,
            cy: drawn.cy,
            point: value('point'),
            r: attrs.r,
            r2: attrs.r2,
            radialshift: value('radialshift') || 0,
            orient: elem.getAttribute('orient') || 'point'
          })
        } else {
          // Its edges keep their length: R = edge / (2 sin(π / sides)).
          attrs.edge = 2 * drawn.radius * Math.sin(Math.PI / Number(elem.getAttribute('sides')))
          attrs.points = polygonPoints({ cx: drawn.cx, cy: drawn.cy, sides: value('sides'), edge: attrs.edge })
        }
        const oldValues = {}
        for (const attr of Object.keys(attrs)) oldValues[attr] = elem.getAttribute(attr)
        for (const [attr, val] of Object.entries(attrs)) elem.setAttribute(attr, val)
        batch.addSubCommand(new ChangeElementCommand(elem, oldValues))
      }
      if (batch.isEmpty()) return
      addToHistory(batch)
      svgCanvas.call('changed', elems)
    }

    return {
      name: svgEditor.i18next.t(`${name}:name`),
      // The callback should be used to load the DOM with the appropriate UI items
      callback () {
        // Add the button and its handler(s)
        // Note: the star extension needs to be loaded before the polygon extension
        const fbtitle = `${name}:title`
        const titleStar = `${name}:buttons.0.title`
        const titlePolygon = `${name}:buttons.1.title`
        const buttonTemplate = `
            <se-flyingbutton id="tools_polygon" title="${fbtitle}">
              <se-button id="tool_star" data-group="shapes" data-rank="80" title="${titleStar}" src="star.svg">
              </se-button>
              <se-button id="tool_polygon" data-group="shapes" data-rank="90" title="${titlePolygon}" src="polygon.svg">
              </se-button>
            </se-flyingbutton>
          `
        svgCanvas.insertChildAtIndex($id('tools_left'), buttonTemplate, 10)
        // handler
        $click($id('tool_star'), () => {
          if (this.leftPanel.updateLeftPanel('tool_star')) {
            svgCanvas.setMode('star')
            showPanel(true, 'star')
            showPanel(false, 'polygon')
          }
        })
        $click($id('tool_polygon'), () => {
          if (this.leftPanel.updateLeftPanel('tool_polygon')) {
            svgCanvas.setMode('polygon')
            showPanel(true, 'polygon')
            showPanel(false, 'star')
          }
        })
        const label0 = `${name}:contextTools.0.label`
        const title0 = `${name}:contextTools.0.title`
        const label1 = `${name}:contextTools.1.label`
        const title1 = `${name}:contextTools.1.title`
        const label2 = `${name}:contextTools.2.label`
        const title2 = `${name}:contextTools.2.title`
        const label3 = `${name}:contextTools.3.label`
        const title3 = `${name}:contextTools.3.title`
        // Add the context panel and its handler(s)
        const panelTemplate = document.createElement('template')
        panelTemplate.innerHTML = `
          <div id="star_panel">
            <se-spin-input id="starNumPoints" label="${label0}" min=3 step=1 value=5 title="${title0}">
            </se-spin-input>
            <se-spin-input id="RadiusMultiplier" label="${label1}" min=1 step=2.5 value=3 title="${title1}">
            </se-spin-input>
            <se-spin-input id="radialShift" min=0 step=1 value=0 label="${label2}" title="${title2}">
            </se-spin-input>
          </div>
          <div id="polygon_panel">
            <se-spin-input size="3" id="polySides" min=3 step=1 value=5 label="${label3}" title="${title3}">
            </se-spin-input>
          </div>
        `
        // add handlers for the panel
        $id('tools_top').appendChild(panelTemplate.content.cloneNode(true))
        // don't display the panels on start
        showPanel(false, 'star')
        showPanel(false, 'polygon')
        $id('starNumPoints').addEventListener('change', (event) => {
          reshape('star', { point: event.target.value })
        })
        $id('RadiusMultiplier').addEventListener('change', (event) => {
          reshape('star', { starRadiusMultiplier: event.target.value })
        })
        $id('radialShift').addEventListener('change', (event) => {
          reshape('star', { radialshift: event.target.value })
        })
        $id('polySides').addEventListener('change', (event) => {
          reshape('regularPoly', { sides: event.target.value })
        })
      },
      mouseDown (opts) {
        if (svgCanvas.getMode() === 'star') {
          const fill = svgCanvas.getColor('fill')
          const stroke = svgCanvas.getColor('stroke')
          const strokeWidth = svgCanvas.getStrokeWidth()
          started = true
          newFO = svgCanvas.addSVGElementsFromJson({
            element: 'polygon',
            attr: {
              cx: opts.start_x,
              cy: opts.start_y,
              id: svgCanvas.getNextId(),
              shape: 'star',
              point: $id('starNumPoints').value,
              r: 0,
              radialshift: $id('radialShift').value,
              r2: 0,
              orient: 'point',
              fill,
              stroke,
              'stroke-width': strokeWidth
            }
          })
          return {
            started: true
          }
        }
        if (svgCanvas.getMode() === 'polygon') {
          const fill = svgCanvas.getColor('fill')
          const stroke = svgCanvas.getColor('stroke')
          const strokeWidth = svgCanvas.getStrokeWidth()
          started = true
          newFO = svgCanvas.addSVGElementsFromJson({
            element: 'polygon',
            attr: {
              cx: opts.start_x,
              cy: opts.start_y,
              id: svgCanvas.getNextId(),
              shape: 'regularPoly',
              sides: $id('polySides').value,
              orient: 'x',
              edge: 0,
              fill,
              stroke,
              'stroke-width': strokeWidth
            }
          })

          return {
            started: true
          }
        }
        return undefined
      },
      mouseMove (opts) {
        if (!started) {
          return undefined
        }
        if (svgCanvas.getMode() === 'star') {
          const cx = Number(newFO.getAttribute('cx'))
          const cy = Number(newFO.getAttribute('cy'))
          const circumradius = Math.hypot(opts.mouse_x - cx, opts.mouse_y - cy) / 1.5
          const RadiusMultiplier = document.getElementById('RadiusMultiplier').value
          const inradius = circumradius / RadiusMultiplier
          newFO.setAttribute('r', circumradius)
          newFO.setAttribute('r2', inradius)
          newFO.setAttribute('starRadiusMultiplier', RadiusMultiplier)
          // The paint was set at the start of the gesture: a stroke width of
          // 1, the default, is not written there, and reading it back gave 0.
          newFO.setAttribute('points', starPoints({
            cx,
            cy,
            point: Number(newFO.getAttribute('point')),
            r: circumradius,
            r2: inradius,
            radialshift: Number(newFO.getAttribute('radialshift')) || 0,
            orient: newFO.getAttribute('orient')
          }))
          return {
            started: true
          }
        }
        if (svgCanvas.getMode() === 'polygon') {
          const cx = Number(newFO.getAttribute('cx'))
          const cy = Number(newFO.getAttribute('cy'))
          const edge = Math.hypot(opts.mouse_x - cx, opts.mouse_y - cy) / 1.5
          newFO.setAttribute('edge', edge)
          // The paint was set at the start of the gesture (see the star).
          newFO.setAttribute('points', polygonPoints({ cx, cy, sides: Number(newFO.getAttribute('sides')), edge }))
          return {
            started: true
          }
        }
        return undefined
      },
      mouseUp () {
        if (svgCanvas.getMode() === 'star') {
          const r = newFO.getAttribute('r')
          return {
            keep: r !== '0',
            element: newFO
          }
        }
        if (svgCanvas.getMode() === 'polygon') {
          const edge = newFO.getAttribute('edge')
          const keep = edge !== '0'
          // svgCanvas.addToSelection([newFO], true);
          return {
            keep,
            element: newFO
          }
        }
        return undefined
      },
      selectedChanged (opts) {
        // Use this to update the current selected elements
        selElems = opts.elems
        let i = selElems.length
        // Hide panels if nothing is selected
        if (!i) {
          showPanel(false, 'star')
          showPanel(false, 'polygon')
          return
        }
        while (i--) {
          const elem = selElems[i]
          if (elem?.getAttribute('shape') === 'star') {
            if (opts.selectedElement && !opts.multiselected) {
              $id('starNumPoints').value = elem.getAttribute('point')
              $id('RadiusMultiplier').value = elem.getAttribute('starRadiusMultiplier') ?? 3
              $id('radialShift').value = elem.getAttribute('radialshift')
              showPanel(true, 'star')
            } else {
              showPanel(false, 'star')
            }
          } else if (elem?.getAttribute('shape') === 'regularPoly') {
            if (opts.selectedElement && !opts.multiselected) {
              $id('polySides').value = elem.getAttribute('sides')
              showPanel(true, 'polygon')
            } else {
              showPanel(false, 'polygon')
            }
          } else {
            showPanel(false, 'star')
            showPanel(false, 'polygon')
          }
        }
      }
    }
  }
}
