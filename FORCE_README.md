# FORCE2D — Real-time 2D Force-Directed Layout Engine

TypeScript force-directed graph layout for up to **5000+ nodes in real time**,
with two interchangeable engines:

| Engine | File | Backend | Typical use |
|---|---|---|---|
| `cpu` | `src/force2d/cpu.ts` | Typed arrays + spatial hash grid | ≤ ~1500 nodes at 60 fps, exact metrics, runs anywhere |
| `gpu` | `src/force2d/gpu.ts` + `shaders.ts` | WebGL2 GPGPU (ping-pong float textures) | 2000–5000+ nodes at 60 fps on real GPUs |

Both engines implement the same physics, the same `ForceSim` interface and are
fully deterministic for a given seed (CPU; GPU is deterministic per-driver).

---

## 1. Quick start

```ts
import { createSim, defaultParams, randomGraph, initialPositions } from './src/force2d'

const params = defaultParams()                       // sensible defaults, see §4
const graph  = randomGraph({ n: 500, seed: 42, edgeTypes: params.edgeTypes })
const sim    = createSim({
  params,
  graph,
  seed: 42,
  engine: 'cpu',            // or 'gpu' (auto-falls back to CPU if WebGL2 unavailable)
  initial: initialPositions(graph, 42, 9),           // optional
  canvas: document.getElementById('stage'),          // only needed for GPU rendering
})

// animation loop
function frame() {
  sim.step()                 // advance physics by one step
  sim.readPositions(myXYBuffer)   // [x0, y0, x1, y1, …] world coordinates
  drawWithYourFavoriteRenderer(myXYBuffer)
  requestAnimationFrame(frame)
}
frame()
```

Headless / batch (no rendering at all):

```ts
sim.stepMany(900)                       // run 900 iterations synchronously
console.log(sim.stats.minDistance)      // closest pair distance (world units)
console.log(sim.stats.stabilized)       // true when the layout has settled
```

---

## 2. File map

```
src/force2d/
  types.ts       ForceParams, EdgeType/EdgeSpec, SimStats, ForceSim interface,
                 defaultParams()
  rng.ts         mulberry32(seed) — deterministic PRNG used everywhere
  graph.ts       randomGraph() cluster-graph generator, initialPositions()
  cpu.ts         CpuForceSim — CPU engine (spatial grid, O(n·local) repulsion)
  gpu.ts         GpuForceSim — WebGL2 GPGPU engine + optional point/line renderer
  shaders.ts     All GLSL: force pass, integrate pass, point + line rendering
  index.ts       createSim() factory + public re-exports

src/force2d-test/main.ts     test/demo page logic (headless hook + live demo)
force2d-test.html            host page: ?engine=cpu|gpu&render=1&n=…&center=…

src/force2d-datapipes/main.ts  dataPipes (github:digital-codes/dataPipes) integration,
                               randomNetwork() generator with 1–5 edges/node
force2d-datapipes.html         host page: ?n=…&seed=…&center=…&maxFrames=…

tests/force2d-headless.mjs        npm run test:force2d  — headless chromium suite
tests/force2d-datapipes-shots.mjs npm run shots:force2d — screenshot generator
shots/                            generated PNG screenshots
```

---

## 3. Physics model

Every step computes forces, then integrates semi-implicitly:

```
v ← (v + F·dt·cool) · damping          (+ gravity kick, see below)
|v| clamped to maxSpeed
per-step DISPLACEMENT clamped to max(0.02, 0.4 · gapToNearestNeighbor)
p ← p + v·dt·cool
```

### 3.1 Repulsion (overlap prevention) — all node pairs within `cutoff`

Hyperbolic in the **gap** between node surfaces, not the center distance:

```
gap = max(r − minDistance, 1e−3)            r = center distance
F_rep = k_rep · minDistance² / (gap² + 1e−6)   directed away from the other node
```

* Singularity sits **at contact distance** (`r = minDistance`, i.e. node
  diameter): at gap 0.1·d the force is ~100× k, at 0.01·d it is ~10,000× k.
  Edge springs can therefore never close the gap — nodes cannot overlap at rest.
* Hard cutoff at `cutoff · minDistance` (spatial grid on CPU, loop skip on GPU)
  keeps the cost local.
* Exactly coincident nodes (r² < 1e−12, zero direction) are split apart along a
  per-node golden-angle direction so symmetric stacks always fan out.
