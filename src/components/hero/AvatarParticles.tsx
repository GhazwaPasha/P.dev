import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import type { PointerPosition } from './AvatarModel';

/**
 * Hover-to-particles effect for the hero avatar.
 *
 * The avatar renders as the normal mesh until the cursor touches it. On touch
 * it dissolves into a cloud of light blue points that keeps the avatar's exact
 * shape (sampled from its own skinned, posed surface, denser on the face and
 * glasses so they read clearly) and drifts gently. Points near the cursor swell and turn into crisp, solid,
 * deeper blue dots (no glow). When the cursor leaves, the points
 * settle back onto the surface and the mesh takes over again.
 *
 * Touch screens have no hover, so a tap on the avatar plays the same effect
 * for a couple of seconds and then reforms.
 *
 * The mesh keeps animating the whole time (head and eye tracking, blinks,
 * expressions, breathing and sway), and while the particles show they are
 * re-laid on that live pose every frame, so the cloud follows the cursor and
 * breathes exactly like the solid model and the hand-back stays seamless.
 * Only the vertices the particles sit on are re-skinned, to keep that cheap.
 */

interface AvatarParticlesProps {
  model: THREE.Object3D;
  pointerRef: MutableRefObject<PointerPosition | null>;
}

/** Points sampled across the visible part of the avatar (desktop / touch). */
const PARTICLE_COUNT_DESKTOP = 9000;
const PARTICLE_COUNT_MOBILE = 6000;
/**
 * Extra sampling density for the face, eyes, teeth and glasses, so the face
 * and glasses read clearly with fewer, bigger points.
 */
const DETAIL_WEIGHT = 3.5;
const DETAIL_PART = /head|eye|teeth|glass|skin/i;
/** Only the upper body is in frame (see cameraFraming.ts), so skip below this. */
const VISIBLE_FROM = 0.55;
/** Points used for the cheap cursor hit test against the avatar's shape. */
const HIT_TEST_POINTS = 4000;
/** How long a tap keeps the particles showing on touch screens (seconds). */
const TAP_HOLD_SECONDS = 2.6;
/** Grace period before reforming after the cursor leaves (seconds). */
const LEAVE_DELAY_SECONDS = 0.25;
/** How often the hover hit-test shape is re-posed while the mesh is showing. */
const HIT_REFRESH_SECONDS = 0.2;
/** Speed of the dissolve / reform transition (progress units per second). */
const DISSOLVE_SPEED = 1.7;
const REFORM_SPEED = 1.5;
/**
 * How much the points near the cursor grow: right under the cursor a point
 * is (1 + NEAR_GROW) times its normal size, tapering to normal at the edge
 * of the cursor's reach.
 */
const NEAR_GROW = 2.2;
/** How quickly the cursor's effect (look and growth) fades in and out, per second. */
const NEAR_EASE = 7;
/**
 * Near the cursor the points also spread apart, so the gaps grow with them
 * and they stay separate dots. Right under the cursor the spacing grows by the
 * same (1 + NEAR_GROW) as the size; the extra spacing then tapers back to
 * nothing over this many cursor radii beyond the edge of its reach.
 */
const SPREAD_FALLOFF = 3;
/** Point size, as a share of the avatar's height. */
const POINT_SIZE = 0.0042;
/**
 * Where the points are packed more tightly than their grown size allows (the
 * face, mainly), the points that would crowd their neighbours fade out near
 * the cursor. The ones that stay are at least this many point sizes apart
 * (seen from the front, before spreading), so with the spread they keep a
 * clear gap between them.
 */
const KEEP_SPACING = 1.45;
/** The colour particles near the cursor take on: a deeper, more saturated blue. */
const ACCENT_COLOR = new THREE.Color('#2f7bff');
/** The one colour every particle uses: a light blue that fits the site's accent. */
const PARTICLE_COLOR = new THREE.Color('#9cc8ff');

interface SampledMesh {
  mesh: THREE.Mesh;
  posed: Float32Array;
  /** Vertices the particles sit on; only these are re-posed each frame. */
  used: Uint32Array | null;
}

interface ParticleData {
  meshes: SampledMesh[];
  /** Per particle: mesh slot, then the three vertex indices of its triangle. */
  tri: Uint32Array;
  /** Per particle: barycentric weights of its triangle's three vertices. */
  bary: Float32Array;
  geometry: THREE.BufferGeometry;
  count: number;
  hitStride: number;
  /** Inverse of the model's transform when the points were last laid out. */
  snapshotInverse: THREE.Matrix4;
}

