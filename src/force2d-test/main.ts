import {
  createSim,
  defaultParams,
  initialPositions,
  randomGraph,
  type EdgeType,
  type ForceParams,
  type ForceSim,
  type GraphSpec,
} from '../force2d'
import { mulberry32 } from '../force2d/rng'

export interface TestConfig {
  engine: 'cpu' | 'gpu'
  n: number
  seed: number
  maxSteps: number
  render: boolean
  crushInit?: boolean
  paramOverrides?: Partial<Omit<ForceParams, 'edgeTypes'>>
  edgeTypes?: EdgeType[]
  centerNode?: number
}

export interface TestResult {
  engine: 'cpu' | 'gpu'
  actualEngine: 'cpu' | 'gpu'
  n: number
  edges: number
  steps: number
  wallMs: number
  msPerStep: number
  kineticEnergy: number
  maxSpeed: number
  avgDisplacement: number
  stabilized: boolean
  finite: boolean
  firstBadStep: number
  maxVel: number
  centroidDist: number
  cloudRadius: number
  minPairDistance: number
  avgEdgeLength: number
  avgType0EdgeLength: number
}

function parseParams(): TestConfig {
  const q = new URLSearchParams(location.search)
  const get = (k: string) => q.get(k)
  return {
    engine: (get('engine') as 'cpu' | 'gpu') || 'cpu',
    n: parseInt(get('n') || '500', 10),
    seed: parseInt(get('seed') || '7', 10),
    maxSteps: parseInt(get('steps') || '500', 10),
    render: get('render') === '1',
    crushInit: get('crush') === '1',
    paramOverrides: get('params') ? JSON.parse(get('params')!) : undefined,
    edgeTypes: get('edgeTypes') ? JSON.parse(get('edgeTypes')!) : undefined,
    centerNode: get('center') !== null ? parseInt(get('center')!, 10) : undefined,
  }
}

function minPairDistance(pos: Float32Array, n: number): number {
  if (n < 2) return Infinity
  let min = Infinity
  const cell = 2
  const map = new Map<number, number[]>()
  for (let i = 0; i < n; i++) {
    const xi = pos[i * 2]!
    const yi = pos[i * 2 + 1]!
    const cx = Math.floor(xi / cell)
    const cy = Math.floor(yi / cell)
    const key = (cx * 73856093) ^ (cy * 19349663)
    let bucket = map.get(key)
    if (!bucket) map.set(key, (bucket = []))
    bucket.push(i)
  }
  for (let i = 0; i < n; i++) {
    const xi = pos[i * 2]!
    const yi = pos[i * 2 + 1]!
    const cx = Math.floor(xi / cell)
    const cy = Math.floor(yi / cell)
    for (let oy = -1; oy <= 1; oy++) {
      for (let ox = -1; ox <= 1; ox++) {
        const bucket = map.get(((cx + ox) * 73856093) ^ ((cy + oy) * 19349663))
        if (!bucket) continue
        for (const j of bucket) {
          if (j <= i) continue
          const dx = xi - pos[j * 2]!
          const dy = yi - pos[j * 2 + 1]!
          const r2 = dx * dx + dy * dy
          if (r2 < min) min = r2
        }
      }
    }
  }
  return Math.sqrt(min)
}

function edgeLengthStats(graph: GraphSpec, pos: Float32Array): { avg: number; avg0: number } {
  let sum = 0
  let sum0 = 0
  let count0 = 0
  for (const e of graph.edges) {
    const dx = pos[e.b * 2]! - pos[e.a * 2]!
    const dy = pos[e.b * 2 + 1]! - pos[e.a * 2 + 1]!
    const r = Math.sqrt(dx * dx + dy * dy)
    sum += r
    if (e.type === 0) {
      sum0 += r
      count0++
    }
  }
  return { avg: sum / graph.edges.length, avg0: count0 ? sum0 / count0 : 0 }
}

const hud = document.getElementById('hud')!
const panel = document.getElementById('panel')!
const canvas = document.getElementById('stage') as HTMLCanvasElement