* Two guards make the stiff kernel safe:
  * **Displacement cap** — a node can move at most `0.4 × (its gap to its
    nearest neighbor)` per step, so nothing jumps *through* the barrier in one
    frame (this is what prevents transient deep flybys).
  * **Overlap keep-awake** — while any pair is closer than `0.9 · minDistance`,
    the cooling factor is held at ≥ 0.15 so the repulsion can actually push the
    pair apart instead of freezing mid-overlap.

### 3.2 Attraction — edges (springs)

```
F_spring = attraction · edgeType.weight · (r − edgeType.restLength)
```

* Multiple edges per pair are allowed and simply add up.
* Each **edge type** has its own `weight` (force multiplier) and `restLength`
  (preferred length) — see §4.2.

### 3.3 Gravity — toward the center of the canvas

```
F_grav = centerGravity · (p − gravityTarget)
```

* `centerNode = -1` (default): the target is the **bounding-box center of the
  current layout** — the world point your auto-fitted camera maps to the canvas
  center. The cloud is self-centering and never drifts off-screen.
* `centerNode = i`: every node except *i* is attracted toward node *i*'s live
  position. With `pinCenter = true` (default) node *i* is an immovable anchor
  (its velocity and forces are zeroed each step) — a true center of gravity.

### 3.4 Cooling / stabilization

`cool` starts at 1 and decays by `coolingDecay` each step down to
`coolingFloor`. It scales the effective step size (`dt·cool`), so the layout
moves fast at first and freezes asymptotically.

`stats.stabilized` becomes true when `avgDisplacement <
stabilizeDisp · minDistance` for the configured criteria (and > 30 steps ran).
Any parameter change (or a manual call to `sim.reheat()`) resets `cool` to 1.

---

## 4. Configuration — `ForceParams`

Get defaults with `defaultParams()`; every field is live — mutating the object
affects the next `step()` (call `sim.reheat()` to see the effect immediately).

### 4.1 Core parameters

| Field | Default | Meaning |
|---|---|---|
| `repulsion` | `12` | k_rep of the gap-hyperbolic repulsion. Higher → wider layout. |
| `attraction` | `0.6` | Base spring constant for all edges. |
| `minDistance` | `1` | Node diameter in world units — the contact distance where repulsion diverges. Also the unit of all length settings. |
| `cutoff` | `18` | Repulsion cutoff radius, in `minDistance` units. |
| `damping` | `0.9` | Velocity retention per step (0.5–0.99). Lower = calmer, slower. |
| `dt` | `0.22` | Base integration time step. |
| `maxSpeed` | `0.3` | Velocity clamp (world units/step). Prevents explosions. |
| `centerGravity` | `0.004` | Strength of the pull toward the gravity target (§3.3). |
| `centerNode` | `-1` | Index of the gravity anchor node; `-1` = layout bbox center. |
| `pinCenter` | `true` | If a `centerNode` is set: keep it immovable. |
| `coolingDecay` | `0.996` | Per-step multiplier on the step scale. |
| `coolingFloor` | `0.02` | Lower bound of the step scale. |
| `stabilizeDisp` | `0.0015` | avgDisplacement threshold (in `minDistance` units) for `stats.stabilized`. |
| `edgeTypes` | 3 types | Edge type table, see below. |

### 4.2 Edge types

```ts
edgeTypes: [
  { id: 'strong', weight: 1.0,  restLength: 3.4 },
  { id: 'medium', weight: 0.45, restLength: 8.0 },
  { id: 'weak',   weight: 0.15, restLength: 14.0 },
]
```

* `weight` — multiplier on the spring force (higher = stiffer, pulls harder).
* `restLength` — preferred length in world units (≥ `minDistance` recommended).
* Edges reference a type by index (`EdgeSpec.type`); **multiple edges between
  the same pair are allowed** and their forces add up.
* Weights are mutable at runtime: `params.edgeTypes[0].weight = 2` affects the
  very next step.

---

## 5. API reference

### `createSim(init: SimInit): ForceSim`

Factory. `SimInit = { params, graph, seed, canvas?, initial?, engine? }`.
`engine: 'gpu'` automatically falls back to CPU with a console warning when
WebGL2 / float render targets are unavailable.

### `interface ForceSim`

```ts
interface ForceSim {
  readonly engine: 'cpu' | 'gpu'
  readonly n: number               // node count
  readonly edgeCount: number
  readonly params: ForceParams     // live reference — mutate to reconfigure
  readonly stats: SimStats         // updated every step
  step(): void                     // one physics step
  stepMany(k: number): void        // k steps
  reheat(): void                   // reset cooling to 1 (after parameter changes)
  readPositions(out: Float32Array): void  // out.length ≥ 2n; xy interleaved
  render?(): void                  // GPU engine only, if constructed with canvas
  dispose(): void
}
```

