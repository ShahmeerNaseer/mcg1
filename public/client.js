import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { buildTerrain, heightAt, roadSamples, gatePositions, nearestRoad } from './terrain.js';
import { WS_URL as WS_URL_CFG } from './server-config.js';
import { makeNoiseTexture, makeNormalTexture, makeCausticTexture } from './textures.js';

// ---------- Renderer / Scene ----------
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setSize(innerWidth, innerHeight);
renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5)); // cap for perf
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 0.9;
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x87ceeb);
scene.fog = new THREE.FogExp2(0xbfae8e, 0.0045); // warm dusty haze

const camera = new THREE.PerspectiveCamera(75, innerWidth / innerHeight, 0.1, 1000);

// ---------- Image-based lighting: gradient sky env for reflections ----------
{
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envScene = new THREE.Scene();
  const c = document.createElement('canvas');
  c.width = 16; c.height = 256;
  const ctx = c.getContext('2d');
  const grad = ctx.createLinearGradient(0, 0, 0, 256);
  grad.addColorStop(0, 'rgb(70,130,210)');   // zenith
  grad.addColorStop(0.55, 'rgb(190,220,240)'); // horizon
  grad.addColorStop(1, 'rgb(70,100,60)');    // ground bounce
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 16, 256);
  const gradTex = new THREE.CanvasTexture(c);
  gradTex.mapping = THREE.EquirectangularReflectionMapping;
  gradTex.colorSpace = THREE.SRGBColorSpace;
  const dome = new THREE.Mesh(
    new THREE.SphereGeometry(60, 32, 16),
    new THREE.MeshBasicMaterial({ map: gradTex, side: THREE.BackSide })
  );
  envScene.add(dome);
  const envSun = new THREE.Mesh(
    new THREE.SphereGeometry(5, 8, 8),
    new THREE.MeshBasicMaterial({ color: 0xfff6d0 })
  );
  envSun.position.set(25, 55, 20);
  envScene.add(envSun);
  scene.environment = pmrem.fromScene(envScene, 0.04).texture;
  scene.environmentIntensity = 0.8;
}

// ---------- HDRI-style sky dome: procedural equirect gradient + sun glow ----------
{
  const c = document.createElement('canvas');
  c.width = 512; c.height = 256;
  const ctx = c.getContext('2d');
  const grad = ctx.createLinearGradient(0, 0, 0, 256);
  grad.addColorStop(0.0, 'rgb(58,98,158)');    // zenith blue
  grad.addColorStop(0.45, 'rgb(140,175,205)'); // upper sky
  grad.addColorStop(0.62, 'rgb(216,200,168)'); // warm dusty horizon
  grad.addColorStop(0.72, 'rgb(190,170,140)'); // dust band
  grad.addColorStop(1.0, 'rgb(74,88,58)');     // ground haze
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 512, 256);
  // soft sun glow baked into the sky (matches sunDir azimuth roughly)
  const sunU = 300, sunV = 60;
  const sg = ctx.createRadialGradient(sunU, sunV, 0, sunU, sunV, 90);
  sg.addColorStop(0, 'rgba(255,244,214,0.95)');
  sg.addColorStop(0.3, 'rgba(255,230,170,0.45)');
  sg.addColorStop(1, 'rgba(255,220,150,0)');
  ctx.fillStyle = sg;
  ctx.fillRect(0, 0, 512, 256);
  const skyTex = new THREE.CanvasTexture(c);
  skyTex.mapping = THREE.EquirectangularReflectionMapping;
  skyTex.colorSpace = THREE.SRGBColorSpace;
  const sky = new THREE.Mesh(
    new THREE.SphereGeometry(850, 32, 16),
    new THREE.MeshBasicMaterial({ map: skyTex, side: THREE.BackSide, fog: false })
  );
  scene.add(sky);
  scene.background = null;
}

scene.add(new THREE.HemisphereLight(0xffffff, 0x445533, 0.5));
const sun = new THREE.DirectionalLight(0xfff1d6, 0.3); // warm midday sun
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.camera.left = -60;
sun.shadow.camera.right = 60;
sun.shadow.camera.top = 60;
sun.shadow.camera.bottom = -60;
sun.shadow.camera.far = 400;
sun.shadow.bias = -0.0002;
sun.shadow.normalBias = 0.6;
scene.add(sun);
scene.add(sun.target);

// ---------- Visible sun, glow, and light shafts ----------
const sunDir = new THREE.Vector3(25, 190, 20).normalize(); // high overhead
// fixed world-space position for the visible sun (does not follow player)
const SUN_POS = sunDir.clone().multiplyScalar(900);

// radial-gradient glow texture for the sun sprite
function makeGlowTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
  g.addColorStop(0, 'rgba(255,250,220,1)');
  g.addColorStop(0.25, 'rgba(255,235,170,0.55)');
  g.addColorStop(1, 'rgba(255,220,120,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

const sunBall = new THREE.Mesh(
  new THREE.SphereGeometry(20, 16, 16),
  new THREE.MeshBasicMaterial({ color: 0xffe9b8, fog: false })
);
const sunGlow = new THREE.Sprite(new THREE.SpriteMaterial({
  map: makeGlowTexture(), transparent: true, opacity: 0.38,
  depthWrite: false, fog: false,
}));
sunGlow.scale.setScalar(220);
sunBall.position.copy(SUN_POS);
sunGlow.position.copy(SUN_POS);
scene.add(sunBall, sunGlow);

// translucent shafts of sunlight (additive, follows the player)
const shaftMat = new THREE.MeshBasicMaterial({
  color: 0xffedb8, transparent: true, opacity: 0.05,
  blending: THREE.AdditiveBlending, depthWrite: false,
  side: THREE.DoubleSide, fog: false,
});
const shafts = new THREE.Group();
const shaftGeo = new THREE.CylinderGeometry(5, 60, 170, 12, 1, true);
const upAxis = new THREE.Vector3(0, 1, 0);
// parallel shafts evenly spread — uniform sunlight, no random cuts
const shaftOffsets = [
  [-40, -30], [0, -35], [40, -30],
  [-40, 10], [0, 5], [40, 10],
  [-40, 45], [0, 50], [40, 45],
];
for (let i = 0; i < shaftOffsets.length; i++) {
  const shaft = new THREE.Mesh(shaftGeo, shaftMat.clone());
  shaft.position.set(shaftOffsets[i][0], 65 + (i % 3) * 12, shaftOffsets[i][1]);
  shaft.quaternion.setFromUnitVectors(upAxis, sunDir); // all parallel to sun
  shaft.userData.baseOpacity = 0.02 + (i % 3) * 0.008;
  shaft.material.opacity = shaft.userData.baseOpacity;
  shafts.add(shaft);
}
scene.add(shafts);

// ---------- Volumetric-style fog banks (soft drifting sprites) ----------
function makeFogTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const ctx = c.getContext('2d');
  // layered blobs for a less uniform puff
  for (let i = 0; i < 5; i++) {
    const x = 40 + Math.random() * 48, y = 40 + Math.random() * 48;
    const r = 25 + Math.random() * 30;
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, 'rgba(255,255,255,0.5)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 128, 128);
  }
  const tex = new THREE.CanvasTexture(c);
  return tex;
}
// ---------- Clouds: soft procedural sprites drifting across the sky ----------
function makeCloudTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, 256, 256);
  // cluster of overlapping puffs → cumulus silhouette
  for (let i = 0; i < 14; i++) {
    const x = 60 + Math.random() * 136;
    const y = 110 + Math.random() * 60;
    const r = 22 + Math.random() * 42;
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, 'rgba(255,255,255,0.85)');
    g.addColorStop(0.7, 'rgba(255,255,255,0.35)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 256, 256);
  }
  return new THREE.CanvasTexture(c);
}
const cloudTex = makeCloudTexture();
const clouds = [];
for (let i = 0; i < 18; i++) {
  const m = new THREE.SpriteMaterial({
    map: cloudTex, transparent: true,
    opacity: 0.55 + Math.random() * 0.3, depthWrite: false, fog: false,
  });
  const s = new THREE.Sprite(m);
  const w = 130 + Math.random() * 160;
  s.scale.set(w, w * 0.45, 1);
  scene.add(s);
  clouds.push({
    s,
    ox: (Math.random() - 0.5) * 1400,
    oz: (Math.random() - 0.5) * 1400,
    y: 130 + Math.random() * 70,
    sp: 1.5 + Math.random() * 3, // wind drift speed
  });
}

const fogTex = makeFogTexture();
const fogBanks = [];
for (let i = 0; i < 30; i++) {
  const m = new THREE.SpriteMaterial({
    map: fogTex, color: 0xdde6ec, transparent: true,
    opacity: 0.05 + Math.random() * 0.08, depthWrite: false,
  });
  const s = new THREE.Sprite(m);
  const w = 70 + Math.random() * 120;
  s.scale.set(w, w * 0.4, 1);
  scene.add(s);
  fogBanks.push({
    s,
    ox: (Math.random() - 0.5) * 640,
    oz: (Math.random() - 0.5) * 640,
    h: 2 + Math.random() * 12,
    sp: 0.4 + Math.random() * 1.6,
  });
}

// Terrain is generated on game start (see init() below) so the menu loads fast
let terrain = null, water = null, waterTint = null, waterFx = null, colliders = [], koi = [];

// ---------- Local car state (arcade physics) ----------
const car = {
  x: 0, z: 0, rot: 0, speed: 0,
  vx: 0, vz: 0, drifting: false,
  groundY: 0, pitch: 0, roll: 0,
  airborne: false, airY: 0, vy: 0, vyEst: 0,
  maxSpeed: 46, accel: 18, brake: 28, drag: 0.55, turnRate: 1.9,
  surface: 1, // smoothed terrain-speed factor
};

car.groundY = 0; // set properly in init() once terrain exists

const keys = {};
addEventListener('keydown', (e) => (keys[e.code] = true));
addEventListener('keyup', (e) => (keys[e.code] = false));

// ---------- touch controls (mobile / tablet) ----------
const touch = { steer: 0, gas: false, brake: false, drift: false };
const isTouchDevice = 'ontouchstart' in window || navigator.maxTouchPoints > 0;

