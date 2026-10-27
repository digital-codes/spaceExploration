import type { ForceParams, ForceSim, GraphSpec, SimStats } from './types'
import { FORCE_FS, INTEGRATE_FS, LINES_FS, LINES_VS, POINTS_FS, POINTS_VS, QUAD_VS } from './shaders'

function compile(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type)!
  gl.shaderSource(sh, src)
  gl.compileShader(sh)
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh)
    gl.deleteShader(sh)
    throw new Error(`shader compile failed: ${log}`)
  }
  return sh
}

function program(gl: WebGL2RenderingContext, vs: string, fs: string): WebGLProgram {
  const p = gl.createProgram()!
  gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, vs))
  gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, fs))
  gl.linkProgram(p)
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    throw new Error(`program link failed: ${gl.getProgramInfoLog(p)}`)
  }
  return p
}

/** WebGL2 GPGPU engine: positions/velocities in RGBA32F ping-pong textures,
 *  force + integrate fragment passes, edge adjacency texture. With a display
 *  canvas it renders colored POINTS + LINES in the same GL context; renderScale
 *  (world->clip) and viewCenter (world point at canvas center) control framing.
 *  Requires EXT_color_buffer_float. O(N^2) texture taps with cutoff skip. */
export class GpuForceSim implements ForceSim {
  readonly engine = 'gpu' as const
  readonly n: number
  readonly edgeCount: number
  readonly params: ForceParams
  readonly stats: SimStats

  readonly texW: number
  readonly texH: number
  private gl: WebGL2RenderingContext
  private canvas: HTMLCanvasElement | OffscreenCanvas
  private displayCanvas: HTMLCanvasElement | null

  private posTex: WebGLTexture[] = []
  private posFbo: WebGLFramebuffer[] = []
  private forceTex: WebGLTexture
  private forceFbo: WebGLFramebuffer
  private adjTex: WebGLTexture
  private colorTex: WebGLTexture

  private forceProg: WebGLProgram
  private integrateProg: WebGLProgram
  private pointsProg: WebGLProgram | null = null
  private linesProg: WebGLProgram | null = null
  private edgeTex: WebGLTexture | null = null
  private edgeTexW = 1
  private vao: WebGLVertexArrayObject

  private cur = 0
  private stepCount = 0
  private cool = 1
  renderScale = 0
  viewCenter: [number, number] = [0, 0]
  private gravityCenter: [number, number] = [0, 0]
  private uCache = new Map<WebGLProgram, Map<string, WebGLUniformLocation | null>>()

