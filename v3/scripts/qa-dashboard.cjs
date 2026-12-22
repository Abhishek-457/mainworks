#!/usr/bin/node
// Run from an operator-owned wrapper with the candidate or live origin.
const { chromium } = require('playwright')
const fs = require('node:fs')
const path = require('node:path')
const { MW_QA_DIR, MW_REVISION, MW_OBSERVED_REVISION } = process.env

async function capture(origin) {
  const base = new URL(origin).origin
  const browser = await chromium.launch({ chromiumSandbox: true })
  try {
    const viewport = { width: 1440, height: 900 }
    const context = await browser.newContext({
      viewport, recordVideo: { dir: process.cwd(), size: viewport }
    })
    const page = await context.newPage()
    const video = page.video()
    async function observe() {
      const response = await page.request.get(base + '/api/version', { maxRedirects: 0 })
      const revision = (await response.json()).revision
      if (!response.ok() || !MW_REVISION || revision !== MW_REVISION) throw Error('Wrong version')
      return revision
    }

    let index = 0
    async function snapshot() {
      await page.waitForTimeout(800) // Leave each state visible in playback.
      await page.screenshot({ path: path.join(MW_QA_DIR, ++index + '.png'), fullPage: true })
    }

    await observe()
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 })
      const response = await page.goto(base + '/help')
      if (!response.ok() || page.url() !== base + '/help') throw Error('Help unavailable')
      const help = page.getByRole('button', { name: 'Where does Mainworks keep state?' })
      await help.waitFor()
      await snapshot()
      await help.click()
      await page.getByRole('tooltip').waitFor()
      await snapshot()
    }
    const revision = await observe()
    await context.close() // Flush the final video frames before copying.
    await video.saveAs(path.join(MW_QA_DIR, 'run.webm'))
    fs.writeFileSync(MW_OBSERVED_REVISION, revision)
  } finally {
    await browser.close()
  }
}

capture(process.argv[2]).catch(error => {
  console.error(error.message)
  process.exitCode = 75
})
