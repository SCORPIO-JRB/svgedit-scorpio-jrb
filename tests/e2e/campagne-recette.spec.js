import { test, expect } from './fixtures.js'
import { visitAndApproveStorage, screenPoint, chooseTool } from './helpers.js'

// Functional test campaign (November 30): each test replays, in the browser,
// a fault found by using the editor, and checks what it does now.

const NS = 'http://www.w3.org/2000/svg'
const SE = 'http://svg-edit.googlecode.com'

async function load (page, body, { snapping = false } = {}) {
  await page.evaluate(([svg, snapping]) => {
    window.svgEditor.setConfig({ gridSnapping: false, objectSnapping: snapping })
    window.svgEditor.svgCanvas.setSvgString(svg)
    window.svgEditor.svgCanvas.setZoom(1)
    window.svgEditor.updateCanvas()
    window.svgEditor.svgCanvas.clearSelection()
    window.svgEditor.svgCanvas.undoMgr.resetUndoStack()
  }, [`<svg xmlns="${NS}" xmlns:se="${SE}" width="640" height="480"><g class="layer"><title>Layer 1</title>${body}</g></svg>`, snapping])
}

const settle = (page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0))))
const attr = (page, id, name) => page.evaluate(([id, name]) => document.getElementById(id)?.getAttribute(name) ?? null, [id, name])
const steps = (page) => page.evaluate(() => window.svgEditor.svgCanvas.undoMgr.getUndoStackSize())
const selectedIds = (page) => page.evaluate(() => window.svgEditor.svgCanvas.getSelectedElements().filter(Boolean).map((el) => el.id).sort())
const field = (page, id) => page.locator(`#${id}`).evaluate((el) => el.value)
const select = async (page, ids) => {
  await page.evaluate((ids) => window.svgEditor.svgCanvas.selectOnly(ids.map((id) => document.getElementById(id)), true), ids)
  await settle(page)
}
const clickOn = async (page, id) => {
  const box = await page.locator(`#${id}`).boundingBox()
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  await settle(page)
}
const drag = async (page, from, to) => {
  const a = await screenPoint(page, from.x, from.y)
  const b = await screenPoint(page, to.x, to.y)
  await page.mouse.move(a.x, a.y)
  await page.mouse.down()
  await page.mouse.move(b.x, b.y, { steps: 8 })
  await page.mouse.up()
}
// Types a value in a field of the inspector and sends it with Enter.
const typeIn = async (page, id, value) => {
  const input = page.locator(`#${id}`).locator('input').first()
  await input.click({ clickCount: 3 })
  await input.fill(String(value))
  await input.press('Enter')
  await settle(page)
}
const grip = (page, dir) => page.evaluate((dir) => {
  const b = document.getElementById(`selectorGrip_resize_${dir}`).getBoundingClientRect()
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 }
}, dir)
// Errors of the page, from the start of the test.
const watchErrors = (page) => {
  const errors = []
  page.on('pageerror', (err) => errors.push(err.message))
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()) })
  return errors
}

const STAR = '<polygon id="st" points="400,100 410,130 440,130 415,150 425,180 400,160 375,180 385,150 360,130 390,130" ' +
  'shape="star" point="5" r="40" r2="13.33" starRadiusMultiplier="3" radialshift="0" orient="point" cx="400" cy="140" fill="#ccc" stroke="#000"/>'