function buildSim(cfg: TestConfig): { sim: ForceSim; graph: GraphSpec } {
  const params: ForceParams = { ...defaultParams() }
  if (cfg.paramOverrides) Object.assign(params, cfg.paramOverrides)
  if (cfg.edgeTypes) params.edgeTypes = cfg.edgeTypes
  if (cfg.centerNode !== undefined) params.centerNode = cfg.centerNode
  const graph = randomGraph({ n: cfg.n, seed: cfg.seed, edgeTypes: params.edgeTypes })
  let initial = initialPositions(graph, cfg.seed, 9)
  if (cfg.crushInit) initial = new Float32Array(cfg.n * 2)
  const sim = createSim({ params, graph, seed: cfg.seed, engine: cfg.engine, canvas, initial })
  return { sim, graph }
}

async function runTest(cfg: TestConfig): Promise<TestResult> {
  const { sim, graph } = buildSim(cfg)
  const t0 = performance.now()
  const chunk = cfg.render ? 1 : 25
  let steps = 0
  let firstBadStep = -1
  const probe = new Float32Array(4)
  while (steps < cfg.maxSteps) {
    const k = Math.min(chunk, cfg.maxSteps - steps)
    sim.stepMany(k)
    steps += k
    if (!cfg.render) {
      sim.readPositions(probe)
      let bad = false
      for (let i = 0; i < probe.length; i++) if (!Number.isFinite(probe[i]!)) bad = true
      if (bad && firstBadStep < 0) {
        firstBadStep = steps
        console.log(`NaN detected at step ${steps}`, Array.from(probe))
      }
      if (steps % 100 === 0) {
        console.log(
          `step ${steps} ke=${sim.stats.kineticEnergy} maxSpeed=${sim.stats.maxSpeed} ` +
            `minD=${sim.stats.minDistance} disp=${sim.stats.avgDisplacement}`,
        )
        await new Promise((r) => setTimeout(r, 0))
      }
    }
    if (cfg.render) await new Promise((r) => requestAnimationFrame(r))
  }
  const wallMs = performance.now() - t0

  const pos = new Float32Array(cfg.n * 2)
  sim.readPositions(pos)
  let finite = true
  for (let i = 0; i < cfg.n * 2; i++) {
    if (!Number.isFinite(pos[i])) {
      finite = false
      break
    }
  }
  let maxVel = 0
  const raw = (sim as unknown as { scratch?: Float32Array }).scratch
  if (raw) {
    for (let i = 0; i < cfg.n; i++) {
      const vx = raw[i * 4 + 2] ?? 0
      const vy = raw[i * 4 + 3] ?? 0
      const sp = Math.sqrt(vx * vx + vy * vy)
      if (sp > maxVel) maxVel = sp
    }
  }
  const el = edgeLengthStats(graph, pos)
  let centroidDist = -1
  let cloudRadius = -1
  if (sim.params.centerNode >= 0 && sim.params.centerNode < cfg.n) {
    const c = sim.params.centerNode
    let sx = 0
    let sy = 0
    let cnt = 0
    let maxR = 0
    for (let i = 0; i < cfg.n; i++) {
      if (i === c) continue
      sx += pos[i * 2]!
      sy += pos[i * 2 + 1]!
      cnt++
    }
    const gx = sx / cnt
    const gy = sy / cnt
    centroidDist = Math.hypot(pos[c * 2]! - gx, pos[c * 2 + 1]! - gy)
    for (let i = 0; i < cfg.n; i++) {
      if (i === c) continue
      maxR = Math.max(maxR, Math.hypot(pos[i * 2]! - pos[c * 2]!, pos[i * 2 + 1]! - pos[c * 2 + 1]!))
    }
    cloudRadius = maxR
  }
  const result: TestResult = {
    engine: cfg.engine,
    actualEngine: sim.engine,
    n: cfg.n,
    edges: graph.edges.length,
    steps,
    wallMs,
    msPerStep: wallMs / steps,
    kineticEnergy: sim.stats.kineticEnergy,
    maxSpeed: sim.stats.maxSpeed,
    avgDisplacement: sim.stats.avgDisplacement,
    stabilized: sim.stats.stabilized,
    finite,
    firstBadStep,
    maxVel,
    centroidDist,
    cloudRadius,
    minPairDistance: finite ? minPairDistance(pos, cfg.n) : -1,
    avgEdgeLength: el.avg,
    avgType0EdgeLength: el.avg0,
  }
  hud.textContent = JSON.stringify(result, null, 1)
  return result
}

