import * as THREE from 'three';
import { Reflector } from 'three/addons/objects/Reflector.js';
import { makeLeafTexture, makeGrassTexture, makeNeedleTexture, makeNoiseTexture, makeCausticTexture } from './textures.js';

// ---------- Deterministic value noise (for terrain) ----------
function hash2(x, y) {
  let h = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
  return h - Math.floor(h);
}

function smooth(t) { return t * t * (3 - 2 * t); }

function valueNoise(x, y) {
  const xi = Math.floor(x), yi = Math.floor(y);
  const xf = x - xi, yf = y - yi;
  const a = hash2(xi, yi), b = hash2(xi + 1, yi);
  const c = hash2(xi, yi + 1), d = hash2(xi + 1, yi + 1);
  const u = smooth(xf), v = smooth(yf);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

function fbm(x, y, octaves = 4, lacunarity = 2, gain = 0.5) {
  let amp = 1, freq = 1, sum = 0, norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += amp * valueNoise(x * freq, y * freq);
    norm += amp;
    amp *= gain;
    freq *= lacunarity;
  }
  return sum / norm; // 0..1
}

// Ridged multifractal noise — sharp crests, good for mountains
function ridged(x, y, octaves = 5) {
  let amp = 0.5, freq = 1, sum = 0;
  for (let i = 0; i < octaves; i++) {
    const n = 1 - Math.abs(valueNoise(x * freq, y * freq) * 2 - 1);
    sum += n * n * amp;
    amp *= 0.5;
    freq *= 2.1;
  }
  return sum; // roughly 0..1
}

// ---------- Race circuit: defined FIRST, terrain is built around it ----------
// Clean circular lap — the barrier walls + rings are generated from this.
const CIRCUIT_RADIUS = 300;
const CIRCUIT = [];
for (let i = 0; i < 16; i++) {
  const a = (i / 16) * Math.PI * 2;
  CIRCUIT.push([Math.cos(a) * CIRCUIT_RADIUS, Math.sin(a) * CIRCUIT_RADIUS]);
}
const roadCurve = new THREE.CatmullRomCurve3(
  CIRCUIT.map(([x, z]) => new THREE.Vector3(x, 0, z)), true, 'catmullrom', 0.5
);
const ROAD_N = 700;

// gentle rolling base terrain (no big hills — the road is the focus)
function baseHeight(x, z) {
  const cont = fbm(x * 0.004 + 100, z * 0.004 + 100, 4);
  const hills = fbm(x * 0.02 + 500, z * 0.02 + 500, 3);
  const detail = fbm(x * 0.08, z * 0.08, 3);
  let h = 5 + (cont - 0.5) * 16 + (hills - 0.5) * 7 + (detail - 0.5) * 2.2;
  // rim mountains on all 4 sides — natural impassable border
  const r = Math.max(Math.abs(x), Math.abs(z));
  const rim = THREE.MathUtils.smoothstep(r, 415, 470);
  h += rim * (18 + ridged(x * 0.02 + 77, z * 0.02 + 77, 4) * 40);
  return h;
}

// road elevation profile, smoothed along the loop so the road stays drivable
export const roadSamples = [];
for (let i = 0; i < ROAD_N; i++) {
  const p = roadCurve.getPointAt(i / ROAD_N);
  roadSamples.push({ x: p.x, z: p.z, h: baseHeight(p.x, p.z) });
}
for (let pass = 0; pass < 3; pass++) {
  const prev = roadSamples.map(s => s.h);
  for (let i = 0; i < ROAD_N; i++) {
    roadSamples[i].h = (prev[(i - 1 + ROAD_N) % ROAD_N] + prev[i] * 2 + prev[(i + 1) % ROAD_N]) / 4;
  }
}

// 10 race gates evenly spaced along the road
const GATE_N = 10;
export const gatePositions = [];
for (let i = 0; i < GATE_N; i++) {
  const s = roadSamples[Math.floor((i * ROAD_N) / GATE_N)];
  gatePositions.push({ x: s.x, z: s.z });
}