test.describe('Functional test campaign: shapes and their fields', () => {
  test.beforeEach(async ({ page }) => {
    await visitAndApproveStorage(page)
  })

  test('a star and a polygon drawn with the default stroke keep it', async ({ page }) => {
    await load(page, '')
    for (const [tool, x] of [['tool_star', 150], ['tool_polygon', 400]]) {
      await chooseTool(page, tool)
      await drag(page, { x, y: 150 }, { x: x + 60, y: 210 })
      // Selected at the end of its fade in
      await page.waitForFunction(() => window.svgEditor.svgCanvas.getSelectedElements().filter(Boolean).length === 1)
      const id = (await selectedIds(page))[0]
      // 1 is the default: not written, and drawn
      expect(await attr(page, id, 'stroke-width')).toBeNull()
      expect(await page.evaluate((id) => getComputedStyle(document.getElementById(id)).strokeWidth, id)).toBe('1px')
    }
  })

  test('the parameters of a star redraw it in one step, without NaN, around its centre', async ({ page }) => {
    const errors = watchErrors(page)
    await load(page, STAR)
    await clickOn(page, 'st')
    const points = () => attr(page, 'st', 'points')
    const centre = () => page.evaluate(() => {
      const b = document.getElementById('st').getBBox()
      return Math.round(b.x + b.width / 2)
    })
    const before = await points()
    await typeIn(page, 'RadiusMultiplier', 2)
    expect(await points()).not.toBe(before)
    await typeIn(page, 'radialShift', 0.5)
    await typeIn(page, 'starNumPoints', 6)
    expect(await points()).not.toContain('NaN')
    expect(await steps(page)).toBe(3)
    // The X field follows the new points.
    expect(Number(await field(page, 'selected_x'))).toBeCloseTo(await page.evaluate(() => document.getElementById('st').getBBox().x), 1)
    const x = await centre()
    for (const n of [7, 6, 7, 6]) await typeIn(page, 'starNumPoints', n)
    expect(await centre()).toBe(x)
    // One undo puts back the points and their number together.
    await page.keyboard.press('Escape')
    await page.keyboard.press('Control+z')
    await settle(page)
    expect(await attr(page, 'st', 'point')).toBe('7')
    expect(await points()).not.toContain('NaN')
    expect(errors).toEqual([])
  })

  test('a star alone has X, Y, W and H fields, and the pointiness of the star selected', async ({ page }) => {
    await load(page, STAR + STAR.replace('id="st"', 'id="st2"').replace('starRadiusMultiplier="3"', 'starRadiusMultiplier="4"').replace(/(\d+),(\d+)/g, (m, a, b) => `${a - 300},${b}`))
    await clickOn(page, 'st')
    await expect(page.locator('#selected_x')).toBeVisible()
    await expect(page.locator('#selected_w')).toBeVisible()
    expect(await field(page, 'RadiusMultiplier')).toBe('3')
    await typeIn(page, 'selected_x', 300)
    expect(await page.evaluate(() => Math.round(document.getElementById('st').getBBox().x))).toBe(300)
    await page.keyboard.press('Escape')
    await clickOn(page, 'st2')
    expect(await field(page, 'RadiusMultiplier')).toBe('4')
  })

  test('a symbol or an image shows no fill nor stroke, rather than those of the object before', async ({ page }) => {
    await load(page, '<defs><symbol id="sym" viewBox="0 0 10 10"><circle cx="5" cy="5" r="5"/></symbol></defs>' +
      '<rect id="r" x="20" y="20" width="100" height="80" fill="#0000ff" stroke="#ff00ff" stroke-width="3"/>' +
      '<use id="u" href="#sym" x="200" y="20" width="60" height="60" fill="#ff0000"/>' +
      '<image id="i" x="300" y="20" width="60" height="60" href="./images/logo.svg"/>')
    await clickOn(page, 'r')
    await expect(page.locator('.se-section[data-section="fill"]')).toBeVisible()
    for (const id of ['u', 'i']) {
      await clickOn(page, id)
      await expect(page.locator('.se-section[data-section="fill"]')).toBeHidden()
      await expect(page.locator('.se-section[data-section="stroke"]')).toBeHidden()
    }
  })

  test('the stroke width shown follows the Scale tool and undo', async ({ page }) => {
    await load(page, '<rect id="r" x="300" y="200" width="100" height="80" fill="#0f0" stroke="#00f" stroke-width="4"/>')
    await clickOn(page, 'r')
    await page.keyboard.press('k')
    const g = await grip(page, 'se')
    await page.mouse.move(g.x, g.y)
    await page.mouse.down()
    await page.mouse.move(g.x + 100, g.y + 80, { steps: 8 })
    await page.mouse.up()
    await settle(page)
    const width = await attr(page, 'r', 'stroke-width')
    expect(Number(width)).toBeGreaterThan(4)
    expect(await field(page, 'stroke_width')).toBe(width)
    await page.keyboard.press('Control+z')
    await settle(page)
    expect(await field(page, 'stroke_width')).toBe('4')
  })

  test('a grip writes whole values, not the noise of single precision', async ({ page }) => {
    await load(page, '<rect id="r" x="50" y="50" width="100" height="80" fill="#9cf"/>')
    await clickOn(page, 'r')
    for (const [dir, dx, dy] of [['se', 20, 10], ['nw', -10, -10]]) {
      const g = await grip(page, dir)
      await page.mouse.move(g.x, g.y)
      await page.mouse.down()
      await page.mouse.move(g.x + dx, g.y + dy, { steps: 6 })
      await page.mouse.up()
      await settle(page)
    }
    expect([await attr(page, 'r', 'x'), await attr(page, 'r', 'y'), await attr(page, 'r', 'width'), await attr(page, 'r', 'height')])
      .toEqual(['40', '40', '130', '100'])
    expect(await field(page, 'rect_width')).toBe('130')
  })

  test('X and Y of a dragged text are those of its box', async ({ page }) => {
    await load(page, '<text id="t" x="60" y="300" font-size="24" font-family="sans-serif">Texte</text>')
    await clickOn(page, 't')
    const box = await page.locator('#t').boundingBox()
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2 + 20, box.y + box.height / 2 + 30, { steps: 6 })
    await page.mouse.up()
    await settle(page)
    const drawn = await page.evaluate(() => {
      const c = window.svgEditor.svgCanvas
      return c.getSelectionBox([document.getElementById('t')])
    })
    expect(Number(await field(page, 'selected_x'))).toBeCloseTo(drawn.x, 1)
    expect(Number(await field(page, 'selected_y'))).toBeCloseTo(drawn.y, 1)
    await typeIn(page, 'selected_x', 200)
    expect(await page.evaluate(() => window.svgEditor.svgCanvas.getSelectionBox([document.getElementById('t')]).x)).toBeCloseTo(200, 1)
  })
})

