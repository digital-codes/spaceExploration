import DataPipes from 'datapipes'
import { CpuForceSim } from '../force2d/cpu'
import { defaultParams, initialPositions } from '../force2d'
import type { EdgeSpec, EdgeType, GraphSpec } from '../force2d'
import { mulberry32 } from '../force2d/rng'

const COLORS = ['#4a90d9', '#e07840', '#59a559', '#a559a5', '#d9b13b']

function randomNetwork(n: number, seed: number): GraphSpec {
  const rng = mulberry32(seed)
  const edgeTypes: EdgeType[] = [
    { id: 'strong', weight: 1.0, restLength: 3.4 },
    { id: 'medium', weight: 0.45, restLength: 8.0 },
    { id: 'weak', weight: 0.15, restLength: 14.0 },
  ]
  const edges: EdgeSpec[] = []
  for (let i = 0; i < n; i++) {
    const deg = 1 + Math.floor(rng() * 5) // 1..5 edges per node
    let placed = 0
    for (let attempt = 0; attempt < 40 && placed < deg; attempt++) {
      let j: number
      if (rng() < 0.7) {
        // local edge
        j = Math.round(i + (rng() - 0.5) * 9)
      } else {
        j = Math.floor(rng() * n)
      }
      if (j < 0 || j >= n || j === i) continue
      const dist = Math.abs(j - i)
      const type = dist <= 3 ? 0 : dist <= 10 ? 1 : 2
      edges.push({ a: Math.min(i, j), b: Math.max(i, j), type })
      placed++
    }
    if (placed === 0 && n > 1) {
      // guarantee at least one edge: link to a random other node
      const j = (i + 1 + Math.floor(rng() * (n - 1))) % n
      edges.push({ a: Math.min(i, j), b: Math.max(i, j), type: 0 })
    }
  }
  const colors = new Float32Array(n * 3)
  for (let i = 0; i < n; i++) {
    const c = i % COLORS.length
    colors[i * 3] = parseInt(COLORS[c]!.slice(1, 3), 16) / 255
    colors[i * 3 + 1] = parseInt(COLORS[c]!.slice(3, 5), 16) / 255
    colors[i * 3 + 2] = parseInt(COLORS[c]!.slice(5, 7), 16) / 255
  }
  const clusterOf = new Uint16Array(n)
  return { n, edges, edgeTypes, colors, clusterOf }
}

const q = new URLSearchParams(location.search)
const n = parseInt(q.get('n') || '40', 10)
const seed = parseInt(q.get('seed') || '42', 10)
const maxFrames = parseInt(q.get('maxFrames') || '900', 10)
const centerNode = q.get('center') !== null ? parseInt(q.get('center')!, 10) : -1
const nodePx = 26

const hud = document.getElementById('hud')!
const container = document.getElementById('container')!

const diagram = new DataPipes(container, 1600, 1200, null)
const graph = randomNetwork(n, seed)
const params = { ...defaultParams(), worldSize: 0, centerNode }
const sim = new CpuForceSim(params, graph, initialPositions(graph, seed, 9))

// add nodes to datapipes at initial (scaled) positions
const W = 1560
const H = 900
let scale = 1
let offX = 0
let offY = 0

