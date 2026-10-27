import { CpuForceSim } from './cpu'
import { GpuForceSim } from './gpu'
import { initialPositions, randomGraph, type GraphOptions } from './graph'
import { defaultParams } from './types'
import type { ForceSim, ForceParams, GraphSpec, SimInit } from './types'

export { CpuForceSim, GpuForceSim, randomGraph, initialPositions, defaultParams }
export type { ForceSim, ForceParams, GraphSpec, SimInit }
export type { EdgeSpec, EdgeType, SimStats } from './types'

/** Build a simulation. engine 'gpu' requires WebGL2 + EXT_color_buffer_float
 *  and silently falls back to CPU otherwise (check result.engine). */
export function createSim(init: SimInit): ForceSim {
  const engine = init.engine ?? 'cpu'
  if (engine === 'gpu') {
    try {
      return new GpuForceSim(init.params, init.graph, init.initial ?? null, init.canvas)
    } catch (err) {
      console.warn('GPU engine unavailable, falling back to CPU:', err)
      return new CpuForceSim(init.params, init.graph, init.initial ?? null)
    }
  }
  return new CpuForceSim(init.params, init.graph, init.initial ?? null)
}

export type { GraphOptions }