test.describe('Functional test campaign: keyboard and history', () => {
  test.beforeEach(async ({ page }) => {
    await visitAndApproveStorage(page)
  })

  test('Ctrl+Z and Ctrl+Y in a field whose value was sent act on the drawing; Escape gives the keys back', async ({ page }) => {
    await load(page, '<rect id="r" x="50" y="50" width="100" height="80" fill="#9cf"/>')
    await clickOn(page, 'r')
    await typeIn(page, 'selected_x', 200)
    await page.keyboard.press('Control+z')
    await settle(page)
    expect(await attr(page, 'r', 'x')).toBe('50')
    expect(await field(page, 'selected_x')).toBe('50')
    await page.keyboard.press('Control+y')
    await settle(page)
    expect(await attr(page, 'r', 'x')).toBe('200')
    // Escape with nothing typed leaves the field: the arrows move again.
    await page.keyboard.press('Escape')
    await page.keyboard.press('ArrowRight')
    await settle(page)
    expect(await attr(page, 'r', 'x')).toBe('201')
  })

  test('a tool chosen just after a drawing is kept', async ({ page }) => {
    await load(page, '')
    await page.keyboard.press('r')
    await drag(page, { x: 100, y: 100 }, { x: 200, y: 160 })
    await page.keyboard.press('e')
    await page.waitForTimeout(400)
    expect(await page.evaluate(() => window.svgEditor.svgCanvas.getMode())).toBe('ellipse')
    await drag(page, { x: 300, y: 300 }, { x: 350, y: 340 })
    await settle(page)
    expect(await page.evaluate(() => document.querySelectorAll('#svgcontent ellipse').length)).toBe(1)
  })

  test('Tab selects the next object at each press, and the inspector shows it', async ({ page }) => {
    await load(page, '<rect id="a" x="20" y="20" width="50" height="50"/><ellipse id="b" cx="200" cy="100" rx="30" ry="20"/><rect id="c" x="300" y="20" width="50" height="50"/>')
    await clickOn(page, 'b')
    const seen = []
    for (let i = 0; i < 3; i++) {
      await page.keyboard.press('Tab')
      await settle(page)
      const [id] = await selectedIds(page)
      seen.push(id)
      expect(await field(page, 'elem_id')).toBe(id)
    }
    expect(new Set(seen).size).toBe(3)
  })

  test('grouping keeps the order of the objects on the page', async ({ page }) => {
    await load(page, '<rect id="a" x="20" y="20" width="50" height="50"/><rect id="b" x="100" y="20" width="50" height="50"/><rect id="top" x="40" y="40" width="80" height="20"/>')
    await select(page, ['a', 'b'])
    await page.keyboard.press('Control+g')
    await settle(page)
    const order = () => page.evaluate(() => [...document.querySelector('#svgcontent g.layer').children].filter((el) => el.localName !== 'title').map((el) => el.id || el.localName))
    expect((await order()).at(-1)).toBe('top')
    await page.keyboard.press('Control+Shift+g')
    await settle(page)
    expect(await order()).toEqual(['a', 'b', 'top'])
  })

  test('a selection rectangle adds no step: the undo that follows keeps a dragged text where it is', async ({ page }) => {
    await load(page, '<text id="t" x="170" y="262" font-size="24" transform="matrix(1 0 0 1 -56 30)">T</text><rect id="r" x="56" y="225" width="72" height="80" fill="none" stroke="#000"/>')
    await page.evaluate(() => window.svgEditor.svgCanvas.addToSelection([document.getElementById('r')]))
    await page.keyboard.press('ArrowRight')
    await page.keyboard.press('Escape')
    const before = await steps(page)
    await drag(page, { x: 20, y: 150 }, { x: 300, y: 400 })
    await settle(page)
    expect(await selectedIds(page)).toEqual(['r', 't'])
    expect(await steps(page)).toBe(before)
    await page.keyboard.press('Control+z')
    await settle(page)
    expect(await attr(page, 't', 'transform')).toBe('matrix(1 0 0 1 -56 30)')
  })

  test('redo writes no empty length', async ({ page }) => {
    const errors = watchErrors(page)
    await load(page, '<rect id="r" x="50" y="50" width="100" height="80" fill="#9cf"/>')
    await clickOn(page, 'r')
    await typeIn(page, 'rect_rx', 10)
    await page.keyboard.press('Escape')
    await page.keyboard.press('Control+z')
    await page.keyboard.press('Control+y')
    await settle(page)
    expect(await attr(page, 'r', 'rx')).toBe('10')
    await page.keyboard.press('Control+z')
    await settle(page)
    expect(await attr(page, 'r', 'rx')).toBeNull()
    await page.keyboard.press('Control+y')
    await page.keyboard.press('Control+z')
    await settle(page)
    expect(errors.filter((e) => /attribute/.test(e))).toEqual([])
  })

  test('the arrows of the fields of the contextual bar change the value', async ({ page }) => {
    const errors = watchErrors(page)
    await load(page, '<rect id="r" x="20" y="200" width="200" height="100" fill="#f90" stroke="#000" stroke-width="3"/>')
    await clickOn(page, 'r')
    const input = page.locator('#se-ctx-stroke_width input').first()
    await input.click()
    await page.keyboard.press('ArrowUp')
    await settle(page)
    expect(await attr(page, 'r', 'stroke-width')).toBe('4')
    expect(errors).toEqual([])
  })

  test('a paste in the middle of the view keeps whole coordinates', async ({ page }) => {
    await load(page, '<rect id="r" x="50" y="50" width="100" height="80" fill="#36c"/>')
    await select(page, ['r'])
    await page.keyboard.press('Control+c')
    await page.keyboard.press('Control+v')
    await settle(page)
    const [id] = (await selectedIds(page)).filter((id) => id !== 'r')
    expect(Number.isInteger(Number(await attr(page, id, 'x')))).toBe(true)
    expect(Number.isInteger(Number(await attr(page, id, 'y')))).toBe(true)
  })

  test('a moved object does not snap to the connector that follows it', async ({ page }) => {
    await load(page, '<polyline id="c1" points="160 134.848 280 218.485 400 302.121" stroke="#000" fill="none" se:connector="a b"/>' +
      '<rect id="a" x="60" y="60" width="100" height="80" fill="#9cf"/><rect id="b" x="400" y="300" width="80" height="60" fill="#fc9"/>', { snapping: true })
    await clickOn(page, 'b')
    await drag(page, { x: 440, y: 330 }, { x: 500, y: 250 })
    await settle(page)
    expect(await attr(page, 'b', 'y')).toBe('220')
  })
})

