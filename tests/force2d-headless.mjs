import { createServer } from 'vite'
import puppeteer from 'puppeteer-core'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

const CHROME = process.env.CHROME_PATH || '/usr/bin/chromium-browser'
const DISPLAY = process.env.FORCE2D_DISPLAY || ':97'

function fmt(v, digits = 3) {
  return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(digits) : String(v)
}

function assert(cond, label, detail = '') {
  const ok = cond
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`)
  if (!ok) process.exitCode = 1
  return ok
}

const results = {}

async function runScenario(page, name, cfg) {
  console.log(`\n== ${name} ==`)
  console.log(
    `   cfg: engine=${cfg.engine} n=${cfg.n} seed=${cfg.seed} steps=${cfg.maxSteps}` +
      (cfg.paramOverrides ? ` overrides=${JSON.stringify(cfg.paramOverrides)}` : '') +
      (cfg.edgeTypes ? ` edgeTypes=${JSON.stringify(cfg.edgeTypes)}` : '') +
      (cfg.crushInit ? ' crushInit' : ''),
  )
  const t0 = Date.now()
  const r = await page.evaluate((c) => window.__forceTest(c), cfg)
  results[name] = r
  console.log(
    `   -> engine=${r.actualEngine} n=${r.n} edges=${r.edges} steps=${r.steps} ` +
      `wall=${fmt(r.wallMs/1000,1)}s (${fmt(r.msPerStep,2)} ms/step)`,
  )
  console.log(
    `   -> ke=${r.kineticEnergy.toExponential(2)} maxSpeed=${r.maxSpeed.toExponential(2)} ` +
      `avgDisp=${r.avgDisplacement.toExponential(2)} stabilized=${r.stabilized} finite=${r.finite} maxVel=${fmt(r.maxVel)}`,
  )
  console.log(
    `   -> minPairDist=${fmt(r.minPairDistance)} avgEdge=${fmt(r.avgEdgeLength, 2)} avgEdge0=${fmt(r.avgType0EdgeLength, 2)}`,
  )
  console.log(`   (scenario took ${((Date.now() - t0) / 1000).toFixed(1)}s incl. browser)`)
  return r
}

async function main() {
  console.log('starting vite dev server…')
  const server = await createServer({
    root: process.cwd(),
    server: { port: 0, strictPort: false },
    logLevel: 'error',
  })
  await server.listen()
  const port = server.config.server.port
  const base = `http://localhost:${port}/force2d-test.html`
  console.log(`vite at ${base}`)

  console.log('starting Xvfb…')
  const xvfb = spawn('Xvfb', [DISPLAY, '-screen', '0', '1280x800x24', '-nolisten', 'tcp'], {
    stdio: 'ignore',
  })
  await new Promise((resolve, reject) => {
    xvfb.once('error', reject)
    setTimeout(resolve, 700)
  })

  const userDataDir = mkdtempSync(join(tmpdir(), 'force2d-chrome-'))
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    args: [
      '--headless=new',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--enable-unsafe-swiftshader',
      '--window-size=1280,800',
    ],
    defaultViewport: { width: 1280, height: 800 },
    userDataDir,
    env: { ...process.env, DISPLAY },
  })
  const page = await browser.newPage()
  page.on('console', (m) => {
    const t = m.text()
    if (!t.startsWith('headless test mode')) console.log(`   [browser] ${t}`)
  })
  page.on('pageerror', (e) => {
    console.log(`   [pageerror] ${e.message}`)
    process.exitCode = 1
  })
  await page.goto(base, { waitUntil: 'networkidle0', timeout: 60000 })
  const glInfo = await page.evaluate(() => {
    const c = document.createElement('canvas')
    const gl = c.getContext('webgl2')
    if (!gl) return { webgl2: false }
    return {
      webgl2: true,
      renderer: gl.getParameter(gl.RENDERER),
      float: !!gl.getExtension('EXT_color_buffer_float'),
    }
  })
  console.log(`browser GL: ${JSON.stringify(glInfo)}`)

  const MIN_DIST_OK = 0.45 // fraction of minDistance (1.0) tolerated as "no overlap"

  // 1. CPU, 5000 nodes — the main scalability scenario
  const cpu5000 = await runScenario(page, 'cpu 5000 nodes', {
    engine: 'cpu',
    n: 5000,
    seed: 7,
    maxSteps: 1800,
  })
  assert(cpu5000.finite, 'cpu5000: positions finite')
  assert(cpu5000.msPerStep < 80, 'cpu5000: realtime-capable (<80ms/step)', `${cpu5000.msPerStep.toFixed(2)}ms`)
  assert(cpu5000.minPairDistance >= MIN_DIST_OK, 'cpu5000: no node overlap', `min=${fmt(cpu5000.minPairDistance)}`)
  assert(
    cpu5000.stabilized || cpu5000.avgDisplacement < 2e-3,
    'cpu5000: stabilized',
    `stabilized=${cpu5000.stabilized}`,
  )
  assert(cpu5000.wallMs < 120000, 'cpu5000: finishes within 2min')

  // 2. GPU (WebGL2 GPGPU), 500 nodes under SwiftShader
  const gpu500 = await runScenario(page, 'gpu 500 nodes', {
    engine: 'gpu',
    n: 500,
    seed: 3,
    maxSteps: 500,
  })
  assert(gpu500.actualEngine === 'gpu', 'gpu500: actually ran on GPU')
  assert(gpu500.finite, 'gpu500: positions finite')
  assert(gpu500.minPairDistance >= MIN_DIST_OK, 'gpu500: no node overlap', `min=${fmt(gpu500.minPairDistance)}`)

  // 3. Divergent repulsion: all nodes crushed into a single point must separate
  const crush = await runScenario(page, 'crush init (overlap pressure)', {
    engine: 'cpu',
    n: 200,
    seed: 11,
    maxSteps: 600,
    crushInit: true,
  })
  assert(crush.finite, 'crush: positions finite (no NaN/Inf explosion)')
  assert(crush.minPairDistance >= MIN_DIST_OK, 'crush: repulsion separated all nodes', `min=${fmt(crush.minPairDistance)}`)

  // 4. Config sanity: higher repulsion -> larger spacing
  const lowRep = await runScenario(page, 'low repulsion', {
    engine: 'cpu', n: 300, seed: 5, maxSteps: 500,
    paramOverrides: { repulsion: 0.3, coolingDecay: 0.99 },
  })
  const highRep = await runScenario(page, 'high repulsion', {
    engine: 'cpu', n: 300, seed: 5, maxSteps: 500,
    paramOverrides: { repulsion: 80, coolingDecay: 0.99 },
  })
  assert(
    highRep.avgEdgeLength > lowRep.avgEdgeLength * 1.15,
    'config: higher repulsion spreads the layout',
    `low=${fmt(lowRep.avgEdgeLength, 2)} high=${fmt(highRep.avgEdgeLength, 2)}`,
  )

  // 4b. Center of gravity: designated node ends up at the cloud's centroid
  const cen = await runScenario(page, 'center of gravity node', {
    engine: 'cpu', n: 300, seed: 5, maxSteps: 700, centerNode: 42,
    paramOverrides: { centerGravity: 0.02 },
  })
  assert(cen.centroidDist >= 0, 'center: metric computed')
  assert(
    cen.centroidDist < cen.cloudRadius * 0.3,
    'center: gravity node sits at cloud centroid',
    `dist=${cen.centroidDist.toFixed(2)} radius=${cen.cloudRadius.toFixed(2)}`,
  )

  // 5. Config sanity: edge weights pull endpoints to their rest length
  const loose = await runScenario(page, 'loose edges', {
    engine: 'cpu', n: 300, seed: 5, maxSteps: 500,
    paramOverrides: { repulsion: 8, coolingDecay: 0.99 },
    edgeTypes: [
      { id: 'a', weight: 0.05, restLength: 2.2 },
      { id: 'b', weight: 0.05, restLength: 6.0 },
      { id: 'c', weight: 0.05, restLength: 12.0 },
    ],
  })
  const tight = await runScenario(page, 'tight edges', {
    engine: 'cpu', n: 300, seed: 5, maxSteps: 500,
    paramOverrides: { repulsion: 8, coolingDecay: 0.99 },
    edgeTypes: [
      { id: 'a', weight: 3.0, restLength: 2.2 },
      { id: 'b', weight: 3.0, restLength: 6.0 },
      { id: 'c', weight: 3.0, restLength: 12.0 },
    ],
  })
  assert(
    tight.avgEdgeLength < loose.avgEdgeLength,
    'config: stronger edge attraction shortens edges',
    `tight=${fmt(tight.avgEdgeLength,2)} loose=${fmt(loose.avgEdgeLength,2)}`,
  )

  // summary
  console.log('\n== summary ==')
  for (const [k, r] of Object.entries(results)) {
    console.log(
      `  ${k.padEnd(28)} engine=${r.actualEngine} ms/step=${r.msPerStep.toFixed(2).padStart(7)} ` +
        `minDist=${fmt(r.minPairDistance,2).padStart(6)} ke=${r.kineticEnergy.toExponential(2)}`,
    )
  }

  await browser.close()
  rmSync(userDataDir, { recursive: true, force: true })
  await server.close()
  xvfb.kill()
  console.log(`\noverall: ${process.exitCode ? 'FAILED' : 'ALL PASS'}`)
  process.exit(process.exitCode || 0)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