const vertexShader = /* glsl */ `
  uniform float uTime;
  uniform float uReveal;
  uniform float uLoose;
  uniform float uDrift;
  uniform float uSize;
  uniform float uScale;
  uniform vec3 uRayOrigin;
  uniform vec3 uRayDir;
  uniform float uNearRadius;
  uniform float uNearOn;

  attribute vec3 aNormal;
  attribute vec3 aDir;
  attribute float aSeed;
  attribute float aKeep;

  varying float vAlpha;
  varying float vShade;
  varying float vNear;

  void main() {
    vec3 p = position;

    // How close each particle is to the cursor's ray, 1 right under it and 0
    // at the edge of its reach. Measured on the resting surface.
    vec3 toP = p - uRayOrigin;
    vec3 perp = toP - uRayDir * dot(toP, uRayDir);
    float d = length(perp);
    float on = uNearOn * uLoose;
    vNear = (1.0 - smoothstep(0.0, uNearRadius, d)) * on;

    // Gentle per-particle drift; zero at uLoose = 0 so the dissolve starts
    // exactly on the mesh surface. Points near the cursor hold still, so they
    // keep their even spacing.
    float t = uTime * 0.9 + aSeed * 6.2831;
    vec3 wobble = vec3(
      sin(t * 1.3 + aSeed * 11.0),
      cos(t * 1.1 + aSeed * 7.0),
      sin(t * 0.8 + aSeed * 3.0)
    );
    p += (aDir * (0.6 + 0.4 * sin(t)) + wobble * 0.45) * uDrift * uLoose * (1.0 - vNear);

    // Spread the points apart around the cursor, like a magnifying lens, so
    // the gaps between them grow as fast as the points do. Inside the reach
    // the spacing at each distance grows by the same factor as the size
    // there; beyond it the extra spacing tapers back to nothing.
    float k = ${NEAR_GROW.toFixed(2)} * on;
    float R = uNearRadius;
    float x = clamp(d / R, 0.0, 1.0);
    float spread = d <= R
      ? k * R * (x - x * x * x + 0.5 * x * x * x * x)
      : 0.5 * k * R * (1.0 - smoothstep(R, R * (1.0 + ${SPREAD_FALLOFF.toFixed(1)}), d));
    p += perp / max(d, 1e-6) * spread;

    // Where the points sit closer together than their size (the face), the
    // ones that would crowd their neighbours fade out near the cursor, so the
    // ones left are separate dots with clear gaps rather than a solid ball.
    float show = aKeep > 0.5 ? 1.0 : 1.0 - smoothstep(0.08, 0.4, vNear);

    // One colour for every point, with light shading by which way the surface
    // faces, so features like the nose, eyes and glasses still read.
    vec3 n = normalize(normalMatrix * aNormal);
    vShade = 0.72 + 0.28 * abs(n.z);

    // Staggered reveal so the dissolve shimmers in rather than popping.
    float start = aSeed * 0.55;
    float r = smoothstep(start, start + 0.45, uReveal);
    vAlpha = r * show;

    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mv;
    float sizeJitter = 0.8 + 0.4 * fract(aSeed * 17.31);
    // Points near the cursor also grow, up to (1 + NEAR_GROW) times their size
    // right under it, tapering off with distance, so the closest are biggest.
    float grow = 1.0 + vNear * ${NEAR_GROW.toFixed(2)};
    gl_PointSize = uSize * uScale * sizeJitter * (0.6 + 0.4 * r) * grow * show / max(-mv.z, 1e-4);
  }
`;

