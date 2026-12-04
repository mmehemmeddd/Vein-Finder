/**
 * VeinOptix NIR-630nm Raw Optical Sensor Imaging Engine
 *
 * - Zero UI clutter, zero pulse animation, zero mouse positioning
 * - Deterministic 2D Perlin/fBm fractal noise for natural tortuous vessels,
 *   dermal wrinkles, follicular pores, subsurface scattering & CMOS sensor grain
 * - Two optical modes:
 *     1) raw_nir          : Matte monochrome ash-gray tissue + deep charcoal veins
 *     2) green_projection : Dark black-green floor + phosphor green vein network
 */
(() => {
  "use strict";

  const API_STATE_URL = "/api/state";
  const API_VEIN_MAP_URL = "/api/vision/vein_map";
  const POLL_INTERVAL_MS = 40; // 25 Hz sync with /sensor gyro & ESP32

  const canvas = document.getElementById("nirFeed");
  const ctx = canvas.getContext("2d");
  const nirTag = document.getElementById("nirTag");

  const state = {
    laser_active: true,
    intensity: 72,
    depth_mm: 6.5,
    mode: "raw_nir",
    scan_x: 50.0,
    scan_y: 50.0,
    camera_online: false,
  };

  let smoothBeamX = 0.5;
  let smoothBeamY = 0.5;
  let lastVeinMapFetchMs = 0;
  let liveVeinMapReady = false;
  const liveVeinMapImg = new Image();
  liveVeinMapImg.onload = () => {
    liveVeinMapReady = true;
  };

  // Offscreen optical cone compositing canvas
  const coneCanvas = document.createElement("canvas");
  const coneCtx = coneCanvas.getContext("2d");

  // Offscreen dermal tissue tile & live sensor noise grain tile
  const dermisTile = document.createElement("canvas");
  dermisTile.width = 512;
  dermisTile.height = 512;

  const grainTile = document.createElement("canvas");
  grainTile.width = 256;
  grainTile.height = 256;

  // Deterministic 2D Perlin / fBm Noise
  const perm = buildPermTable(63085);

  function buildPermTable(seed) {
    const p = new Uint8Array(512);
    const base = new Uint8Array(256);
    for (let i = 0; i < 256; i++) base[i] = i;
    let s = seed >>> 0;
    for (let i = 255; i > 0; i--) {
      s = (s * 1664525 + 1013904223) >>> 0;
      const j = s % (i + 1);
      const tmp = base[i];
      base[i] = base[j];
      base[j] = tmp;
    }
    for (let i = 0; i < 512; i++) p[i] = base[i & 255];
    return p;
  }

  function fade(t) {
    return t * t * t * (t * (t * 6 - 15) + 10);
  }

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  function grad2(hash, x, y) {
    const h = hash & 7;
    const u = h < 4 ? x : y;
    const v = h < 4 ? y : x;
    return ((h & 1) ? -u : u) + ((h & 2) ? -2.0 * v : 2.0 * v) * 0.5;
  }

  function perlin2D(x, y) {
    const xi = Math.floor(x) & 255;
    const yi = Math.floor(y) & 255;
    const xf = x - Math.floor(x);
    const yf = y - Math.floor(y);
    const u = fade(xf);
    const v = fade(yf);

    const aa = perm[perm[xi] + yi];
    const ab = perm[perm[xi] + yi + 1];
    const ba = perm[perm[xi + 1] + yi];
    const bb = perm[perm[xi + 1] + yi + 1];

    const x1 = lerp(grad2(aa, xf, yf), grad2(ba, xf - 1, yf), u);
    const x2 = lerp(grad2(ab, xf, yf - 1), grad2(bb, xf - 1, yf - 1), u);
    return lerp(x1, x2, v);
  }

  function fbm2D(x, y, octaves = 4) {
    let sum = 0;
    let amp = 0.5;
    let freq = 1.0;
    let norm = 0;
    for (let i = 0; i < octaves; i++) {
      sum += perlin2D(x * freq, y * freq) * amp;
      norm += amp;
      amp *= 0.5;
      freq *= 2.05;
    }
    return sum / norm;
  }

  function buildDermalTextureTile(tile) {
    const tctx = tile.getContext("2d");
    const w = tile.width;
    const h = tile.height;
    const img = tctx.createImageData(w, h);
    const data = img.data;

    // 1. Continuous fBm dermal tone variation + fine epidermal pore micro-relief
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        // Periodic blending for seamless tiling
        const nx = x / w;
        const ny = y / h;
        const n1 = fbm2D(nx * 14 + 3.1, ny * 14 + 7.4, 4);
        const n2 = fbm2D(nx * 46 + 11.7, ny * 46 + 2.9, 3);
        const ridge = Math.abs(perlin2D(nx * 28 + 1.2, ny * 10 + 5.8));

        // Combine subtle tissue mottling, fine Langer wrinkle creases, and micro-grain
        const shade = clamp(128 + n1 * 26 + n2 * 18 - (1.0 - ridge) * 10, 75, 175);
        const idx = (y * w + x) * 4;
        data[idx] = shade;
        data[idx + 1] = shade;
        data[idx + 2] = shade;
        data[idx + 3] = 44;
      }
    }
    tctx.putImageData(img, 0, 0);

    // 2. Organic skin wrinkles & micro-pores
    let s = 918273;
    const rand = () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 4294967296;
    };

    tctx.lineWidth = 0.7;
    for (let i = 0; i < 420; i++) {
      const x = rand() * w;
      const y = rand() * h;
      const len = 10 + rand() * 26;
      const ang = (rand() > 0.5 ? 0.16 : -0.16) + (rand() - 0.5) * 0.22;
      tctx.strokeStyle = `rgba(38, 40, 44, ${0.04 + rand() * 0.05})`;
      tctx.beginPath();
      tctx.moveTo(x, y);
      tctx.lineTo(x + Math.cos(ang) * len, y + Math.sin(ang) * len);
      tctx.stroke();
    }

    for (let i = 0; i < 2200; i++) {
      const x = rand() * w;
      const y = rand() * h;
      const r = 0.4 + rand() * 0.9;
      tctx.fillStyle = `rgba(26, 28, 32, ${0.05 + rand() * 0.08})`;
      tctx.beginPath();
      tctx.arc(x, y, r, 0, Math.PI * 2);
      tctx.fill();
    }
  }

  function buildSensorGrainTile(tile) {
    const tctx = tile.getContext("2d");
    const w = tile.width;
    const h = tile.height;
    const img = tctx.createImageData(w, h);
    const data = img.data;
    let s = 314159;
    for (let i = 0; i < data.length; i += 4) {
      s = (s * 1664525 + 1013904223) >>> 0;
      const v = (s >>> 24) & 255;
      data[i] = v;
      data[i + 1] = v;
      data[i + 2] = v;
      data[i + 3] = 26;
    }
    tctx.putImageData(img, 0, 0);
  }

  buildDermalTextureTile(dermisTile);
  buildSensorGrainTile(grainTile);

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function smoothstep(edge0, edge1, x) {
    const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
  }

  function cubicPt(p0, p1, p2, p3, t) {
    const mt = 1 - t;
    const mt2 = mt * mt;
    const t2 = t * t;
    return {
      u: mt2 * mt * p0.u + 3 * mt2 * t * p1.u + 3 * mt * t2 * p2.u + t2 * t * p3.u,
      v: mt2 * mt * p0.v + 3 * mt2 * t * p1.v + 3 * mt * t2 * p2.v + t2 * t * p3.v,
    };
  }

  /**
   * Builds a fractal-noise-perturbed organic vessel with natural tapering caliber
   * from rootRadiusMm to tipRadiusMm.
   */
  function createOrganicVessel({
    depthMm,
    rootRadiusMm,
    tipRadiusMm,
    noiseSeed,
    segments,
    wobble = 0.042,
    samplesPerSeg = 22,
  }) {
    const rawPts = [];
    for (let s = 0; s < segments.length; s++) {
      const [p0, p1, p2, p3] = segments[s];
      const start = s === 0 ? 0 : 1;
      for (let i = start; i <= samplesPerSeg; i++) {
        rawPts.push(cubicPt(p0, p1, p2, p3, i / samplesPerSeg));
      }
    }

    const total = rawPts.length;
    const points = rawPts.map((pt, idx) => {
      const t = idx / Math.max(1, total - 1);
      // Taper endpoints slightly less perturbed so anatomical junctions stay connected
      const env = Math.sin(t * Math.PI);
      const nU = fbm2D(pt.v * 7.5 + noiseSeed, pt.u * 4.5 + 1.3, 4);
      const nV = fbm2D(pt.u * 6.5 + 4.2, pt.v * 7.0 + noiseSeed, 3);
      const caliberNoise = 1.0 + 0.18 * fbm2D(t * 9.0 + noiseSeed, noiseSeed * 0.37, 3);
      const radiusMm = lerp(rootRadiusMm, tipRadiusMm, t) * caliberNoise;

      return {
        u: pt.u + nU * wobble * (0.28 + 0.72 * env),
        v: pt.v + nV * wobble * 0.45 * env,
        radiusMm: Math.max(0.35, radiusMm),
      };
    });

    return { depthMm, points };
  }

  /**
   * Generates a complete hierarchical subcutaneous vascular tree spanning
   * shallow magistral veins (1.5-3.5mm) down to deep micro-capillaries (4.0-8.3mm).
   */
  function buildFractalVascularNetwork() {
    const list = [];

    // 1. Primary Magistral Veins
    list.push(
      createOrganicVessel({
        depthMm: 2.0,
        rootRadiusMm: 2.1,
        tipRadiusMm: 1.75,
        noiseSeed: 1.4,
        wobble: 0.045,
        segments: [
          [{ u: -0.45, v: 0.96 }, { u: -0.49, v: 0.78 }, { u: -0.46, v: 0.62 }, { u: -0.42, v: 0.47 }],
          [{ u: -0.42, v: 0.47 }, { u: -0.39, v: 0.33 }, { u: -0.44, v: 0.20 }, { u: -0.48, v: 0.04 }],
        ],
      }),
      createOrganicVessel({
        depthMm: 2.8,
        rootRadiusMm: 1.95,
        tipRadiusMm: 1.65,
        noiseSeed: 3.9,
        wobble: 0.045,
        segments: [
          [{ u: 0.43, v: 0.96 }, { u: 0.47, v: 0.76 }, { u: 0.43, v: 0.58 }, { u: 0.40, v: 0.42 }],
          [{ u: 0.40, v: 0.42 }, { u: 0.37, v: 0.28 }, { u: 0.43, v: 0.16 }, { u: 0.46, v: 0.04 }],
        ],
      }),
      createOrganicVessel({
        depthMm: 1.7,
        rootRadiusMm: 2.3,
        tipRadiusMm: 2.0,
        noiseSeed: 6.2,
        wobble: 0.036,
        segments: [
          [{ u: -0.44, v: 0.26 }, { u: -0.20, v: 0.22 }, { u: 0.14, v: 0.16 }, { u: 0.42, v: 0.13 }],
        ],
      }),
      createOrganicVessel({
        depthMm: 3.2,
        rootRadiusMm: 1.65,
        tipRadiusMm: 1.35,
        noiseSeed: 9.7,
        wobble: 0.048,
        segments: [
          [{ u: 0.02, v: 0.96 }, { u: -0.05, v: 0.79 }, { u: 0.05, v: 0.62 }, { u: -0.01, v: 0.46 }],
          [{ u: -0.01, v: 0.46 }, { u: -0.06, v: 0.34 }, { u: -0.01, v: 0.23 }, { u: 0.09, v: 0.17 }],
        ],
      })
    );

    // 2. Secondary Tributaries & Mid-Depth Communicating Veins
    list.push(
      createOrganicVessel({
        depthMm: 4.1,
        rootRadiusMm: 1.35,
        tipRadiusMm: 0.85,
        noiseSeed: 12.1,
        segments: [
          [{ u: -0.24, v: 0.92 }, { u: -0.28, v: 0.72 }, { u: -0.21, v: 0.54 }, { u: -0.29, v: 0.36 }],
          [{ u: -0.29, v: 0.36 }, { u: -0.35, v: 0.27 }, { u: -0.40, v: 0.23 }, { u: -0.45, v: 0.19 }],
        ],
      }),
      createOrganicVessel({
        depthMm: 3.7,
        rootRadiusMm: 1.4,
        tipRadiusMm: 0.95,
        noiseSeed: 15.8,
        segments: [
          [{ u: -0.01, v: 0.46 }, { u: 0.13, v: 0.39 }, { u: 0.26, v: 0.33 }, { u: 0.40, v: 0.28 }],
        ],
      }),
      createOrganicVessel({
        depthMm: 5.5,
        rootRadiusMm: 1.2,
        tipRadiusMm: 0.72,
        noiseSeed: 19.3,
        segments: [
          [{ u: -0.31, v: 0.94 }, { u: -0.18, v: 0.76 }, { u: -0.27, v: 0.52 }, { u: -0.15, v: 0.28 }],
          [{ u: -0.15, v: 0.28 }, { u: -0.10, v: 0.16 }, { u: -0.18, v: 0.10 }, { u: -0.26, v: 0.05 }],
        ],
      }),
      createOrganicVessel({
        depthMm: 6.4,
        rootRadiusMm: 1.15,
        tipRadiusMm: 0.68,
        noiseSeed: 22.7,
        segments: [
          [{ u: 0.28, v: 0.93 }, { u: 0.20, v: 0.72 }, { u: 0.30, v: 0.52 }, { u: 0.20, v: 0.32 }],
          [{ u: 0.20, v: 0.32 }, { u: 0.16, v: 0.20 }, { u: 0.26, v: 0.12 }, { u: 0.34, v: 0.05 }],
        ],
      }),
      createOrganicVessel({
        depthMm: 7.4,
        rootRadiusMm: 1.05,
        tipRadiusMm: 0.60,
        noiseSeed: 27.1,
        segments: [
          [{ u: 0.06, v: 0.88 }, { u: 0.15, v: 0.68 }, { u: -0.08, v: 0.46 }, { u: 0.04, v: 0.22 }],
        ],
      })
    );

    // 3. Fractal Fine Branching Venules & Deep Micro-Capillaries
    const capillarySpecs = [
      { d: 2.3, r0: 0.85, r1: 0.42, p: [{ u: -0.43, v: 0.68 }, { u: -0.32, v: 0.64 }, { u: -0.22, v: 0.60 }, { u: -0.11, v: 0.54 }] },
      { d: 2.7, r0: 0.82, r1: 0.40, p: [{ u: 0.42, v: 0.71 }, { u: 0.30, v: 0.67 }, { u: 0.20, v: 0.62 }, { u: 0.08, v: 0.58 }] },
      { d: 3.3, r0: 0.88, r1: 0.44, p: [{ u: -0.41, v: 0.39 }, { u: -0.29, v: 0.43 }, { u: -0.16, v: 0.38 }, { u: -0.05, v: 0.41 }] },
      { d: 4.3, r0: 0.78, r1: 0.38, p: [{ u: 0.01, v: 0.78 }, { u: 0.14, v: 0.74 }, { u: 0.24, v: 0.80 }, { u: 0.35, v: 0.75 }] },
      { d: 4.9, r0: 0.80, r1: 0.38, p: [{ u: -0.03, v: 0.62 }, { u: -0.16, v: 0.58 }, { u: -0.26, v: 0.65 }, { u: -0.36, v: 0.61 }] },
      { d: 5.3, r0: 0.72, r1: 0.36, p: [{ u: 0.41, v: 0.52 }, { u: 0.28, v: 0.49 }, { u: 0.19, v: 0.53 }, { u: 0.10, v: 0.46 }] },
      { d: 5.9, r0: 0.76, r1: 0.36, p: [{ u: -0.27, v: 0.86 }, { u: -0.14, v: 0.83 }, { u: -0.04, v: 0.87 }, { u: 0.07, v: 0.82 }] },
      { d: 6.6, r0: 0.72, r1: 0.35, p: [{ u: -0.36, v: 0.21 }, { u: -0.25, v: 0.15 }, { u: -0.12, v: 0.13 }, { u: -0.02, v: 0.08 }] },
      { d: 7.1, r0: 0.68, r1: 0.35, p: [{ u: 0.19, v: 0.26 }, { u: 0.28, v: 0.21 }, { u: 0.36, v: 0.24 }, { u: 0.43, v: 0.19 }] },
      { d: 7.8, r0: 0.66, r1: 0.34, p: [{ u: -0.18, v: 0.44 }, { u: -0.09, v: 0.39 }, { u: 0.06, v: 0.36 }, { u: 0.19, v: 0.33 }] },
      { d: 5.1, r0: 0.74, r1: 0.36, p: [{ u: -0.47, v: 0.86 }, { u: -0.37, v: 0.84 }, { u: -0.30, v: 0.88 }, { u: -0.21, v: 0.84 }] },
      { d: 6.2, r0: 0.70, r1: 0.35, p: [{ u: 0.24, v: 0.15 }, { u: 0.15, v: 0.11 }, { u: 0.05, v: 0.12 }, { u: -0.05, v: 0.07 }] },
      { d: 7.9, r0: 0.64, r1: 0.34, p: [{ u: -0.34, v: 0.74 }, { u: -0.23, v: 0.70 }, { u: -0.13, v: 0.75 }, { u: -0.03, v: 0.70 }] },
      { d: 8.2, r0: 0.62, r1: 0.34, p: [{ u: 0.04, v: 0.56 }, { u: 0.16, v: 0.54 }, { u: 0.25, v: 0.59 }, { u: 0.36, v: 0.55 }] },
    ];

    capillarySpecs.forEach((spec, idx) => {
      list.push(
        createOrganicVessel({
          depthMm: spec.d,
          rootRadiusMm: spec.r0,
          tipRadiusMm: spec.r1,
          noiseSeed: 35.0 + idx * 4.7,
          wobble: 0.052,
          segments: [spec.p],
          samplesPerSeg: 14,
        })
      );
    });

    return list;
  }

  const vessels = buildFractalVascularNetwork();

  function forearmHalfWidthAt(v) {
    const belly = Math.exp(-Math.pow((v - 0.24) / 0.34, 2)) * 0.24;
    const wristTaper = 0.62 * (1 - 0.32 * Math.pow(v, 1.15));
    const wristFlare = Math.exp(-Math.pow((v - 0.98) / 0.08, 2)) * 0.04;
    return wristTaper + belly + wristFlare;
  }

  function getForearmGeometry(w, h) {
    const centerX = w * 0.5;
    const topY = h * 0.03;
    const bottomY = h * 0.97;
    const armLen = bottomY - topY;
    const maxHalfW = Math.min(w * 0.32, armLen * 0.42);

    const toPixel = (u, v) => {
      const halfW = maxHalfW * forearmHalfWidthAt(v);
      return {
        x: centerX + u * halfW,
        y: topY + v * armLen,
      };
    };

    return { centerX, topY, bottomY, armLen, maxHalfW, toPixel };
  }

  function traceForearmPath(targetCtx, geom) {
    const steps = 42;
    targetCtx.beginPath();
    for (let i = 0; i <= steps; i++) {
      const v = i / steps;
      const p = geom.toPixel(-1, v);
      if (i === 0) targetCtx.moveTo(p.x, p.y);
      else targetCtx.lineTo(p.x, p.y);
    }
    const wristRight = geom.toPixel(1, 1);
    const wristMid = geom.toPixel(0, 1.02);
    targetCtx.quadraticCurveTo(wristMid.x, wristMid.y, wristRight.x, wristRight.y);

    for (let i = steps; i >= 0; i--) {
      const v = i / steps;
      const p = geom.toPixel(1, v);
      targetCtx.lineTo(p.x, p.y);
    }
    const elbowMid = geom.toPixel(0, -0.02);
    const elbowLeft = geom.toPixel(-1, 0);
    targetCtx.quadraticCurveTo(elbowMid.x, elbowMid.y, elbowLeft.x, elbowLeft.y);
    targetCtx.closePath();
  }

  /**
   * Draws a tapered organic vessel ribbon without uniform artificial vector edges.
   */
  function drawTaperedVessel(targetCtx, geom, vessel, widthScale, colorFn) {
    const pts = vessel.points;
    if (pts.length < 2) return;
    targetCtx.lineCap = "round";
    targetCtx.lineJoin = "round";

    for (let i = 0; i < pts.length - 1; i++) {
      const pA = geom.toPixel(pts[i].u, pts[i].v);
      const pB = geom.toPixel(pts[i + 1].u, pts[i + 1].v);
      const avgRadMm = (pts[i].radiusMm + pts[i + 1].radiusMm) * 0.5;
      targetCtx.strokeStyle = colorFn(i / (pts.length - 1));
      targetCtx.lineWidth = Math.max(0.7, avgRadMm * 2.15 * widthScale);
      targetCtx.beginPath();
      targetCtx.moveTo(pA.x, pA.y);
      targetCtx.lineTo(pB.x, pB.y);
      targetCtx.stroke();
    }
  }

  function normalizeMode(rawMode) {
    if (rawMode === "green_projection" || rawMode === "clinical_green") {
      return "green_projection";
    }
    return "raw_nir";
  }

  function renderOpticalSensorFeed(w, h, dpr, nowMs) {
    // Pure black background (#000000) outside illuminated optical cone
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, w, h);

    if (!state.laser_active) {
      return;
    }

    const geom = getForearmGeometry(w, h);
    const xNorm = clamp(state.scan_x / 100, 0, 1);
    const yNorm = clamp(state.scan_y / 100, 0, 1);

    const targetXNorm = (geom.centerX + (xNorm - 0.5) * geom.maxHalfW * 1.55) / Math.max(1, w);
    const targetYNorm = (geom.topY + (0.08 + yNorm * 0.84) * geom.armLen) / Math.max(1, h);

    smoothBeamX += (targetXNorm - smoothBeamX) * 0.28;
    smoothBeamY += (targetYNorm - smoothBeamY) * 0.28;

    const beamX = smoothBeamX * w;
    const beamY = smoothBeamY * h;

    const intensityNorm = clamp(state.intensity / 100, 0, 1);
    const activeDepthMm = clamp(state.depth_mm || 1.2 + intensityNorm * 7.3, 1.2, 8.5);
    const mode = normalizeMode(state.mode);

    const coneRx = Math.max(145, Math.min(geom.maxHalfW * 1.38, geom.armLen * 0.30)) * (0.86 + intensityNorm * 0.20);
    const coneRy = coneRx * 0.88;

    const pixW = canvas.width;
    const pixH = canvas.height;
    if (coneCanvas.width !== pixW || coneCanvas.height !== pixH) {
      coneCanvas.width = pixW;
      coneCanvas.height = pixH;
    }

    if (state.camera_online && nowMs - lastVeinMapFetchMs > 200) {
      lastVeinMapFetchMs = nowMs;
      liveVeinMapImg.src = `${API_VEIN_MAP_URL}?t=${Date.now()}`;
    }

    // Draw full optical image inside offscreen cone buffer
    coneCtx.save();
    coneCtx.setTransform(1, 0, 0, 1, 0, 0);
    coneCtx.clearRect(0, 0, pixW, pixH);
    coneCtx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Clip to anatomical forearm boundary (outside arm stays #000000 darkness)
    traceForearmPath(coneCtx, geom);
    coneCtx.clip();

    // 1) Tissue Base per Optical Mode
    if (mode === "raw_nir") {
      // Matte ash-gray NIR monochrome tissue with subtle 3D curvature
      const tissueCyl = coneCtx.createLinearGradient(
        geom.centerX - geom.maxHalfW,
        0,
        geom.centerX + geom.maxHalfW,
        0
      );
      const lum = 0.62 + intensityNorm * 0.38;
      const cEdge = Math.round(78 * lum);
      const cMid = Math.round(176 * lum);
      const cCrest = Math.round(202 * lum);
      tissueCyl.addColorStop(0.0, `rgb(${cEdge}, ${cEdge + 2}, ${cEdge + 4})`);
      tissueCyl.addColorStop(0.24, `rgb(${cMid - 18}, ${cMid - 16}, ${cMid - 13})`);
      tissueCyl.addColorStop(0.50, `rgb(${cCrest}, ${cCrest + 2}, ${cCrest + 3})`);
      tissueCyl.addColorStop(0.76, `rgb(${cMid - 22}, ${cMid - 20}, ${cMid - 17})`);
      tissueCyl.addColorStop(1.0, `rgb(${cEdge - 6}, ${cEdge - 4}, ${cEdge - 2})`);
      coneCtx.fillStyle = tissueCyl;
      coneCtx.fillRect(0, 0, w, h);

      // Subtle cubital and distal anatomical skin creases
      const creaseY = geom.topY + geom.armLen * 0.13;
      coneCtx.strokeStyle = "rgba(38, 40, 44, 0.24)";
      coneCtx.lineWidth = 1.6;
      coneCtx.beginPath();
      coneCtx.moveTo(geom.centerX - geom.maxHalfW * 0.72, creaseY - 5);
      coneCtx.quadraticCurveTo(geom.centerX, creaseY + 12, geom.centerX + geom.maxHalfW * 0.72, creaseY - 4);
      coneCtx.stroke();
    } else {
      // Green Vein Projection: deep black-green optical field
      const greenBg = coneCtx.createRadialGradient(beamX, beamY, 8, beamX, beamY, coneRx);
      greenBg.addColorStop(0, `rgba(4, 28, 16, ${(0.85 + intensityNorm * 0.14).toFixed(3)})`);
      greenBg.addColorStop(1, "rgba(1, 8, 5, 0.96)");
      coneCtx.fillStyle = greenBg;
      coneCtx.fillRect(0, 0, w, h);
    }

    // 2) Subsurface Scattering Veins (Deepest -> Superficial, Static Shadows, NO Pulse!)
    const sorted = [...vessels].sort((a, b) => b.depthMm - a.depthMm);
    const gainOpacity = 0.34 + intensityNorm * 0.66;

    for (const vessel of sorted) {
      const penetration = smoothstep(
        vessel.depthMm - 1.5,
        vessel.depthMm + 0.6,
        activeDepthMm
      );
      if (penetration <= 0.02) continue;

      const depthBlur = clamp(1.25 + (vessel.depthMm - 1.2) * 0.92 * (1.2 - penetration * 0.4), 1.1, 8.8);
      const alpha = clamp(penetration * gainOpacity, 0.05, 0.96);

      coneCtx.save();
      coneCtx.filter = `blur(${depthBlur.toFixed(1)}px)`;

      if (mode === "raw_nir") {
        // Soft wide subsurface hemoglobin absorption scatter halo
        drawTaperedVessel(
          coneCtx,
          geom,
          vessel,
          1.45,
          () => `rgba(38, 42, 46, ${(alpha * 0.36).toFixed(3)})`
        );
        // Deep charcoal vein shadow
        drawTaperedVessel(
          coneCtx,
          geom,
          vessel,
          0.95,
          () => `rgba(18, 20, 23, ${(alpha * 0.88).toFixed(3)})`
        );
      } else {
        // Phosphor green subcutaneous vein contours
        drawTaperedVessel(
          coneCtx,
          geom,
          vessel,
          1.45,
          () => `rgba(16, 185, 129, ${(alpha * 0.34).toFixed(3)})`
        );
        drawTaperedVessel(
          coneCtx,
          geom,
          vessel,
          0.88,
          () => `rgba(52, 211, 153, ${(alpha * 0.92).toFixed(3)})`
        );
      }
      coneCtx.restore();
    }

    // 3) Live Camera CLAHE + Frangi / Top-Hat shadow overlay if physical camera is active
    if (state.camera_online && liveVeinMapReady) {
      coneCtx.save();
      coneCtx.globalAlpha = 0.42;
      coneCtx.globalCompositeOperation = mode === "raw_nir" ? "multiply" : "screen";
      coneCtx.drawImage(
        liveVeinMapImg,
        beamX - coneRx * 0.85,
        beamY - coneRy * 0.85,
        coneRx * 1.7,
        coneRy * 1.7
      );
      coneCtx.restore();
    }

    // 4) Dermal Wrinkles & Micro-Pore Texture ABOVE Subdermal Veins
    const dermisPattern = coneCtx.createPattern(dermisTile, "repeat");
    if (dermisPattern) {
      coneCtx.save();
      coneCtx.globalCompositeOperation = mode === "raw_nir" ? "multiply" : "overlay";
      coneCtx.globalAlpha = mode === "raw_nir" ? 0.92 : 0.32;
      coneCtx.fillStyle = dermisPattern;
      coneCtx.fillRect(0, 0, w, h);
      coneCtx.restore();
    }

    // 5) Live Optical Sensor Film Grain / CMOS Read Noise
    const grainPattern = coneCtx.createPattern(grainTile, "repeat");
    if (grainPattern) {
      const grainOffsetX = Math.floor((nowMs * 0.37) % 256);
      const grainOffsetY = Math.floor((nowMs * 0.53) % 256);
      coneCtx.save();
      coneCtx.translate(-grainOffsetX, -grainOffsetY);
      coneCtx.globalCompositeOperation = "overlay";
      coneCtx.globalAlpha = mode === "raw_nir" ? 0.55 : 0.35;
      coneCtx.fillStyle = grainPattern;
      coneCtx.fillRect(grainOffsetX, grainOffsetY, w, h);
      coneCtx.restore();
    }

    // 6) Soft-Edged NIR Illumination Cone Mask (Everything outside fades smoothly to #000000!)
    coneCtx.globalCompositeOperation = "destination-in";
    coneCtx.save();
    coneCtx.translate(beamX, beamY);
    coneCtx.scale(1.0, coneRy / coneRx);
    const coneMask = coneCtx.createRadialGradient(0, 0, coneRx * 0.14, 0, 0, coneRx);
    coneMask.addColorStop(0.0, "rgba(0, 0, 0, 1.0)");
    coneMask.addColorStop(0.52, "rgba(0, 0, 0, 0.92)");
    coneMask.addColorStop(0.78, "rgba(0, 0, 0, 0.42)");
    coneMask.addColorStop(1.0, "rgba(0, 0, 0, 0.0)");
    coneCtx.fillStyle = coneMask;
    coneCtx.beginPath();
    coneCtx.arc(0, 0, coneRx + 2, 0, Math.PI * 2);
    coneCtx.fill();
    coneCtx.restore();

    coneCtx.restore();

    // Composite final illuminated cone onto pure black canvas
    ctx.drawImage(coneCanvas, 0, 0, w, h);
  }

  function resizeCanvas() {
    const dpr = window.devicePixelRatio || 1;
    const w = window.innerWidth;
    const h = window.innerHeight;
    const pixW = Math.max(1, Math.round(w * dpr));
    const pixH = Math.max(1, Math.round(h * dpr));
    if (canvas.width !== pixW || canvas.height !== pixH) {
      canvas.width = pixW;
      canvas.height = pixH;
    }
    return { w, h, dpr };
  }

  function renderLoop(nowMs) {
    const { w, h, dpr } = resizeCanvas();
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    renderOpticalSensorFeed(w, h, dpr, nowMs);
    ctx.restore();
    window.requestAnimationFrame(renderLoop);
  }

  function updateMinimalCornerTag() {
    const gain = Math.round(clamp(state.intensity, 0, 100));
    nirTag.textContent = `NIR-630nm | GAIN: ${String(gain).padStart(2, "0")}%`;
    nirTag.style.opacity = state.laser_active ? "1" : "0.35";
  }

  let pollingInFlight = false;

  async function pollServerState() {
    if (pollingInFlight) return;
    pollingInFlight = true;
    try {
      const resp = await fetch(API_STATE_URL, { cache: "no-store" });
      if (!resp.ok) return;
      const remote = await resp.json();
      Object.assign(state, remote);
      updateMinimalCornerTag();
    } catch {
      // Ignore transient network errors
    } finally {
      pollingInFlight = false;
    }
  }

  // Zero mouse event listeners on canvas/window; purely hardware/gyro/CV driven
  updateMinimalCornerTag();
  pollServerState();
  setInterval(pollServerState, POLL_INTERVAL_MS);
  window.requestAnimationFrame(renderLoop);
})();