// virtual joystick → analog steering
const joyBase = document.getElementById('joyBase'), joyKnob = document.getElementById('joyKnob');
let joyPointer = null;
function joyUpdate(e) {
  const r = joyBase.getBoundingClientRect();
  const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
  let dx = e.clientX - cx, dy = e.clientY - cy;
  const max = r.width / 2 - 8;
  const len = Math.hypot(dx, dy);
  if (len > max) { dx = (dx / len) * max; dy = (dy / len) * max; }
  joyKnob.style.transform = `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px))`;
  touch.steer = Math.max(-1, Math.min(1, dx / (r.width / 3)));
}
joyBase.addEventListener('pointerdown', (e) => {
  joyPointer = e.pointerId; joyBase.setPointerCapture(e.pointerId); joyUpdate(e);
});
joyBase.addEventListener('pointermove', (e) => { if (e.pointerId === joyPointer) joyUpdate(e); });
const joyEnd = (e) => {
  if (e.pointerId !== joyPointer) return;
  joyPointer = null; touch.steer = 0;
  joyKnob.style.transform = 'translate(-50%, -50%)';
};
joyBase.addEventListener('pointerup', joyEnd);
joyBase.addEventListener('pointercancel', joyEnd);

// pedals → gas / brake / drift
function bindPedal(id, prop) {
  const el = document.getElementById(id);
  const on = (e) => { e.preventDefault(); touch[prop] = true; };
  const off = (e) => { e.preventDefault(); touch[prop] = false; };
  el.addEventListener('pointerdown', on);
  el.addEventListener('pointerup', off);
  el.addEventListener('pointerleave', off);
  el.addEventListener('pointercancel', off);
}
bindPedal('btnGas', 'gas');
bindPedal('btnBrake', 'brake');
bindPedal('btnDrift', 'drift');

// fullscreen toggle (iPhone Safari doesn't support the Fullscreen API — no-op there)
function toggleFullscreen() {
  const el = document.documentElement;
  const req = el.requestFullscreen || el.webkitRequestFullscreen;
  const exit = document.exitFullscreen || document.webkitExitFullscreen;
  if (document.fullscreenElement || document.webkitFullscreenElement) exit?.call(document);
  else if (req) req.call(el).catch?.(() => {});
}
document.getElementById('fsBtn').addEventListener('click', toggleFullscreen);

// Red/white kerb stripe texture for the track edges
let kerbTex = null;
function getKerbTexture() {
  if (kerbTex) return kerbTex;
  const c = document.createElement('canvas');
  c.width = 128; c.height = 32;
  const ctx = c.getContext('2d');
  // diagonal red/white blocks, F1 style
  for (let i = -4; i < 12; i++) {
    ctx.fillStyle = i % 2 ? '#d8d8d8' : '#c8281e';
    ctx.beginPath();
    ctx.moveTo(i * 16, 0); ctx.lineTo(i * 16 + 16, 0);
    ctx.lineTo(i * 16 + 32, 32); ctx.lineTo(i * 16 + 16, 32);
    ctx.closePath(); ctx.fill();
  }
  kerbTex = new THREE.CanvasTexture(c);
  kerbTex.wrapS = kerbTex.wrapT = THREE.RepeatWrapping;
  kerbTex.colorSpace = THREE.SRGBColorSpace;
  return kerbTex;
}

// Metallic-flake speckle texture for clearcoat roughness variation
let flakeTex = null;
function getFlakeTexture() {
  if (flakeTex) return flakeTex;
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const ctx = c.getContext('2d');
  ctx.fillStyle = 'rgb(140,140,140)';
  ctx.fillRect(0, 0, 128, 128);
  // dense bright/dark speckles = metallic flake under clearcoat
  for (let i = 0; i < 4000; i++) {
    const v = 60 + Math.random() * 195;
    ctx.fillStyle = `rgb(${v},${v},${v})`;
    ctx.fillRect(Math.random() * 128, Math.random() * 128, 1, 1);
  }
  flakeTex = new THREE.CanvasTexture(c);
  flakeTex.wrapS = flakeTex.wrapT = THREE.RepeatWrapping;
  flakeTex.repeat.set(6, 6);
  return flakeTex;
}

// Detailed procedural Jeep — boxy SUV with bull bar, roof rails, spare tire
function makeCarMesh(color) {
  const car = new THREE.Group();

  const flake = getFlakeTexture();
  const paint = new THREE.MeshPhysicalMaterial({
    color, metalness: 0.95, roughness: 0.08,
    clearcoat: 1.0, clearcoatRoughness: 0.02,
    clearcoatRoughnessMap: flake,
    envMapIntensity: 2.8,
    anisotropy: 0.8, // brushed-metal highlight stretching
  });
  const glass = new THREE.MeshPhysicalMaterial({
    color: 0x0e1620, metalness: 0.9, roughness: 0.05,
    clearcoat: 1.0, transparent: true, opacity: 0.88,
    envMapIntensity: 1.8,
  });
  const trim = new THREE.MeshStandardMaterial({ color: 0x1a1a1c, metalness: 0.6, roughness: 0.5 });
  const chrome = new THREE.MeshStandardMaterial({ color: 0xd0d0d8, metalness: 1.0, roughness: 0.08, envMapIntensity: 1.8 });
  const tireMat = new THREE.MeshStandardMaterial({ color: 0x161616, roughness: 0.98 });
  const rimMat = new THREE.MeshStandardMaterial({ color: 0xc8c8d0, metalness: 0.9, roughness: 0.3 });
  const headMat = new THREE.MeshStandardMaterial({ color: 0xfff8d0, emissive: 0xfff2b0, emissiveIntensity: 1.8 });
  const tailMat = new THREE.MeshStandardMaterial({ color: 0x990000, emissive: 0xff2211, emissiveIntensity: 1.4 });

  const add = (geo, mat, x, y, z, rx = 0, ry = 0, rz = 0) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    m.rotation.set(rx, ry, rz);
    m.castShadow = true;
    car.add(m);
    return m;
  };

  // ---- boxy hull + flat hood ----
  add(new THREE.BoxGeometry(2.0, 0.95, 4.4), paint, 0, 0.78, 0);            // main tub
  add(new THREE.BoxGeometry(1.95, 0.4, 1.4), paint, 0, 1.02, 1.55);        // flat hood
  add(new THREE.BoxGeometry(1.9, 0.35, 0.5), trim, 0, 0.6, 2.28);          // front bumper
  add(new THREE.BoxGeometry(1.9, 0.35, 0.5), trim, 0, 0.62, -2.28);         // rear bumper
  // shiny metal skid plates + bumpers guards
  add(new THREE.BoxGeometry(1.6, 0.08, 0.7), chrome, 0, 0.32, 2.3);        // front skid plate
  add(new THREE.BoxGeometry(1.6, 0.08, 0.7), chrome, 0, 0.32, -2.3);       // rear skid plate
  add(new THREE.BoxGeometry(1.4, 0.5, 0.06), chrome, 0, 0.85, -2.32);      // rear chrome valance

  // ---- greenhouse: glass cabin + roof ----
  add(new THREE.BoxGeometry(1.75, 0.7, 2.1), glass, 0, 1.62, -0.25);        // cabin glass
  add(new THREE.BoxGeometry(1.85, 0.14, 2.2), paint, 0, 2.0, -0.25);        // roof
  // windshield & rear window (slightly raked)
  add(new THREE.BoxGeometry(1.7, 0.65, 0.06), glass, 0, 1.6, 0.82, -0.18);
  add(new THREE.BoxGeometry(1.6, 0.55, 0.06), glass, 0, 1.62, -1.32, 0.15);
  // roof rails
  add(new THREE.BoxGeometry(0.08, 0.08, 2.0), trim, -0.8, 2.1, -0.25);
  add(new THREE.BoxGeometry(0.08, 0.08, 2.0), trim, 0.8, 2.1, -0.25);
  add(new THREE.BoxGeometry(1.7, 0.05, 0.08), trim, 0, 2.1, -0.25);

  // ---- grille + bull bar ----
  add(new THREE.BoxGeometry(1.5, 0.55, 0.1), trim, 0, 0.95, 2.22);          // grille
  for (let i = -2; i <= 2; i++) {
    add(new THREE.BoxGeometry(0.07, 0.5, 0.04), chrome, i * 0.28, 0.95, 2.28);
  }
  add(new THREE.CylinderGeometry(0.05, 0.05, 1.0, 8), chrome, -0.7, 0.75, 2.45);
  add(new THREE.CylinderGeometry(0.05, 0.05, 1.0, 8), chrome, 0.7, 0.75, 2.45);
  add(new THREE.BoxGeometry(1.6, 0.08, 0.08), chrome, 0, 1.15, 2.45);      // bull bar top
  add(new THREE.BoxGeometry(1.6, 0.06, 0.06), chrome, 0, 0.45, 2.45);      // bull bar bottom

  // ---- round headlights ----
  const headGeo = new THREE.CylinderGeometry(0.16, 0.16, 0.1, 16);
  for (const hx of [-0.72, 0.72]) {
    const hl = add(headGeo, headMat, hx, 1.05, 2.26, Math.PI / 2);
    hl.scale.set(1, 1, 1);
  }
  // turn signals
  add(new THREE.BoxGeometry(0.18, 0.1, 0.06), tailMat, -0.85, 0.95, 2.26);
  add(new THREE.BoxGeometry(0.18, 0.1, 0.06), tailMat, 0.85, 0.95, 2.26);

  // ---- taillights (vertical, Jeep-style) ----
  add(new THREE.BoxGeometry(0.14, 0.45, 0.08), tailMat, -0.88, 1.15, -2.26);
  add(new THREE.BoxGeometry(0.14, 0.45, 0.08), tailMat, 0.88, 1.15, -2.26);

  // ---- fender flares ----
  for (const [fx, fz] of [[-1.0, 1.5], [1.0, 1.5], [-1.0, -1.5], [1.0, -1.5]]) {
    add(new THREE.BoxGeometry(0.18, 0.55, 1.35), trim, fx * 1.02, 0.85, fz);
  }
  // side steps + door handles
  add(new THREE.BoxGeometry(0.15, 0.1, 2.8), chrome, -1.02, 0.45, 0);
  add(new THREE.BoxGeometry(0.15, 0.1, 2.8), chrome, 1.02, 0.45, 0);
  add(new THREE.BoxGeometry(0.05, 0.06, 0.3), chrome, -1.01, 1.15, 0.4);
  add(new THREE.BoxGeometry(0.05, 0.06, 0.3), chrome, 1.01, 1.15, 0.4);

  // ---- mirrors ----
  add(new THREE.BoxGeometry(0.06, 0.06, 0.2), trim, -1.05, 1.75, 0.8);
  add(new THREE.BoxGeometry(0.06, 0.06, 0.2), trim, 1.05, 1.75, 0.8);
  add(new THREE.BoxGeometry(0.2, 0.14, 0.26), paint, -1.12, 1.78, 0.8);
  add(new THREE.BoxGeometry(0.2, 0.14, 0.26), paint, 1.12, 1.78, 0.8);

  // ---- spare tire on the back ----
  const spare = new THREE.Group();
  const stire = new THREE.Mesh(new THREE.CylinderGeometry(0.42, 0.42, 0.28, 18), tireMat);
  stire.rotation.z = Math.PI / 2;
  stire.castShadow = true;
  const srim = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.22, 0.3, 12), rimMat);
  srim.rotation.z = Math.PI / 2;
  spare.add(stire, srim);
  spare.position.set(0, 1.0, -2.45);
  car.add(spare);

  // ---- exhaust ----
  add(new THREE.CylinderGeometry(0.07, 0.07, 0.3, 10), chrome, -0.6, 0.4, -2.4, Math.PI / 2);

  // ---- chunky all-terrain wheels ----
  const tireGeo = new THREE.CylinderGeometry(0.5, 0.5, 0.4, 20);
  const rimGeo = new THREE.CylinderGeometry(0.28, 0.28, 0.42, 12);
  const hubGeo = new THREE.CylinderGeometry(0.12, 0.12, 0.44, 8);
  for (const [wx, wz] of [[-1.02, 1.5], [1.02, 1.5], [-1.02, -1.5], [1.02, -1.5]]) {
    const wheel = new THREE.Group();
    const tire = new THREE.Mesh(tireGeo, tireMat);
    tire.rotation.z = Math.PI / 2;
    tire.castShadow = true;
    const rim = new THREE.Mesh(rimGeo, rimMat);
    rim.rotation.z = Math.PI / 2;
    const hub = new THREE.Mesh(hubGeo, trim);
    hub.rotation.z = Math.PI / 2;
    wheel.add(tire, rim, hub);
    wheel.position.set(wx, 0.52, wz);
    car.add(wheel);
  }

  // ---- headlight glow sprites ----
  for (const bx of [-0.72, 0.72]) {
    const glow = new THREE.Sprite(new THREE.SpriteMaterial({
      map: makeGlowTexture(), color: 0xffedb0, transparent: true,
      opacity: 0.85, blending: THREE.AdditiveBlending, depthWrite: false, fog: false,
    }));
    glow.scale.setScalar(2.4);
    glow.position.set(bx, 1.05, 2.3);
    car.add(glow);
  }
  const tailGlow = new THREE.Sprite(new THREE.SpriteMaterial({
    map: makeGlowTexture(), color: 0xff3322, transparent: true,
    opacity: 0.7, blending: THREE.AdditiveBlending, depthWrite: false, fog: false,
  }));
  tailGlow.scale.set(2.5, 1.6, 1);
  tailGlow.position.set(0, 1.15, -2.3);
  car.add(tailGlow);

  return car;
}