declare global {
  interface Window {
    __forceTest: (cfg: TestConfig) => Promise<TestResult>
    __forceDemo: (cfg: TestConfig) => void
  }
}

window.__forceTest = runTest

// view = center on the gravity node if set, else bbox center; ext = fitting radius
function computeView(
  pos: Float32Array,
  n: number,
  centerNode: number,
): { cx: number; cy: number; ext: number } {
  const cn = centerNode >= 0 && centerNode < n ? centerNode : -1
  if (cn >= 0) {
    const cx = pos[cn * 2]!
    const cy = pos[cn * 2 + 1]!
    let ext = 1
    for (let i = 0; i < n; i++) {
      if (i === cn) continue
      ext = Math.max(ext, Math.hypot(pos[i * 2]! - cx, pos[i * 2 + 1]! - cy))
    }
    return { cx, cy, ext }
  }
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (let i = 0; i < n; i++) {
    minX = Math.min(minX, pos[i * 2]!)
    maxX = Math.max(maxX, pos[i * 2]!)
    minY = Math.min(minY, pos[i * 2 + 1]!)
    maxY = Math.max(maxY, pos[i * 2 + 1]!)
  }
  const ext = Math.max(1, Math.max(maxX - minX, maxY - minY) / 2)
  return { cx: (minX + maxX) / 2, cy: (minY + maxY) / 2, ext }
}