  constructor(params: ForceParams, graph: GraphSpec, initial: Float32Array | null, displayCanvas?: HTMLCanvasElement) {
    this.params = params
    this.n = graph.n
    this.edgeCount = graph.edges.length
    // when a display canvas is given, run the sim and the point rendering in
    // one GL context on that canvas (sim goes to FBOs, points to the default
    // framebuffer). without a display canvas, use a private offscreen canvas.
    this.displayCanvas = displayCanvas ?? null
    this.canvas = displayCanvas ?? new OffscreenCanvas(4, 4)
    const gl = this.canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    })
    if (!gl) throw new Error('WebGL2 not available')
    if (!gl.getExtension('EXT_color_buffer_float')) {
      throw new Error('EXT_color_buffer_float not available (needed for GPGPU)')
    }
    this.gl = gl

    const n = this.n
    this.texW = Math.max(1, Math.ceil(Math.sqrt(n)))
    this.texH = Math.max(1, Math.ceil(n / this.texW))
    const texels = this.texW * this.texH

    const posData = new Float32Array(texels * 4)
    if (initial && initial.length >= n * 2) {
      for (let i = 0; i < n; i++) {
        posData[i * 4] = initial[i * 2]!
        posData[i * 4 + 1] = initial[i * 2 + 1]!
      }
    } else {
      for (let i = 0; i < n; i++) {
        posData[i * 4] = (Math.random() - 0.5) * 2 * Math.sqrt(n)
        posData[i * 4 + 1] = (Math.random() - 0.5) * 2 * Math.sqrt(n)
      }
    }

    const maxDeg = this.adjMaxDeg = Math.min(64, Math.max(1, this.computeMaxDegree(graph)))
    const adjData = new Float32Array(maxDeg * n * 4)
    adjData.fill(-1)
    const degCount = new Int32Array(n)
    let dropped = 0
    for (const { a, b, type } of graph.edges) {
      const t = graph.edgeTypes[type]!
      for (const [from, to] of [
        [a, b],
        [b, a],
      ] as const) {
        if (degCount[from]! < maxDeg) {
          const slot = degCount[from]!++
          const o = (from * maxDeg + slot) * 4
          adjData[o] = to
          adjData[o + 1] = t.weight
          adjData[o + 2] = t.restLength
        } else {
          dropped++
        }
      }
    }
    if (dropped > 0) console.warn(`GpuForceSim: dropped ${dropped} edge endpoints (maxDeg=${maxDeg})`)

    this.posTex = [
      this.makeTex(this.texW, this.texH, posData),
      this.makeTex(this.texW, this.texH, posData),
    ]
    this.posFbo = [this.makeFbo(this.posTex[0]!), this.makeFbo(this.posTex[1]!)]
    this.forceTex = this.makeTex(this.texW, this.texH, new Float32Array(texels * 4))
    this.forceFbo = this.makeFbo(this.forceTex)
    this.adjTex = this.makeTex(maxDeg, n, adjData)
    this.colorTex = this.makeColorTex(graph.colors, texels)

    this.forceProg = program(gl, QUAD_VS, FORCE_FS)
    this.integrateProg = program(gl, QUAD_VS, INTEGRATE_FS)
    if (this.displayCanvas) {
      this.pointsProg = program(gl, POINTS_VS, POINTS_FS)
      this.linesProg = program(gl, LINES_VS, LINES_FS)
      const eW = Math.max(1, Math.ceil(Math.sqrt(this.edgeCount)))
      const eH = Math.max(1, Math.ceil(this.edgeCount / eW))
      const edgeData = new Float32Array(eW * eH * 4)
      graph.edges.forEach((e, k) => {
        edgeData[k * 4] = e.a
        edgeData[k * 4 + 1] = e.b
      })
      this.edgeTexW = eW
      this.edgeTex = this.makeTex(eW, eH, edgeData)
    }
    this.vao = gl.createVertexArray()!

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

  private computeMaxDegree(graph: GraphSpec): number {
    const deg = new Uint32Array(graph.n)
    for (const { a, b } of graph.edges) {
      deg[a]!++
      deg[b]!++
    }
    let m = 0
    for (let i = 0; i < deg.length; i++) m = Math.max(m, deg[i]!)
    return m
  }

  private makeTex(w: number, h: number, data: Float32Array | null): WebGLTexture {
    const gl = this.gl
    const t = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, t)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, w, h, 0, gl.RGBA, gl.FLOAT, data)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    return t
  }

  private makeColorTex(colors: Float32Array, texels: number): WebGLTexture {
    const gl = this.gl
    const data = new Uint8Array(texels * 4)
    for (let i = 0; i < this.n; i++) {
      data[i * 4] = Math.min(255, colors[i * 3]! * 255) | 0
      data[i * 4 + 1] = Math.min(255, colors[i * 3 + 1]! * 255) | 0
      data[i * 4 + 2] = Math.min(255, colors[i * 3 + 2]! * 255) | 0
      data[i * 4 + 3] = 255
    }
    const t = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, t)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, this.texW, this.texH, 0, gl.RGBA, gl.UNSIGNED_BYTE, data)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    return t
  }

  private makeFbo(tex: WebGLTexture): WebGLFramebuffer {
    const gl = this.gl
    const fbo = gl.createFramebuffer()!
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error('float framebuffer incomplete')
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    return fbo
  }

  private u(prog: WebGLProgram, name: string): WebGLUniformLocation | null {
    let m = this.uCache.get(prog)
    if (!m) {
      m = new Map()
      this.uCache.set(prog, m)
    }
    if (!m.has(name)) m.set(name, this.gl.getUniformLocation(prog, name))
    return m.get(name)!
  }

  private drawQuad(): void {
    this.gl.drawArrays(this.gl.TRIANGLE_STRIP, 0, 4)
  }

  step(): void {
    const t0 = performance.now()
    const gl = this.gl
    const p = this.params
    this.cool = Math.max(p.coolingFloor, this.cool * p.coolingDecay)
    if (this.stats.minDistance < p.minDistance * 0.9) {
      this.cool = Math.max(this.cool, 0.15)
    }
    const src = this.cur
    const dst = 1 - this.cur

    gl.disable(gl.BLEND)
    gl.bindVertexArray(this.vao)
    gl.viewport(0, 0, this.texW, this.texH)

    gl.useProgram(this.forceProg)
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.forceFbo)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.posTex[src]!)
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, this.adjTex)
    gl.uniform1i(this.u(this.forceProg, 'uPos'), 0)
    gl.uniform1i(this.u(this.forceProg, 'uAdj'), 1)
    gl.uniform1i(this.u(this.forceProg, 'uTexW'), this.texW)
    gl.uniform1i(this.u(this.forceProg, 'uTexH'), this.texH)
    gl.uniform1i(this.u(this.forceProg, 'uN'), this.n)
    gl.uniform1i(this.u(this.forceProg, 'uMaxDeg'), this.adjMaxDeg)
    gl.uniform1f(this.u(this.forceProg, 'uKRep'), p.repulsion)
    gl.uniform1f(this.u(this.forceProg, 'uMinDist2'), p.minDistance * p.minDistance)
    gl.uniform1f(this.u(this.forceProg, 'uMinDist'), p.minDistance)
    gl.uniform1f(this.u(this.forceProg, 'uCutoff2'), (p.cutoff * p.minDistance) ** 2)
    gl.uniform1f(this.u(this.forceProg, 'uKAttr'), p.attraction)
    gl.uniform1f(this.u(this.forceProg, 'uCenterG'), p.centerGravity)
    const cn = p.centerNode >= 0 && p.centerNode < this.n ? p.centerNode : -1
    gl.uniform1i(this.u(this.forceProg, 'uCenterIdx'), cn)
    gl.uniform2f(this.u(this.forceProg, 'uGravityCenter'), this.gravityCenter[0], this.gravityCenter[1])
    this.drawQuad()

    gl.useProgram(this.integrateProg)
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.posFbo[dst]!)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.posTex[src]!)
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, this.forceTex)
    gl.uniform1i(this.u(this.integrateProg, 'uPos'), 0)
    gl.uniform1i(this.u(this.integrateProg, 'uForce'), 1)
    gl.uniform1f(this.u(this.integrateProg, 'uDtCool'), p.dt * this.cool)
    gl.uniform1f(this.u(this.integrateProg, 'uDamping'), p.damping)
    gl.uniform1f(this.u(this.integrateProg, 'uMaxSpeed'), p.maxSpeed)
    gl.uniform1i(this.u(this.integrateProg, 'uCenterIdx'), cn)
    this.drawQuad()

    this.cur = dst
    this.stepCount++

    if (this.statsEnabled && this.stepCount % 10 === 0) this.updateStats()

    this.stats.step = this.stepCount
    this.stats.stepMs = performance.now() - t0
  }

  private adjMaxDeg = 1
  private statsEnabled = true

  private scratch: Float32Array | null = null

  private updateStats(): void {
    if (!this.scratch) this.scratch = new Float32Array(this.texW * this.texH * 4)
    this.readPositions(this.scratch)
    let ke = 0
    let maxSpeed = 0
    let dispSum = 0
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (let i = 0; i < this.n; i++) {
      const px = this.scratch[i * 4]!
      const py = this.scratch[i * 4 + 1]!
      if (px < minX) minX = px
      if (px > maxX) maxX = px
      if (py < minY) minY = py
      if (py > maxY) maxY = py
    }
    this.gravityCenter = [(minX + maxX) / 2, (minY + maxY) / 2]
    for (let i = 0; i < this.n; i++) {
      const vx = this.scratch[i * 4 + 2]!
      const vy = this.scratch[i * 4 + 3]!
      ke += vx * vx + vy * vy
      let sp = Math.sqrt(vx * vx + vy * vy)
      if (sp > this.params.maxSpeed) sp = this.params.maxSpeed
      if (sp > maxSpeed) maxSpeed = sp
      dispSum += sp * this.params.dt * this.cool
    }
    this.stats.kineticEnergy = ke
    this.stats.maxSpeed = maxSpeed
    this.stats.avgDisplacement = dispSum / this.n
    this.stats.stabilized =
      this.stepCount > 30 && this.stats.avgDisplacement < this.params.stabilizeDisp * this.params.minDistance
  }

  stepMany(k: number): void {
    for (let i = 0; i < k; i++) this.step()
    if (this.statsEnabled) this.updateStats()
  }

  reheat(): void {
    this.cool = 1
    this.stats.stabilized = false
  }

  readPositions(out: Float32Array): void {
    const gl = this.gl
    const need = this.texW * this.texH * 4
    if (!this.scratch || this.scratch.length !== need) this.scratch = new Float32Array(need)
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.posFbo[this.cur]!)
    gl.readPixels(0, 0, this.texW, this.texH, gl.RGBA, gl.FLOAT, this.scratch)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    const nodes = Math.min(this.n, Math.floor(out.length / 2))
    if (out !== this.scratch) {
      for (let k = 0; k < nodes; k++) {
        out[k * 2] = this.scratch[k * 4]!
        out[k * 2 + 1] = this.scratch[k * 4 + 1]!
      }
    }
  }

  render(): void {
    const gl = this.gl
    const canvas = this.displayCanvas
    if (!canvas || !this.pointsProg) return
    if (canvas.width !== canvas.clientWidth || canvas.height !== canvas.clientHeight) {
      canvas.width = canvas.clientWidth
      canvas.height = canvas.clientHeight
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.bindVertexArray(this.vao)
    gl.viewport(0, 0, canvas.width, canvas.height)
    gl.clearColor(0.04, 0.05, 0.08, 1)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
    const scale = this.renderScale || 2 / (Math.sqrt(this.n) * 4)
    const pxPerUnit = (scale * canvas.height) / 2
    if (this.linesProg && this.edgeTex) {
      gl.useProgram(this.linesProg)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, this.posTex[this.cur]!)
      gl.activeTexture(gl.TEXTURE1)
      gl.bindTexture(gl.TEXTURE_2D, this.edgeTex)
      gl.uniform1i(this.u(this.linesProg, 'uPos'), 0)
      gl.uniform1i(this.u(this.linesProg, 'uEdges'), 1)
      gl.uniform1i(this.u(this.linesProg, 'uEdgeTexW'), this.edgeTexW)
      gl.uniform1f(this.u(this.linesProg, 'uScale'), scale)
      gl.uniform2f(this.u(this.linesProg, 'uViewCenter'), this.viewCenter[0], this.viewCenter[1])
      gl.uniform4f(this.u(this.linesProg, 'uColor'), 0.45, 0.55, 0.68, 0.35)
      gl.lineWidth(1)
      gl.drawArrays(gl.LINES, 0, this.edgeCount * 2)
    }
    if (this.pointsProg) {
      gl.useProgram(this.pointsProg)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, this.posTex[this.cur]!)
      gl.activeTexture(gl.TEXTURE1)
      gl.bindTexture(gl.TEXTURE_2D, this.colorTex)
      gl.uniform1i(this.u(this.pointsProg, 'uPos'), 0)
      gl.uniform1i(this.u(this.pointsProg, 'uColor'), 1)
      gl.uniform1i(this.u(this.pointsProg, 'uTexW'), this.texW)
      gl.uniform1f(this.u(this.pointsProg, 'uScale'), scale)
      gl.uniform2f(this.u(this.pointsProg, 'uViewCenter'), this.viewCenter[0], this.viewCenter[1])
      gl.uniform1f(this.u(this.pointsProg, 'uPointSize'), Math.max(3, Math.min(16, pxPerUnit * 0.6)))
      gl.drawArrays(gl.POINTS, 0, this.n)
    }
    gl.disable(gl.BLEND)
  }

  dispose(): void {
    const gl = this.gl
    const lose = gl.getExtension('WEBGL_lose_context')
    lose?.loseContext()
  }
}