// Local car body visible in third person
const localMesh = makeCarMesh(0x2266ff);
scene.add(localMesh);

// real headlight: spotlight that actually illuminates the terrain ahead
const headlight = new THREE.SpotLight(0xfff0c0, 120, 90, 0.5, 0.55, 1.4);
headlight.position.set(0, 0.8, 2.2);
const headlightTarget = new THREE.Object3D();
headlightTarget.position.set(0, -0.5, 30); // aimed slightly down at the road
localMesh.add(headlight, headlightTarget);
headlight.target = headlightTarget;

// ---------- Race mode: checkpoint gates + lap timing ----------
const GATE_COUNT = 10;
const TOTAL_LAPS = 7;
const gates = [];
let gateIndex = 0, lapCount = 0;
let lapStart = 0, lastLapMs = 0, bestLapMs = 0;
let raceStartTime = 0, raceFinished = false, raceTotalMs = 0;
const gatePassed = new Array(GATE_COUNT).fill(false);
let myName = localStorage.getItem('mcg1_name') || `Driver-${Math.floor(Math.random() * 900 + 100)}`;
const raceStates = new Map(); // id -> {name, cp, lap} live progress of others
let leaderboard = [];
let lobbyResults = {}; // uid -> {name, ms} best race times for this lobby
let lastFinish = null; // {name, ms, t} for the finish flash

const gateGeo = new THREE.TorusGeometry(5.2, 0.35, 10, 36); // fits inside the walled corridor
const gateMatNext = new THREE.MeshStandardMaterial({ color: 0xffb020, emissive: 0xff8800, emissiveIntensity: 2.6 });
const gateMatIdle = new THREE.MeshStandardMaterial({ color: 0x2266ff, emissive: 0x1144aa, emissiveIntensity: 0.5, transparent: true, opacity: 0.6 });
const gateMatPassed = new THREE.MeshStandardMaterial({ color: 0xbfe0ff, emissive: 0x88bbff, emissiveIntensity: 0.9, transparent: true, opacity: 0.45 }); // lighter once cleared

function buildGates() {
  for (let i = 0; i < GATE_COUNT; i++) {
    const gp = gatePositions[i];
    const h = heightAt(gp.x, gp.z);
    const g = new THREE.Mesh(gateGeo, gateMatIdle);
    g.position.set(gp.x, h + 6.2, gp.z); // bottom edge ~0.5 above the road
    gates.push({ mesh: g, x: gp.x, z: gp.z, y: h + 6.2 });
    scene.add(g);
  }
  // orient each gate toward the next → clear driving direction
  for (let i = 0; i < GATE_COUNT; i++) {
    const n = gates[(i + 1) % GATE_COUNT];
    gates[i].mesh.lookAt(n.x, n.y, n.z);
  }
}

