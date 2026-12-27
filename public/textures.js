import * as THREE from 'three';

// ---------- tiny deterministic value noise for textures ----------
function hash2(x, y) {
  let h = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
  return h - Math.floor(h);
}
function smooth(t) { return t * t * (3 - 2 * t); }
function vnoise(x, y) {
  const xi = Math.floor(x), yi = Math.floor(y);
  const xf = x - xi, yf = y - yi;
  const a = hash2(xi, yi), b = hash2(xi + 1, yi);
  const c = hash2(xi, yi + 1), d = hash2(xi + 1, yi + 1);
  const u = smooth(xf), v = smooth(yf);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}
function fbm(x, y, octaves = 4) {
  let amp = 1, freq = 1, sum = 0, norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += amp * vnoise(x * freq, y * freq);
    norm += amp;
    amp *= 0.5;
    freq *= 2;
  }
  return sum / norm;
}

/**
 * Grayscale FBM noise texture rendered to a canvas.
 * @param {object} opts
 * @param {number} opts.size   canvas size in px (default 256)
 * @param {number} opts.mean   average brightness 0..1 (default 0.85)
 * @param {number} opts.amp    contrast around mean (default 0.15)
 * @param {number} opts.scale  noise frequency (default 8 cells across texture)
 * @param {number} opts.octaves fbm detail (default 4)
 */
export function makeNoiseTexture({ size = 256, mean = 0.85, amp = 0.15, scale = 8, octaves = 4 } = {}) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(size, size);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const n = fbm((x / size) * scale, (y / size) * scale, octaves);
      // sharpen slightly so texture has grain rather than smooth blobs
      const v = Math.min(1, Math.max(0, mean + (n - 0.5) * 2 * amp));
      const i = (y * size + x) * 4;
      const g = Math.round(v * 255);
      img.data[i] = g;
      img.data[i + 1] = g;
      img.data[i + 2] = g;
      img.data[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * Leaf-cluster texture for alpha-cutout foliage (use with alphaTest).
 * Draws many small leaf ellipses on a transparent background.
 */
export function makeLeafTexture({ size = 128, count = 260 } = {}) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, size, size);

  for (let i = 0; i < count; i++) {
    const x = Math.random() * size;
    const y = Math.random() * size;
    // bias leaves toward center so the card silhouette is roughly round
    const dx = x - size / 2, dy = y - size / 2;
    if (dx * dx + dy * dy > (size * 0.48) ** 2) continue;
    const r = 3 + Math.random() * 6;
    const shade = 0.75 + Math.random() * 0.5;
    const g = Math.round(90 * shade), rr = Math.round(40 * shade);
    ctx.fillStyle = `rgb(${rr},${g},${Math.round(50 * shade)})`;
    ctx.beginPath();
    ctx.ellipse(x, y, r, r * 0.55, Math.random() * Math.PI, 0, Math.PI * 2);
    ctx.fill();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * Grass-blade texture for alpha-cutout grass tufts (use with alphaTest).
 * Draws many tapered vertical blades on a transparent background.
 */
export function makeGrassTexture({ size = 128 } = {}) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, size, size);

  // sparse thin blades with a dark-base → light-tip gradient
  for (let i = 0; i < 55; i++) {
    const bx = size * (0.15 + Math.random() * 0.7);
    const by = size * (0.98 + Math.random() * 0.05);
    const tipX = bx + (Math.random() - 0.5) * size * 0.6;
    const tipY = size * (0.1 + Math.random() * 0.45);
    const w = 0.5 + Math.random() * 1.1;
    const shade = 0.65 + Math.random() * 0.7;

    const grad = ctx.createLinearGradient(0, by, 0, tipY);
    grad.addColorStop(0, `rgb(${Math.round(35 * shade)},${Math.round(85 * shade)},${Math.round(30 * shade)})`);
    grad.addColorStop(1, `rgb(${Math.round(115 * shade)},${Math.round(195 * shade)},${Math.round(75 * shade)})`);
    ctx.fillStyle = grad;

    ctx.beginPath();
    ctx.moveTo(bx - w, by);
    ctx.quadraticCurveTo(bx - w * 0.3, (by + tipY) / 2, tipX, tipY);
    ctx.quadraticCurveTo(bx + w * 0.3, (by + tipY) / 2, bx + w, by);
    ctx.closePath();
    ctx.fill();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * Tangent-space normal map generated from FBM height (Sobel gradients).
 * Use as material.normalMap — gives real per-pixel surface relief.
 */
export function makeNormalTexture({ size = 256, scale = 8, strength = 2.0 } = {}) {
  const heights = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      heights[y * size + x] = fbm((x / size) * scale, (y / size) * scale, 5);
    }
  }
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(size, size);
  const h = (x, y) => heights[((y + size) % size) * size + ((x + size) % size)];

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // Sobel gradients
      const dx = (h(x + 1, y - 1) + 2 * h(x + 1, y) + h(x + 1, y + 1))
               - (h(x - 1, y - 1) + 2 * h(x - 1, y) + h(x - 1, y + 1));
      const dy = (h(x - 1, y + 1) + 2 * h(x, y + 1) + h(x + 1, y + 1))
               - (h(x - 1, y - 1) + 2 * h(x, y - 1) + h(x + 1, y - 1));
      let nx = -dx * strength, ny = dy * strength, nz = 1;
      const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
      const i = (y * size + x) * 4;
      img.data[i] = ((nx / len) * 0.5 + 0.5) * 255;
      img.data[i + 1] = ((ny / len) * 0.5 + 0.5) * 255;
      img.data[i + 2] = ((nz / len) * 0.5 + 0.5) * 255;
      img.data[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.NoColorSpace;
  return tex;
}