### `interface SimStats`

```ts
{
  step: number             // step counter
  kineticEnergy: number    // Σ|v|²
  maxSpeed: number         // fastest node (post-clamp)
  minDistance: number      // closest pair of nodes (world units; ∞ if none in range)
  avgDisplacement: number  // mean movement of the last step
  stabilized: boolean
  stepMs: number           // wall time of last step
}
```

### `CpuForceSim` extras

* `adjacencyMaxDegree` / `adjacency` — flat edge arrays (useful for custom
  renderers or building GPU adjacency).
* Rendering is up to you; the demo page draws with Canvas 2D.

### `GpuForceSim` extras

* Constructed with a `canvas` it renders **and** simulates in one GL context on
  that canvas (sim runs into float FBOs, points/lines draw to the default
  framebuffer). Without a canvas it runs pure GPGPU on an `OffscreenCanvas`
  (used by the headless tests).
* `renderScale` — clip-space scale (world→NDC). Set `0` for auto.
* `viewCenter: [x, y]` — world point rendered at the canvas center.
* `render()` — draw edges (LINES from an edge-index texture) + nodes (POINTS
  with per-node color texture). Call once per frame after `step()`.
* Requires `EXT_color_buffer_float`; on SwiftShader/llvmpipe it works but is
  software-rendered.

### Graph generation

```ts
randomGraph(opts: {
  n: number; seed?: number; clusterSize?: number;   // default 40
  edgeTypes?: EdgeType[];                           // default: weights 1 / .45 / .15
  multiEdgeChance?: number;                         // allows parallel edges
}): GraphSpec
// GraphSpec = { n, edges: {a,b,type}[], edgeTypes, colors: Float32Array(3n), clusterOf }

initialPositions(graph, seed, clusterJitter): Float32Array
// nodes start near their cluster center (golden-angle spiral); jitter in world units
```

`src/force2d-datapipes/main.ts` additionally contains `randomNetwork(n, seed)` —
a generator with **1–5 edges per node** (retry-until-valid + guaranteed minimum
degree), 70 % local / 30 % long-range links, edge type chosen by hop distance.

---

## 6. Call examples

### 6.1 Minimal CPU layout, then read results

```ts
import { createSim, defaultParams, randomGraph } from './src/force2d'

const params = defaultParams()
const sim = createSim({
  params,
  graph: randomGraph({ n: 200, seed: 1, edgeTypes: params.edgeTypes }),
  seed: 1,
})
sim.stepMany(600)
const xy = new Float32Array(200 * 2)
sim.readPositions(xy)
// xy[0], xy[1] = world position of node 0 …
```

### 6.2 GPU with on-screen rendering

```html
<canvas id="stage" style="width:100vw;height:100vh;display:block"></canvas>
```

```ts
import { createSim, defaultParams, randomGraph } from './src/force2d'

const canvas = document.getElementById('stage') as HTMLCanvasElement
const params = defaultParams()
const sim = createSim({
  engine: 'gpu', canvas,
  params,
  graph: randomGraph({ n: 3000, seed: 7, edgeTypes: params.edgeTypes }),
  seed: 7,
})
const xy = new Float32Array(3000 * 2)
function frame() {
  sim.step()
  if (sim.engine === 'gpu') {
    const g = sim as GpuForceSim
    sim.readPositions(xy)                    // every ~10 frames is enough
    g.viewCenter = [centroidX, centroidY]     // world point at canvas center
    g.renderScale = 0.9 / extent              // world radius → clip space
    g.render()                                // edges + colored points
  }
  requestAnimationFrame(frame)
}
frame()
```

### 6.3 One node as center of gravity

```ts
const params = { ...defaultParams(), centerNode: 30 }  // node 30 = anchor
// pinCenter: true (default) → node 30 is immovable, everything gathers around it
```

Live pages: `force2d-test.html?render=1&engine=gpu&n=1000&center=5`
(URL query `center` is parsed into `params.centerNode` by both demo pages).

### 6.4 Custom edge types & multiple edges

