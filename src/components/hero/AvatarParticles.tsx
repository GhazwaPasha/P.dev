import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import type { PointerPosition } from './AvatarModel';

/**
 * Hover-to-particles effect for the hero avatar.
 *
 * The avatar renders as the normal mesh until the cursor touches it. On touch
 * it dissolves into a cloud of points that keeps the avatar's exact shape and
 * colours (sampled from its own skinned, posed surface and textures), drifts
 * gently, and parts around the cursor. When the cursor leaves, the points
 * settle back onto the surface and the mesh takes over again.
 *
 * Touch screens have no hover, so a tap on the avatar plays the same effect
 * for a couple of seconds and then reforms.
 *
 * While the particles are showing, `frozenRef` is set so AvatarModel pauses
 * its idle/head-tracking animation; that keeps the mesh in the exact pose the
 * points were sampled from, so the hand-back to the mesh is seamless.
 */

interface AvatarParticlesProps {
  model: THREE.Object3D;
  pointerRef: MutableRefObject<PointerPosition | null>;
  frozenRef: MutableRefObject<boolean>;
}

/** Points sampled across the visible part of the avatar (desktop / touch). */
const PARTICLE_COUNT_DESKTOP = 26000;
const PARTICLE_COUNT_MOBILE = 14000;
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
/** Soft blue tint mixed into the particle colours (matches --color-accent). */
const GLOW_COLOR = new THREE.Color('#5b8def');

interface SampledMesh {
  mesh: THREE.Mesh;
  posed: Float32Array;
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
  uniform float uPushRadius;
  uniform float uPushOn;

  attribute vec3 aColor;
  attribute vec3 aDir;
  attribute float aSeed;

  varying vec3 vColor;
  varying float vAlpha;

