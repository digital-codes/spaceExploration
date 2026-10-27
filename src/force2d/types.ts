/** One class of edges: springs share weight (force multiplier) and
 *  restLength (preferred length in world units, >= minDistance recommended). */
export interface EdgeType {
  id: string
  weight: number
  restLength: number
}

/** Undirected edge; `type` indexes into ForceParams.edgeTypes. Parallel edges
 *  (same a/b, multiple entries) are allowed and their forces add up. */
export interface EdgeSpec {
  a: number
  b: number
  type: number
}

/** Full simulation configuration. Defaults via defaultParams(). All fields are
 *  read live on every step — mutate and call sim.reheat() for immediate effect.
 *  See FORCE_README.md §4 for the complete parameter reference. */
export interface ForceParams {
  repulsion: number
  attraction: number
  minDistance: number
  cutoff: number
  damping: number
  dt: number
  maxSpeed: number
  centerGravity: number
  centerNode: number
  pinCenter: boolean
  coolingDecay: number
  coolingFloor: number
  edgeTypes: EdgeType[]
  worldSize: number
  stabilizeWindow: number
  stabilizeDisp: number
}

/** Per-step simulation metrics, updated by every step(). */
export interface SimStats {
  step: number
  kineticEnergy: number
  maxSpeed: number
  minDistance: number
  avgDisplacement: number
  stabilized: boolean
  stepMs: number
}

/** Engine-agnostic force layout simulation. Obtain via createSim(); both
 *  CpuForceSim and GpuForceSim implement this interface identically. */
export interface ForceSim {
  readonly engine: 'cpu' | 'gpu'
  readonly n: number
  readonly edgeCount: number
  readonly params: ForceParams
  /** Advance the physics by one step. */
  step(): void
  /** Advance by k steps synchronously. */
  stepMany(k: number): void
  /** Reset the cooling factor to 1 (after parameter changes or manual kicks). */
  reheat(): void
  /** Copy node positions into out as [x0,y0,x1,y1,...]; out.length >= 2n. */
  readPositions(out: Float32Array): void
  readonly stats: SimStats
  render?(): void
  dispose(): void
}

/** A graph: nodes are 0..n-1 (colors are rgb floats per node), edges reference
 *  edgeTypes by index. */
export interface GraphSpec {
  n: number
  edges: EdgeSpec[]
  edgeTypes: EdgeType[]
  colors: Float32Array
  clusterOf: Uint16Array
}

/** createSim() arguments. `canvas` is only used by the GPU engine (renders
 *  into it). `initial`: Float32Array(2n) of start positions (optional). */
export interface SimInit {
  params: ForceParams
  graph: GraphSpec
  seed: number
  canvas?: HTMLCanvasElement
  initial?: Float32Array | null
  engine?: 'cpu' | 'gpu'
}

export function defaultParams(): ForceParams {
  return {
    repulsion: 12,
    attraction: 0.6,
    minDistance: 1,
    cutoff: 18,
    damping: 0.9,
    dt: 0.22,
    maxSpeed: 0.3,
    centerGravity: 0.004,
    centerNode: -1,
    pinCenter: true,
    coolingDecay: 0.996,
    coolingFloor: 0.02,
    edgeTypes: [
      { id: 'strong', weight: 1.0, restLength: 3.4 },
      { id: 'medium', weight: 0.45, restLength: 8.0 },
      { id: 'weak', weight: 0.15, restLength: 14.0 },
    ],
    worldSize: 0,
    stabilizeWindow: 40,
    stabilizeDisp: 0.0015,
  }
}