// spatial hash over road samples → fast nearest-road queries
const ROAD_CELL = 32;
const roadGrid = new Map();
roadSamples.forEach((s, i) => {
  const key = `${Math.floor(s.x / ROAD_CELL)},${Math.floor(s.z / ROAD_CELL)}`;
  let arr = roadGrid.get(key);
  if (!arr) roadGrid.set(key, arr = []);
  arr.push(i);
});
function roadInfo(x, z) {
  const cx = Math.floor(x / ROAD_CELL), cz = Math.floor(z / ROAD_CELL);
  let bd = 1e9, bh = 0, bx = 0, bz = 0;
  for (let ix = cx - 1; ix <= cx + 1; ix++) {
    for (let iz = cz - 1; iz <= cz + 1; iz++) {
      const arr = roadGrid.get(`${ix},${iz}`);
      if (!arr) continue;
      for (const i of arr) {
        const s = roadSamples[i];
        const dx = s.x - x, dz = s.z - z, d2 = dx * dx + dz * dz;
        if (d2 < bd) { bd = d2; bh = s.h; bx = s.x; bz = s.z; }
      }
    }
  }
  if (bd > 1600) return null; // >40 units from road → no influence
  return { d: Math.sqrt(bd), h: bh, rx: bx, rz: bz };
}

// public query: nearest road point + distance, for hard boundary clamps
export function nearestRoad(x, z) {
  return roadInfo(x, z);
}

// ---------- Terrain height function (shared by visuals + gameplay) ----------
export function heightAt(x, z) {
  let h = baseHeight(x, z);
  const ri = roadInfo(x, z);
  if (ri) {
    // flat track bed within ~9 units (asphalt+kerbs+runoff), blend out to ~30
    const t = 1 - THREE.MathUtils.smoothstep(ri.d, 9, 30);
    h = h * (1 - t) + ri.h * t;
  }
  return h;
}

// ---------- Colors per biome ----------
const cSand = new THREE.Color(0xd9c08a);
const cGrass = new THREE.Color(0x4a8f3c);
const cGrass2 = new THREE.Color(0x679a45);
const cForest = new THREE.Color(0x2f6b33);
const cRock = new THREE.Color(0x7a7a72);
const cSnow = new THREE.Color(0xf2f4f6);
const cDeepSand = new THREE.Color(0xb8a06a);
const tmpColor = new THREE.Color();

function biomeColor(h, x, z, out) {
  if (h < 0.4) {
    out.copy(cDeepSand).lerp(cSand, THREE.MathUtils.clamp(h / 0.4 + 0.5, 0, 1));
  } else if (h < 7) {
    // beach → grass transition
    const t = (h - 0.4) / 6.6;
    out.copy(cSand).lerp(cGrass, t);
  } else if (h < 15) {
    // grasslands with patchy variation
    const patch = fbm(x * 0.05 + 700, z * 0.05 + 700, 2);
    out.copy(cGrass).lerp(cGrass2, patch);
    // forest tint on some patches
    const forest = THREE.MathUtils.smoothstep(fbm(x * 0.03 + 300, z * 0.03 + 300, 2), 0.55, 0.7);
    out.lerp(cForest, forest * 0.7);
  } else if (h < 26) {
    out.copy(cGrass2).lerp(cRock, (h - 15) / 11);
  } else if (h < 40) {
    out.copy(cRock);
  } else {
    out.copy(cRock).lerp(cSnow, THREE.MathUtils.clamp((h - 40) / 14, 0, 1));
  }
  return out;
}