  void main() {
    vec3 p = position;

    // Gentle per-particle drift; zero at uLoose = 0 so the dissolve starts
    // exactly on the mesh surface.
    float t = uTime * 0.9 + aSeed * 6.2831;
    vec3 wobble = vec3(
      sin(t * 1.3 + aSeed * 11.0),
      cos(t * 1.1 + aSeed * 7.0),
      sin(t * 0.8 + aSeed * 3.0)
    );
    p += (aDir * (0.6 + 0.4 * sin(t)) + wobble * 0.45) * uDrift * uLoose;

    // Part the cloud around the cursor's ray.
    vec3 toP = p - uRayOrigin;
    vec3 closest = uRayOrigin + uRayDir * dot(toP, uRayDir);
    vec3 away = p - closest;
    float d = length(away);
    float push = (1.0 - smoothstep(0.0, uPushRadius, d)) * uPushOn * uLoose;
    p += (away / max(d, 1e-5)) * push * uPushRadius * 0.7;

    // Staggered reveal so the dissolve shimmers in rather than popping.
    float start = aSeed * 0.55;
    float r = smoothstep(start, start + 0.45, uReveal);
    vAlpha = r;
    vColor = aColor;

    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mv;
    float sizeJitter = 0.65 + 0.7 * fract(aSeed * 17.31);
    gl_PointSize = uSize * uScale * sizeJitter * (0.6 + 0.4 * r) / max(-mv.z, 1e-4);
  }
`;

const fragmentShader = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;

  void main() {
    vec2 c = gl_PointCoord - 0.5;
    float d = length(c);
    if (d > 0.5) discard;
    float soft = 1.0 - smoothstep(0.25, 0.5, d);
    gl_FragColor = vec4(vColor, vAlpha * soft);
    // Same tone mapping and output colour space as the lit mesh, so the
    // points match its colours instead of looking washed out or oversaturated.
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

/** Reads a texture's pixels once (downscaled) so particles can copy its colours. */
const pixelCache = new WeakMap<object, { data: Uint8ClampedArray; w: number; h: number } | null>();
function readPixels(texture: THREE.Texture | null | undefined) {
  const image = texture?.image as (CanvasImageSource & { width: number; height: number }) | undefined;
  if (!image || !image.width || !image.height) return null;
  if (pixelCache.has(image)) return pixelCache.get(image) ?? null;
  let result: { data: Uint8ClampedArray; w: number; h: number } | null = null;
  try {
    const scale = Math.min(1, 512 / Math.max(image.width, image.height));
    const w = Math.max(1, Math.round(image.width * scale));
    const h = Math.max(1, Math.round(image.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (ctx) {
      ctx.drawImage(image, 0, 0, w, h);
      result = { data: ctx.getImageData(0, 0, w, h).data, w, h };
    }
  } catch {
    result = null;
  }
  pixelCache.set(image, result);
  return result;
}

function poseMesh(mesh: THREE.Mesh, out: Float32Array, v: THREE.Vector3) {
  const count = mesh.geometry.attributes.position.count;
  for (let i = 0; i < count; i++) {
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
    meshes.push({ mesh, posed });
  });
  if (!meshes.length) return null;

  const v = new THREE.Vector3();
  meshes.forEach((m) => poseMesh(m.mesh, m.posed, v));

  // Area-weighted triangle table over the visible part of the body. Mostly
  // transparent materials (the glasses' lenses) get proportionally fewer points.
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
    const weight = mat.transparent ? Math.max(mat.opacity, 0.15) : 1;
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
  const colors = new Float32Array(count * 3);
  const dirs = new Float32Array(count * 3);
  const seeds = new Float32Array(count);
  const color = new THREE.Color();
  const texel = new THREE.Color();
  const glowMix = 0.18;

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

    // Colour: the material's base colour times its texture at this point.
    const mesh = meshes[slot].mesh;
    const mat = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as THREE.MeshStandardMaterial;
    // Working in linear space, like the mesh's own shading.
    color.set(1, 1, 1);
    if (mat.color) color.copy(mat.color);
    const uvAttr = mesh.geometry.attributes.uv as THREE.BufferAttribute | undefined;
    const pixels = uvAttr ? readPixels(mat.map) : null;
    if (uvAttr && pixels) {
      let tu = uvAttr.getX(ia) * s + uvAttr.getX(ib) * u + uvAttr.getX(ic) * w;
      let tv = uvAttr.getY(ia) * s + uvAttr.getY(ib) * u + uvAttr.getY(ic) * w;
      tu -= Math.floor(tu);
      tv -= Math.floor(tv);
      if (mat.map?.flipY) tv = 1 - tv;
      const px = Math.min(pixels.w - 1, Math.floor(tu * pixels.w));
      const py = Math.min(pixels.h - 1, Math.floor(tv * pixels.h));
      const o = (py * pixels.w + px) * 4;
      // Texture pixels are sRGB; setRGB converts them to the working space.
      texel.setRGB(pixels.data[o] / 255, pixels.data[o + 1] / 255, pixels.data[o + 2] / 255, THREE.SRGBColorSpace);
      color.multiply(texel);
    }
    color.lerp(GLOW_COLOR, glowMix);
    colors.set([Math.min(1, color.r * 1.12), Math.min(1, color.g * 1.12), Math.min(1, color.b * 1.12)], i * 3);

    v.randomDirection();
    dirs.set([v.x, v.y, v.z], i * 3);
    seeds[i] = Math.random();
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(count * 3), 3));
  geometry.setAttribute('aColor', new THREE.BufferAttribute(colors, 3));
  geometry.setAttribute('aDir', new THREE.BufferAttribute(dirs, 3));
  geometry.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1));

  const data: ParticleData = {
    meshes,
    tri,
    bary,
    geometry,
    count,
    hitStride: Math.max(1, Math.floor(count / HIT_TEST_POINTS)),
  };
  writePositions(data);
  return data;
}

/** Re-poses the source meshes and moves every particle onto the current surface. */
function snapshot(model: THREE.Object3D, data: ParticleData) {
  model.updateMatrixWorld(true);
  const v = new THREE.Vector3();
  data.meshes.forEach((m) => poseMesh(m.mesh, m.posed, v));
  writePositions(data);
}

function writePositions(data: ParticleData) {
  const attr = data.geometry.attributes.position as THREE.BufferAttribute;
  const out = attr.array as Float32Array;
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
  }
  attr.needsUpdate = true;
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

export default function AvatarParticles({ model, pointerRef, frozenRef }: AvatarParticlesProps) {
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
          uPushRadius: { value: 0.05 },
          uPushOn: { value: 0 },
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
      // Once dissolved, the points drift and part, so be a little more generous.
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
    if (wantParticles && prev === 0) {
      // Start of a dissolve: freeze the mesh and lay the points on its pose.
      frozenRef.current = true;
      snapshot(model, data);
    }
    const next = wantParticles
      ? Math.min(1, prev + delta * DISSOLVE_SPEED)
      : Math.max(0, prev - delta * REFORM_SPEED);
    progressRef.current = next;
    if (next === 0) frozenRef.current = false;

    // Points fade in over the mesh first; the mesh hides once most are in,
    // then the points loosen into their drifting cloud.
    const reveal = THREE.MathUtils.smoothstep(next, 0, 0.6);
    const loose = THREE.MathUtils.smoothstep(next, 0.45, 1);
    model.visible = next < 0.45;
    if (pointsRef.current) pointsRef.current.visible = next > 0;

    const u = material.uniforms;
    u.uTime.value = t;
    u.uReveal.value = reveal;
    u.uLoose.value = loose;
    u.uDrift.value = reducedMotion ? 0 : height * 0.007;
    u.uSize.value = height * 0.002;
    const persp = camera as THREE.PerspectiveCamera;
    u.uScale.value = (size.height * state.viewport.dpr) / (2 * Math.tan(THREE.MathUtils.degToRad(persp.fov) / 2));
    u.uPushRadius.value = height * 0.035;
    if (pointer && mouseActiveRef.current && next > 0) {
      setRay(pointer);
      (u.uRayOrigin.value as THREE.Vector3).copy(raycaster.ray.origin);
      (u.uRayDir.value as THREE.Vector3).copy(raycaster.ray.direction);
      u.uPushOn.value = reducedMotion ? 0 : 1;
    } else {
      u.uPushOn.value = 0;
    }
  });

  if (!data) return null;
  return (
    <points
      ref={pointsRef}
      geometry={data.geometry}
      material={material}
      frustumCulled={false}
      renderOrder={1}
      visible={false}
    />
  );
}