// Dirt road ribbon draped over the terrain along the race spline.
// heightAt() already flattens under the road, so this just skins the path.
function ribbonMesh(points, halfWidth, yOff, mat, lift = 0.16, lat = 0) {
  const N = points.length;
  const pos = [], uv = [], idx = [];
  let dist = 0;
  for (let i = 0; i < N; i++) {
    const p = points[i];
    const pn = points[(i + 1) % N];       // wrap → closed loop
    const pp = points[(i - 1 + N) % N];
    // tangent from neighbors (smooths corners)
    let tx = pn.x - pp.x, tz = pn.z - pp.z;
    const tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
    const px = -tz, pz = tx;               // perpendicular in XZ
    const h = heightAt(p.x, p.z) + yOff + lift;
    const cx = p.x + px * lat, cz = p.z + pz * lat; // lateral offset (ruts)
    pos.push(cx + px * halfWidth, h, cz + pz * halfWidth);
    pos.push(cx - px * halfWidth, h, cz - pz * halfWidth);
    // u = distance along track / 4 → textures repeat every 4 world units
    uv.push(dist / 4, 0, dist / 4, 1);
    dist += Math.hypot(pn.x - p.x, pn.z - p.z);
  }
  for (let i = 0; i < N; i++) {
    const a = i * 2, b = i * 2 + 1;
    const c = ((i + 1) % N) * 2, d = ((i + 1) % N) * 2 + 1;
    idx.push(a, b, c, b, d, c);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  mesh.renderOrder = 1;
  return mesh;
}

// Vertical barrier wall running along the track at a fixed lateral offset.
function wallMesh(points, lat, height, mat) {
  const N = points.length;
  const pos = [], uv = [], idx = [];
  let dist = 0;
  for (let i = 0; i < N; i++) {
    const p = points[i];
    const pn = points[(i + 1) % N];
    const pp = points[(i - 1 + N) % N];
    let tx = pn.x - pp.x, tz = pn.z - pp.z;
    const tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
    const px = -tz, pz = tx;
    const cx = p.x + px * lat, cz = p.z + pz * lat;
    const h = heightAt(cx, cz);
    pos.push(cx, h + 0.02, cz, cx, h + height, cz); // bottom, top
    uv.push(dist / 4, 0, dist / 4, 1);
    dist += Math.hypot(pn.x - p.x, pn.z - p.z);
  }
  for (let i = 0; i < N; i++) {
    const a = i * 2, b = i * 2 + 1;
    const c = ((i + 1) % N) * 2, d = ((i + 1) % N) * 2 + 1;
    idx.push(a, c, b, b, c, d);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  const mesh = new THREE.Mesh(geo, mat);
  mesh.material.side = THREE.DoubleSide;
  mesh.renderOrder = 1;
  return mesh;
}

function buildRoad() {
  // ---- F1-style circuit: asphalt + white edge lines + red/white kerbs + runoff ----
  const asphaltMat = new THREE.MeshStandardMaterial({
    color: 0x35383e, roughness: 0.92, metalness: 0.02,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
  });
  scene.add(ribbonMesh(roadSamples, 5.0, 0, asphaltMat)); // ~10u wide racing surface

  // white edge lines
  const lineMat = new THREE.MeshStandardMaterial({
    color: 0xe8e8e2, roughness: 0.8,
    polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3,
  });
  scene.add(ribbonMesh(roadSamples, 0.18, 0.02, lineMat, 0.16, -4.8));
  scene.add(ribbonMesh(roadSamples, 0.18, 0.02, lineMat, 0.16, 4.8));

  // red/white kerbs — slightly raised, drivable like real F1 kerbs
  const kerbMat = new THREE.MeshStandardMaterial({
    map: getKerbTexture(), roughness: 0.7,
    polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3,
  });
  scene.add(ribbonMesh(roadSamples, 0.65, 0.05, kerbMat, 0.16, -5.75));
  scene.add(ribbonMesh(roadSamples, 0.65, 0.05, kerbMat, 0.16, 5.75));

  // grass runoff strips between kerbs and the barrier line
  const runoffMat = new THREE.MeshStandardMaterial({
    color: 0x4a7a38, roughness: 1,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
  });
  scene.add(ribbonMesh(roadSamples, 0.9, 0.01, runoffMat, 0.16, -6.9));
  scene.add(ribbonMesh(roadSamples, 0.9, 0.01, runoffMat, 0.16, 6.9));

  // continuous red/white barrier walls on both sides — no gaps, no cheating
  const wallMat = new THREE.MeshStandardMaterial({
    map: getKerbTexture(), roughness: 0.75, side: THREE.DoubleSide,
  });
  scene.add(wallMesh(roadSamples, -7.4, 1.1, wallMat));
  scene.add(wallMesh(roadSamples, 7.4, 1.1, wallMat));
  // the two continuous walls form the circular barrier path connecting all rings

  // checkered start/finish line across the road at gate 0
  const g0 = gates[0];
  const g1 = gates[1];
  const dx = g1.x - g0.x, dz = g1.z - g0.z;
  const dl = Math.hypot(dx, dz) || 1;
  const fx = dx / dl, fz = dz / dl;          // along-road direction
  const sx = -fz, sz = fx;                    // across-road direction
  const checker = document.createElement('canvas');
  checker.width = 128; checker.height = 16;
  const cctx = checker.getContext('2d');
  for (let y = 0; y < 2; y++) for (let x = 0; x < 16; x++) {
    cctx.fillStyle = (x + y) % 2 ? '#111' : '#eee';
    cctx.fillRect(x * 8, y * 8, 8, 8);
  }
  const startTex = new THREE.CanvasTexture(checker);
  startTex.colorSpace = THREE.SRGBColorSpace;
  const startMat = new THREE.MeshBasicMaterial({
    map: startTex, transparent: false,
    polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4,
  });
  const start = new THREE.Mesh(new THREE.PlaneGeometry(9, 2.2), startMat);
  start.rotation.order = 'YXZ';
  start.rotation.y = Math.atan2(fx, fz);
  start.rotation.x = -Math.PI / 2;
  start.position.set(g0.x, heightAt(g0.x, g0.z) + 0.22, g0.z);
  scene.add(start);
}

// Wet puddles scattered on the dirt track — glossy env-reflective surface
// with animated caustic shimmer on top.
let puddleCausticTex = null;
const puddles = []; // {x, z, r, y} — for ripple simulation
function buildPuddles() {
  puddleCausticTex = makeCausticTexture({ size: 128 });
  puddleCausticTex.wrapS = puddleCausticTex.wrapT = THREE.RepeatWrapping;
  puddleCausticTex.repeat.set(2.5, 2.5);

  const reflMat = new THREE.MeshPhysicalMaterial({
    color: 0x18242e, metalness: 0.9, roughness: 0.05,
    envMapIntensity: 2.4, transparent: true, opacity: 0.95,
  });
  const causticMat = new THREE.MeshBasicMaterial({
    map: puddleCausticTex, transparent: true, opacity: 0.32,
    blending: THREE.AdditiveBlending, depthWrite: false,
  });
  const geo = new THREE.CircleGeometry(1, 24);

  for (let i = 0; i < roadSamples.length; i += 10) {
    if ((i * 37) % 10 < 3) continue; // ~70% of candidates → denser coverage
    const s = roadSamples[i];
    const sn = roadSamples[(i + 1) % roadSamples.length];
    const sp = roadSamples[(i - 1 + roadSamples.length) % roadSamples.length];
    let tx = sn.x - sp.x, tz = sn.z - sp.z;
    const tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
    const px = -tz, pz = tx;
    const lat = (((i * 53) % 100) / 100 - 0.5) * 5;   // ±2.5 — dead center of the racing surface
    const r = 0.7 + ((i * 91) % 100) / 100 * 1.5;
    const x = s.x + px * lat, z = s.z + pz * lat;
    const y = heightAt(x, z) + 0.07;
    puddles.push({ x, z, r, y });

    const disc = new THREE.Mesh(geo, reflMat);
    disc.rotation.x = -Math.PI / 2;
    disc.scale.setScalar(r);
    disc.position.set(x, y, z);
    disc.renderOrder = 2;
    scene.add(disc);

    const shim = new THREE.Mesh(geo, causticMat);
    shim.rotation.x = -Math.PI / 2;
    shim.scale.setScalar(r * 0.96);
    shim.position.set(x, y + 0.015, z);
    shim.renderOrder = 3;
    scene.add(shim);
  }
}

function fmtMs(ms) { return ms ? (ms / 1000).toFixed(2) + 's' : '--'; }

// live race standings: rank by rings cleared (lap*10+cp), tie-break by
// distance to the next gate so a player about to cross isn't ranked behind
function computeStandings() {
  const now = performance.now();
  const entries = [];
  const sg = gates[gateIndex % GATE_COUNT];
  const sd = sg ? Math.hypot(car.x - sg.x, car.z - sg.z) : 0;
  entries.push({ name: myName + ' (YOU)', score: lapCount * GATE_COUNT + gateIndex, d: sd, self: true });
  for (const r of raceStates.values()) {
    if (now - r.t > 6000) continue; // stale progress → skip
    entries.push({ name: r.name, score: r.lap * GATE_COUNT + r.cp, d: r.d ?? 999 });
  }
  entries.sort((a, b) => b.score - a.score || a.d - b.d);
  return entries;
}

// ---------- Networking ----------
const hud = document.getElementById('hud');
let myId = null;
let activeRoom = 'public'; // lobby id or 'public' for quick play
const remoteCars = new Map(); // id -> { mesh, target:{x,z,rot}, prev:{...} }
const remoteBuffer = new Map(); // id -> [{t, x,z,rot,speed}]
let ws;

function connect() {
  const wsUrl = WS_URL_CFG || `ws://${location.host}`;
  ws = new WebSocket(wsUrl);

  ws.onopen = () => {
    // join the lobby room (server re-sends welcome scoped to it)
    ws.send(JSON.stringify({ type: 'room', room: activeRoom }));
  };

  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    switch (msg.type) {
      case 'welcome':
        myId = msg.id;
        // (re)sync roster — server sends this again after a room switch
        for (const id of [...remoteCars.keys()]) removeRemote(id);
        remoteBuffer.clear(); raceStates.clear();
        leaderboard = msg.leaderboard || [];
        ws.send(JSON.stringify({ type: 'hello', name: myName }));
        for (const [id, p] of Object.entries(msg.players)) spawnRemote(id, p);
        break;
      case 'join':
        spawnRemote(msg.id, msg);
        break;
      case 'leave':
        removeRemote(msg.id);
        raceStates.delete(msg.id);
        break;
      case 'state':
        updateRemote(msg.id, msg);
        break;
      case 'leaderboard':
        leaderboard = msg.top || leaderboard;
        if (msg.justFinished) lastFinish = { ...msg.justFinished, t: performance.now() };
        break;
      case 'raceState':
        raceStates.set(msg.id, { name: msg.name, cp: msg.cp, lap: msg.lap, d: msg.d || 999, t: performance.now() });
        break;
    }
  };

  ws.onclose = () => {
    hud.textContent = 'Disconnected — retrying…';
    setTimeout(connect, 2000);
  };
}
// connect() is called from init() after the player presses start

function spawnRemote(id, p) {
  if (remoteCars.has(id)) return;
  const mesh = makeCarMesh(new THREE.Color(p.color));
  mesh.position.set(p.x, heightAt(p.x, p.z), p.z);
  scene.add(mesh);
  remoteCars.set(id, { mesh, target: { ...p }, prev: { ...p }, lastUpdate: performance.now(), gy: heightAt(p.x, p.z) });
  remoteBuffer.set(id, []);
}

function removeRemote(id) {
  const r = remoteCars.get(id);
  if (r) scene.remove(r.mesh);
  remoteCars.delete(id);
  remoteBuffer.delete(id);
}

function updateRemote(id, p) {
  const r = remoteCars.get(id);
  if (!r) return;
  const now = performance.now();
  r.prev = { x: r.mesh.position.x, z: r.mesh.position.z, rot: r.mesh.rotation.y, speed: p.speed };
  r.target = { x: p.x, z: p.z, rot: p.rot };
  r.lastUpdate = now;
  remoteBuffer.get(id)?.push({ t: now, x: p.x, z: p.z, rot: p.rot });
}

// Send local state ~15x/sec
setInterval(() => {
  if (ws?.readyState === 1) {
    ws.send(JSON.stringify({
      type: 'state',
      x: car.x, z: car.z, rot: car.rot, speed: car.speed,
    }));
  }
}, 1000 / 15);

// Send race progress ~1x/sec so standings update between gates
setInterval(() => {
  if (ws?.readyState === 1 && gates.length) {
    const g = gates[gateIndex % GATE_COUNT];
    const d = g ? Math.hypot(car.x - g.x, car.z - g.z) : 0;
    ws.send(JSON.stringify({ type: 'race', cp: gateIndex, lap: lapCount, d }));
  }
}, 1000);

// ---------- Input → physics ----------
function updateCar(dt) {
  const throttle = (keys.KeyW || keys.ArrowUp ? 1 : 0) - (keys.KeyS || keys.ArrowDown ? 1 : 0)
    + (touch.gas ? 1 : 0) - (touch.brake ? 1 : 0);
  const steer = Math.max(-1, Math.min(1,
    (keys.KeyA || keys.ArrowLeft ? 1 : 0) - (keys.KeyD || keys.ArrowRight ? 1 : 0) + touch.steer));

  // water check: terrain below sea level → driving on the lake
  const terrainH = heightAt(car.x, car.z);
  const inWater = terrainH < 0.4;

  // terrain surface: steep slopes & high rock/snow slow you down,
  // downhill grades give a little push — smoothed so it doesn't pop
  const fx0 = Math.sin(car.rot), fz0 = Math.cos(car.rot);
  const hAhead = heightAt(car.x + fx0 * 3.5, car.z + fz0 * 3.5);
  const hBehind = heightAt(car.x - fx0 * 3.5, car.z - fz0 * 3.5);
  const grade = (hAhead - hBehind) / 7;                 // rise along heading
  const rough = THREE.MathUtils.clamp((terrainH - 12) / 14, 0, 1); // rock/snow = rough
  const slope = Math.abs(grade);
  const surfTarget = inWater ? 0.45
    : Math.max(0.35, 1 - rough * 0.45 - slope * 0.5);
  car.surface += (surfTarget - car.surface) * Math.min(1, 4 * dt);

  const accel = (inWater ? car.accel * 0.35 : car.accel) * car.surface;
  const drag = inWater ? 1.8 : car.drag;
  const topSpeed = (inWater ? 14 : car.maxSpeed) * car.surface;
  const handbrake = keys.Space || keys.ShiftLeft || keys.ShiftRight || touch.drift;

  const fx = Math.sin(car.rot), fz = Math.cos(car.rot);
  let fwd = car.vx * fx + car.vz * fz; // signed speed along heading

  // longitudinal control
  if (throttle > 0) fwd += accel * dt;
  else if (throttle < 0) fwd -= (fwd > 0 ? car.brake * (inWater ? 0.6 : 1) : accel * 0.6) * dt;
  else fwd -= fwd * drag * dt;
  if (handbrake) fwd -= fwd * 0.9 * dt; // handbrake scrubs speed gently
  // gravity assist on downhill grades
  if (!inWater && throttle === 0 && grade < -0.04) fwd += -grade * 10 * dt;
  fwd = THREE.MathUtils.clamp(fwd, -topSpeed * 0.4, topSpeed);

  // drift state: handbrake, or coasting steer at high speed
  const speed = Math.abs(fwd);
  car.drifting = handbrake || (steer !== 0 && speed > 18 && throttle === 0);

  // steering — drifts rotate the car faster than the velocity vector
  car.rot += steer * car.turnRate * (car.drifting ? 1.9 : 1) * dt
    * Math.min(1, speed / 8) * Math.sign(fwd || 1);

  // grip blends velocity toward the heading — low grip = free slide
  const grip = car.drifting ? (inWater ? 1.0 : 1.4) : 7;
  const k = Math.min(1, grip * dt);
  const nfx = Math.sin(car.rot), nfz = Math.cos(car.rot);
  car.vx += (nfx * fwd - car.vx) * k;
  car.vz += (nfz * fwd - car.vz) * k;
  // while drifting, bleed a little speed so slides arc naturally
  if (car.drifting) { car.vx *= 1 - 0.25 * dt; car.vz *= 1 - 0.25 * dt; }

  car.x += car.vx * dt;
  car.z += car.vz * dt;
  car.speed = fwd;

  // map border: hard walls on all 4 sides (rim mountains rise beyond this)
  const BOUND = 445;
  if (car.x > BOUND) { car.x = BOUND; car.vx = Math.min(car.vx, 0) * -0.25; }
  else if (car.x < -BOUND) { car.x = -BOUND; car.vx = Math.max(car.vx, 0) * -0.25; }
  if (car.z > BOUND) { car.z = BOUND; car.vz = Math.min(car.vz, 0) * -0.25; }
  else if (car.z < -BOUND) { car.z = -BOUND; car.vz = Math.max(car.vz, 0) * -0.25; }

  // hard track boundary: geometric clamp to the road corridor —
  // cannot be tunneled through regardless of speed or collider gaps
  const ri = nearestRoad(car.x, car.z);
  if (ri && ri.d > 5.8) {
    const ux = car.x - ri.rx, uz = car.z - ri.rz;
    const ul = Math.hypot(ux, uz) || 1;
    car.x = ri.rx + (ux / ul) * 5.8;
    car.z = ri.rz + (uz / ul) * 5.8;
    const vn = car.vx * (ux / ul) + car.vz * (uz / ul);
    if (vn > 0) { car.vx -= vn * (ux / ul); car.vz -= vn * (uz / ul); }
  }

  // collide with trees & rocks — push out and bounce velocity
  const CAR_RADIUS = 1.7;
  for (const c of colliders) {
    if (Math.abs(terrainH - (c.h ?? terrainH)) > 3) continue; // different level — no hit
    const dx = car.x - c.x, dz = car.z - c.z;
    const minDist = c.r + CAR_RADIUS;
    const d2 = dx * dx + dz * dz;
    if (d2 < minDist * minDist && d2 > 1e-6) {
      const d = Math.sqrt(d2);
      car.x = c.x + (dx / d) * minDist;
      car.z = c.z + (dz / d) * minDist;
      const nx = dx / d, nz = dz / d;
      const vn = car.vx * nx + car.vz * nz;
      if (vn < 0) {
        const rest = car.drifting ? 1.1 : 1.5; // slides along obstacles while drifting
        car.vx -= rest * vn * nx; car.vz -= rest * vn * nz;
      }
    }
  }

  // car-vs-car: remote players are solid — crash into them, don't ghost through
  for (const r of remoteCars.values()) {
    const rx = r.mesh.position.x, rz = r.mesh.position.z;
    const dx = car.x - rx, dz = car.z - rz;
    const minD = 3.3; // two car widths
    const d2 = dx * dx + dz * dz;
    if (d2 < minD * minD && d2 > 1e-6) {
      const d = Math.sqrt(d2), nx = dx / d, nz = dz / d;
      car.x = rx + nx * minD;
      car.z = rz + nz * minD;
      const vn = car.vx * nx + car.vz * nz;
      if (vn < 0) {
        // bounce harder than walls — real crash feel
        car.vx -= 1.8 * vn * nx; car.vz -= 1.8 * vn * nz;
      }
    }
  }

  // suspension: sample terrain at 5 points (center + corners) and average
  let groundTarget;
  if (inWater) {
    // floating on water: gentle bob at the surface
    groundTarget = -0.15 + Math.sin(performance.now() * 0.004) * 0.06;
  } else {
    const cx = Math.cos(car.rot), sx = Math.sin(car.rot);
    let sum = heightAt(car.x, car.z);
    for (const [ox, oz] of [[1.3, 1.3], [-1.3, 1.3], [1.3, -1.3], [-1.3, -1.3]]) {
      sum += heightAt(car.x + ox * cx + oz * sx, car.z - ox * sx + oz * cx);
    }
    groundTarget = sum / 5;
  }
  // track vertical speed estimate while grounded (for jump launches)
  car.vyEst += ((groundTarget - car.groundY) / Math.max(dt, 0.001) - car.vyEst) * 0.15;

  // launch: ground drops away faster than suspension can follow at speed
  if (!car.airborne && !inWater && speed > 10 && car.groundY - groundTarget > 0.7) {
    car.airborne = true;
    car.airY = car.groundY;
    car.vy = THREE.MathUtils.clamp(car.vyEst, 2, 16); // launch off the crest
  }

  if (car.airborne) {
    // ballistic flight — real gravity arc
    car.vy -= 26 * dt;
    car.airY += car.vy * dt;
    if (car.airY <= groundTarget) {
      // touchdown
      car.airY = groundTarget;
      car.airborne = false;
      car.vy = 0;
      for (let i = 0; i < 12; i++) { // landing dust poof
        const a = Math.random() * Math.PI * 2;
        spawnP(car.x + Math.cos(a) * 1.2, groundTarget + 0.3, car.z + Math.sin(a) * 1.2,
          Math.cos(a) * 2, 1 + Math.random() * 2, Math.sin(a) * 2,
          0.5 + Math.random() * 0.4, 0.9 + Math.random() * 0.8,
          0.72, 0.62, 0.48, 2.5, 0.5);
      }
    }
    car.groundY = car.airY;
  } else {
    // smooth over time → no popping on bumps
    car.groundY += (groundTarget - car.groundY) * Math.min(1, 10 * dt);
  }
  const groundY = car.groundY;
  localMesh.position.set(car.x, groundY, car.z);

  // tilt the car to match the terrain slope (smoothed, level on water)
  const ahead = heightAt(car.x + Math.sin(car.rot) * 2, car.z + Math.cos(car.rot) * 2);
  const side = heightAt(car.x + Math.cos(car.rot) * 2, car.z - Math.sin(car.rot) * 2);
  const pitchT = inWater ? 0 : car.airborne ? -0.1 : Math.atan2(groundY - ahead, 4) * 0.8;
  const rollT = inWater ? Math.sin(performance.now() * 0.003) * 0.03 : Math.atan2(side - groundY, 4) * 0.8;
  car.pitch += (pitchT - car.pitch) * Math.min(1, 6 * dt);
  car.roll += (rollT - car.roll) * Math.min(1, 6 * dt);
  localMesh.rotation.order = 'YXZ';
  localMesh.rotation.y = car.rot;
  localMesh.rotation.x = car.pitch;
  localMesh.rotation.z = car.roll;

  car.inWater = inWater;
}

// ---------- Camera ----------
const camLookAt = new THREE.Vector3();

const camPos = new THREE.Vector3();
let camFov = 75;

function updateCamera(dt) {
  // third-person chase cam: behind the car; during drifts, behind the
  // velocity vector so you can see the slide angle
  let fx = Math.sin(car.rot), fz = Math.cos(car.rot);
  if (car.drifting) {
    const vl = Math.hypot(car.vx, car.vz);
    if (vl > 3) { fx = car.vx / vl; fz = car.vz / vl; }
  }
  const groundY = car.groundY; // smoothed suspension height
  const tx = car.x - fx * 8;
  const ty = groundY + 4.5;
  const tz = car.z - fz * 8;
  // critically-damped-ish smoothing → cinematic weight instead of rigid follow
  const k = 1 - Math.exp(-7 * dt);
  camPos.x += (tx - camPos.x) * k;
  camPos.y += (ty - camPos.y) * k;
  camPos.z += (tz - camPos.z) * k;
  camera.position.copy(camPos);
  camLookAt.set(car.x + fx * 4, groundY + 1.2, car.z + fz * 4);
  camera.lookAt(camLookAt);

  // speed FOV kick — subtle sense of velocity
  const speedFov = 75 + Math.min(14, Math.abs(car.speed) * 0.32);
  camFov += (speedFov - camFov) * Math.min(1, 4 * dt);
  if (Math.abs(camera.fov - camFov) > 0.05) {
    camera.fov = camFov;
    camera.updateProjectionMatrix();
  }
}

// ---------- Remote interpolation ----------
function lerpAngle(a, b, t) {
  let d = (b - a) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return a + d * t;
}

function updateRemoteCars(dt) {
  const now = performance.now();
  const delay = 120; // ms of interpolation delay
  for (const [id, r] of remoteCars) {
    // remove cars that stopped sending updates (missed leave / stale session)
    if (now - r.lastUpdate > 3000) {
      removeRemote(id);
      continue;
    }
    const buf = remoteBuffer.get(id);
    // drop old samples
    while (buf.length > 2 && buf[1].t < now - delay) buf.shift();
    if (buf.length >= 2) {
      const [a, b] = [buf[buf.length - 2], buf[buf.length - 1]];
      const t = Math.min(1, Math.max(0, (now - delay - a.t) / (b.t - a.t || 1)));
      r.mesh.position.x = a.x + (b.x - a.x) * t;
      r.mesh.position.z = a.z + (b.z - a.z) * t;
      // remote cars obey the same track walls (visual clamp)
      const rri = nearestRoad(r.mesh.position.x, r.mesh.position.z);
      if (rri && rri.d > 5.8) {
        const ux = r.mesh.position.x - rri.rx, uz = r.mesh.position.z - rri.rz;
        const ul = Math.hypot(ux, uz) || 1;
        r.mesh.position.x = rri.rx + (ux / ul) * 5.8;
        r.mesh.position.z = rri.rz + (uz / ul) * 5.8;
      }
      const rh = heightAt(r.mesh.position.x, r.mesh.position.z);
      const targetY = rh < 0.4 ? -0.15 : rh;
      r.gy = r.gy === undefined ? targetY : r.gy + (targetY - r.gy) * Math.min(1, 8 * dt);
      r.mesh.position.y = r.gy; // smoothed height — no popping on bumps
      r.mesh.rotation.y = lerpAngle(a.rot, b.rot, t);
    }
  }
}

// ---------- Particles: water splash & dust ----------
const MAX_P = 400;
const particles = [];

function makeSoftDot() {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.5, 'rgba(255,255,255,0.5)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(c);
}

const pGeo = new THREE.BufferGeometry();
const pPos = new Float32Array(MAX_P * 3);
const pSize = new Float32Array(MAX_P);
const pAlpha = new Float32Array(MAX_P);
const pCol = new Float32Array(MAX_P * 3);
pGeo.setAttribute('position', new THREE.BufferAttribute(pPos, 3).setUsage(THREE.DynamicDrawUsage));
pGeo.setAttribute('aSize', new THREE.BufferAttribute(pSize, 1).setUsage(THREE.DynamicDrawUsage));
pGeo.setAttribute('aAlpha', new THREE.BufferAttribute(pAlpha, 1).setUsage(THREE.DynamicDrawUsage));
pGeo.setAttribute('aColor', new THREE.BufferAttribute(pCol, 3).setUsage(THREE.DynamicDrawUsage));

const pMat = new THREE.ShaderMaterial({
  uniforms: { map: { value: makeSoftDot() } },
  vertexShader: `
    attribute float aSize; attribute float aAlpha; attribute vec3 aColor;
    varying float vA; varying vec3 vC;
    void main() {
      vA = aAlpha; vC = aColor;
      vec4 mv = modelViewMatrix * vec4(position, 1.0);
      gl_PointSize = aSize * (260.0 / -mv.z);
      gl_Position = projectionMatrix * mv;
    }`,
  fragmentShader: `
    uniform sampler2D map; varying float vA; varying vec3 vC;
    void main() {
      vec4 t = texture2D(map, gl_PointCoord);
      gl_FragColor = vec4(vC, t.a * vA);
      if (gl_FragColor.a < 0.01) discard;
    }`,
  transparent: true, depthWrite: false,
});
const points = new THREE.Points(pGeo, pMat);
points.frustumCulled = false;
scene.add(points);

function spawnP(x, y, z, vx, vy, vz, ttl, size, r, g, b, grav = 7, a0 = 0.9) {
  if (particles.length >= MAX_P) return;
  particles.push({ x, y, z, vx, vy, vz, life: ttl, ttl, size, r, g, b, grav, a0 });
}

function updateParticles(dt) {
  let w = 0;
  for (let i = 0; i < particles.length; i++) {
    const p = particles[i];
    p.life -= dt;
    if (p.life <= 0) continue;
    p.vy -= p.grav * dt;
    p.vy *= 0.995; // slight air drag
    p.x += p.vx * dt; p.y += p.vy * dt; p.z += p.vz * dt;
    p.vx *= 0.99; p.vz *= 0.99;
    if (p.y < 0.05) { p.y = 0.05; p.vy *= -0.3; p.vx *= 0.7; p.vz *= 0.7; } // ground bounce
    particles[w++] = p;
    const j = w - 1, t = 1 - p.life / p.ttl; // 0 → 1 over lifetime
    pPos[j * 3] = p.x; pPos[j * 3 + 1] = p.y; pPos[j * 3 + 2] = p.z;
    pSize[j] = p.size * (1 + t * 1.6);        // puffs expand as they fade
    pAlpha[j] = Math.min(1, p.life / p.ttl) * p.a0;
    pCol[j * 3] = p.r; pCol[j * 3 + 1] = p.g; pCol[j * 3 + 2] = p.b;
  }
  particles.length = w;
  pGeo.setDrawRange(0, w);
  pGeo.attributes.position.needsUpdate = true;
  pGeo.attributes.aSize.needsUpdate = true;
  pGeo.attributes.aAlpha.needsUpdate = true;
  pGeo.attributes.aColor.needsUpdate = true;
}

// ---------- Water ripples: soft expanding rings on the lake surface ----------
function makeRingTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const ctx = c.getContext('2d');
  ctx.strokeStyle = 'rgba(255,255,255,0.9)';
  ctx.lineWidth = 7;
  ctx.shadowColor = 'rgba(255,255,255,0.9)';
  ctx.shadowBlur = 12;
  ctx.beginPath();
  ctx.arc(64, 64, 48, 0, Math.PI * 2);
  ctx.stroke();
  return new THREE.CanvasTexture(c);
}
const ringTex = makeRingTexture();
const ripples = [];
let rippleTimer = 0, moteTimer = 0, puddleTimer = 0;
{
  const rippleGeo = new THREE.PlaneGeometry(1, 1);
  for (let i = 0; i < 40; i++) {
    const m = new THREE.Mesh(rippleGeo, new THREE.MeshBasicMaterial({
      map: ringTex, color: 0xcfe8f4, transparent: true, opacity: 0,
      depthWrite: false, side: THREE.DoubleSide,
    }));
    m.rotation.x = -Math.PI / 2;
    m.visible = false;
    m.position.y = 0.06;
    scene.add(m);
    ripples.push({ m, life: 0, ttl: 1 });
  }
}