// ---------- Build terrain mesh + props ----------
export function buildTerrain(scene) {
  const SIZE = 1000, SEG = 300;
  const geo = new THREE.PlaneGeometry(SIZE, SIZE, SEG, SEG);
  geo.rotateX(-Math.PI / 2);

  const pos = geo.attributes.position;
  const colors = new Float32Array(pos.count * 3);

  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), z = pos.getZ(i);
    const h = heightAt(x, z);
    pos.setY(i, h);
    biomeColor(h, x, z, tmpColor);
    colors[i * 3] = tmpColor.r;
    colors[i * 3 + 1] = tmpColor.g;
    colors[i * 3 + 2] = tmpColor.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.computeVertexNormals();

  const terrain = new THREE.Mesh(
    geo,
    new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, metalness: 0 })
  );
  terrain.receiveShadow = true;
  scene.add(terrain);

  // water: real-time planar reflection (mirror) at sea level
  const water = new Reflector(new THREE.PlaneGeometry(SIZE * 2, SIZE * 2), {
    clipBias: 0.003,
    textureWidth: 512,
    textureHeight: 512,
    color: 0x9fb8c8, // blue-ish tint over the reflection
  });
  water.rotation.x = -Math.PI / 2;
  water.position.y = 0;
  scene.add(water);

  // semi-transparent blue tint over the mirror → reads as water, not chrome
  const waterTint = new THREE.Mesh(
    new THREE.PlaneGeometry(SIZE * 2, SIZE * 2),
    new THREE.MeshStandardMaterial({
      color: 0x2e6f9e, transparent: true, opacity: 0.45,
      roughness: 0.15, metalness: 0.2,
    })
  );
  waterTint.rotation.x = -Math.PI / 2;
  waterTint.position.y = 0.05;
  scene.add(waterTint);

  // ---- water FX: fresnel rim + scrolling caustic light ----
  // fresnel: sky reflection strengthens at grazing angles
  const fresnelMat = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false,
    uniforms: { uTime: { value: 0 } },
    vertexShader: /* glsl */`
      varying vec3 vViewDir;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vViewDir = cameraPosition - wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }`,
    fragmentShader: /* glsl */`
      varying vec3 vViewDir;
      uniform float uTime;
      void main() {
        vec3 V = normalize(vViewDir);
        float f = pow(1.0 - max(V.y, 0.0), 3.0);          // grazing → 1
        // faint moving ripple in the fresnel term
        f *= 0.85 + 0.15 * sin(V.x * 40.0 + uTime * 0.7) * sin(V.z * 37.0 - uTime * 0.5);
        vec3 col = mix(vec3(0.04, 0.13, 0.22), vec3(0.55, 0.75, 0.92), f);
        float a = 0.06 + f * 0.4;
        gl_FragColor = vec4(col, a);
      }`,
  });
  const fresnel = new THREE.Mesh(new THREE.PlaneGeometry(SIZE * 2, SIZE * 2), fresnelMat);
  fresnel.rotation.x = -Math.PI / 2;
  fresnel.position.y = 0.09;
  fresnel.renderOrder = 2;
  scene.add(fresnel);

  // two scrolling caustic layers → interference shimmer on the surface
  const causticTexA = makeCausticTexture();
  causticTexA.repeat.set(46, 46);
  const causticTexB = causticTexA.clone();
  causticTexB.needsUpdate = true;
  causticTexB.repeat.set(58, 58);
  causticTexB.offset.set(0.37, 0.61);
  const causticMatA = new THREE.MeshBasicMaterial({
    map: causticTexA, transparent: true, opacity: 0.14,
    blending: THREE.AdditiveBlending, depthWrite: false,
  });
  const causticMatB = new THREE.MeshBasicMaterial({
    map: causticTexB, transparent: true, opacity: 0.1,
    blending: THREE.AdditiveBlending, depthWrite: false,
  });
  const causticA = new THREE.Mesh(new THREE.PlaneGeometry(SIZE * 2, SIZE * 2), causticMatA);
  causticA.rotation.x = -Math.PI / 2;
  causticA.position.y = 0.13;
  causticA.renderOrder = 3;
  const causticB = causticA.clone();
  causticB.material = causticMatB;
  causticB.position.y = 0.15;
  causticB.renderOrder = 3;
  scene.add(causticA, causticB);

  const waterFx = { causticA: causticMatA, causticB: causticMatB, fresnelMat };

  const colliders = scatterProps(scene);
  const koi = addKoi(scene);
  return { terrain, water, waterTint, waterFx, colliders, koi };
}

// ---------- Koi fish swimming in circles under the lakes ----------
function addKoi(scene) {
  const koi = [];
  const palette = [0xff8c2e, 0xf2ede2, 0xffd23f, 0xe8543f, 0xff9ecf, 0x3f7fd6];

  // find deep-water spots for fish to swim in
  const spots = [];
  let tries = 0;
  while (spots.length < 10 && tries < 5000) {
    tries++;
    const x = (hash2(tries, 101) - 0.5) * 880;
    const z = (hash2(tries, 103) - 0.5) * 880;
    if (heightAt(x, z) < -1.5) spots.push({ x, z });
  }

  spots.forEach((s, i) => {
    const g = new THREE.Group();
    const col = palette[i % palette.length];
    const mat = new THREE.MeshStandardMaterial({ color: col, roughness: 0.55 });

    const body = new THREE.Mesh(new THREE.SphereGeometry(0.5, 10, 8), mat);
    body.scale.set(0.32, 0.38, 1.15); // elongated, nose toward +Z
    g.add(body);

    const tail = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.55, 0.5), mat);
    tail.position.set(0, 0, -0.85);
    g.add(tail);

    const fin = new THREE.Mesh(new THREE.ConeGeometry(0.18, 0.4, 4), mat);
    fin.rotation.x = Math.PI / 2;
    fin.position.set(0, 0.32, 0.1);
    fin.scale.set(1, 1, 0.4);
    g.add(fin);

    g.position.set(s.x, -0.5, s.z);
    scene.add(g);

    koi.push({
      g, tail,
      cx: s.x, cz: s.z,
      r: 5 + hash2(i * 7 + 1, 3) * 12,   // swim radius
      a: hash2(i * 11 + 2, 5) * Math.PI * 2,
      spd: 0.12 + hash2(i * 13 + 3, 7) * 0.15, // rad/s — slow lazy circles
      baseY: -0.45 - hash2(i * 17 + 4, 9) * 0.35,
      phase: hash2(i * 19 + 5, 11) * Math.PI * 2,
    });
  });
  return koi;
}

