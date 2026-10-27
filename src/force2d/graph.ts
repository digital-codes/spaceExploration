import type { EdgeSpec, EdgeType, GraphSpec } from './types'
import { mulberry32, type Rng } from './rng'

const PALETTE: [number, number, number][] = [
  [0.36, 0.72, 0.98],
  [0.98, 0.55, 0.36],
  [0.45, 0.9, 0.55],
  [0.9, 0.45, 0.9],
  [0.98, 0.85, 0.4],
  [0.55, 0.85, 0.9],
]

export interface GraphOptions {
  n: number
  seed?: number
  clusterSize?: number
  typeCount?: number
  edgeTypes?: EdgeType[]
  multiEdgeChance?: number
}

/** Cluster graph: n nodes in clusters of ~clusterSize, mostly local edges
 *  (type 0), ~6% cross-cluster (type 1), ~1% random hub edges (type 2).
 *  Deterministic for a given seed. */
export function randomGraph(opts: GraphOptions): GraphSpec {
  const n = Math.max(2, opts.n | 0)
  const rng: Rng = mulberry32(opts.seed ?? 1)
  const clusterSize = Math.max(4, opts.clusterSize ?? 40)
  const typeCount = opts.edgeTypes?.length ?? Math.max(1, opts.typeCount ?? 3)
  const edgeTypes: EdgeType[] =
    opts.edgeTypes ??
    Array.from({ length: typeCount }, (_, i) => ({
      id: `type${i}`,
      weight: 1 / (1 + i * 1.5),
      restLength: 2.2 + i * 5.0,
    }))
  const colors = new Float32Array(n * 3)
  const clusterOf = new Uint16Array(n)
  const clusterCount = Math.max(1, Math.ceil(n / clusterSize))
  for (let i = 0; i < n; i++) {
    const c = Math.min(clusterCount - 1, Math.floor(i / clusterSize)) as number
    clusterOf[i] = c
    const col = PALETTE[c % PALETTE.length]!
    const shade = 0.8 + rng() * 0.4
    colors[i * 3] = col[0] * shade
    colors[i * 3 + 1] = col[1] * shade
    colors[i * 3 + 2] = col[2] * shade
  }

  const edges: EdgeSpec[] = []
  const seen = new Set<number>()
  const addEdge = (a: number, b: number, type: number) => {
    if (a === b || a < 0 || b < 0 || a >= n || b >= n) return
    const lo = Math.min(a, b)
    const hi = Math.max(a, b)
    const key = lo * n + hi
    const dup = seen.has(key)
    if (dup && !(opts.multiEdgeChance && rng() < opts.multiEdgeChance)) return
    seen.add(key)
    edges.push({ a, b, type: type % edgeTypes.length })
  }

  for (let i = 0; i < n; i++) {
    const c = clusterOf[i]!
    const deg = 1 + Math.floor(rng() * 3)
    for (let d = 0; d < deg; d++) {
      const j = c * clusterSize + Math.floor(rng() * Math.min(clusterSize, n - c * clusterSize))
      addEdge(i, j, 0)
    }
    if (rng() < 0.06) {
      const other = Math.floor(rng() * clusterCount)
      const j = other * clusterSize + Math.floor(rng() * Math.min(clusterSize, n - other * clusterSize))
      addEdge(i, j, 1)
    }
    if (rng() < 0.01) {
      const j = Math.floor(rng() * n)
      addEdge(i, j, 2)
    }
  }

  for (let i = 1; i < clusterCount; i++) {
    const a = i * clusterSize
    const b = (i - 1) * clusterSize
    if (a < n && b < n) addEdge(a, b, 1)
  }

  return { n, edges, edgeTypes, colors, clusterOf }
}

/** Deterministic start positions: clusters on a golden-angle spiral, nodes
 *  jittered by clusterJitter world units around their cluster center. */
export function initialPositions(graph: GraphSpec, seed: number, clusterJitter: number): Float32Array {
  const rng = mulberry32(seed ^ 0x9e3779b9)
  const { n, clusterOf } = graph
  const pos = new Float32Array(n * 2)
  let clusterCount = 0
  for (let i = 0; i < n; i++) clusterCount = Math.max(clusterCount, clusterOf[i]!)
  clusterCount = Math.max(1, clusterCount + 1)
  const centers: [number, number][] = []
  const golden = Math.PI * (3 - Math.sqrt(5))
  for (let c = 0; c < clusterCount; c++) {
    const ang = c * golden
    const rad = 3.2 * Math.sqrt(clusterCount) * Math.sqrt((c + 0.5) / clusterCount)
    centers.push([Math.cos(ang) * rad, Math.sin(ang) * rad])
  }
  for (let i = 0; i < n; i++) {
    const [cx, cy] = centers[clusterOf[i]!]!
    pos[i * 2] = cx + (rng() - 0.5) * clusterJitter
    pos[i * 2 + 1] = cy + (rng() - 0.5) * clusterJitter
  }
  return pos
}