function spawnRipple(x, z, size = 1, delay = 0, y = 0.06) {
  const r = ripples.find((r) => r.life <= 0);
  if (!r) return;
  r.m.position.set(x, y, z);
  r.m.rotation.z = Math.random() * Math.PI * 2;
  r.m.visible = true;
  r.life = r.ttl = (0.9 + size * 0.4) + delay;
  r.size = 1.5 + size * 3;
}

function updateRipples(dt) {
  for (const r of ripples) {
    if (r.life <= 0) continue;
    r.life -= dt;
    if (r.life <= 0) { r.m.visible = false; continue; }
    const t = 1 - r.life / r.ttl;
    const s = (0.5 + t * r.size) * 2.4;
    r.m.scale.set(s, s, 1);
    r.m.material.opacity = (1 - t) * (1 - t) * 0.55; // ease-out fade
  }
}

// ---------- Post-processing: bloom ----------
const composer = new EffectComposer(renderer);
composer.addPass(new RenderPass(scene, camera));
const bloom = new UnrealBloomPass(
  new THREE.Vector2(innerWidth, innerHeight), 0.45, 0.7, 0.72
);
composer.addPass(bloom);
composer.addPass(new OutputPass());

// ---------- Main loop ----------
const clock = new THREE.Clock();
function tick() {
  const dt = Math.min(clock.getDelta(), 0.05);
  const gy = heightAt(car.x, car.z);
  sun.position.set(car.x + sunDir.x * 160, gy + sunDir.y * 160, car.z + sunDir.z * 160);
  sun.target.position.set(car.x, gy, car.z);
  sun.target.updateMatrixWorld();

  // light shafts follow the player; the sun itself stays fixed in the sky
  shafts.position.set(car.x, gy, car.z);
  // gentle opacity shimmer for crepuscular rays (positions stay parallel to sun)
  for (const sh of shafts.children) {
    sh.material.opacity = sh.userData.baseOpacity * (0.75 + 0.25 * Math.sin(performance.now() * 0.001 + sh.id));
  }

  // drift fog banks around the player, wrapping within a 640-unit box
  for (const f of fogBanks) {
    f.ox += f.sp * dt;
    if (f.ox > 320) f.ox -= 640;
    if (f.ox < -320) f.ox += 640;
    const wx = car.x + f.ox, wz = car.z + f.oz;
    f.s.position.set(wx, heightAt(wx, wz) + f.h, wz);
  }

  // drift clouds with the wind, wrapping around the player
  for (const c of clouds) {
    c.ox += c.sp * dt * 8;
    if (c.ox > 750) c.ox -= 1500;
    c.s.position.set(car.x + c.ox, c.y, car.z + c.oz);
  }

  // ambient dust motes floating in the air (dry, hazy atmosphere)
  moteTimer += dt;
  if (moteTimer > 0.35) {
    moteTimer = 0;
    const a = Math.random() * Math.PI * 2;
    const rr = 5 + Math.random() * 40;
    const d = 0.6 + Math.random() * 0.3;
    spawnP(
      car.x + Math.cos(a) * rr, 1 + Math.random() * 8, car.z + Math.sin(a) * rr,
      0.8 + Math.random() * 1.2, 0.05 + Math.random() * 0.15, 0.3 + Math.random() * 0.5,
      3 + Math.random() * 3, 0.35 + Math.random() * 0.5,
      d, d * 0.85, d * 0.6,
      -0.05, 0.18
    );
  }

  // wingtip vortices: pale swirling particles shed from the rear wingtips
  if (!car.inWater && Math.abs(car.speed) > 12) {
    const fx = Math.sin(car.rot), fz = Math.cos(car.rot);
    const cx = Math.cos(car.rot), sz = Math.sin(car.rot);
    const intensity = Math.min(2, Math.abs(car.speed) / 18);
    for (const side of [-0.95, 0.95]) {
      // local (±0.95, 1.15, -2.2) → world
      const lx = side, lz = -2.2;
      const wx = car.x + lx * cx + lz * fx;
      const wz = car.z - lx * sz + lz * fz;
      for (let i = 0; i < intensity; i++) {
        spawnP(
          wx, 1.15 + (Math.random() - 0.5) * 0.3, wz,
          -fx * car.speed * 0.12 + side * (1.5 + Math.random() * 2) + (Math.random() - 0.5),
          0.5 + Math.random() * 1.2,
          -fz * car.speed * 0.12 - side * (1.5 + Math.random() * 2) + (Math.random() - 0.5),
          0.7 + Math.random() * 0.5, 0.5 + Math.random() * 0.5,
          0.75, 0.85, 1.0,
          1.6, 0.5
        );
      }
    }
  }

  // exhaust smoke: soft gray puffs trailing from both exhausts
  if (Math.abs(car.speed) > 4) {
    const fx = Math.sin(car.rot), fz = Math.cos(car.rot);
    const cx = Math.cos(car.rot), sz = Math.sin(car.rot);
    const rate = Math.min(2, Math.abs(car.speed) / 14);
    for (const ex of [-0.55, 0.55]) {
      const lx = ex, lz = -2.35; // exhaust positions
      const wx = car.x + lx * cx + lz * fx;
      const wz = car.z - lx * sz + lz * fz;
      for (let i = 0; i < rate; i++) {
        const sh = 0.42 + Math.random() * 0.18;
        spawnP(
          wx, 0.4, wz,
          -fx * car.speed * 0.12 + (Math.random() - 0.5) * 0.8,
          0.9 + Math.random() * 1.4 - car.speed * 0.005,
          -fz * car.speed * 0.12 + (Math.random() - 0.5) * 0.8,
          1.1 + Math.random() * 1.1, 0.7 + Math.random() * 0.7,
          sh, sh, sh * 1.05,
          -0.4, 0.4 // negative gravity → smoke rises
        );
      }
    }
  }

  // animate koi: lazy circles under the water, tail wag + depth bob
  const nowS = performance.now() * 0.001;
  for (const f of koi) {
    f.a += f.spd * dt;
    const px = f.cx + Math.cos(f.a) * f.r;
    const pz = f.cz + Math.sin(f.a) * f.r;
    f.g.position.set(px, f.baseY + Math.sin(nowS * 0.7 + f.phase) * 0.15, pz);
    // heading = tangent of the circle
    f.g.rotation.y = Math.atan2(-Math.sin(f.a), Math.cos(f.a));
    f.tail.rotation.y = Math.sin(nowS * 6 + f.phase) * 0.55; // tail wag
    f.g.rotation.z = Math.sin(nowS * 1.3 + f.phase) * 0.08;  // gentle roll
  }

  // subtle shimmer on the water tint so the surface feels alive
  waterTint.material.opacity = 0.42 + Math.sin(nowS * 0.8) * 0.06;

  // water FX: scroll the two caustic layers at different rates → interference,
  // and feed time to the fresnel shader for its moving ripple term
  if (waterFx) {
    waterFx.causticA.map.offset.x += dt * 0.018;
    waterFx.causticA.map.offset.y += dt * 0.011;
    waterFx.causticB.map.offset.x -= dt * 0.013;
    waterFx.causticB.map.offset.y += dt * 0.017;
    waterFx.fresnelMat.uniforms.uTime.value = nowS;
  }

  // scroll puddle caustics
  if (puddleCausticTex) {
    puddleCausticTex.offset.x += dt * 0.025;
    puddleCausticTex.offset.y -= dt * 0.018;
  }

  // drift smoke: white tire smoke from both rear wheels while sliding
  if (car.drifting && Math.abs(car.speed) > 8) {
    const fx = Math.sin(car.rot), fz = Math.cos(car.rot);
    const cx = Math.cos(car.rot), sz = Math.sin(car.rot);
    for (const side of [-0.85, 0.85]) {
      const lx = side, lz = -1.5;
      const wx = car.x + lx * cx + lz * fx;
      const wz = car.z - lx * sz + lz * fz;
      const sh = 0.75 + Math.random() * 0.2;
      spawnP(
        wx, 0.5, wz,
        -fx * car.speed * 0.1 + (Math.random() - 0.5) * 2,
        0.8 + Math.random() * 1.5,
        -fz * car.speed * 0.1 + (Math.random() - 0.5) * 2,
        0.9 + Math.random() * 0.8, 0.9 + Math.random() * 0.8,
        sh, sh, sh,
        -0.3, 0.45
      );
    }
  }

  // water ripples: paired soft rings at front & rear wheels while on a lake
  if (car.inWater && Math.abs(car.speed) > 1.5) {
    rippleTimer += dt;
    if (rippleTimer > 0.1) {
      rippleTimer = 0;
      const fx = Math.sin(car.rot), fz = Math.cos(car.rot);
      const cx = Math.cos(car.rot), sz = Math.sin(car.rot);
      const sz2 = Math.abs(car.speed) / 14;
      // staggered pairs: front wheel pair, then rear pair on alternate ticks
      const phase = Math.floor(performance.now() / 100) % 2;
      for (const [lx, lz] of [[-0.95, 1.45], [0.95, 1.45], [-0.95, -1.45], [0.95, -1.45]]) {
        const front = lz > 0;
        if ((phase === 0) !== front) continue;
        const wx = car.x + lx * cx + lz * fx;
        const wz = car.z - lx * sz + lz * fz;
        spawnRipple(wx, wz, sz2, front ? 0 : 0.05);
      }
    }
  }

  // puddle ripples: driving through a puddle sends rings across its surface
  if (!car.inWater && Math.abs(car.speed) > 2) {
    puddleTimer += dt;
    if (puddleTimer > 0.12) {
      puddleTimer = 0;
      for (const p of puddles) {
        const pdx = car.x - p.x, pdz = car.z - p.z;
        const rr = p.r + 1.2;
        if (pdx * pdx + pdz * pdz < rr * rr) {
          spawnRipple(car.x, car.z, Math.min(1.4, Math.abs(car.speed) / 22), 0, p.y + 0.03);
          break;
        }
      }
    }
  }

  updateCar(dt);
  updateCamera(dt);
  updateRemoteCars(dt);
  updateParticles(dt);
  updateRipples(dt);

  // ---- checkpoint gate detection ----
  // R restarts the race at any time
  if (keys.KeyR) {
    keys.KeyR = false;
    gateIndex = 0; lapCount = 0;
    lastLapMs = 0; bestLapMs = 0;
    gatePassed.fill(false);
    raceFinished = false; raceTotalMs = 0;
    lapStart = performance.now(); raceStartTime = lapStart;
  }
  const g = gates[gateIndex % GATE_COUNT];
  if (g) {
    const gdx = car.x - g.x, gdz = car.z - g.z;
    const gdy = (car.groundY + 1) - g.y;
    if (gdx * gdx + gdz * gdz < 81 && Math.abs(gdy) < 12) {
      gatePassed[gateIndex % GATE_COUNT] = true; // ring turns lighter
      gateIndex++;
      if (gateIndex >= GATE_COUNT) {
        const ms = performance.now() - lapStart;
        lastLapMs = ms; lapCount++;
        if (!bestLapMs || ms < bestLapMs) bestLapMs = ms;
        if (ws?.readyState === 1) ws.send(JSON.stringify({ type: 'lap', ms, name: myName }));
        if (lapCount >= TOTAL_LAPS && !raceFinished) {
          raceFinished = true;
          raceTotalMs = performance.now() - raceStartTime;
          // persist total race time to this lobby's leaderboard (Firebase)
          if (myLobbyId && fbDb) {
            fbFns.set(fbFns.ref(fbDb, `lobbies/${myLobbyId}/results/${myUid}`),
              { name: myName, ms: Math.round(raceTotalMs) });
          }
        }
        gateIndex = 0; gatePassed.fill(false); lapStart = performance.now();
      }
      if (ws?.readyState === 1) ws.send(JSON.stringify({ type: 'race', cp: gateIndex, lap: lapCount }));
    }
    // ring states: passed = lighter, next = bright orange pulse, rest = dim
    const ni = gateIndex % GATE_COUNT;
    for (let i = 0; i < GATE_COUNT; i++) {
      gates[i].mesh.material = gatePassed[i] ? gateMatPassed
        : (i === ni ? gateMatNext : gateMatIdle);
    }
    g.mesh.scale.setScalar(1 + Math.sin(nowS * 5) * 0.06);
  }

  composer.render();
  requestAnimationFrame(tick);
}
// tick() is started from init() after the player presses start