// ---------- Instanced props: grass, trees, rocks ----------
// All scattered props are rendered with InstancedMesh — one draw call each.
function scatterProps(scene) {
  const colliders = [];
  const dummy = new THREE.Object3D();

  const trunkGeo = new THREE.CylinderGeometry(0.22, 0.4, 1.6, 7);
  const rockGeo = new THREE.DodecahedronGeometry(1, 0);
  // shared grain texture → roughness/bump variation on rocks, bark, pebbles
  const grainTex = makeNoiseTexture({ size: 128, mean: 0.75, amp: 0.4, scale: 7, octaves: 5 });
  const trunkMat = new THREE.MeshStandardMaterial({
    color: 0x5d4028, roughness: 1,
    roughnessMap: grainTex, bumpMap: grainTex, bumpScale: 0.35,
  });
  const rockMat = new THREE.MeshStandardMaterial({
    color: 0x8a8a80, roughness: 1,
    roughnessMap: grainTex, bumpMap: grainTex, bumpScale: 0.3,
    envMapIntensity: 0.25, // faint sheen on wet-looking stone
  });

  const leafTex = makeLeafTexture();
  // sheen ≈ cheap subsurface scattering: soft retroreflective glow on foliage
  const leafMat = new THREE.MeshPhysicalMaterial({
    map: leafTex, alphaTest: 0.45, side: THREE.DoubleSide,
    sheen: 0.9, sheenRoughness: 0.55, sheenColor: new THREE.Color(0x9fe08a),
    emissive: 0x0d2408, emissiveIntensity: 0.5, // faint glow → soft bloom
    envMapIntensity: 0.4,
  });
  const needleTex = makeNeedleTexture();
  const needleMat = new THREE.MeshPhysicalMaterial({
    map: needleTex, alphaTest: 0.4, side: THREE.DoubleSide,
    sheen: 0.9, sheenRoughness: 0.55, sheenColor: new THREE.Color(0x9fe08a),
    emissive: 0x0d2408, emissiveIntensity: 0.5,
    envMapIntensity: 0.4,
  });
  const cardGeo = new THREE.PlaneGeometry(1, 1); // scaled per instance

  // single sparse grass card: two thin crossed quads, base at y=0
  const grassGeo = (() => {
    const positions = [], uvs = [];
    for (let k = 0; k < 2; k++) {
      const a = (k * Math.PI) / 2;
      const ca = Math.cos(a), sa = Math.sin(a);
      const hw = 0.16; // narrow → single clump, not a bush
      const quad = [
        [-hw * ca, 0, -hw * sa], [hw * ca, 0, hw * sa], [hw * ca, 0.9, hw * sa],
        [-hw * ca, 0, -hw * sa], [hw * ca, 0.9, hw * sa], [-hw * ca, 0.9, -hw * sa],
      ];
      const uvq = [0,0, 1,0, 1,1,  0,0, 1,1, 0,1];
      for (let i = 0; i < 6; i++) { positions.push(...quad[i]); uvs.push(uvq[i * 2], uvq[i * 2 + 1]); }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    g.computeVertexNormals();
    return g;
  })();
  const grassTex = makeGrassTexture();
  const grassMat = new THREE.MeshPhysicalMaterial({
    map: grassTex, alphaTest: 0.4, side: THREE.DoubleSide,
    sheen: 0.7, sheenRoughness: 0.6, sheenColor: new THREE.Color(0xa8e88a),
    envMapIntensity: 0.3,
  });

  const TREE_COUNT = 350, ROCK_COUNT = 120;

  // ---- gather placements first ----
  const trees = [], rocks = [], grass = [];
  let tries = 0;
  while (trees.length < TREE_COUNT && tries < 8000) {
    tries++;
    const x = (hash2(tries, 7) - 0.5) * 950;
    const z = (hash2(tries, 13) - 0.5) * 950;
    const h = heightAt(x, z);
    if (h < 3 || h > 16) continue;
    const ri = roadInfo(x, z);
    if (ri && ri.d < 15) continue; // keep the road clear
    // ~55% pine (needle sprays), ~45% oak (leaf blobs)
    const pine = hash2(tries, 83) < 0.55;
    trees.push({
      x, z, h,
      s: 0.8 + hash2(tries, 21) * 1.1,
      rot: hash2(tries, 33) * Math.PI * 2,
      pine,
      tint: 0.75 + hash2(tries, 89) * 0.5,
    });
  }
  tries = 0;
  while (rocks.length < ROCK_COUNT && tries < 4000) {
    tries++;
    const x = (hash2(tries, 41) - 0.5) * 950;
    const z = (hash2(tries, 43) - 0.5) * 950;
    const h = heightAt(x, z);
    if (h < 1 || h > 40) continue;
    const ri = roadInfo(x, z);
    if (ri && ri.d < 14) continue;
    rocks.push({ x, z, h, s: 0.4 + hash2(tries, 51) * 1.8, rx: hash2(tries,3)*3, ry: hash2(tries,5)*3, rz: hash2(tries,9)*3 });
  }
  // jittered grid → even scatter, no clumps or bare patches
  {
    const GRID = 400, CELL = 960 / GRID;
    for (let gx = 0; gx < GRID; gx++) {
      for (let gz = 0; gz < GRID; gz++) {
        const seed = gx * 73856093 ^ gz * 19349663;
        const jx = hash2(seed, 1), jz = hash2(seed, 2);
        const x = (gx + jx) * CELL - 480;
        const z = (gz + jz) * CELL - 480;
        const h = heightAt(x, z);
        if (h < 1.5 || h > 22) continue;
        const ri = roadInfo(x, z);
        if (ri && ri.d < 13) continue;
        if (hash2(seed, 3) < 0.05) continue; // occasional gaps
        grass.push({
          x, z, h,
          s: 0.4 + hash2(seed, 71) * 0.5,   // single sparse clump
          rot: hash2(seed, 73) * Math.PI * 2,
          tint: 0.7 + hash2(seed, 79) * 0.5,
          dry: hash2(seed, 97) > 0.85,
        });
      }
    }
  }

  // ---- build foliage card lists per tree type ----
  // pine: 3 stacked tiers × 3 crossed cards; oak: ~6 clustered blob cards
  const pineCards = [], oakCards = [];
  for (const t of trees) {
    if (t.pine) {
      for (let tier = 0; tier < 3; tier++) {
        const w = t.s * (3.6 - tier * 1.0);          // tier widths shrink upward
        const y = t.h - 0.1 + t.s * (2.1 + tier * 1.35);
        for (let j = 0; j < 3; j++) {
          pineCards.push({
            x: t.x, y, z: t.z,
            rot: t.rot + (j * Math.PI) / 3 + tier * 0.4,
            scale: w, tint: t.tint,
          });
        }
      }
    } else {
      for (let j = 0; j < 6; j++) {
        const sx = t.x | 0, sz = t.z | 0;
        const a = hash2(j * 31 + sx, sz) * Math.PI * 2;
        const rr = hash2(j * 17 + sx, sz + 5) * t.s * 0.9;
        oakCards.push({
          x: t.x + Math.cos(a) * rr,
          y: t.h - 0.1 + t.s * (2.9 + hash2(j * 7 + sx, sz) * 1.1),
          z: t.z + Math.sin(a) * rr,
          rot: hash2(j * 13 + sx, sz) * Math.PI * 2,
          scale: t.s * (2.4 + hash2(j * 3 + sx, sz) * 1.2),
          tilt: (hash2(j * 11 + sx, sz) - 0.5) * 0.5,
          tint: t.tint,
        });
      }
    }
  }

  const fillCards = (cards, mat) => {
    const mesh = new THREE.InstancedMesh(cardGeo, mat, cards.length);
    mesh.castShadow = true;
    const col = new THREE.Color();
    cards.forEach((c, i) => {
      dummy.position.set(c.x, c.y, c.z);
      dummy.rotation.set(c.tilt || 0, c.rot, 0);
      dummy.scale.setScalar(c.scale);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
      mesh.setColorAt(i, col.setRGB(c.tint, c.tint, c.tint));
    });
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    return mesh;
  };

  // ---- instanced trunks (taller for pines) ----
  const trunkMesh = new THREE.InstancedMesh(trunkGeo, trunkMat, trees.length);
  trunkMesh.castShadow = true;
  trees.forEach((t, i) => {
    const trunkH = t.pine ? 2.6 : 1.9; // scale-Y multiplier
    dummy.position.set(t.x, t.h - 0.1 + 0.8 * t.s * trunkH, t.z);
    dummy.rotation.set(0, t.rot, 0);
    dummy.scale.set(t.s, t.s * trunkH, t.s);
    dummy.updateMatrix();
    trunkMesh.setMatrixAt(i, dummy.matrix);
    colliders.push({ x: t.x, z: t.z, r: 0.75 * t.s, h: t.h }); // trunk-sized hitbox
  });
  trunkMesh.instanceMatrix.needsUpdate = true;

  const pineMesh = fillCards(pineCards, needleMat);
  const oakMesh = fillCards(oakCards, leafMat);

  // ---- instanced rocks ----
  const rockMesh = new THREE.InstancedMesh(rockGeo, rockMat, rocks.length);
  rockMesh.castShadow = true;
  rocks.forEach((r, i) => {
    dummy.position.set(r.x, r.h + r.s * 0.2, r.z);
    dummy.rotation.set(r.rx, r.ry, r.rz);
    dummy.scale.set(r.s, r.s * 0.7, r.s);
    dummy.updateMatrix();
    rockMesh.setMatrixAt(i, dummy.matrix);
    colliders.push({ x: r.x, z: r.z, r: r.s * 0.85, h: r.h });
  });
  rockMesh.instanceMatrix.needsUpdate = true;

  // ---- instanced bushes: 3 crossed leaf cards, low dense shrubs ----
  const bushCards = [];
  {
    const BG = 130, BC = 960 / BG;
    for (let gx = 0; gx < BG; gx++) {
      for (let gz = 0; gz < BG; gz++) {
        const seed = gx * 83492791 ^ gz * 29712150;
        if (hash2(seed, 23) < 0.62) continue; // ~38% of cells
        const x = (gx + hash2(seed, 3)) * BC - 480;
        const z = (gz + hash2(seed, 5)) * BC - 480;
        const h = heightAt(x, z);
        if (h < 1.5 || h > 22) continue;
        const ri = roadInfo(x, z);
        if (ri && ri.d < 14) continue;
        const s = 0.7 + hash2(seed, 31) * 0.9;
        const rot = hash2(seed, 37) * Math.PI * 2;
        const tint = 0.65 + hash2(seed, 41) * 0.55;
        for (let j = 0; j < 3; j++) {
          bushCards.push({
            x, y: h - 0.15 + s * 0.75,
            z, rot: rot + (j * Math.PI) / 3,
            scale: s * 2.0, tint,
          });
        }
      }
    }
  }
  const bushMesh = fillCards(bushCards, leafMat);

  // ---- instanced pebbles: tiny detail rocks scattered everywhere ----
  const pebbleGeo = new THREE.DodecahedronGeometry(0.16, 0);
  pebbleGeo.scale(1, 0.55, 1);
  const pebbleMat = new THREE.MeshStandardMaterial({
    color: 0x8f8a7d, roughness: 1,
    roughnessMap: grainTex, bumpMap: grainTex, bumpScale: 0.2,
    envMapIntensity: 0.2,
  });
  const pebbles = [];
  {
    const PG = 190, PC = 960 / PG;
    for (let gx = 0; gx < PG; gx++) {
      for (let gz = 0; gz < PG; gz++) {
        const seed = gx * 29712150 ^ gz * 73856093;
        if (hash2(seed, 51) < 0.82) continue; // ~18% of cells
        const x = (gx + hash2(seed, 7)) * PC - 480;
        const z = (gz + hash2(seed, 9)) * PC - 480;
        const h = heightAt(x, z);
        if (h < -0.3 || h > 34) continue;
        const ri = roadInfo(x, z);
        if (ri && ri.d < 12) continue;
        pebbles.push({
          x, z, h,
          s: 0.5 + hash2(seed, 13) * 1.6,
          rx: hash2(seed, 17) * Math.PI,
          ry: hash2(seed, 19) * Math.PI,
          rz: hash2(seed, 29) * Math.PI,
        });
      }
    }
  }
  const pebbleMesh = new THREE.InstancedMesh(pebbleGeo, pebbleMat, pebbles.length);
  pebbleMesh.castShadow = false;
  pebbleMesh.receiveShadow = true;
  pebbles.forEach((p, i) => {
    dummy.position.set(p.x, p.h + p.s * 0.08, p.z);
    dummy.rotation.set(p.rx, p.ry, p.rz);
    dummy.scale.setScalar(p.s);
    dummy.updateMatrix();
    pebbleMesh.setMatrixAt(i, dummy.matrix);
  });
  pebbleMesh.instanceMatrix.needsUpdate = true;

  // ---- track borders: invisible guardrail colliders along both road edges ----
  // the visible walls are built client-side in buildRoad()
  for (let i = 0; i < roadSamples.length; i += 1) {
    const s = roadSamples[i];
    const sn = roadSamples[(i + 1) % roadSamples.length];
    const sp = roadSamples[(i - 1 + roadSamples.length) % roadSamples.length];
    let tx = sn.x - sp.x, tz = sn.z - sp.z;
    const tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
    const px = -tz, pz = tx;
    for (const side of [-1, 1]) {
      const bx = s.x + px * side * 8.6, bz = s.z + pz * side * 8.6;
      colliders.push({ x: bx, z: bz, r: 0.6, h: heightAt(bx, bz) });
    }
  }

  // ---- instanced grass tufts ----
  const grassMesh = new THREE.InstancedMesh(grassGeo, grassMat, grass.length);
  const green = new THREE.Color();
  grass.forEach((g, i) => {
    dummy.position.set(g.x, g.h - 0.05, g.z);
    dummy.rotation.set(0, g.rot, 0);
    dummy.scale.setScalar(g.s);
    dummy.updateMatrix();
    grassMesh.setMatrixAt(i, dummy.matrix);
    // dry tufts get a yellowish tint
    grassMesh.setColorAt(i, g.dry
      ? green.setRGB(g.tint * 1.15, g.tint * 0.95, g.tint * 0.55)
      : green.setRGB(g.tint * 0.85, g.tint, g.tint * 0.8));
  });
  grassMesh.instanceMatrix.needsUpdate = true;
  if (grassMesh.instanceColor) grassMesh.instanceColor.needsUpdate = true;

  // ---- 3D wildflowers: instanced stem + petal ring + center ----
  const FLOWER_GRID = 170, FCELL = 960 / FLOWER_GRID;
  const palette = [
    [1.0, 1.0, 0.95],  // white
    [1.35, 1.15, 0.45],// yellow
    [1.3, 0.7, 0.85],  // pink
    [1.35, 0.5, 0.5],  // red
    [0.95, 0.65, 1.25],// purple
    [0.55, 0.75, 1.35],// blue
    [1.35, 0.95, 0.4], // orange
  ];
  const flowers = [];
  for (let gx = 0; gx < FLOWER_GRID; gx++) {
    for (let gz = 0; gz < FLOWER_GRID; gz++) {
      const seed = gx * 19349663 ^ gz * 83492791;
      if (hash2(seed, 5) < 0.4) continue; // ~60% of cells get a flower
      const x = (gx + hash2(seed, 1)) * FCELL - 480;
      const z = (gz + hash2(seed, 2)) * FCELL - 480;
      const h = heightAt(x, z);
      if (h < 1.5 || h > 18) continue;
      const ri = roadInfo(x, z);
      if (ri && ri.d < 13) continue;
      const p = palette[Math.floor(hash2(seed, 6) * palette.length) % palette.length];
      flowers.push({
        x, z, h,
        s: 0.9 + hash2(seed, 71) * 0.8,
        rot: hash2(seed, 73) * Math.PI * 2,
        r: p[0] * (0.8 + hash2(seed, 81) * 0.4),
        g: p[1] * (0.8 + hash2(seed, 83) * 0.4),
        b: p[2] * (0.8 + hash2(seed, 85) * 0.4),
      });
    }
  }
  // flower local height (world units before scale)
  const HEAD_Y = 1.15, PETALS = 6;
  const stemGeo = new THREE.CylinderGeometry(0.015, 0.03, HEAD_Y, 5);
  stemGeo.translate(0, HEAD_Y / 2, 0); // base at origin
  const stemMat = new THREE.MeshStandardMaterial({ color: 0x2e6b2e });
  const stemMesh = new THREE.InstancedMesh(stemGeo, stemMat, flowers.length);

  const petalGeo = new THREE.PlaneGeometry(0.16, 0.26);
  petalGeo.translate(0, 0.13, 0); // pivot at petal base
  const petalMat = new THREE.MeshPhysicalMaterial({
    color: 0xffffff, side: THREE.DoubleSide,
    sheen: 0.8, sheenRoughness: 0.5, sheenColor: new THREE.Color(0xffffff),
    emissive: 0xfff0f5, emissiveIntensity: 0.85, // petals glow → visible bloom
  });
  const petalMesh = new THREE.InstancedMesh(petalGeo, petalMat, flowers.length * PETALS);

  const centerGeo = new THREE.SphereGeometry(0.06, 8, 6);
  centerGeo.scale(1, 0.7, 1);
  const centerMat = new THREE.MeshStandardMaterial({
    color: 0xffd24a, emissive: 0xffaa22, emissiveIntensity: 1.4, // glowing centers
  });
  const centerMesh = new THREE.InstancedMesh(centerGeo, centerMat, flowers.length);

  const fcol = new THREE.Color();
  let pi = 0;
  dummy.rotation.order = 'YXZ';
  flowers.forEach((f, i) => {
    // stem
    dummy.position.set(f.x, f.h - 0.02, f.z);
    dummy.rotation.set(0, f.rot, 0);
    dummy.scale.setScalar(f.s);
    dummy.updateMatrix();
    stemMesh.setMatrixAt(i, dummy.matrix);

    // flower head (top of stem)
    dummy.position.set(f.x, f.h - 0.02 + HEAD_Y * f.s, f.z);
    dummy.updateMatrix();
    centerMesh.setMatrixAt(i, dummy.matrix);

    // petals: pitched outward, evenly spaced around the head
    for (let j = 0; j < PETALS; j++) {
      dummy.rotation.set(-0.95, f.rot + (j * Math.PI * 2) / PETALS, 0);
      dummy.updateMatrix();
      petalMesh.setMatrixAt(pi, dummy.matrix);
      petalMesh.setColorAt(pi, fcol.setRGB(f.r, f.g, f.b));
      pi++;
    }
  });
  stemMesh.instanceMatrix.needsUpdate = true;
  centerMesh.instanceMatrix.needsUpdate = true;
  petalMesh.instanceMatrix.needsUpdate = true;
  if (petalMesh.instanceColor) petalMesh.instanceColor.needsUpdate = true;

  // ---- fairy lights: tiny glowing bulbs strung through ~45% of tree canopies ----
  const bulbGeo = new THREE.IcosahedronGeometry(0.09, 0);
  const bulbMat = new THREE.MeshBasicMaterial({ color: 0xffffff }); // instanceColor carries the glow
  const bulbs = [];
  const bulbPalette = [
    [1.15, 0.75, 0.28],  // dim gold
    [1.1, 0.95, 0.65],   // dim warm white
    [1.05, 0.4, 0.6],    // dim pink
    [0.3, 0.85, 1.05],   // dim blue
    [0.4, 1.0, 0.55],    // dim green
  ];
  trees.forEach((t) => {
    if (hash2(t.x | 0, t.z | 0) > 0.45) return; // ~45% of trees get lights
    const n = 8 + Math.floor(hash2(t.x | 0, (t.z | 0) + 7) * 9); // 8–16 bulbs
    for (let i = 0; i < n; i++) {
      const a = hash2(i * 17 + (t.x | 0), t.z | 0) * Math.PI * 2;
      const rr = (0.4 + hash2(i * 29 + (t.x | 0), (t.z | 0) + 3) * 1.6) * t.s;
      bulbs.push({
        x: t.x + Math.cos(a) * rr,
        y: t.h - 0.1 + t.s * (2.0 + hash2(i * 31 + (t.x | 0), (t.z | 0) + 11) * 3.2),
        z: t.z + Math.sin(a) * rr,
        s: 0.7 + hash2(i * 37 + (t.x | 0), (t.z | 0) + 13) * 0.8,
        c: bulbPalette[Math.floor(hash2(i * 41 + (t.x | 0), (t.z | 0) + 17) * bulbPalette.length) % bulbPalette.length],
      });
    }
  });
  const bulbMesh = new THREE.InstancedMesh(bulbGeo, bulbMat, bulbs.length);
  bulbs.forEach((b, i) => {
    dummy.position.set(b.x, b.y, b.z);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.setScalar(b.s);
    dummy.updateMatrix();
    bulbMesh.setMatrixAt(i, dummy.matrix);
    bulbMesh.setColorAt(i, fcol.setRGB(b.c[0], b.c[1], b.c[2]));
  });
  bulbMesh.instanceMatrix.needsUpdate = true;
  if (bulbMesh.instanceColor) bulbMesh.instanceColor.needsUpdate = true;

  scene.add(trunkMesh, pineMesh, oakMesh, rockMesh, grassMesh, stemMesh, petalMesh, centerMesh, bulbMesh, bushMesh, pebbleMesh);
  return colliders;
}
