import type { EdgeSpec, ForceParams, ForceSim, GraphSpec, SimStats } from './types'

const EPS2 = 1e-6
const MAX_PAIR_FORCE = 1e5

/** CPU engine: typed arrays + uniform spatial hash grid (cell = cutoff),
 *  rebuilt per step via counting sort. O(nodes within cutoff) per node.
 *  Deterministic. Exact stats.minDistance. Good to ~1500 nodes at 60fps. */
export class CpuForceSim implements ForceSim {
  readonly engine = 'cpu' as const
  readonly n: number
  readonly edgeCount: number
  readonly params: ForceParams
  readonly stats: SimStats

  private pos: Float32Array
  private vel: Float32Array
  private force: Float32Array
  private gapMin: Float32Array
  private eA: Int32Array
  private eB: Int32Array
  private eW: Float32Array
  private eRest: Float32Array

  private gridCell = 0
  private gx0 = 0
  private gy0 = 0
  private gw = 1
  private gh = 1
  private bboxCX = 0
  private bboxCY = 0
  private cellStart = new Uint32Array(1)
  private cellEntries = new Uint32Array(0)
  private maxDegree = 0

  private cool = 1
  private stepCount = 0

  constructor(params: ForceParams, graph: GraphSpec, initial: Float32Array | null) {
    this.params = params
    this.n = graph.n
    const n = this.n
    this.pos = new Float32Array(n * 2)
    this.vel = new Float32Array(n * 2)
    this.force = new Float32Array(n * 2)
    this.gapMin = new Float32Array(n)
    if (initial && initial.length >= n * 2) this.pos.set(initial.subarray(0, n * 2))
    else for (let i = 0; i < n * 2; i++) this.pos[i] = (Math.random() - 0.5) * 2 * Math.sqrt(n)

    const edges: readonly EdgeSpec[] = graph.edges
    this.edgeCount = edges.length
    this.eA = new Int32Array(edges.length)
    this.eB = new Int32Array(edges.length)
    this.eW = new Float32Array(edges.length)
    this.eRest = new Float32Array(edges.length)
    const deg = new Uint32Array(n)
    for (let e = 0; e < edges.length; e++) {
      const edge = edges[e]!
      const t = graph.edgeTypes[edge.type]!
      this.eA[e] = edge.a
      this.eB[e] = edge.b
      this.eW[e] = t.weight
      this.eRest[e] = t.restLength
      deg[edge.a]!++
      deg[edge.b]!++
    }
    for (let i = 0; i < n; i++) this.maxDegree = Math.max(this.maxDegree, deg[i]!)

    this.stats = {
      step: 0,
      kineticEnergy: 1,
      maxSpeed: 1,
      minDistance: Infinity,
      avgDisplacement: 1,
      stabilized: false,
      stepMs: 0,
    }
  }

  get adjacencyMaxDegree(): number {
    return this.maxDegree
  }

  get adjacency(): { a: Int32Array; b: Int32Array; w: Float32Array; rest: Float32Array } {
    return { a: this.eA, b: this.eB, w: this.eW, rest: this.eRest }
  }

  private cellOf(x: number, y: number): number {
    const cx = Math.min(this.gw - 1, Math.max(0, Math.floor((x - this.gx0) / this.gridCell)))
    const cy = Math.min(this.gh - 1, Math.max(0, Math.floor((y - this.gy0) / this.gridCell)))
    return cy * this.gw + cx
  }

  private rebuildGrid(): void {
    const n = this.n
    const pos = this.pos
    const cell = this.params.cutoff * this.params.minDistance
    this.gridCell = cell
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (let i = 0; i < n; i++) {
      const x = pos[i * 2]!
      const y = pos[i * 2 + 1]!
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
    }
    const pad = cell
    this.gx0 = minX - pad
    this.gy0 = minY - pad
    this.bboxCX = (minX + maxX) / 2
    this.bboxCY = (minY + maxY) / 2
    this.gw = Math.max(1, Math.ceil((maxX - minX + pad * 2) / cell))
    this.gh = Math.max(1, Math.ceil((maxY - minY + pad * 2) / cell))
    const cells = this.gw * this.gh
    if (this.cellStart.length !== cells + 1) {
      this.cellStart = new Uint32Array(cells + 1)
      this.cellEntries = new Uint32Array(n)
    }
    const start = this.cellStart
    start.fill(0)
    for (let i = 0; i < n; i++) {
      start[this.cellOf(pos[i * 2]!, pos[i * 2 + 1]!) + 1]!++
    }
    for (let c = 0; c < cells; c++) start[c + 1]! += start[c]!
    const cursor = new Uint32Array(cells)
    const entries = this.cellEntries
    for (let i = 0; i < n; i++) {
      const c = this.cellOf(pos[i * 2]!, pos[i * 2 + 1]!)
      entries[start[c]! + cursor[c]!++] = i
    }
  }