const fragmentShader = /* glsl */ `
  uniform vec3 uColor;
  uniform vec3 uAccent;

  varying float vAlpha;
  varying float vShade;
  varying float vNear;

  void main() {
    vec2 c = gl_PointCoord - 0.5;
    float d = length(c);
    if (d > 0.5) discard;
    // Near the cursor a point turns into a crisp, solid dot (hard edge, full
    // opacity) in a deeper, richer blue; further away it blends back to the
    // usual soft light-blue point. No glow or brightening.
    float edge = mix(0.3, 0.44, vNear);
    float soft = 1.0 - smoothstep(edge, 0.5, d);
    vec3 base = uColor * vShade;
    vec3 accent = uAccent * (0.88 + 0.12 * vShade);
    vec3 col = mix(base, accent, vNear);
    float alpha = vAlpha * soft;
    gl_FragColor = vec4(col, alpha);
    // Same tone mapping and output colour space as the lit mesh.
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

function poseMesh(mesh: THREE.Mesh, out: Float32Array, v: THREE.Vector3, used: Uint32Array | null = null) {
  const count = used ? used.length : mesh.geometry.attributes.position.count;
  for (let k = 0; k < count; k++) {
    const i = used ? used[k] : k;
    mesh.getVertexPosition(i, v);
    v.applyMatrix4(mesh.matrixWorld);
    out[i * 3] = v.x;
    out[i * 3 + 1] = v.y;
    out[i * 3 + 2] = v.z;
  }
}

function buildParticles(model: THREE.Object3D, count: number): ParticleData | null {
  model.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(model);
  const height = box.max.y - box.min.y;
  const cutoff = box.min.y + height * VISIBLE_FROM;

  const meshes: SampledMesh[] = [];
  model.traverse((node) => {
    const mesh = node as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry?.index || !mesh.geometry.attributes.position) return;
    const posed = new Float32Array(mesh.geometry.attributes.position.count * 3);
    meshes.push({ mesh, posed, used: null });
  });
  if (!meshes.length) return null;

  const v = new THREE.Vector3();
  meshes.forEach((m) => poseMesh(m.mesh, m.posed, v));

  // Area-weighted triangle table over the visible part of the body, with the
  // face, eyes and glasses weighted up so they come out sharper.
  const triMesh: number[] = [];
  const triIdx: number[] = [];
  const cdf: number[] = [];
  let total = 0;
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  meshes.forEach((m, slot) => {
    const index = m.mesh.geometry.index!;
    const mat = (Array.isArray(m.mesh.material) ? m.mesh.material[0] : m.mesh.material) as THREE.Material;
    const weight = DETAIL_PART.test(m.mesh.name) || DETAIL_PART.test(mat.name || '') ? DETAIL_WEIGHT : 1;
    const p = m.posed;
    for (let i = 0; i < index.count; i += 3) {
      const ia = index.getX(i);
      const ib = index.getX(i + 1);
      const ic = index.getX(i + 2);
      a.fromArray(p, ia * 3);
      b.fromArray(p, ib * 3);
      c.fromArray(p, ic * 3);
      if ((a.y + b.y + c.y) / 3 < cutoff) continue;
      const area = b.clone().sub(a).cross(c.clone().sub(a)).length() * 0.5 * weight;
      if (area <= 0) continue;
      total += area;
      triMesh.push(slot);
      triIdx.push(ia, ib, ic);
      cdf.push(total);
    }
  });
  if (!cdf.length) return null;

  const tri = new Uint32Array(count * 4);
  const bary = new Float32Array(count * 3);
  const dirs = new Float32Array(count * 3);
  const seeds = new Float32Array(count);

  for (let i = 0; i < count; i++) {
    const r = Math.random() * total;
    let lo = 0;
    let hi = cdf.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cdf[mid] < r) lo = mid + 1;
      else hi = mid;
    }
    const slot = triMesh[lo];
    const ia = triIdx[lo * 3];
    const ib = triIdx[lo * 3 + 1];
    const ic = triIdx[lo * 3 + 2];
    let u = Math.random();
    let w = Math.random();
    if (u + w > 1) {
      u = 1 - u;
      w = 1 - w;
    }
    const s = 1 - u - w;
    tri.set([slot, ia, ib, ic], i * 4);
    bary.set([s, u, w], i * 3);

    v.randomDirection();
    dirs.set([v.x, v.y, v.z], i * 3);
    seeds[i] = Math.random();
  }

  // Remember which vertices each mesh's particles use, so the per-frame
  // re-pose skips the rest of the mesh.
  const usedSets = meshes.map(() => new Set<number>());
  for (let i = 0; i < count; i++) {
    const set = usedSets[tri[i * 4]];
    set.add(tri[i * 4 + 1]);
    set.add(tri[i * 4 + 2]);
    set.add(tri[i * 4 + 3]);
  }
  meshes.forEach((m, slot) => {
    m.used = Uint32Array.from(usedSets[slot]);
  });

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(count * 3), 3));
  geometry.setAttribute('aNormal', new THREE.BufferAttribute(new Float32Array(count * 3), 3));
  geometry.setAttribute('aDir', new THREE.BufferAttribute(dirs, 3));
  geometry.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1));
  geometry.setAttribute('aKeep', new THREE.BufferAttribute(new Float32Array(count), 1));

  const data: ParticleData = {
    meshes,
    tri,
    bary,
    geometry,
    count,
    hitStride: Math.max(1, Math.floor(count / HIT_TEST_POINTS)),
    snapshotInverse: new THREE.Matrix4().copy(model.matrixWorld).invert(),
  };
  writePositions(data);
  pickSpacedSubset(data, height * POINT_SIZE * KEEP_SPACING);
  return data;
}

/**
 * Marks an evenly spread subset of the points (seen from the front) that are
 * at least `minGap` apart, visiting the points in random order and keeping
 * each one that has no kept point that close. Points in sparse areas are all
 * kept; in dense areas (the face) only about one in a few is. Done once, on
 * the resting pose; the cursor fades out the rest near it.
 */
function pickSpacedSubset(data: ParticleData, minGap: number) {
  const pos = (data.geometry.attributes.position as THREE.BufferAttribute).array as Float32Array;
  const attr = data.geometry.attributes.aKeep as THREE.BufferAttribute;
  const keep = attr.array as Float32Array;
  const cells = new Map<string, number[]>();
  const key = (x: number, y: number) => `${x},${y}`;
  const r2 = minGap * minGap;
  // The seeds are random, so sorting by them gives a random visiting order.
  const seeds = (data.geometry.attributes.aSeed as THREE.BufferAttribute).array as Float32Array;
  const order = Array.from({ length: data.count }, (_, i) => i).sort((a, b) => seeds[a] - seeds[b]);
  for (const i of order) {
    const x = pos[i * 3];
    const y = pos[i * 3 + 1];
    const cx = Math.floor(x / minGap);
    const cy = Math.floor(y / minGap);
    let clear = true;
    for (let dx = -1; dx <= 1 && clear; dx++)
      for (let dy = -1; dy <= 1 && clear; dy++) {
        const list = cells.get(key(cx + dx, cy + dy));
        if (!list) continue;
        for (const j of list) {
          const ex = pos[j * 3] - x;
          const ey = pos[j * 3 + 1] - y;
          if (ex * ex + ey * ey < r2) {
            clear = false;
            break;
          }
        }
      }
    keep[i] = clear ? 1 : 0;
    if (clear) {
      const k = key(cx, cy);
      const list = cells.get(k);
      if (list) list.push(i);
      else cells.set(k, [i]);
    }
  }
  attr.needsUpdate = true;
}

/** Re-poses the source meshes and moves every particle onto the current surface. */
function snapshot(model: THREE.Object3D, data: ParticleData) {
  model.updateMatrixWorld(true);
  data.snapshotInverse.copy(model.matrixWorld).invert();
  const v = new THREE.Vector3();
  data.meshes.forEach((m) => {
    if (!m.used || m.used.length) poseMesh(m.mesh, m.posed, v, m.used);
  });
  writePositions(data);
}

function writePositions(data: ParticleData) {
  const attr = data.geometry.attributes.position as THREE.BufferAttribute;
  const out = attr.array as Float32Array;
  const normalAttr = data.geometry.attributes.aNormal as THREE.BufferAttribute;
  const nOut = normalAttr.array as Float32Array;
  const { tri, bary, meshes } = data;
  for (let i = 0; i < data.count; i++) {
    const p = meshes[tri[i * 4]].posed;
    const ia = tri[i * 4 + 1] * 3;
    const ib = tri[i * 4 + 2] * 3;
    const ic = tri[i * 4 + 3] * 3;
    const s = bary[i * 3];
    const u = bary[i * 3 + 1];
    const w = bary[i * 3 + 2];
    out[i * 3] = p[ia] * s + p[ib] * u + p[ic] * w;
    out[i * 3 + 1] = p[ia + 1] * s + p[ib + 1] * u + p[ic + 1] * w;
    out[i * 3 + 2] = p[ia + 2] * s + p[ib + 2] * u + p[ic + 2] * w;
    // Face normal of the posed triangle, for the light shading in the shader.
    const e1x = p[ib] - p[ia];
    const e1y = p[ib + 1] - p[ia + 1];
    const e1z = p[ib + 2] - p[ia + 2];
    const e2x = p[ic] - p[ia];
    const e2y = p[ic + 1] - p[ia + 1];
    const e2z = p[ic + 2] - p[ia + 2];
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const len = Math.hypot(nx, ny, nz) || 1;
    nOut[i * 3] = nx / len;
    nOut[i * 3 + 1] = ny / len;
    nOut[i * 3 + 2] = nz / len;
  }
  attr.needsUpdate = true;
  normalAttr.needsUpdate = true;
}

/** True if the ray passes within `radius` of any of the sampled hit-test points. */
function rayHitsShape(ray: THREE.Ray, data: ParticleData, radius: number) {
  const pos = (data.geometry.attributes.position as THREE.BufferAttribute).array as Float32Array;
  const r2 = radius * radius;
  const p = new THREE.Vector3();
  for (let i = 0; i < data.count; i += data.hitStride) {
    p.fromArray(pos, i * 3);
    if (ray.distanceSqToPoint(p) < r2) return true;
  }
  return false;
}

export default function AvatarParticles({ model, pointerRef }: AvatarParticlesProps) {
  const { camera, gl, size } = useThree();
  const [data, setData] = useState<ParticleData | null>(null);

  const heightRef = useRef(1);
  const progressRef = useRef(0);
  const hoverRef = useRef(false);
  const lastInsideRef = useRef(-Infinity);
  const tapUntilRef = useRef(-Infinity);
  const pendingTapRef = useRef<PointerPosition | null>(null);
  const mouseActiveRef = useRef(false);
  const hitRefreshRef = useRef(0);
  const raycasterRef = useRef(new THREE.Raycaster());
  const ndcRef = useRef(new THREE.Vector2());
  const pointsRef = useRef<THREE.Points>(null);
  const nearOnRef = useRef(0);

  const reducedMotion = useMemo(
    () => typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches,
    []
  );

  const material = useMemo(
    () =>
      new THREE.ShaderMaterial({
        vertexShader,
        fragmentShader,
        transparent: true,
        depthWrite: false,
        uniforms: {
          uTime: { value: 0 },
          uReveal: { value: 0 },
          uLoose: { value: 0 },
          uDrift: { value: 0 },
          uSize: { value: 0.003 },
          uScale: { value: 1 },
          uRayOrigin: { value: new THREE.Vector3() },
          uRayDir: { value: new THREE.Vector3(0, 0, -1) },
          uNearRadius: { value: 0.05 },
          uNearOn: { value: 0 },
          uColor: { value: PARTICLE_COLOR.clone() },
          uAccent: { value: ACCENT_COLOR.clone() },
        },
      }),
    []
  );

  useLayoutEffect(() => {
    const coarse = window.matchMedia?.('(pointer: coarse)').matches || window.innerWidth < 768;
    const built = buildParticles(model, coarse ? PARTICLE_COUNT_MOBILE : PARTICLE_COUNT_DESKTOP);
    const box = new THREE.Box3().setFromObject(model);
    heightRef.current = Math.max(box.max.y - box.min.y, 1e-3);
    setData(built);
    return () => {
      built?.geometry.dispose();
    };
  }, [model]);

  useEffect(() => () => material.dispose(), [material]);

  // Mouse/pen hover is tracked through the same window-level pointer as
  // AvatarModel (the hero canvas is pointer-events: none so the glass cards
  // above it stay clickable). Touch gets a tap instead, since there's no hover.
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      mouseActiveRef.current = e.pointerType !== 'touch';
    };
    const onDown = (e: PointerEvent) => {
      if (e.pointerType === 'touch') {
        mouseActiveRef.current = false;
        pendingTapRef.current = { x: e.clientX, y: e.clientY };
      }
    };
    const onLeaveWindow = (e: MouseEvent) => {
      if (!e.relatedTarget) mouseActiveRef.current = false;
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerdown', onDown);
    document.addEventListener('mouseout', onLeaveWindow);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerdown', onDown);
      document.removeEventListener('mouseout', onLeaveWindow);
    };
  }, []);

  useFrame((state, delta) => {
    if (!data) return;
    const t = state.clock.getElapsedTime();
    const height = heightRef.current;
    const rect = gl.domElement.getBoundingClientRect();
    const raycaster = raycasterRef.current;

    const setRay = (p: PointerPosition) => {
      ndcRef.current.x = ((p.x - rect.left) / rect.width) * 2 - 1;
      ndcRef.current.y = -((p.y - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(ndcRef.current, camera);
    };
    const hitRadius = height * 0.012;

    // While the mesh is showing, keep the hit-test shape in step with the
    // avatar's live pose (head tracking, blinking) a few times a second.
    if (progressRef.current === 0 && mouseActiveRef.current) {
      hitRefreshRef.current -= delta;
      if (hitRefreshRef.current <= 0) {
        hitRefreshRef.current = HIT_REFRESH_SECONDS;
        snapshot(model, data);
      }
    }

    // Hover (mouse / pen).
    const pointer = pointerRef.current;
    let inside = false;
    if (pointer && mouseActiveRef.current) {
      setRay(pointer);
      // Once dissolved, the points drift a little, so be a little more generous.
      inside = rayHitsShape(raycaster.ray, data, hitRadius * (progressRef.current > 0 ? 1.8 : 1));
    }
    if (inside) lastInsideRef.current = t;
    hoverRef.current = t - lastInsideRef.current < LEAVE_DELAY_SECONDS;

    // Tap (touch).
    const tap = pendingTapRef.current;
    if (tap) {
      pendingTapRef.current = null;
      if (progressRef.current === 0) snapshot(model, data);
      setRay(tap);
      if (rayHitsShape(raycaster.ray, data, hitRadius * 1.4)) tapUntilRef.current = t + TAP_HOLD_SECONDS;
    }

    const wantParticles = hoverRef.current || t < tapUntilRef.current;
    const prev = progressRef.current;
    const next = wantParticles
      ? Math.min(1, prev + delta * DISSOLVE_SPEED)
      : Math.max(0, prev - delta * REFORM_SPEED);
    progressRef.current = next;
    // While the points show, lay them on the model's live pose every frame,
    // so they follow the cursor (head and eye tracking), blink and breathe
    // just like the solid model.
    if (next > 0) snapshot(model, data);

    // Points fade in over the mesh first; the mesh hides once most are in,
    // then the points loosen into their drifting cloud.
    const reveal = THREE.MathUtils.smoothstep(next, 0, 0.6);
    const loose = THREE.MathUtils.smoothstep(next, 0.45, 1);
    model.visible = next < 0.45;
    const points = pointsRef.current;
    if (points) {
      points.visible = next > 0;
      // The points are laid out in world space; cancel the parent transform.
      // (When re-posed this frame, this works out to the identity in world.)
      model.updateMatrix();
      points.matrix.multiplyMatrices(model.matrix, data.snapshotInverse);
    }

    const u = material.uniforms;
    u.uTime.value = t;
    u.uReveal.value = reveal;
    u.uLoose.value = loose;
    u.uDrift.value = reducedMotion ? 0 : height * 0.007;
    u.uSize.value = height * POINT_SIZE;
    const persp = camera as THREE.PerspectiveCamera;
    u.uScale.value = (size.height * state.viewport.dpr) / (2 * Math.tan(THREE.MathUtils.degToRad(persp.fov) / 2));
    u.uNearRadius.value = height * 0.03;
    // Ease the cursor's effect (the accent look and the growth) in and out
    // rather than switching it, so points change back smoothly when the
    // cursor leaves. The last cursor ray is kept while it fades.
    const nearTarget = pointer && mouseActiveRef.current && next > 0 ? 1 : 0;
    if (nearTarget) {
      setRay(pointer!);
      (u.uRayOrigin.value as THREE.Vector3).copy(raycaster.ray.origin);
      (u.uRayDir.value as THREE.Vector3).copy(raycaster.ray.direction);
    }
    nearOnRef.current += (nearTarget - nearOnRef.current) * Math.min(1, delta * NEAR_EASE);
    u.uNearOn.value = nearOnRef.current;
  });

  if (!data) return null;
  return (
    <points
      ref={pointsRef}
      geometry={data.geometry}
      material={material}
      frustumCulled={false}
      matrixAutoUpdate={false}
      renderOrder={1}
      visible={false}
    />
  );
}