// ---------- Firebase lobby system ----------
let myUid = localStorage.getItem('mcg1_uid');
if (!myUid) { myUid = crypto.randomUUID(); localStorage.setItem('mcg1_uid', myUid); }

let fbDb = null, fbFns = null;
async function getFb() {
  if (fbDb) return fbDb;
  const [appMod, dbMod, cfgMod] = await Promise.all([
    import('firebase/app'), import('firebase/database'), import('./firebase-config.js'),
  ]);
  fbDb = dbMod.getDatabase(appMod.initializeApp(cfgMod.firebaseConfig));
  fbFns = dbMod;
  return fbDb;
}

const $ = (id) => document.getElementById(id);
const panels = ['mainMenu', 'createForm', 'lobbyList', 'passPrompt', 'lobbyRoom'];
function showPanel(name) {
  for (const p of panels) $(p).hidden = p !== name;
}
function lobbyStatus(msg) { $('loadStatus').textContent = msg; }

let myLobbyId = null, amIOwner = false, lobbyOwner = null, raceStarted = false;
let pendingLobby = null;
let unsubPlayers = null, unsubStatus = null, unsubList = null, unsubResults = null;

async function createLobby() {
  const name = $('lobbyName').value.trim() || 'Lobby';
  const pass = $('lobbyPass').value;
  lobbyStatus('Creating lobby…');
  try {
    const db = await getFb();
    const id = fbFns.push(fbFns.ref(db, 'lobbies')).key;
    await fbFns.set(fbFns.ref(db, `lobbies/${id}`), {
      name, password: pass, owner: myUid, status: 'waiting', createdAt: Date.now(),
    });
    enterLobby(id, true);
  } catch (e) { lobbyStatus('Firebase error: ' + e.message); }
}