// ------------------------------------------------------------------
// Interactive demo mode (render=1): live rAF loop + control panel
// ------------------------------------------------------------------
window.__forceDemo = (cfg: TestConfig) => {
  const params: ForceParams = { ...defaultParams(), ...(cfg.paramOverrides ?? {}) }
  if (cfg.edgeTypes) params.edgeTypes = cfg.edgeTypes
  if (cfg.centerNode !== undefined) params.centerNode = cfg.centerNode
  const graph = randomGraph({ n: cfg.n, seed: cfg.seed, edgeTypes: params.edgeTypes })
  const sim = createSim({ params, graph, seed: cfg.seed, engine: cfg.engine, canvas, initial: null })
  const pos = new Float32Array(cfg.n * 2)
  let frame = 0
  ;(window as unknown as { __sim?: unknown }).__sim = sim

  const controls: [string, keyof ForceParams, number, number, number][] = [
    ['repulsion', 'repulsion', 0.5, 80, 0.5],
    ['attraction', 'attraction', 0.05, 4, 0.05],
    ['damping', 'damping', 0.5, 0.99, 0.01],
    ['dt', 'dt', 0.02, 0.8, 0.02],
    ['cutoff', 'cutoff', 2, 40, 1],
    ['coolingDecay', 'coolingDecay', 0.9, 1, 0.001],
    ['centerGravity', 'centerGravity', 0, 0.05, 0.001],
    ['maxSpeed', 'maxSpeed', 0.05, 3, 0.05],
  ]
  panel.innerHTML = ''
  for (const [label, key, min, max, stepSize] of controls) {
    const row = document.createElement('label')
    const span = document.createElement('span')
    span.textContent = label
    const input = document.createElement('input')
    input.type = 'range'
    input.min = String(min)
    input.max = String(max)
    input.step = String(stepSize)
    input.value = String(params[key] as number)
    const val = document.createElement('span')
    val.style.width = '46px'
    val.textContent = Number(params[key]).toFixed(3)
    input.addEventListener('input', () => {
      ;(params[key] as number) = parseFloat(input.value)
      val.textContent = parseFloat(input.value).toFixed(3)
      sim.reheat()
    })
    row.append(span, input, val)
    panel.append(row)
  }
  const btn = document.createElement('button')
  btn.textContent = 'reheat layout'
  btn.style.cssText = 'margin-top:8px;padding:4px 10px;cursor:pointer'
  btn.addEventListener('click', () => sim.reheat())
  panel.append(btn)
  const h3 = document.createElement('h3')
  h3.textContent = 'edge types'
  panel.append(h3)
  params.edgeTypes.forEach((t) => {
    const row = document.createElement('label')
    const span = document.createElement('span')
    span.textContent = `${t.id} w`
    const input = document.createElement('input')
    input.type = 'range'
    input.min = '0.02'
    input.max = '3'
    input.step = '0.02'
    input.value = String(t.weight)
    const val = document.createElement('span')
    val.style.width = '46px'
    val.textContent = t.weight.toFixed(2)
    input.addEventListener('input', () => {
      t.weight = parseFloat(input.value)
      val.textContent = t.weight.toFixed(2)
      sim.reheat()
    })
    row.append(span, input, val)
    panel.append(row)
  })

  const loop = () => {
    sim.step()
    frame++
    if (sim.engine === 'gpu') {
      const g = sim as import('../force2d/gpu').GpuForceSim
      if (frame % 10 === 0) {
        sim.readPositions(pos)
        const view = computeView(pos, cfg.n, params.centerNode)
        g.renderScale = 0.9 / view.ext
        g.viewCenter = [view.cx, view.cy]
      }
      g.render()
    } else {
      sim.readPositions(pos)
      let ext = 1
      for (let i = 0; i < cfg.n; i++)
        ext = Math.max(ext, Math.abs(pos[i * 2]!), Math.abs(pos[i * 2 + 1]!))
      const scale = Math.min(canvas.width, canvas.height) / (ext * 2.3)
      const ctx = canvas.getContext('2d')!
      ctx.fillStyle = '#0a0d14'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.fillStyle = '#9fb3c8'
      for (const e of graph.edges) {
        ctx.globalAlpha = 0.15
        ctx.strokeStyle = '#5b7089'
        ctx.beginPath()
        ctx.moveTo(
          canvas.width / 2 + pos[e.a * 2]! * scale,
          canvas.height / 2 - pos[e.a * 2 + 1]! * scale,
        )
        ctx.lineTo(
          canvas.width / 2 + pos[e.b * 2]! * scale,
          canvas.height / 2 - pos[e.b * 2 + 1]! * scale,
        )
        ctx.stroke()
      }
      ctx.globalAlpha = 1
      const radius = Math.max(3, Math.min(16, scale * 0.55 * params.minDistance))
      for (let i = 0; i < cfg.n; i++) {
        ctx.fillStyle = `rgb(${graph.colors[i * 3]! * 255},${graph.colors[i * 3 + 1]! * 255},${graph.colors[i * 3 + 2]! * 255})`
        ctx.beginPath()
        ctx.arc(
          canvas.width / 2 + pos[i * 2]! * scale,
          canvas.height / 2 - pos[i * 2 + 1]! * scale,
          radius,
          0,
          6.2832,
        )
        ctx.fill()
      }
    }
    if (frame % 10 === 0) {
      hud.textContent =
        `${sim.engine} n=${cfg.n} step ${sim.stats.step} ` +
        `ke=${sim.stats.kineticEnergy.toExponential(2)} minD=${sim.stats.minDistance === Infinity ? '∞' : sim.stats.minDistance.toFixed(2)} ` +
        `disp=${sim.stats.avgDisplacement.toExponential(2)} ${sim.stats.stabilized ? 'STABLE' : ''} ` +
        `${sim.stats.stepMs.toFixed(1)}ms/step`
    }
    const w = window as unknown as { __probePixels?: boolean; __pixelRatio?: number }
    if (w.__probePixels) {
      w.__probePixels = false
      let probe = document.getElementById('probe') as HTMLCanvasElement | null
      if (!probe) {
        probe = document.createElement('canvas')
        probe.id = 'probe'
        probe.style.display = 'none'
        document.body.append(probe)
      }
      probe.width = canvas.width
      probe.height = canvas.height
      const pctx = probe.getContext('2d')!
      pctx.clearRect(0, 0, probe.width, probe.height)
      pctx.drawImage(canvas, 0, 0)
      const img = pctx.getImageData(0, 0, probe.width, probe.height).data
      let drawn = 0
      for (let i = 0; i < img.length; i += 4) {
        const bg =
          Math.abs(img[i]! - 10) < 10 && Math.abs(img[i + 1]! - 13) < 10 && Math.abs(img[i + 2]! - 20) < 10
        if (img[i + 3]! > 10 && !bg) drawn++
      }
      w.__pixelRatio = drawn / (img.length / 4)
    }
    requestAnimationFrame(loop)
  }
  canvas.width = canvas.clientWidth
  canvas.height = canvas.clientHeight
  requestAnimationFrame(loop)
}

const boot = parseParams()
if (boot.render) {
  window.__forceDemo(boot)
} else {
  hud.textContent = 'headless test mode — call window.__forceTest(cfg)'
  void mulberry32(0)
}