test.describe('Functional test campaign: files and export', () => {
  test.beforeEach(async ({ page }) => {
    // As in a page served over plain http, or Firefox: no File System Access.
    await page.addInitScript(() => {
      delete window.showOpenFilePicker
      delete window.showSaveFilePicker
    })
    await visitAndApproveStorage(page)
  })

  test('saving without the File System Access API downloads the file and says it is saved', async ({ page }) => {
    const errors = watchErrors(page)
    await load(page, '<rect id="r" x="50" y="50" width="100" height="80" fill="#36c"/>')
    await select(page, ['r'])
    await page.keyboard.press('ArrowRight')
    await expect(page.locator('#se-save-state')).toHaveText('Unsaved changes')
    const download = page.waitForEvent('download')
    await page.keyboard.press('Control+s')
    expect((await download).suggestedFilename()).toBe('untitled.svg')
    await expect(page.locator('#se-save-state')).toHaveText('Saved')
    expect(errors).toEqual([])
  })

  test('the content as SVG has one extension', async ({ page }) => {
    await load(page, '<rect id="r" x="50" y="50" width="100" height="80" fill="#36c"/>')
    await page.locator('#se-export').click()
    const download = page.waitForEvent('download')
    await page.locator('[role=menuitem]').filter({ hasText: 'The content as SVG' }).click()
    expect((await download).suggestedFilename()).toBe('untitled.svg')
  })

  test('an image that cannot be exported says so; the notes are translated', async ({ page }) => {
    const errors = watchErrors(page)
    await load(page, '<rect x="20" y="20" width="200" height="100" fill="#f90"/>' +
      '<foreignObject x="0" y="300" width="100" height="40"><div xmlns="http://www.w3.org/1999/xhtml">html</div></foreignObject>')
    // Chromium will not let a drawn foreignObject out of the canvas, Firefox
    // does: the refusal is the same in every browser.
    await page.evaluate(() => {
      HTMLCanvasElement.prototype.toDataURL = () => { throw new DOMException('Refused', 'SecurityError') }
    })
    await page.locator('#se-export').click()
    await page.locator('[role=menuitem]').filter({ hasText: 'Image or PDF' }).click()
    await page.locator('se-export-dialog').locator('button', { hasText: 'OK' }).first().click()
    const alert = page.locator('se-elix-alert-dialog[opened]')
    await expect(alert).toContainText('could not be exported')
    await expect(alert).toContainText('foreignObject elements cannot be drawn in an image')
    await expect(alert).not.toContainText('notification.')
    expect(errors).toEqual([])
  })
})
