/**
 * VeinOptix Pro - 630nm NIR Subcutaneous Vein Visualization Engine
 *
 * - Real raw NIR optical image synthesis inside soft-edged 1W LED illumination circle
 * - Deterministic Perlin/fBm fractal noise for natural tortuous vessels, dermal pores,
 *   subsurface scattering blur & CMOS sensor film grain
 * - Zero pulse animation (steady optical shadows), zero mouse movement on canvas
 * - Full sync with ESP32 (/api/control) and Phone Gyroscope (/sensor)
 */
(() => {
  "use strict";

  const API_STATE_URL = "/api/state";
  const API_CONTROL_URL = "/api/control";
  const API_VEIN_MAP_URL = "/api/vision/vein_map";
  const POLL_INTERVAL_MS = 100;

  // DOM Elements
  const canvas = document.getElementById("nirCanvas");
  const ctx = canvas.getContext("2d");

  const navEspBadge = document.getElementById("navEspBadge");
  const navEspText = document.getElementById("navEspText");
  const navIpBadge = document.getElementById("navIpBadge");

  const cardEspChip = document.getElementById("cardEspChip");
  const wifiSignalText = document.getElementById("wifiSignalText");
  const cardIpText = document.getElementById("cardIpText");
  const gyroStatusText = document.getElementById("gyroStatusText");

  const modeButtons = Array.from(document.querySelectorAll(".mode-btn"));
  const intensitySlider = document.getElementById("intensitySlider");
  const potValueChip = document.getElementById("potValueChip");
  const depthValueLabel = document.getElementById("depthValueLabel");

  const voltageReadout = document.getElementById("voltageReadout");
  const currentReadout = document.getElementById("currentReadout");

  const laserToggleBtn = document.getElementById("laserToggleBtn");
  const laserToggleText = document.getElementById("laserToggleText");
  const captureBtn = document.getElementById("captureBtn");

  // Authoritative State
  const state = {
    laser_active: true,
    intensity: 72,
    depth_mm: 6.5,
    mode: "raw_nir",
    scan_x: 50.0,
    scan_y: 50.0,
    camera_online: false,
    gyro_online: false,
    voltage: 4.2,
    current_ma: 340,
    esp32_online: false,
    server_ip: "127.0.0.1",
  };

  let draggingIntensity = false;
  let pendingControlTimer = null;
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

  // Offscreen dermal tissue tile & CMOS sensor noise grain tile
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

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function smoothstep(edge0, edge1, x) {
    const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
  }

  function buildDermalTextureTile(tile) {
    const tctx = tile.getContext("2d");
    const w = tile.width;
    const h = tile.height;
    const img = tctx.createImageData(w, h);
    const data = img.data;

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const nx = x / w;
        const ny = y / h;
        const n1 = fbm2D(nx * 14 + 3.1, ny * 14 + 7.4, 4);
        const n2 = fbm2D(nx * 46 + 11.7, ny * 46 + 2.9, 3);
        const ridge = Math.abs(perlin2D(nx * 28 + 1.2, ny * 10 + 5.8));

        const shade = clamp(128 + n1 * 26 + n2 * 18 - (1.0 - ridge) * 10, 75, 175);
        const idx = (y * w + x) * 4;
        data[idx] = shade;
        data[idx + 1] = shade;
        data[idx + 2] = shade;
        data[idx + 3] = 44;
      }
    }
    tctx.putImageData(img, 0, 0);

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
    const img = tctx.createImageData(tile.width, tile.height);
    const data = img.data;
    let s = 314159;
    for (let i = 0; i < data.length; i += 4) {
      s = (s * 1664525 + 1013904223) >>> 0;
      const v = (s >>> 24) & 255;
      data[i] = v;
      data[i + 1] = v;
      data[i + 2] = v;
      data[i + 3] = 24;
    }
    tctx.putImageData(img, 0, 0);
  }

  buildDermalTextureTile(dermisTile);
  buildSensorGrainTile(grainTile);

  function cubicPt(p0, p1, p2, p3, t) {
    const mt = 1 - t;
    const mt2 = mt * mt;
    const t2 = t * t;
    return {
      u: mt2 * mt * p0.u + 3 * mt2 * t * p1.u + 3 * mt * t2 * p2.u + t2 * t * p3.u,
      v: mt2 * mt * p0.v + 3 * mt2 * t * p1.v + 3 * mt * t2 * p2.v + t2 * t * p3.v,
    };
  }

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

  function buildFractalVascularNetwork() {
    const list = [];

    // Primary Magistral Veins + Central Forearm Bifurcation Junction (around v=0.45..0.55)
    list.push(
      createOrganicVessel({
        depthMm: 2.0,
        rootRadiusMm: 2.05,
        tipRadiusMm: 1.75,
        noiseSeed: 1.4,
        wobble: 0.045,
        segments: [
          [{ u: -0.45, v: 0.96 }, { u: -0.48, v: 0.78 }, { u: -0.43, v: 0.60 }, { u: -0.37, v: 0.46 }],
          [{ u: -0.37, v: 0.46 }, { u: -0.35, v: 0.33 }, { u: -0.42, v: 0.20 }, { u: -0.47, v: 0.04 }],
        ],
      }),
      createOrganicVessel({
        depthMm: 2.7,
        rootRadiusMm: 1.95,
        tipRadiusMm: 1.65,
        noiseSeed: 3.9,
        wobble: 0.045,
        segments: [
          [{ u: 0.43, v: 0.96 }, { u: 0.46, v: 0.76 }, { u: 0.40, v: 0.58 }, { u: 0.36, v: 0.44 }],
          [{ u: 0.36, v: 0.44 }, { u: 0.34, v: 0.30 }, { u: 0.41, v: 0.17 }, { u: 0.46, v: 0.04 }],
        ],
      }),
      createOrganicVessel({
        depthMm: 1.8,
        rootRadiusMm: 2.25,
        tipRadiusMm: 1.95,
        noiseSeed: 6.2,
        wobble: 0.036,
        segments: [
          [{ u: -0.42, v: 0.27 }, { u: -0.18, v: 0.23 }, { u: 0.14, v: 0.17 }, { u: 0.41, v: 0.14 }],
        ],
      }),
      createOrganicVessel({
        depthMm: 2.4,
        rootRadiusMm: 1.85,
        tipRadiusMm: 1.55,
        noiseSeed: 9.7,
        wobble: 0.045,
        segments: [
          [{ u: 0.02, v: 0.96 }, { u: -0.05, v: 0.78 }, { u: 0.04, v: 0.60 }, { u: -0.01, v: 0.47 }],
          [{ u: -0.01, v: 0.47 }, { u: -0.05, v: 0.35 }, { u: -0.01, v: 0.24 }, { u: 0.09, v: 0.18 }],
        ],
      })
    );

    // Central Forearm Communicating Junction + Mid/Deep Tributaries
    list.push(
      createOrganicVessel({
        depthMm: 3.3,
        rootRadiusMm: 1.45,
        tipRadiusMm: 0.95,
        noiseSeed: 12.1,
        segments: [
          [{ u: -0.01, v: 0.47 }, { u: -0.14, v: 0.44 }, { u: -0.26, v: 0.46 }, { u: -0.37, v: 0.46 }],
        ],
      }),
      createOrganicVessel({
        depthMm: 3.6,
        rootRadiusMm: 1.4,
        tipRadiusMm: 0.95,
        noiseSeed: 15.8,
        segments: [
          [{ u: -0.01, v: 0.47 }, { u: 0.13, v: 0.43 }, { u: 0.24, v: 0.45 }, { u: 0.36, v: 0.44 }],
        ],
      }),
      createOrganicVessel({
        depthMm: 4.4,
        rootRadiusMm: 1.25,
        tipRadiusMm: 0.80,
        noiseSeed: 17.4,
        segments: [
          [{ u: -0.22, v: 0.88 }, { u: -0.26, v: 0.70 }, { u: -0.18, v: 0.54 }, { u: -0.26, v: 0.36 }],
        ],
      }),
      createOrganicVessel({
        depthMm: 5.4,
        rootRadiusMm: 1.2,
        tipRadiusMm: 0.72,
        noiseSeed: 19.3,
        segments: [
          [{ u: -0.29, v: 0.92 }, { u: -0.16, v: 0.72 }, { u: -0.22, v: 0.50 }, { u: -0.12, v: 0.28 }],
        ],
      }),
      createOrganicVessel({
        depthMm: 6.3,
        rootRadiusMm: 1.15,
        tipRadiusMm: 0.68,
        noiseSeed: 22.7,
        segments: [
          [{ u: 0.26, v: 0.91 }, { u: 0.18, v: 0.70 }, { u: 0.26, v: 0.50 }, { u: 0.18, v: 0.30 }],
        ],
      }),
      createOrganicVessel({
        depthMm: 7.4,
        rootRadiusMm: 1.05,
        tipRadiusMm: 0.60,
        noiseSeed: 27.1,
        segments: [
          [{ u: 0.06, v: 0.86 }, { u: 0.13, v: 0.64 }, { u: -0.08, v: 0.46 }, { u: 0.04, v: 0.24 }],
        ],
      })
    );

    // Fine Branching Capillaries & Deep Venules (progressively revealed with Gain)
    const capillarySpecs = [
      { d: 2.3, r0: 0.85, r1: 0.42, p: [{ u: -0.40, v: 0.64 }, { u: -0.28, v: 0.60 }, { u: -0.18, v: 0.56 }, { u: -0.08, v: 0.52 }] },
      { d: 2.8, r0: 0.82, r1: 0.40, p: [{ u: 0.40, v: 0.66 }, { u: 0.28, v: 0.62 }, { u: 0.18, v: 0.58 }, { u: 0.06, v: 0.54 }] },
      { d: 3.4, r0: 0.86, r1: 0.44, p: [{ u: -0.36, v: 0.38 }, { u: -0.24, v: 0.41 }, { u: -0.14, v: 0.37 }, { u: -0.03, v: 0.40 }] },
      { d: 4.3, r0: 0.78, r1: 0.38, p: [{ u: 0.01, v: 0.75 }, { u: 0.14, v: 0.71 }, { u: 0.24, v: 0.77 }, { u: 0.34, v: 0.72 }] },
      { d: 4.9, r0: 0.80, r1: 0.38, p: [{ u: -0.03, v: 0.59 }, { u: -0.14, v: 0.55 }, { u: -0.24, v: 0.61 }, { u: -0.34, v: 0.57 }] },
      { d: 5.3, r0: 0.72, r1: 0.36, p: [{ u: 0.38, v: 0.51 }, { u: 0.26, v: 0.48 }, { u: 0.17, v: 0.52 }, { u: 0.09, v: 0.46 }] },
      { d: 5.9, r0: 0.76, r1: 0.36, p: [{ u: -0.25, v: 0.84 }, { u: -0.12, v: 0.81 }, { u: -0.03, v: 0.85 }, { u: 0.07, v: 0.80 }] },
      { d: 6.6, r0: 0.72, r1: 0.35, p: [{ u: -0.34, v: 0.21 }, { u: -0.23, v: 0.15 }, { u: -0.11, v: 0.13 }, { u: -0.02, v: 0.08 }] },
      { d: 7.1, r0: 0.68, r1: 0.35, p: [{ u: 0.17, v: 0.28 }, { u: 0.26, v: 0.23 }, { u: 0.34, v: 0.26 }, { u: 0.41, v: 0.21 }] },
      { d: 7.8, r0: 0.66, r1: 0.34, p: [{ u: -0.16, v: 0.45 }, { u: -0.07, v: 0.41 }, { u: 0.06, v: 0.38 }, { u: 0.18, v: 0.35 }] },
      { d: 7.9, r0: 0.64, r1: 0.34, p: [{ u: -0.32, v: 0.72 }, { u: -0.21, v: 0.68 }, { u: -0.11, v: 0.73 }, { u: -0.02, v: 0.68 }] },
      { d: 8.2, r0: 0.62, r1: 0.34, p: [{ u: 0.04, v: 0.55 }, { u: 0.15, v: 0.53 }, { u: 0.23, v: 0.57 }, { u: 0.34, v: 0.54 }] },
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
    const topY = h * 0.04;
    const bottomY = h * 0.96;
    const armLen = bottomY - topY;
    const maxHalfW = Math.min(w * 0.34, armLen * 0.42);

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

  function drawTaperedVessel(targetCtx, geom, vessel, widthScale, strokeColor) {
    const pts = vessel.points;
    if (pts.length < 2) return;
    targetCtx.lineCap = "round";
    targetCtx.lineJoin = "round";
    targetCtx.strokeStyle = strokeColor;

    for (let i = 0; i < pts.length - 1; i++) {
      const pA = geom.toPixel(pts[i].u, pts[i].v);
      const pB = geom.toPixel(pts[i + 1].u, pts[i + 1].v);
      const avgRadMm = (pts[i].radiusMm + pts[i + 1].radiusMm) * 0.5;
      targetCtx.lineWidth = Math.max(0.7, avgRadMm * 2.15 * widthScale);
      targetCtx.beginPath();
      targetCtx.moveTo(pA.x, pA.y);
      targetCtx.lineTo(pB.x, pB.y);
      targetCtx.stroke();
    }
  }

  function normalizeMode(rawMode) {
    if (rawMode === "clinical_green" || rawMode === "green_projection") {
      return "clinical_green";
    }
    return "raw_nir";
  }

  function renderOpticalFeed(w, h, dpr, nowMs) {
    // Deep dark optical chamber outside illuminated circle
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, w, h);

    if (!state.laser_active) {
      return;
    }

    const geom = getForearmGeometry(w, h);
    // When phone gyro is not active, keep beam focused on central vascular junction (50, 50)
    const activeX = state.gyro_online || state.camera_online ? state.scan_x : 50.0;
    const activeY = state.gyro_online || state.camera_online ? state.scan_y : 50.0;

    const xNorm = clamp(activeX / 100, 0, 1);
    const yNorm = clamp(activeY / 100, 0, 1);

    const targetXNorm = (geom.centerX + (xNorm - 0.5) * geom.maxHalfW * 1.5) / Math.max(1, w);
    const targetYNorm = (geom.topY + (0.08 + yNorm * 0.84) * geom.armLen) / Math.max(1, h);

    smoothBeamX += (targetXNorm - smoothBeamX) * 0.28;
    smoothBeamY += (targetYNorm - smoothBeamY) * 0.28;

    const beamX = smoothBeamX * w;
    const beamY = smoothBeamY * h;

    const intensityNorm = clamp(state.intensity / 100, 0, 1);
    const activeDepthMm = clamp(state.depth_mm || 1.2 + intensityNorm * 7.3, 1.2, 8.5);
    const mode = normalizeMode(state.mode);

    const coneRadius =
      Math.max(148, Math.min(geom.maxHalfW * 1.42, geom.armLen * 0.31)) *
      (0.86 + intensityNorm * 0.18);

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

    coneCtx.save();
    coneCtx.setTransform(1, 0, 0, 1, 0, 0);
    coneCtx.clearRect(0, 0, pixW, pixH);
    coneCtx.setTransform(dpr, 0, 0, dpr, 0, 0);

    traceForearmPath(coneCtx, geom);
    coneCtx.clip();

    // 1) Skin / Optical Base inside LED Circle
    if (mode === "raw_nir") {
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
    } else {
      const greenBg = coneCtx.createRadialGradient(beamX, beamY, 8, beamX, beamY, coneRadius);
      greenBg.addColorStop(0, `rgba(4, 28, 16, ${(0.84 + intensityNorm * 0.14).toFixed(3)})`);
      greenBg.addColorStop(1, "rgba(1, 8, 5, 0.96)");
      coneCtx.fillStyle = greenBg;
      coneCtx.fillRect(0, 0, w, h);
    }

    // 2) Steady Subdermal Vessels (Subsurface Scattering, NO Pulse Animation)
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
        drawTaperedVessel(
          coneCtx,
          geom,
          vessel,
          1.45,
          `rgba(38, 42, 46, ${(alpha * 0.36).toFixed(3)})`
        );
        drawTaperedVessel(
          coneCtx,
          geom,
          vessel,
          0.95,
          `rgba(18, 20, 23, ${(alpha * 0.88).toFixed(3)})`
        );
      } else {
        drawTaperedVessel(
          coneCtx,
          geom,
          vessel,
          1.45,
          `rgba(16, 185, 129, ${(alpha * 0.34).toFixed(3)})`
        );
        drawTaperedVessel(
          coneCtx,
          geom,
          vessel,
          0.88,
          `rgba(52, 211, 153, ${(alpha * 0.92).toFixed(3)})`
        );
      }
      coneCtx.restore();
    }

    // 3) Live Camera CLAHE + Frangi / Top-Hat overlay if physical cam connected
    if (state.camera_online && liveVeinMapReady) {
      coneCtx.save();
      coneCtx.globalAlpha = 0.42;
      coneCtx.globalCompositeOperation = mode === "raw_nir" ? "multiply" : "screen";
      coneCtx.drawImage(
        liveVeinMapImg,
        beamX - coneRadius * 0.85,
        beamY - coneRadius * 0.85,
        coneRadius * 1.7,
        coneRadius * 1.7
      );
      coneCtx.restore();
    }

    // 4) Epidermal Pore & Wrinkle Texture ABOVE Subsurface Veins
    const dermisPattern = coneCtx.createPattern(dermisTile, "repeat");
    if (dermisPattern) {
      coneCtx.save();
      coneCtx.globalCompositeOperation = mode === "raw_nir" ? "multiply" : "overlay";
      coneCtx.globalAlpha = mode === "raw_nir" ? 0.90 : 0.30;
      coneCtx.fillStyle = dermisPattern;
      coneCtx.fillRect(0, 0, w, h);
      coneCtx.restore();
    }

    // 5) Optical Sensor Grain (film grain)
    const grainPattern = coneCtx.createPattern(grainTile, "repeat");
    if (grainPattern) {
      const gx = Math.floor((nowMs * 0.35) % 256);
      const gy = Math.floor((nowMs * 0.51) % 256);
      coneCtx.save();
      coneCtx.translate(-gx, -gy);
      coneCtx.globalCompositeOperation = "overlay";
      coneCtx.globalAlpha = mode === "raw_nir" ? 0.52 : 0.32;
      coneCtx.fillStyle = grainPattern;
      coneCtx.fillRect(gx, gy, w, h);
      coneCtx.restore();
    }

    // 6) Soft-Edged NIR LED Illumination Circle (outer edges remain dark #000000)
    coneCtx.globalCompositeOperation = "destination-in";
    const coneMask = coneCtx.createRadialGradient(
      beamX,
      beamY,
      coneRadius * 0.16,
      beamX,
      beamY,
      coneRadius
    );
    coneMask.addColorStop(0.0, "rgba(0, 0, 0, 1.0)");
    coneMask.addColorStop(0.55, "rgba(0, 0, 0, 0.92)");
    coneMask.addColorStop(0.80, "rgba(0, 0, 0, 0.42)");
    coneMask.addColorStop(1.0, "rgba(0, 0, 0, 0.0)");
    coneCtx.fillStyle = coneMask;
    coneCtx.fillRect(0, 0, w, h);

    coneCtx.restore();
    ctx.drawImage(coneCanvas, 0, 0, w, h);
  }

  function resizeCanvas() {
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.max(1, Math.round(rect.width * dpr));
    const targetH = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    return { w: rect.width, h: rect.height, dpr };
  }

  function renderLoop(nowMs) {
    const { w, h, dpr } = resizeCanvas();
    if (w > 2 && h > 2) {
      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      renderOpticalFeed(w, h, dpr, nowMs);
      ctx.restore();
    }
    window.requestAnimationFrame(renderLoop);
  }

  // Dashboard UI Sync
  function syncDashboardUI() {
    const canonicalMode = normalizeMode(state.mode);
    state.mode = canonicalMode;

    // ESP32 Connection Badges (5-second timeout managed by backend)
    if (state.esp32_online) {
      navEspBadge.classList.add("is-online");
      navEspBadge.classList.remove("is-waiting");
      navEspText.textContent = "ESP32 TELEMETRY: CONNECTED";

      cardEspChip.classList.add("is-online");
      cardEspChip.classList.remove("is-waiting");
      cardEspChip.textContent = "CONNECTED";
      wifiSignalText.textContent = "ACTIVE (Wi-Fi)";
    } else {
      navEspBadge.classList.remove("is-online");
      navEspBadge.classList.add("is-waiting");
      navEspText.textContent = "WAITING FOR HARDWARE";

      cardEspChip.classList.remove("is-online");
      cardEspChip.classList.add("is-waiting");
      cardEspChip.textContent = "STANDBY";
      wifiSignalText.textContent = "OFFLINE";
    }

    const ip = state.server_ip || "127.0.0.1";
    navIpBadge.textContent = `HOST: ${ip}`;
    cardIpText.textContent = `${ip}:5000`;

    gyroStatusText.textContent = state.gyro_online ? "GYRO ACTIVE" : "CENTER LOCK";

    modeButtons.forEach((btn) => {
      const selected = btn.dataset.mode === canonicalMode;
      btn.classList.toggle("is-selected", selected);
      btn.setAttribute("aria-pressed", selected ? "true" : "false");
    });

    const clampedSlider = clamp(state.intensity, 10, 100);
    if (!draggingIntensity) {
      intensitySlider.value = String(clampedSlider);
    }
    potValueChip.textContent = `${state.intensity}%`;
    depthValueLabel.textContent = `${Number(state.depth_mm).toFixed(1)} mm`;

    voltageReadout.textContent = `${Number(state.voltage).toFixed(2)} V`;
    currentReadout.textContent = `${state.current_ma} mA`;

    if (state.laser_active) {
      laserToggleBtn.classList.add("is-on");
      laserToggleBtn.classList.remove("is-off");
      laserToggleText.textContent = "OPTICAL EMITTER: ON";
    } else {
      laserToggleBtn.classList.remove("is-on");
      laserToggleBtn.classList.add("is-off");
      laserToggleText.textContent = "OPTICAL EMITTER: OFF";
    }
  }

  async function postControl(partial) {
    try {
      const resp = await fetch(API_CONTROL_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...partial, source: "web" }),
      });
      if (!resp.ok) return;
      Object.assign(state, await resp.json());
      syncDashboardUI();
    } catch {
      // Keep responsive local state
    }
  }

  function scheduleControlUpdate(partial) {
    if (pendingControlTimer) clearTimeout(pendingControlTimer);
    pendingControlTimer = setTimeout(() => {
      postControl(partial);
    }, 45);
  }

  let pollingInFlight = false;

  async function pollServerState() {
    if (pollingInFlight) return;
    pollingInFlight = true;
    try {
      const resp = await fetch(API_STATE_URL, { cache: "no-store" });
      if (!resp.ok) return;
      const remote = await resp.json();
      if (draggingIntensity) {
        delete remote.intensity;
        delete remote.depth_mm;
      }
      Object.assign(state, remote);
      syncDashboardUI();
    } catch {
      // Ignore transient network errors
    } finally {
      pollingInFlight = false;
    }
  }

  // Dashboard Control Handlers (Zero mouse handlers on nirCanvas!)
  modeButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.mode;
      if (!mode) return;
      state.mode = mode;
      syncDashboardUI();
      postControl({ mode });
    });
  });

  intensitySlider.addEventListener("pointerdown", () => {
    draggingIntensity = true;
  });
  const clearDrag = () => {
    draggingIntensity = false;
  };
  window.addEventListener("pointerup", clearDrag);
  window.addEventListener("pointercancel", clearDrag);
  window.addEventListener("blur", clearDrag);

  intensitySlider.addEventListener("input", () => {
    const intensity = Number(intensitySlider.value);
    state.intensity = intensity;
    state.depth_mm = Number((1.2 + (intensity / 100) * (8.5 - 1.2)).toFixed(1));
    state.current_ma = state.laser_active ? Math.round((intensity / 100) * 472) : 0;
    syncDashboardUI();
    scheduleControlUpdate({ intensity });
  });

  laserToggleBtn.addEventListener("click", () => {
    state.laser_active = !state.laser_active;
    state.current_ma = state.laser_active ? Math.round((state.intensity / 100) * 472) : 0;
    syncDashboardUI();
    postControl({ laser_active: state.laser_active });
  });

  captureBtn.addEventListener("click", () => {
    const link = document.createElement("a");
    link.download = `veinoptix-630nm-${Date.now()}.png`;
    link.href = canvas.toDataURL("image/png");
    link.click();
  });

  syncDashboardUI();
  pollServerState();
  setInterval(pollServerState, POLL_INTERVAL_MS);
  window.requestAnimationFrame(renderLoop);
})();