function enterLobby(id, owner) {
  const db = fbDb;
  myLobbyId = id; amIOwner = owner; raceStarted = false;
  showPanel('lobbyRoom');
  $('startRaceBtn').hidden = !amIOwner;
  $('roomStatus').textContent = amIOwner ? 'You are the host — press START RACE when ready' : 'Waiting for host to start…';

  fbFns.set(fbFns.ref(db, `lobbies/${id}/players/${myUid}`), { name: myName, joinedAt: Date.now() });

  unsubPlayers = fbFns.onValue(fbFns.ref(db, `lobbies/${id}/players`), (snap) => {
    const players = snap.val() || {};
    $('playerList').innerHTML = Object.values(players)
      .map(p => `• ${p.name}${p.name === myName ? ' (you)' : ''}`).join('<br>') || 'No players';
  });
  unsubResults = fbFns.onValue(fbFns.ref(db, `lobbies/${id}/results`), (snap) => {
    lobbyResults = snap.val() || {};
  });
  unsubStatus = fbFns.onValue(fbFns.ref(db, `lobbies/${id}`), (snap) => {
    const l = snap.val();
    if (!l) { lobbyStatus('Lobby closed.'); showPanel('mainMenu'); return; }
    lobbyOwner = l.owner;
    $('roomName').textContent = l.name + (l.password ? '  🔒' : '');
    // enforce the 4-player cap — late joiners get bounced
    const pcs = l.players ? Object.keys(l.players) : [];
    if (pcs.length > 4 && !l.players[myUid]) {
      fbFns.remove(fbFns.ref(db, `lobbies/${id}/players/${myUid}`));
      lobbyStatus('Lobby is full (max 4 players)');
      leaveLobby();
      return;
    }
    $('roomStatus').textContent = `${pcs.length}/4 players — ` +
      (amIOwner ? 'you are the host — press START RACE when ready' : 'waiting for host to start…');
    if (l.status === 'racing' && !raceStarted) {
      raceStarted = true;
      startGame(id);
    }
  });
}