```ts
const params = defaultParams()
params.edgeTypes = [
  { id: 'owns',     weight: 2.0, restLength: 2.5 },
  { id: 'knows-of', weight: 0.3, restLength: 10 },
]
const graph = randomGraph({ n: 500, seed: 9, edgeTypes: params.edgeTypes })
graph.edges.push({ a: 12, b: 99, type: 0 })   // extra parallel edge — allowed

// change stiffness live:
params.edgeTypes[0].weight = 4
sim.reheat()                                   // make it visible immediately
```

### 6.5 Overlap test (divergence check)

```ts
// all nodes at exactly (0,0): repulsion must fan them out, no NaN/Inf
const sim = createSim({ params, graph, seed: 3, initial: new Float32Array(2 * n) })
sim.stepMany(600)
sim.readPositions(xy)
// min pairwise distance will be ≳ 0.9 · minDistance
```

### 6.6 URL parameters (demo pages)

`force2d-test.html`:

| Param | Values | Effect |
|---|---|---|
| `render` | `1` | live demo mode with sliders (without it: headless hook only) |
| `engine` | `cpu` / `gpu` | engine choice (GPU falls back to CPU automatically) |
| `n` | number | node count (random cluster graph) |
| `seed` | number | PRNG seed |
| `center` | node index | gravity anchor, rendered/pinned at canvas center |
| `params` | JSON | override any `ForceParams` field, e.g. `params={"repulsion":40}` |
| `edgeTypes` | JSON | override the edge type table |
| `crush` | `1` | start all nodes at one point |

`force2d-datapipes.html`: `n`, `seed`, `center`, `maxFrames`.
Both pages expose live sliders (repulsion, attraction, damping, gravity,
maxSpeed, per-type edge weights); any change reheats the simulation.

### 6.7 Headless test hook

`force2d-test.html` (without `render=1`) exposes:

```ts
window.__forceTest(cfg: TestConfig): Promise<TestResult>
// TestConfig = { engine, n, seed, maxSteps, crushInit?, paramOverrides?, edgeTypes?, centerNode? }
// TestResult = { steps, wallMs, msPerStep, minPairDistance, avgEdgeLength,
//                kineticEnergy, stabilized, finite, centroidDist, cloudRadius, … }
```

---

## 7. Tests & screenshots

```bash
npm run test:force2d    # headless chromium suite (spawns its own Xvfb + vite)
npm run shots:force2d   # dataPipes screenshots → shots/*.png
npm run dev             # then open http://localhost:5173/force2d-test.html?render=1
```

The headless suite asserts:

1. **CPU 5000 nodes** — finite, < 80 ms/step, no overlap (min pair ≥ 0.45·d),
   stabilized, < 2 min.
2. **GPU 500 nodes** — really ran on WebGL2, finite, no overlap.
3. **Crush init** — 200 nodes at one point must separate (divergence check).
4. **Center of gravity** — anchor node lands within 30 % of cloud radius of the
   centroid.
5. **Config sanity** — higher repulsion spreads the layout; stronger edge
   weights shorten edges.

Screenshots: `shots/force2d-net-{010,030,060,100}-nodes.png` (10–100 nodes,
1–5 edges each, rendered via dataPipes) and
`shots/force2d-net-060-center30-v2.png` (gravity node pinned mid-view).

---

## 8. Implementation notes & trade-offs

* **CPU repulsion cost** is O(nodes within cutoff) via a uniform spatial hash
  rebuilt every step (counting sort into flat arrays, no allocation churn).
  ~40 ms/step at 5000 nodes; ~1 ms at 500.
* **GPU force pass** is O(N²) texture taps with cutoff skip — fine to ~5000 on
  desktop GPUs; on SwiftShader (headless software GL) it only runs for small N.
* **Determinism**: CPU is fully deterministic per seed (mulberry32). Initial
  positions come from `initialPositions()`; without them, from `Math.random()`.
* **Convergence speed vs. non-overlap**: the contact-singular repulsion
  guarantees spacing ≥ ~minDistance at rest, but settles somewhat slower than a
  plain 1/r² kernel (5000 nodes ≈ 1400 steps). `repulsion`, `damping`,
  `coolingDecay` trade speed against tightness.
* **Gravity target = view center**: because the demo cameras auto-fit the
  layout, "pull toward canvas center" is implemented as pull toward the layout's
  bbox center. If you need a fixed world point instead, pass a `centerNode`
  pinned at that point.
* dataPipes (`github:digital-codes/dataPipes`) integration re-renders its whole
  canvas per frame — fine ≤ a few hundred nodes; node pixel size tracks the
  camera scale so world spacing ≥ minDistance can never overlap on screen.
