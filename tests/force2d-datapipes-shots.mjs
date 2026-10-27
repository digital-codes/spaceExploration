import { createServer } from 'vite'
import puppeteer from 'puppeteer-core'
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

const CHROME = process.env.CHROME_PATH || '/usr/bin/chromium-browser'
const DISPLAY = process.env.FORCE2D_DISPLAY || ':96'
const OUT_DIR = process.env.SHOT_DIR || join(process.cwd(), 'shots')

const SCENARIOS = [
  { n: 10, seed: 42 },
  { n: 30, seed: 7 },
  { n: 60, seed: 11 },
  { n: 100, seed: 3 },
]

mkdirSync(OUT_DIR, { recursive: true })

console.log('starting vite + Xvfb…')
const server = await createServer({ root: process.cwd(), server: { port: 0 }, logLevel: 'error' })
await server.listen()
const port = server.config.server.port
const xvfb = spawn('Xvfb', [DISPLAY, '-screen', '0', '1920x1080x24', '-nolisten', 'tcp'], { stdio: 'ignore' })
await new Promise((r) => setTimeout(r, 700))

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--enable-unsafe-swiftshader', '--window-size=1700,1000'],
  defaultViewport: { width: 1680, height: 980 },
})

let failures = 0
for (const { n, seed } of SCENARIOS) {
  const page = await browser.newPage()
  page.on('pageerror', (e) => {
    console.log(`   [pageerror] n=${n}: ${e.message}`)
    failures++
  })
  const url = `http://localhost:${port}/force2d-datapipes.html?n=${n}&seed=${seed}&maxFrames=900`
  await page.goto(url, { waitUntil: 'networkidle0', timeout: 60000 })
  try {
    await page.waitForFunction('window.__netDone === true', { timeout: 120000, polling: 500 })
  } catch {
    console.log(`n=${n}: TIMEOUT waiting for settle`)
    failures++
  }
  const stats = await page.evaluate(() => window.__netStats)
  const fill = await page.evaluate(() => window.__canvasFillRatio())
  const shot = join(OUT_DIR, `force2d-net-${String(n).padStart(3, '0')}-nodes.png`)
  await page.screenshot({ path: shot })
  console.log(
    `n=${String(n).padStart(3)} seed=${seed} -> ${shot}\n` +
      `    stats=${JSON.stringify(stats)}\n` +
      `    canvas drawn-pixel ratio=${(fill * 100).toFixed(2)}%`,
  )
  if (fill < 0.005) {
    console.log('    WARNING: canvas looks nearly empty!')
    failures++
  }
  await page.close()
}

await browser.close()
xvfb.kill()
await server.close()
console.log(failures ? `\n${failures} problem(s) detected` : '\nall screenshots captured, canvases non-empty')
process.exit(failures ? 1 : 0)