function fitView(pos: Float32Array): void {
  if (centerNode >= 0 && centerNode < n) {
    const cx = pos[centerNode * 2]!
    const cy = pos[centerNode * 2 + 1]!
    let ext = 1
    for (let i = 0; i < n; i++) {
      if (i === centerNode) continue
      ext = Math.max(ext, Math.hypot(pos[i * 2]! - cx, pos[i * 2 + 1]! - cy))
    }
    scale = Math.min((W - 80) / (2 * ext), (H - 80) / (2 * ext), 40)
    offX = W / 2 - cx * scale
    offY = H / 2 - cy * scale
    return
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
  scale = Math.min((W - 80) / Math.max(1, maxX - minX), (H - 80) / Math.max(1, maxY - minY), 40)
  offX = W / 2 - ((minX + maxX) / 2) * scale
  offY = H / 2 - ((minY + maxY) / 2) * scale
}

const pos = new Float32Array(n * 2)
sim.readPositions(pos)
fitView(pos)

const ids: string[] = []
for (let i = 0; i < n; i++) {
  const px = pos[i * 2]! * scale + offX
  const py = pos[i * 2 + 1]! * scale + offY
  const id = diagram.addNode({
    id: `net-${i}`,
    label: n <= 30 ? `n${i}` : undefined,
    x: px - nodePx / 2,
    y: py - nodePx / 2,
    size: nodePx,
    bgColor: COLORS[i % COLORS.length]!,
    borderColor: '#333333',
    shape: i === centerNode ? 'star' : 'circle',
  })
  ids.push(id)
}
const idIndex = new Map<string, number>(ids.map((id, k) => [id, k]))

for (const e of graph.edges) {
  diagram.addEdge({
    from: ids[e.a]!,
    to: ids[e.b]!,
    label: n <= 20 ? graph.edgeTypes[e.type]!.id : undefined,
  })
}

declare global {
  interface Window {
    __netDone: boolean
    __netStats: unknown
    __forceNetRestart: (n?: number, seed?: number, center?: number) => void
  }
}
window.__netDone = false

let frame = 0
const settledPos = new Float32Array(n * 2)
let settled = false
let running = false

function tick(): void {
  frame++
  sim.step()
  sim.readPositions(pos)
  fitView(pos)
  const cfgs = diagram.getNodes()
  // node pixel diameter tracks the view scale: world spacing is guaranteed
  // >= minDistance by the hyperbolic repulsion, so on-screen overlap is
  // impossible as long as px size <= scale * minDistance
  const nodePxLive = Math.max(4, Math.min(nodePx, scale * 0.75 * params.minDistance))
  for (const cfg of cfgs) {
    const idx = idIndex.get(cfg.id!) ?? 0
    cfg.size = nodePxLive
    cfg.x = pos[idx * 2]! * scale + offX - nodePxLive / 2
    cfg.y = pos[idx * 2 + 1]! * scale + offY - nodePxLive / 2
  }
  diagram.modifyNodeStyle(ids[0]!, {})
  hud.textContent = `n=${n} frame=${frame} ke=${sim.stats.kineticEnergy.toExponential(1)} minD=${sim.stats.minDistance === Infinity ? '∞' : sim.stats.minDistance.toFixed(2)} ${sim.stats.stabilized ? 'STABLE' : ''}`
  if (sim.stats.stabilized || frame >= maxFrames) {
    if (!settled) {
      settled = true
      settledPos.set(pos)
      window.__netDone = true
      window.__netStats = {
        n,
        seed,
        edges: graph.edges.length,
        frames: frame,
        stabilized: sim.stats.stabilized,
        minDistance: sim.stats.minDistance,
        kineticEnergy: sim.stats.kineticEnergy,
      }
      console.log('NET SETTLED ' + JSON.stringify(window.__netStats))
      running = false
      return
    }
  }
  requestAnimationFrame(tick)
}
running = true
requestAnimationFrame(tick)

function resume(): void {
  sim.reheat()
  settled = false
  if (!running) {
    running = true
    requestAnimationFrame(tick)
  }
}

// ----------------------------------------------------------------
// control panel
// ----------------------------------------------------------------
const panel = document.createElement('div')
panel.style.cssText =
  'position:absolute;top:8px;right:8px;width:230px;background:rgba(255,255,255,0.92);' +
  'color:#222;font:11px monospace;padding:10px;border:1px solid #999;border-radius:6px;z-index:20'
document.body.append(panel)

function slider(label: string, min: number, max: number, stepSize: number, value: number, onChange: (v: number) => void): void {
  const row = document.createElement('label')
  row.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin:3px 0'
  const span = document.createElement('span')
  span.textContent = label
  const input = document.createElement('input')
  input.type = 'range'
  input.min = String(min)
  input.max = String(max)
  input.step = String(stepSize)
  input.value = String(value)
  const val = document.createElement('span')
  val.style.cssText = 'width:44px;text-align:right'
  val.textContent = value.toFixed(3)
  input.addEventListener('input', () => {
    const v = parseFloat(input.value)
    val.textContent = v.toFixed(3)
    onChange(v)
    resume()
  })
  row.append(span, input, val)
  panel.append(row)
}

slider('repulsion', 0.5, 80, 0.5, params.repulsion, (v) => (params.repulsion = v))
slider('attraction', 0.05, 4, 0.05, params.attraction, (v) => (params.attraction = v))
slider('damping', 0.5, 0.99, 0.01, params.damping, (v) => (params.damping = v))
slider('gravity', 0, 0.05, 0.001, params.centerGravity, (v) => (params.centerGravity = v))
slider('maxSpeed', 0.05, 3, 0.05, params.maxSpeed, (v) => (params.maxSpeed = v))
params.edgeTypes.forEach((t, i) => {
  slider(`edge ${i} w`, 0.02, 3, 0.02, t.weight, (v) => (t.weight = v))
})

const rowBtn = document.createElement('div')
rowBtn.style.cssText = 'display:flex;gap:6px;margin-top:8px'
const reheatBtn = document.createElement('button')
reheatBtn.textContent = 'reheat'
reheatBtn.addEventListener('click', resume)
const newBtn = document.createElement('button')
newBtn.textContent = 'new network'
newBtn.addEventListener('click', () => {
  const url = new URL(location.href)
  url.searchParams.set('seed', String(Math.floor(Math.random() * 100000)))
  location.href = url.toString()
})
rowBtn.append(reheatBtn, newBtn)
panel.append(rowBtn)

window.__forceNetRestart = (nn, seed2, center) => {
  const url = new URL(location.href)
  if (nn !== undefined) url.searchParams.set('n', String(nn))
  if (seed2 !== undefined) url.searchParams.set('seed', String(seed2))
  if (center !== undefined) url.searchParams.set('center', String(center))
  location.href = url.toString()
}

// canvas pixel verification helper for the screenshot harness
;(window as unknown as { __canvasFillRatio: () => number }).__canvasFillRatio = () => {
  const canvas = container.querySelector('canvas')
  if (!canvas) return 0
  const ctx = canvas.getContext('2d')!
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height).data
  let drawn = 0
  const total = img.length / 4
  for (let i = 0; i < img.length; i += 4) {
    if (img[i + 3]! > 0) drawn++
  }
  return drawn / total
}
