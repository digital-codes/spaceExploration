export const QUAD_VS = `#version 300 es
out vec2 vUv;
void main() {
  vec2 v = vec2(float((gl_VertexID & 1) << 1) - 1.0, float(gl_VertexID & 2) - 1.0);
  vUv = v * 0.5 + 0.5;
  gl_Position = vec4(v, 0.0, 1.0);
}`

export const FORCE_FS = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv;
out vec4 outForce;
uniform sampler2D uPos;
uniform sampler2D uAdj;
uniform int uTexW;
uniform int uTexH;
uniform int uN;
uniform int uMaxDeg;
uniform float uKRep;
uniform float uMinDist2;
uniform float uMinDist;
uniform float uCutoff2;
uniform float uKAttr;
uniform float uCenterG;
uniform int uCenterIdx;
uniform vec2 uGravityCenter;

void main() {
  ivec2 ts = ivec2(uTexW, uTexH);
  ivec2 coord = ivec2(vUv * vec2(ts));
  int self = coord.y * uTexW + coord.x;
  if (self >= uN) { outForce = vec4(0.0); return; }
  vec4 pv = texelFetch(uPos, coord, 0);
  vec2 pi = pv.xy;
  vec2 center = (uCenterIdx >= 0)
    ? texelFetch(uPos, ivec2(uCenterIdx % uTexW, uCenterIdx / uTexW), 0).xy
    : uGravityCenter;
  vec2 force = vec2(0.0);
  float minGap = 1e9;
  for (int y = 0; y < uTexH; y++) {
    for (int x = 0; x < uTexW; x++) {
      int j = y * uTexW + x;
      if (j >= uN) continue;
      if (j == self) continue;
      vec2 pj = texelFetch(uPos, ivec2(x, y), 0).xy;
      vec2 d = pi - pj;
      float r2 = dot(d, d);
      if (r2 >= uCutoff2) continue;
      if (r2 < 1e-12) {
        float a = float(self) * 2.399963229728653;
        force += vec2(cos(a), sin(a)) * min(uKRep * uMinDist2 / 1e-6, 1e5);
        minGap = min(minGap, -1.0);
        continue;
      }
      // hyperbolic in the GAP: singularity at contact distance (node diameter)
      float r = sqrt(r2);
      minGap = min(minGap, r - uMinDist);
      float gap = max(r - uMinDist, 1e-3);
      float f = min(uKRep * uMinDist2 / (gap * gap + 1e-6), 1e5);
      force += d * (f / r);
    }
  }
  for (int k = 0; k < uMaxDeg; k++) {
    vec4 adj = texelFetch(uAdj, ivec2(k, coord.y), 0);
    if (adj.x < 0.0) break;
    int j = int(adj.x + 0.5);
    vec2 pj = texelFetch(uPos, ivec2(j % uTexW, j / uTexW), 0).xy;
    vec2 d = pj - pi;
    float r = length(d) + 1e-9;
    force += (d / r) * (uKAttr * adj.y * (r - adj.z));
  }
  if (self != uCenterIdx) {
    force -= uCenterG * (pi - center);
  }
  outForce = vec4(force, minGap, 0.0);
}`

export const INTEGRATE_FS = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv;
out vec4 outState;
uniform sampler2D uPos;
uniform sampler2D uForce;
uniform float uDtCool;
uniform float uDamping;
uniform float uMaxSpeed;
uniform int uCenterIdx;

void main() {
  ivec2 coord = ivec2(vUv * vec2(textureSize(uPos, 0)));
  ivec2 ts = textureSize(uPos, 0);
  vec4 pv = texelFetch(uPos, coord, 0);
  if (uCenterIdx >= 0 && coord == ivec2(uCenterIdx % ts.x, uCenterIdx / ts.x)) {
    outState = vec4(pv.xy, vec2(0.0));
    return;
  }
  vec4 fd = texelFetch(uForce, coord, 0);
  vec2 f = fd.xy;
  vec2 v = (pv.zw + f * uDtCool) * uDamping;
  float sp = length(v);
  if (sp > uMaxSpeed) v *= uMaxSpeed / sp;
  vec2 d = v * uDtCool;
  float dispCap = max(0.02, 0.4 * fd.z);
  if (length(d) > dispCap) d *= dispCap / length(d);
  outState = vec4(pv.xy + d, v);
}`

export const LINES_VS = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D uPos;
uniform sampler2D uEdges;
uniform int uEdgeTexW;
uniform float uScale;
uniform vec2 uViewCenter;
void main() {
  int e = gl_VertexID >> 1;
  ivec2 ec = ivec2(e % uEdgeTexW, e / uEdgeTexW);
  vec4 ed = texelFetch(uEdges, ec, 0);
  int node = (gl_VertexID & 1) == 0 ? int(ed.x + 0.5) : int(ed.y + 0.5);
  ivec2 ts = textureSize(uPos, 0);
  vec2 p = texelFetch(uPos, ivec2(node % ts.x, node / ts.x), 0).xy;
  gl_Position = vec4((p - uViewCenter) * uScale, 0.0, 1.0);
}`

export const LINES_FS = `#version 300 es
precision highp float;
uniform vec4 uColor;
out vec4 outColor;
void main() {
  outColor = uColor;
}`

export const POINTS_VS = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D uPos;
uniform sampler2D uColor;
uniform int uTexW;
uniform float uPointSize;
uniform float uScale;
uniform vec2 uViewCenter;
out vec3 vColor;
void main() {
  ivec2 ts = textureSize(uPos, 0);
  int i = gl_VertexID;
  ivec2 c = ivec2(i % uTexW, i / uTexW);
  vec2 p = texelFetch(uPos, c, 0).xy;
  vec4 col = texelFetch(uColor, c, 0);
  gl_Position = vec4((p - uViewCenter) * uScale, 0.0, 1.0);
  gl_PointSize = uPointSize;
  vColor = col.rgb;
}`

export const POINTS_FS = `#version 300 es
precision highp float;
in vec3 vColor;
out vec4 outColor;
void main() {
  if (length(gl_PointCoord - 0.5) > 0.5) discard;
  outColor = vec4(vColor, 1.0);
}`