  step(): void {
    const t0 = performance.now()
    const n = this.n
    const pos = this.pos
    const force = this.force
    const p = this.params
    force.fill(0)
    this.gapMin.fill(Infinity)
    this.rebuildGrid()

    let minD2 = Infinity
    const cut2 = p.cutoff * p.cutoff * p.minDistance * p.minDistance
    const kRep = p.repulsion * p.minDistance * p.minDistance
    const gw = this.gw
    const gh = this.gh
    const cell = this.gridCell
    const gx0 = this.gx0
    const gy0 = this.gy0
    const start = this.cellStart
    const entries = this.cellEntries
    const gapMin = this.gapMin

    for (let i = 0; i < n; i++) {
      const xi = pos[i * 2]!
      const yi = pos[i * 2 + 1]!
      const cx = Math.min(gw - 1, Math.max(0, Math.floor((xi - gx0) / cell)))
      const cy = Math.min(gh - 1, Math.max(0, Math.floor((yi - gy0) / cell)))
      let fx = 0
      let fy = 0
      for (let oy = -1; oy <= 1; oy++) {
        const yy = cy + oy
        if (yy < 0 || yy >= gh) continue
        for (let ox = -1; ox <= 1; ox++) {
          const xx = cx + ox
          if (xx < 0 || xx >= gw) continue
          const c = yy * gw + xx
          const s = start[c]!
          const e = start[c + 1]!
          for (let k = s; k < e; k++) {
            const j = entries[k]!
            if (j === i) continue
            const dx = xi - pos[j * 2]!
            const dy = yi - pos[j * 2 + 1]!
            const r2 = dx * dx + dy * dy
            if (r2 >= cut2) continue
            if (r2 < minD2) minD2 = r2
            if (r2 < 1e-12) {
              const a = i * 2.399963229728653
              fx += Math.cos(a) * MAX_PAIR_FORCE
              fy += Math.sin(a) * MAX_PAIR_FORCE
              continue
            }
            // hyperbolic in the GAP: singularity at contact distance
            // (node diameter), so springs cannot close the gap
            const r = Math.sqrt(r2)
            if (r - p.minDistance < gapMin[i]!) gapMin[i] = r - p.minDistance
            const gap = Math.max(r - p.minDistance, 1e-3)
            const f = Math.min(kRep / (gap * gap + EPS2), MAX_PAIR_FORCE)
            const invR = 1 / r
            fx += dx * invR * f
            fy += dy * invR * f
          }
        }
      }
      force[i * 2] = fx
      force[i * 2 + 1] = fy
    }

    for (let e = 0; e < this.edgeCount; e++) {
      const a = this.eA[e]!
      const b = this.eB[e]!
      const dx = pos[b * 2]! - pos[a * 2]!
      const dy = pos[b * 2 + 1]! - pos[a * 2 + 1]!
      const r = Math.sqrt(dx * dx + dy * dy) + 1e-9
      const ext = r - this.eRest[e]!
      const mag = p.attraction * this.eW[e]! * ext
      const ux = dx / r
      const uy = dy / r
      force[a * 2]! += ux * mag
      force[a * 2 + 1]! += uy * mag
      force[b * 2]! -= ux * mag
      force[b * 2 + 1]! -= uy * mag
    }

    let ke = 0
    let maxSpeed = 0
    let dispSum = 0
    const damp = p.damping
    const maxSpeedLim = p.maxSpeed
    this.cool = Math.max(p.coolingFloor, this.cool * p.coolingDecay)
    if (this.stats.minDistance < p.minDistance * 0.9) {
      // overlap present: keep integrating at a workable step size
      // so the hyperbolic repulsion can actually push pairs apart
      this.cool = Math.max(this.cool, 0.15)
    }
    const dtCool = p.dt * this.cool
    const cn = p.centerNode >= 0 && p.centerNode < n ? p.centerNode : -1
    // gravity target: the center node if set, otherwise the layout's own
    // bounding-box center — the world point that maps to the canvas center
    const cx = cn >= 0 ? pos[cn * 2]! : this.bboxCX
    const cy = cn >= 0 ? pos[cn * 2 + 1]! : this.bboxCY
    for (let i = 0; i < n; i++) {
      let vx = (this.vel[i * 2]! + force[i * 2]! * dtCool) * damp
      let vy = (this.vel[i * 2 + 1]! + force[i * 2 + 1]! * dtCool) * damp
      if (i !== cn) {
        vx -= p.centerGravity * (pos[i * 2]! - cx) * dtCool
        vy -= p.centerGravity * (pos[i * 2 + 1]! - cy) * dtCool
      }
      let sp = Math.sqrt(vx * vx + vy * vy)
      if (sp > maxSpeedLim) {
        const s = maxSpeedLim / sp
        vx *= s
        vy *= s
        sp = maxSpeedLim
      }
      if (cn >= 0 && p.pinCenter && i === cn) {
        this.vel[i * 2] = 0
        this.vel[i * 2 + 1] = 0
        continue
      }
      let dx = vx * dtCool
      let dy = vy * dtCool
      // prevent jumping across the repulsion barrier in a single step
      const dispCap = Math.max(0.02, 0.4 * gapMin[i]!)
      const dl = Math.sqrt(dx * dx + dy * dy)
      if (dl > dispCap) {
        const s = dispCap / dl
        dx *= s
        dy *= s
      }
      pos[i * 2]! += dx
      pos[i * 2 + 1]! += dy
      this.vel[i * 2] = vx
      this.vel[i * 2 + 1] = vy
      ke += vx * vx + vy * vy
      if (sp > maxSpeed) maxSpeed = sp
      dispSum += Math.sqrt(dx * dx + dy * dy)
    }

    this.stepCount++
    const avgDisp = dispSum / n
    const st = this.stats
    st.step = this.stepCount
    st.kineticEnergy = ke
    st.maxSpeed = maxSpeed
    st.minDistance = minD2 === Infinity ? Infinity : Math.sqrt(minD2)
    st.avgDisplacement = avgDisp
    st.stepMs = performance.now() - t0
    st.stabilized = this.stepCount > 30 && avgDisp < p.stabilizeDisp * p.minDistance
  }

  stepMany(k: number): void {
    for (let i = 0; i < k; i++) this.step()
  }

  reheat(): void {
    this.cool = 1
    this.stats.stabilized = false
  }

  readPositions(out: Float32Array): void {
    out.set(this.pos.subarray(0, Math.min(this.pos.length, out.length)))
  }

  dispose(): void {}
}