function renderLobbyList(snap) {
  const entries = $('lobbyEntries');
  const lobbies = [];
  snap.forEach((c) => { const l = c.val(); if (l && l.status === 'waiting') lobbies.push({ id: c.key, ...l }); });
  if (!lobbies.length) { entries.innerHTML = '<div style="color:#7d93a8;text-align:center">No active lobbies</div>'; return; }
  entries.innerHTML = '';
  for (const l of lobbies) {
    const row = document.createElement('div');
    row.className = 'lobbyRow';
    const players = l.players ? Object.keys(l.players).length : 0;
    row.innerHTML = `<span>${l.password ? '🔒 ' : ''}${l.name}<br><small style="color:#7d93a8">${players} player${players === 1 ? '' : 's'}</small></span>`;
    const btn = document.createElement('button');
    btn.textContent = 'JOIN';
    btn.onclick = () => {
      const pc = l.players ? Object.keys(l.players).length : 0;
      if (pc >= 4) { lobbyStatus('That lobby is full (4/4)'); return; }
      if (l.password) {
        pendingLobby = l;
        $('passLobbyName').textContent = `🔒 ${l.name}`;
        $('passError').textContent = '';
        $('passInput').value = '';
        showPanel('passPrompt');
      } else {
        enterLobby(l.id, false);
      }
    };
    row.appendChild(btn);
    entries.appendChild(row);
  }
}

async function refreshLobbyList() {
  lobbyStatus('Loading lobbies…');
  try {
    const db = await getFb();
    const q = fbFns.query(fbFns.ref(db, 'lobbies'), fbFns.orderByChild('status'), fbFns.equalTo('waiting'));
    unsubList = fbFns.onValue(q, renderLobbyList, (e) => { $('lobbyEntries').innerHTML = 'Error: ' + e.message; });
    lobbyStatus('');
  } catch (e) { lobbyStatus('Firebase error: ' + e.message); }
}

function tryPasswordJoin() {
  if (!pendingLobby) return;
  if ($('passInput').value === pendingLobby.password) {
    enterLobby(pendingLobby.id, false);
  } else {
    $('passError').textContent = 'Incorrect password';
  }
}

async function leaveLobby() {
  if (myLobbyId && fbDb) {
    try {
      if (amIOwner) {
        await fbFns.remove(fbFns.ref(fbDb, `lobbies/${myLobbyId}`)); // owner leaving closes the lobby
      } else {
        await fbFns.remove(fbFns.ref(fbDb, `lobbies/${myLobbyId}/players/${myUid}`));
      }
    } catch (e) { /* ignore */ }
  }
  if (unsubPlayers) unsubPlayers();
  if (unsubStatus) unsubStatus();
  if (unsubList) unsubList();
  if (unsubResults) unsubResults();
  myLobbyId = null; amIOwner = false; lobbyResults = {};
  showPanel('mainMenu');
}

async function startRace() {
  if (!amIOwner || !myLobbyId) return;
  try {
    await fbFns.update(fbFns.ref(fbDb, `lobbies/${myLobbyId}`), { status: 'racing', raceStart: Date.now() });
  } catch (e) { lobbyStatus('Error starting: ' + e.message); }
}

function startGame(roomId) {
  activeRoom = roomId;
  document.getElementById('menu').style.display = 'none';
  init(roomId);
}

// ---------- Game start ----------
const frame = () => new Promise((r) => setTimeout(r, 30));

async function init(roomId) {
  activeRoom = roomId || 'public';
  const status = document.getElementById('loadStatus');

  status.textContent = 'Generating terrain…';
  await frame();
  const t = buildTerrain(scene);
  terrain = t.terrain; water = t.water; waterTint = t.waterTint; waterFx = t.waterFx;
  colliders = t.colliders; koi = t.koi;

  status.textContent = 'Texturing terrain…';
  await frame();
  const terrainDetail = makeNoiseTexture({ size: 256, mean: 0.82, amp: 0.18, scale: 24, octaves: 5 });
  terrainDetail.repeat.set(160, 160);
  terrain.material.map = terrainDetail;
  terrain.material.bumpMap = terrainDetail;
  terrain.material.roughnessMap = terrainDetail; // patchy roughness variation
  terrain.material.bumpScale = 0.6;
  terrain.material.envMapIntensity = 0.15;
  const terrainNormal = makeNormalTexture({ size: 256, scale: 24, strength: 1.6 });
  terrainNormal.repeat.set(160, 160);
  terrain.material.normalMap = terrainNormal;
  terrain.material.normalScale = new THREE.Vector2(0.7, 0.7);
  terrain.material.needsUpdate = true;

  status.textContent = 'Placing player…';
  await frame();
  // spawn on the road ~13 units behind the start/finish gate, facing it
  {
    const g0 = gatePositions[0];
    // nearest road sample to gate 0, then step back along the spline
    let si = 0, sd = 1e9;
    roadSamples.forEach((s, i) => {
      const d = (s.x - g0.x) ** 2 + (s.z - g0.z) ** 2;
      if (d < sd) { sd = d; si = i; }
    });
    const back = roadSamples[(si - 5 + roadSamples.length) % roadSamples.length];
    const fwd = roadSamples[(si + 1) % roadSamples.length];
    car.x = back.x; car.z = back.z;
    car.rot = Math.atan2(fwd.x - back.x, fwd.z - back.z);
    car.vx = car.vz = 0;
  }
  for (const c of colliders) {
    const dx = car.x - c.x, dz = car.z - c.z;
    const minDist = c.r + 2;
    const d2 = dx * dx + dz * dz;
    if (d2 < minDist * minDist && d2 > 1e-6) {
      const d = Math.sqrt(d2);
      car.x = c.x + (dx / d) * minDist;
      car.z = c.z + (dz / d) * minDist;
    }
  }
  car.groundY = heightAt(car.x, car.z);

  status.textContent = 'Setting up race…';
  await frame();
  buildGates();
  buildRoad();
  buildPuddles();
  lapStart = performance.now(); raceStartTime = lapStart;

  status.textContent = 'Connecting…';
  await frame();
  connect();

  document.getElementById('menu').style.display = 'none';
  if (isTouchDevice) document.getElementById('touchUI').hidden = false;
  tick();
}

// ---------- menu wiring ----------
$('createBtn').addEventListener('click', () => { $('lobbyName').value = ''; $('lobbyPass').value = ''; showPanel('createForm'); });
$('joinBtn').addEventListener('click', () => { showPanel('lobbyList'); refreshLobbyList(); });
$('quickBtn').addEventListener('click', () => init('public'));
$('createConfirm').addEventListener('click', createLobby);
$('passConfirm').addEventListener('click', tryPasswordJoin);
$('startRaceBtn').addEventListener('click', startRace);
$('leaveLobbyBtn').addEventListener('click', leaveLobby);
$('passInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') tryPasswordJoin(); });
document.querySelectorAll('.backBtn').forEach(b => b.addEventListener('click', () => showPanel('mainMenu')));

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
  composer.setSize(innerWidth, innerHeight);
});

// HUD
setInterval(() => {
  const now = performance.now();
  let s = '';
  if (lastFinish && now - lastFinish.t < 6000) {
    s += `>>> ${lastFinish.name} finished a lap in ${fmtMs(lastFinish.ms)} <<<\n`;
  }
  if (raceFinished) {
    s += `*** RACE COMPLETE — ${fmtMs(raceTotalMs)} total ***  (press R to restart)\n`;
  } else {
    s += `${myName}  |  LAP ${lapCount + 1}/${TOTAL_LAPS}  |  ${fmtMs(now - lapStart)}  |  last ${fmtMs(lastLapMs)}  |  best ${fmtMs(bestLapMs)}\n`;
  }
  // live standings — position determined by rings cleared
  const standings = computeStandings();
  s += '— standings —\n';
  standings.slice(0, 4).forEach((e, i) => {
    const prog = `L${Math.floor(e.score / GATE_COUNT) + 1}·CP${(e.score % GATE_COUNT) + 1}`;
    s += `${i + 1}. ${e.name}  ${prog}\n`;
  });
  // this lobby's best race times (Firebase), your name highlighted
  const results = Object.entries(lobbyResults)
    .map(([uid, r]) => ({ uid, ...r })).sort((a, b) => a.ms - b.ms).slice(0, 5);
  if (results.length) {
    s += '— lobby best —\n';
    results.forEach((r, i) => {
      s += `${i + 1}. ${r.name}${r.uid === myUid ? ' ◄ YOU' : ''}  ${fmtMs(r.ms)}\n`;
    });
  }
  s += `players: ${remoteCars.size + 1}   speed: ${Math.abs(car.speed).toFixed(1)}\n`;
  if (leaderboard.length) {
    s += '— leaderboard —\n';
    leaderboard.slice(0, 5).forEach((r, i) => { s += `${i + 1}. ${r.name}  ${fmtMs(r.ms)}\n`; });
  }
  if (raceStates.size) {
    s += 'racers: ' + [...raceStates.values()].slice(0, 4)
      .map(r => `${r.name} L${r.lap + 1}·CP${r.cp}`).join('  ');
  }
  hud.textContent = s;
}, 250);