/**
 * Wildflower texture — stem + simple 5-petal head on transparent bg.
 * Petals are near-white so instanceColor tints them; center stays darker.
 */
export function makeFlowerTexture({ size = 128 } = {}) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, size, size);

  const cx = size / 2, headY = size * 0.32;

  // stem
  ctx.strokeStyle = 'rgb(45,110,50)';
  ctx.lineWidth = size * 0.03;
  ctx.beginPath();
  ctx.moveTo(cx, size * 0.98);
  ctx.quadraticCurveTo(cx + size * 0.05, size * 0.65, cx, headY + size * 0.08);
  ctx.stroke();
  // small leaf on stem
  ctx.fillStyle = 'rgb(55,125,55)';
  ctx.beginPath();
  ctx.ellipse(cx + size * 0.07, size * 0.7, size * 0.07, size * 0.03, -0.5, 0, Math.PI * 2);
  ctx.fill();

  // petals (white → tinted per instance)
  ctx.fillStyle = 'rgb(245,245,240)';
  const petalR = size * 0.085, dist = size * 0.085;
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    ctx.beginPath();
    ctx.ellipse(cx + Math.cos(a) * dist, headY + Math.sin(a) * dist,
      petalR, petalR * 0.7, a, 0, Math.PI * 2);
    ctx.fill();
  }
  // center (darker → tints to a deeper shade)
  ctx.fillStyle = 'rgb(120,100,60)';
  ctx.beginPath();
  ctx.arc(cx, headY, size * 0.05, 0, Math.PI * 2);
  ctx.fill();

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * Caustic light-web texture for water — ridged FBM sharpened into thin
 * bright filaments on black. Tile with RepeatWrapping; scroll offsets in
 * the render loop for animated caustics.
 */
export function makeCausticTexture({ size = 256 } = {}) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(size, size);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / size, v = y / size;
      // two interfering ridged fields → web-like caustic filaments
      const r1 = 1 - Math.abs(fbm(u * 7, v * 7, 4) * 2 - 1);
      const r2 = 1 - Math.abs(fbm(u * 11 + 0.37, v * 11 + 0.61, 3) * 2 - 1);
      let c = Math.pow(Math.max(0, r1 - 0.58) / 0.42, 3)
            + Math.pow(Math.max(0, r2 - 0.62) / 0.38, 3) * 0.6;
      c = Math.min(1, c);
      const i = (y * size + x) * 4;
      const g = Math.round(c * 255);
      img.data[i] = g;
      img.data[i + 1] = g;
      img.data[i + 2] = Math.min(255, g + 20); // faint blue shift
      img.data[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * Conifer bough texture — dense needle strokes in a triangular spray
 * (use with alphaTest on foliage cards).
 */
export function makeNeedleTexture({ size = 128 } = {}) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, size, size);

  // needles: short strokes, denser toward the center, fanning upward
  for (let i = 0; i < 320; i++) {
    const t = Math.random();                    // 0 = bottom, 1 = top of spray
    const y = size * (0.95 - t * 0.88);
    const halfW = size * 0.4 * t + size * 0.04; // triangle silhouette
    const x = size / 2 + (Math.random() * 2 - 1) * halfW;
    const len = size * (0.03 + Math.random() * 0.08);
    const ang = -Math.PI / 2 + (Math.random() - 0.5) * 1.5;
    const x2 = x + Math.cos(ang) * len;
    const y2 = y + Math.sin(ang) * len;

    const shade = 0.55 + t * 0.55 + Math.random() * 0.15;
    ctx.strokeStyle = `rgb(${Math.round(25 * shade)},${Math.round(85 * shade)},${Math.round(35 * shade)})`;
    ctx.lineWidth = 1 + Math.random() * 1.2;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
