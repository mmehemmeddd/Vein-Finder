/**
 * VeinOptix Pro 630nm - NIR Optical Subcutaneous Vein Scanner Simulation Engine
 * Team VenoTech
 *
 * Pure procedural HTML5 High-DPI Canvas anatomical forearm + 630nm optical spotlight
 * & 3-mode subsurface scattering engine. Zero webcam / zero OpenCV dependencies.
 */
(() => {
  "use strict";

  const API_STATE_URL = "/api/state";
  const API_CONTROL_URL = "/api/control";
  const POLL_INTERVAL_MS = 200;

  // DOM Elements
  const canvas = document.getElementById("veinCanvas");
  const ctx = canvas.getContext("2d");
  const viewportFrame = document.getElementById("viewportFrame");

  const systemStatusPill = document.getElementById("systemStatusPill");
  const systemStatusText = document.getElementById("systemStatusText");
  const esp32StatusPill = document.getElementById("esp32StatusPill");
  const esp32StatusText = document.getElementById("esp32StatusText");

  const hudModeChip = document.getElementById("hudModeChip");
  const hudRegionChip = document.getElementById("hudRegionChip");
  const telemetryDepth = document.getElementById("telemetryDepth");
  const telemetryDiameter = document.getElementById("telemetryDiameter");
  const telemetryPulse = document.getElementById("telemetryPulse");
  const pulseBeatDot = document.getElementById("pulseBeatDot");

  const modeButtons = Array.from(document.querySelectorAll(".mode-btn"));
  const intensitySlider = document.getElementById("intensitySlider");
  const intensityValueLabel = document.getElementById("intensityValueLabel");
  const depthValueLabel = document.getElementById("depthValueLabel");
  const intensitySourceBadge = document.getElementById("intensitySourceBadge");

  const scanPosSlider = document.getElementById("scanPosSlider");
  const scanPosValueLabel = document.getElementById("scanPosValueLabel");
  const scanZoneLabel = document.getElementById("scanZoneLabel");
  const probeRegionLabel = document.getElementById("probeRegionLabel");

  const voltageReadout = document.getElementById("voltageReadout");
  const currentReadout = document.getElementById("currentReadout");
  const currentLoadBar = document.getElementById("currentLoadBar");

  const laserToggleBtn = document.getElementById("laserToggleBtn");
  const laserToggleText = document.getElementById("laserToggleText");
  const pulseTestBtn = document.getElementById("pulseTestBtn");

  // Authoritative Scanner State
  const state = {
    laser_active: true,
    intensity: 72,
    depth_mm: 6.5,
    mode: "clinical_green",
    scan_pos: 50,
    heart_rate: 74,
    voltage: 4.2,
    current_ma: 340,
    esp32_online: false,
  };

  // Interactive Pointer, Smooth Beam & Animation State
  const interaction = {
    draggingIntensity: false,
    draggingScanPos: false,
    pendingControlTimer: null,
    pointerInside: false,
    pointerXNorm: 0.5,
    pointerYNorm: 0.5,
    followMouse: false,
    beamXNorm: 0.5,
    beamYNorm: 0.5,
    pulseBoostUntil: 0,
    detectedVeinName: "V. Mediana Cubiti",
    detectedDiameterMm: 2.4,
    lastMouseSyncMs: 0,
  };

  // Offscreen Procedural Skin Pore & Epidermal Texture
  const skinTileCanvas = document.createElement("canvas");
  skinTileCanvas.width = 256;
  skinTileCanvas.height = 256;
  buildSkinTextureTile(skinTileCanvas);

  // Offscreen Optical Spotlight Compositing Layer (for true soft-edged optical beam falloff)
  const opticalLayer = document.createElement("canvas");
  const optCtx = opticalLayer.getContext("2d");

  // Build Anatomical Vascular Tree (Normalized Forearm Space: u in [-1, 1], v in [0, 1])
  // v = 0.0 -> proximal elbow crease (dirsək içi), v = 1.0 -> distal wrist (bilək)
  const vessels = buildAnatomicalVascularNetwork();

  function buildSkinTextureTile(tile) {
    const tctx = tile.getContext("2d");
    const w = tile.width;
    const h = tile.height;
    tctx.clearRect(0, 0, w, h);

    let seed = 63094;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };

    // Fine epidermal pores & dermal micro-cells
    for (let i = 0; i < 1400; i++) {
      const x = rand() * w;
      const y = rand() * h;
      const r = 0.4 + rand() * 1.1;
      const dark = rand() > 0.45;
      tctx.fillStyle = dark
        ? `rgba(45, 22, 14, ${0.03 + rand() * 0.06})`
        : `rgba(255, 224, 200, ${0.02 + rand() * 0.04})`;
      tctx.beginPath();
      tctx.arc(x, y, r, 0, Math.PI * 2);
      tctx.fill();
    }

    // Subtle Langer's skin tension micro-lines
    tctx.strokeStyle = "rgba(70, 38, 25, 0.045)";
    tctx.lineWidth = 0.7;
    for (let i = 0; i < 120; i++) {
      const x = rand() * w;
      const y = rand() * h;
      const len = 8 + rand() * 18;
      const tilt = (rand() - 0.5) * 3;
      tctx.beginPath();
      tctx.moveTo(x, y);
      tctx.lineTo(x + len, y + tilt);
      tctx.stroke();
    }
  }

  function cubicPoint(p0, p1, p2, p3, t) {
    const mt = 1 - t;
    const mt2 = mt * mt;
    const t2 = t * t;
    return {
      u: mt2 * mt * p0.u + 3 * mt2 * t * p1.u + 3 * mt * t2 * p2.u + t2 * t * p3.u,
      v: mt2 * mt * p0.v + 3 * mt2 * t * p1.v + 3 * mt * t2 * p2.v + t2 * t * p3.v,
    };
  }

  function sampleBezierChain(segments, samplesPerSegment = 18) {
    const pts = [];
    for (let s = 0; s < segments.length; s++) {
      const [p0, p1, p2, p3] = segments[s];
      const startIdx = s === 0 ? 0 : 1;
      for (let i = startIdx; i <= samplesPerSegment; i++) {
        pts.push(cubicPoint(p0, p1, p2, p3, i / samplesPerSegment));
      }
    }
    return pts;
  }

  function buildAnatomicalVascularNetwork() {
    const list = [];

    const addVessel = ({
      id,
      name,
      layer,
      depthMm,
      diameterMm,
      segments,
      flowPhase = 0,
      samples = 18,
    }) => {
      list.push({
        id,
        name,
        layer,
        depthMm,
        diameterMm,
        flowPhase,
        points: sampleBezierChain(segments, samples),
      });
    };

    // 1. CEPHALIC VEIN (Sefalik Vena)
    addVessel({
      id: "cephalic_main",
      name: "V. Cephalica",
      layer: "trunk",
      depthMm: 2.1,
      diameterMm: 3.1,
      flowPhase: 0.1,
      segments: [
        [
          { u: -0.44, v: 0.96 },
          { u: -0.49, v: 0.80 },
          { u: -0.46, v: 0.64 },
          { u: -0.43, v: 0.50 },
        ],
        [
          { u: -0.43, v: 0.50 },
          { u: -0.40, v: 0.36 },
          { u: -0.44, v: 0.22 },
          { u: -0.48, v: 0.04 },
        ],
      ],
    });

    // 2. BASILIC VEIN (Bazilik Vena)
    addVessel({
      id: "basilic_main",
      name: "V. Basilica",
      layer: "trunk",
      depthMm: 2.9,
      diameterMm: 2.9,
      flowPhase: 0.45,
      segments: [
        [
          { u: 0.43, v: 0.96 },
          { u: 0.47, v: 0.78 },
          { u: 0.44, v: 0.62 },
          { u: 0.41, v: 0.46 },
        ],
        [
          { u: 0.41, v: 0.46 },
          { u: 0.38, v: 0.32 },
          { u: 0.43, v: 0.18 },
          { u: 0.46, v: 0.04 },
        ],
      ],
    });

    // 3. MEDIAN CUBITAL VEIN (Median Kubital Vena)
    addVessel({
      id: "median_cubital",
      name: "V. Mediana Cubiti",
      layer: "trunk",
      depthMm: 1.7,
      diameterMm: 3.6,
      flowPhase: 0.25,
      segments: [
        [
          { u: -0.45, v: 0.26 },
          { u: -0.22, v: 0.22 },
          { u: 0.12, v: 0.16 },
          { u: 0.42, v: 0.13 },
        ],
      ],
    });

    // 4. MEDIAN ANTEBRACHIAL VEIN (Orta Ön Qol Venası)
    addVessel({
      id: "median_antebrachial",
      name: "V. Mediana Antebrachii",
      layer: "trunk",
      depthMm: 3.6,
      diameterMm: 2.4,
      flowPhase: 0.7,
      segments: [
        [
          { u: 0.02, v: 0.96 },
          { u: -0.06, v: 0.80 },
          { u: 0.05, v: 0.64 },
          { u: -0.02, v: 0.48 },
        ],
        [
          { u: -0.02, v: 0.48 },
          { u: -0.08, v: 0.35 },
          { u: -0.02, v: 0.25 },
          { u: 0.08, v: 0.18 },
        ],
      ],
    });

    // 5. ACCESSORY & DEEP VENOUS BRANCHES
    addVessel({
      id: "accessory_cephalic",
      name: "V. Cephalica Accessoria",
      layer: "branch",
      depthMm: 4.4,
      diameterMm: 2.0,
      flowPhase: 0.3,
      segments: [
        [
          { u: -0.24, v: 0.92 },
          { u: -0.28, v: 0.74 },
          { u: -0.20, v: 0.56 },
          { u: -0.28, v: 0.38 },
        ],
        [
          { u: -0.28, v: 0.38 },
          { u: -0.34, v: 0.29 },
          { u: -0.40, v: 0.24 },
          { u: -0.45, v: 0.19 },
        ],
      ],
    });

    addVessel({
      id: "median_basilic_branch",
      name: "V. Mediana Basilica",
      layer: "branch",
      depthMm: 3.9,
      diameterMm: 2.2,
      flowPhase: 0.55,
      segments: [
        [
          { u: -0.02, v: 0.48 },
          { u: 0.12, v: 0.40 },
          { u: 0.26, v: 0.33 },
          { u: 0.40, v: 0.28 },
        ],
      ],
    });

    addVessel({
      id: "deep_radial_plexus",
      name: "V. Radialis Profunda",
      layer: "branch",
      depthMm: 6.2,
      diameterMm: 2.1,
      flowPhase: 0.82,
      segments: [
        [
          { u: -0.31, v: 0.94 },
          { u: -0.18, v: 0.76 },
          { u: -0.27, v: 0.52 },
          { u: -0.16, v: 0.28 },
        ],
        [
          { u: -0.16, v: 0.28 },
          { u: -0.10, v: 0.16 },
          { u: -0.18, v: 0.10 },
          { u: -0.26, v: 0.05 },
        ],
      ],
    });

    addVessel({
      id: "deep_ulnar_plexus",
      name: "V. Ulnaris Profunda",
      layer: "branch",
      depthMm: 6.9,
      diameterMm: 1.9,
      flowPhase: 0.18,
      segments: [
        [
          { u: 0.28, v: 0.93 },
          { u: 0.20, v: 0.72 },
          { u: 0.30, v: 0.52 },
          { u: 0.20, v: 0.32 },
        ],
        [
          { u: 0.20, v: 0.32 },
          { u: 0.16, v: 0.20 },
          { u: 0.26, v: 0.12 },
          { u: 0.34, v: 0.05 },
        ],
      ],
    });

    addVessel({
      id: "deep_interosseous",
      name: "V. Interossea Anterior",
      layer: "branch",
      depthMm: 7.7,
      diameterMm: 1.7,
      flowPhase: 0.62,
      segments: [
        [
          { u: 0.06, v: 0.88 },
          { u: 0.15, v: 0.68 },
          { u: -0.08, v: 0.46 },
          { u: 0.04, v: 0.22 },
        ],
      ],
    });

    const capillarySpecs = [
      { d: 2.3, dia: 1.1, p: [{ u: -0.43, v: 0.68 }, { u: -0.32, v: 0.64 }, { u: -0.22, v: 0.60 }, { u: -0.12, v: 0.54 }] },
      { d: 2.6, dia: 1.0, p: [{ u: 0.42, v: 0.71 }, { u: 0.30, v: 0.67 }, { u: 0.20, v: 0.62 }, { u: 0.09, v: 0.58 }] },
      { d: 3.1, dia: 1.2, p: [{ u: -0.41, v: 0.39 }, { u: -0.29, v: 0.43 }, { u: -0.16, v: 0.38 }, { u: -0.06, v: 0.41 }] },
      { d: 4.1, dia: 1.0, p: [{ u: 0.01, v: 0.78 }, { u: 0.14, v: 0.74 }, { u: 0.24, v: 0.80 }, { u: 0.34, v: 0.75 }] },
      { d: 4.8, dia: 1.1, p: [{ u: -0.03, v: 0.62 }, { u: -0.16, v: 0.58 }, { u: -0.26, v: 0.65 }, { u: -0.35, v: 0.61 }] },
      { d: 5.3, dia: 0.9, p: [{ u: 0.41, v: 0.52 }, { u: 0.28, v: 0.49 }, { u: 0.19, v: 0.53 }, { u: 0.11, v: 0.46 }] },
      { d: 5.8, dia: 1.0, p: [{ u: -0.27, v: 0.86 }, { u: -0.14, v: 0.83 }, { u: -0.04, v: 0.87 }, { u: 0.06, v: 0.82 }] },
      { d: 6.4, dia: 0.9, p: [{ u: -0.36, v: 0.21 }, { u: -0.25, v: 0.15 }, { u: -0.12, v: 0.13 }, { u: -0.03, v: 0.08 }] },
      { d: 7.1, dia: 0.85, p: [{ u: 0.19, v: 0.26 }, { u: 0.28, v: 0.21 }, { u: 0.36, v: 0.24 }, { u: 0.43, v: 0.19 }] },
      { d: 7.5, dia: 0.8, p: [{ u: -0.18, v: 0.44 }, { u: -0.09, v: 0.39 }, { u: 0.06, v: 0.36 }, { u: 0.18, v: 0.33 }] },
      { d: 5.0, dia: 1.0, p: [{ u: -0.47, v: 0.86 }, { u: -0.37, v: 0.84 }, { u: -0.30, v: 0.88 }, { u: -0.22, v: 0.84 }] },
      { d: 3.4, dia: 1.1, p: [{ u: 0.24, v: 0.15 }, { u: 0.15, v: 0.11 }, { u: 0.05, v: 0.12 }, { u: -0.04, v: 0.07 }] },
    ];

    capillarySpecs.forEach((spec, idx) => {
      addVessel({
        id: `capillary_${idx + 1}`,
        name: "Venula Subdermalis",
        layer: "capillary",
        depthMm: spec.d,
        diameterMm: spec.dia,
        flowPhase: (idx * 0.17) % 1,
        segments: [spec.p],
        samples: 14,
      });
    });

    return list;
  }

  function clamp(val, min, max) {
    return Math.max(min, Math.min(max, val));
  }

  function smoothstep(edge0, edge1, x) {
    const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
  }

  function forearmHalfWidthAt(v) {
    const belly = Math.exp(-Math.pow((v - 0.24) / 0.34, 2)) * 0.24;
    const wristTaper = 0.62 * (1 - 0.32 * Math.pow(v, 1.15));
    const wristFlare = Math.exp(-Math.pow((v - 0.98) / 0.08, 2)) * 0.04;
    return wristTaper + belly + wristFlare;
  }

  function getForearmGeometry(w, h) {
    const centerX = w * 0.5;
    const topY = h * 0.08;
    const bottomY = h * 0.90;
    const armLen = bottomY - topY;
    const maxHalfW = Math.min(w * 0.30, armLen * 0.38);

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
    const steps = 40;
    targetCtx.beginPath();

    for (let i = 0; i <= steps; i++) {
      const v = i / steps;
      const p = geom.toPixel(-1, v);
      if (i === 0) targetCtx.moveTo(p.x, p.y);
      else targetCtx.lineTo(p.x, p.y);
    }

    const wristRight = geom.toPixel(1, 1);
    const wristMid = geom.toPixel(0, 1.025);
    targetCtx.quadraticCurveTo(wristMid.x, wristMid.y, wristRight.x, wristRight.y);

    for (let i = steps; i >= 0; i--) {
      const v = i / steps;
      const p = geom.toPixel(1, v);
      targetCtx.lineTo(p.x, p.y);
    }

    const elbowMid = geom.toPixel(0, -0.03);
    const elbowLeft = geom.toPixel(-1, 0);
    targetCtx.quadraticCurveTo(elbowMid.x, elbowMid.y, elbowLeft.x, elbowLeft.y);
    targetCtx.closePath();
  }

  function cardiacPulseWave(phase) {
    const systolic = Math.exp(-Math.pow((phase - 0.18) / 0.095, 2));
    const diastolic = 0.42 * Math.exp(-Math.pow((phase - 0.44) / 0.14, 2));
    return clamp(systolic + diastolic, 0, 1);
  }

  function drawSmoothPolyline(targetCtx, pixelPts) {
    if (pixelPts.length < 2) return;
    targetCtx.beginPath();
    targetCtx.moveTo(pixelPts[0].x, pixelPts[0].y);
    for (let i = 1; i < pixelPts.length - 1; i++) {
      const midX = (pixelPts[i].x + pixelPts[i + 1].x) * 0.5;
      const midY = (pixelPts[i].y + pixelPts[i + 1].y) * 0.5;
      targetCtx.quadraticCurveTo(pixelPts[i].x, pixelPts[i].y, midX, midY);
    }
    const last = pixelPts[pixelPts.length - 1];
    targetCtx.lineTo(last.x, last.y);
  }

  function renderForearmBase(w, h, geom) {
    // Dark lab background
    const bgGrad = ctx.createRadialGradient(
      geom.centerX,
      h * 0.48,
      20,
      geom.centerX,
      h * 0.48,
      Math.max(w, h) * 0.72
    );
    bgGrad.addColorStop(0, "#0b1322");
    bgGrad.addColorStop(0.6, "#060b14");
    bgGrad.addColorStop(1, "#03050a");
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, w, h);

    // Subtle diagnostic calibration grid
    ctx.save();
    ctx.strokeStyle = "rgba(16, 185, 129, 0.045)";
    ctx.lineWidth = 1;
    const step = 32;
    for (let x = (w * 0.5) % step; x < w; x += step) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }
    for (let y = (h * 0.5) % step; y < h; y += step) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }
    ctx.restore();

    // Soft shadow under anatomical forearm
    ctx.save();
    traceForearmPath(ctx, geom);
    ctx.shadowColor = "rgba(0, 0, 0, 0.85)";
    ctx.shadowBlur = 38;
    ctx.shadowOffsetY = 12;
    ctx.fillStyle = "#120c09";
    ctx.fill();
    ctx.restore();

    // Natural skin rendering (clipped to forearm silhouette)
    ctx.save();
    traceForearmPath(ctx, geom);
    ctx.clip();

    const skinCyl = ctx.createLinearGradient(
      geom.centerX - geom.maxHalfW,
      0,
      geom.centerX + geom.maxHalfW,
      0
    );
    skinCyl.addColorStop(0.0, "#4e3024");
    skinCyl.addColorStop(0.14, "#8a5c47");
    skinCyl.addColorStop(0.36, "#c9957a");
    skinCyl.addColorStop(0.52, "#dbb098");
    skinCyl.addColorStop(0.72, "#be876d");
    skinCyl.addColorStop(0.90, "#7c4e3b");
    skinCyl.addColorStop(1.0, "#43281d");
    ctx.fillStyle = skinCyl;
    ctx.fillRect(0, 0, w, h);

    const longGrad = ctx.createLinearGradient(0, geom.topY, 0, geom.bottomY);
    longGrad.addColorStop(0.0, "rgba(235, 185, 165, 0.14)");
    longGrad.addColorStop(0.35, "rgba(255, 226, 206, 0.08)");
    longGrad.addColorStop(0.85, "rgba(180, 126, 102, 0.12)");
    longGrad.addColorStop(1.0, "rgba(92, 54, 42, 0.24)");
    ctx.fillStyle = longGrad;
    ctx.fillRect(0, 0, w, h);

    // Cubital fossa crease
    const creaseY = geom.topY + geom.armLen * 0.13;
    ctx.strokeStyle = "rgba(72, 36, 26, 0.26)";
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(geom.centerX - geom.maxHalfW * 0.72, creaseY - 6);
    ctx.quadraticCurveTo(geom.centerX, creaseY + 12, geom.centerX + geom.maxHalfW * 0.72, creaseY - 5);
    ctx.stroke();

    // Distal wrist creases
    for (let c = 0; c < 2; c++) {
      const wy = geom.topY + geom.armLen * (0.91 + c * 0.025);
      ctx.strokeStyle = `rgba(68, 34, 24, ${0.22 - c * 0.06})`;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(geom.centerX - geom.maxHalfW * 0.45, wy);
      ctx.quadraticCurveTo(geom.centerX, wy + 5, geom.centerX + geom.maxHalfW * 0.45, wy);
      ctx.stroke();
    }

    // Epidermal skin pore texture
    const pattern = ctx.createPattern(skinTileCanvas, "repeat");
    if (pattern) {
      ctx.fillStyle = pattern;
      ctx.fillRect(0, 0, w, h);
    }

    ctx.restore();

    // Subtle anatomical rim highlight
    ctx.save();
    traceForearmPath(ctx, geom);
    ctx.strokeStyle = "rgba(248, 214, 194, 0.18)";
    ctx.lineWidth = 1.4;
    ctx.stroke();
    ctx.restore();
  }

  function normalizeMode(rawMode) {
    if (rawMode === "nir_thermal" || rawMode === "thermal") return "thermal";
    if (rawMode === "natural_skin") return "natural_skin";
    return "clinical_green";
  }

  function renderOpticalSpotlight(w, h, dpr, geom, nowSec) {
    const scanNorm = clamp(state.scan_pos / 100, 0, 1);

    // Target spotlight center: follows mouse over forearm, otherwise centers along Probe Position axis
    const sliderYNorm = (geom.topY + (0.10 + scanNorm * 0.80) * geom.armLen) / h;
    const targetXNorm = interaction.followMouse ? interaction.pointerXNorm : 0.5;
    const targetYNorm = interaction.followMouse ? interaction.pointerYNorm : sliderYNorm;

    // Smooth optical head glide
    interaction.beamXNorm += (targetXNorm - interaction.beamXNorm) * 0.24;
    interaction.beamYNorm += (targetYNorm - interaction.beamYNorm) * 0.24;

    const beamX = interaction.beamXNorm * w;
    const beamY = interaction.beamYNorm * h;
    const intensityNorm = clamp(state.intensity / 100, 0, 1);
    const beamRadius =
      Math.max(115, Math.min(geom.maxHalfW * 1.32, geom.armLen * 0.29)) *
      (0.86 + intensityNorm * 0.18);

    // Cardiac pulse wave (74 BPM)
    const bpm = clamp(state.heart_rate || 74, 35, 200);
    const beatsPerSec = bpm / 60;
    const beatCycle = (nowSec * beatsPerSec) % 1;
    const pulseWave = cardiacPulseWave(beatCycle);
    const isTestPulse = nowSec < interaction.pulseBoostUntil;
    const pulseMultiplier = isTestPulse ? 1.9 : 1.0;

    if (state.laser_active && beatCycle < 0.22) {
      pulseBeatDot.classList.add("is-beating");
    } else {
      pulseBeatDot.classList.remove("is-beating");
    }

    // Update anatomical region HUD
    const activeVNorm = clamp((beamY - geom.topY) / geom.armLen, 0, 1);
    const regionLabel = getAnatomicalRegionLabel(activeVNorm);
    hudRegionChip.textContent = `REGION: ${regionLabel.upper}`;
    probeRegionLabel.textContent = regionLabel.short;
    scanZoneLabel.textContent = regionLabel.en;

    // Scanner OFF: only show natural arm, completely hide vein map!
    if (!state.laser_active) {
      telemetryDiameter.textContent = "-- mm";
      return;
    }

    const activeDepthMm = clamp(state.depth_mm || 1.2 + intensityNorm * 7.3, 1.2, 8.5);
    const mode = normalizeMode(state.mode);
    const brightnessGain = 0.35 + intensityNorm * 0.65;

    // Sync offscreen spotlight layer size with main canvas
    const targetPixW = canvas.width;
    const targetPixH = canvas.height;
    if (opticalLayer.width !== targetPixW || opticalLayer.height !== targetPixH) {
      opticalLayer.width = targetPixW;
      opticalLayer.height = targetPixH;
    }

    optCtx.save();
    optCtx.setTransform(1, 0, 0, 1, 0, 0);
    optCtx.clearRect(0, 0, targetPixW, targetPixH);
    optCtx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Clip optical layer inside forearm contour
    traceForearmPath(optCtx, geom);
    optCtx.clip();

    // 1) Mode-specific Optical Skin Backdrop inside scan zone
    if (mode === "clinical_green") {
      // Skin darkens inside the scan zone for crisp phosphor green vein contrast
      const greenBg = optCtx.createRadialGradient(beamX, beamY, 8, beamX, beamY, beamRadius);
      greenBg.addColorStop(0, `rgba(6, 38, 25, ${(0.70 + intensityNorm * 0.24).toFixed(3)})`);
      greenBg.addColorStop(0.68, "rgba(3, 18, 13, 0.86)");
      greenBg.addColorStop(1, "rgba(2, 10, 8, 0.92)");
      optCtx.fillStyle = greenBg;
      optCtx.fillRect(0, 0, w, h);
    } else if (mode === "natural_skin") {
      // Natural skin stays visible; warm 630nm 1W red LED subsurface scattering glow
      const redScatter = optCtx.createRadialGradient(beamX, beamY, 6, beamX, beamY, beamRadius);
      redScatter.addColorStop(0, `rgba(239, 68, 68, ${(0.10 + intensityNorm * 0.26).toFixed(3)})`);
      redScatter.addColorStop(0.55, `rgba(220, 38, 38, ${(0.07 + intensityNorm * 0.16).toFixed(3)})`);
      redScatter.addColorStop(1, "rgba(127, 29, 29, 0.04)");
      optCtx.fillStyle = redScatter;
      optCtx.fillRect(0, 0, w, h);
    } else {
      // thermal: cool dark epidermal thermal floor so red-orange-yellow blood flow pops
      const thermalBg = optCtx.createRadialGradient(beamX, beamY, 8, beamX, beamY, beamRadius);
      thermalBg.addColorStop(0, `rgba(22, 16, 60, ${(0.76 + intensityNorm * 0.16).toFixed(3)})`);
      thermalBg.addColorStop(0.65, "rgba(10, 11, 34, 0.90)");
      thermalBg.addColorStop(1, "rgba(6, 8, 24, 0.92)");
      optCtx.fillStyle = thermalBg;
      optCtx.fillRect(0, 0, w, h);
    }

    // 2) Draw Multi-Layer Vessels onto Offscreen Optical Layer
    const sortedVessels = [...vessels].sort((a, b) => b.depthMm - a.depthMm);
    let closestDist2 = Infinity;
    let closestVein = null;

    for (const vessel of sortedVessels) {
      const penetration = smoothstep(
        vessel.depthMm - 1.55,
        vessel.depthMm + 0.55,
        activeDepthMm
      );
      if (penetration <= 0.02) continue;

      const pixelPts = vessel.points.map((pt) => geom.toPixel(pt.u, pt.v));

      // Detect nearest vein under beam center for live diameter telemetry
      for (const p of pixelPts) {
        const dx = p.x - beamX;
        const dy = p.y - beamY;
        const d2 = dx * dx + dy * dy;
        if (d2 < closestDist2) {
          closestDist2 = d2;
          closestVein = vessel;
        }
      }

      const pulseDilation = 1 + pulseWave * 0.048 * pulseMultiplier;
      const baseWidth = Math.max(1.25, vessel.diameterMm * 2.15 * pulseDilation);
      const scatterBlur = Math.max(
        0.55,
        (vessel.depthMm - 1.1) * 0.55 * (1.28 - penetration * 0.55)
      );
      const alpha = clamp(penetration * brightnessGain, 0.05, 0.98);

      optCtx.save();
      optCtx.lineCap = "round";
      optCtx.lineJoin = "round";
      optCtx.filter = `blur(${scatterBlur.toFixed(1)}px)`;

      if (mode === "clinical_green") {
        // Phosphor green luminous veins with soft focused edges over darkened skin
        optCtx.strokeStyle = `rgba(16, 185, 129, ${(alpha * 0.42).toFixed(3)})`;
        optCtx.lineWidth = baseWidth + 4.8;
        drawSmoothPolyline(optCtx, pixelPts);
        optCtx.stroke();

        optCtx.strokeStyle = `rgba(52, 211, 153, ${(alpha * 0.90).toFixed(3)})`;
        optCtx.lineWidth = baseWidth;
        drawSmoothPolyline(optCtx, pixelPts);
        optCtx.stroke();

        optCtx.strokeStyle = `rgba(167, 243, 208, ${((0.35 + pulseWave * 0.35 * pulseMultiplier) * alpha).toFixed(3)})`;
        optCtx.lineWidth = Math.max(0.9, baseWidth * 0.32);
        drawSmoothPolyline(optCtx, pixelPts);
        optCtx.stroke();
      } else if (mode === "natural_skin") {
        // Realistic dark blue-violet subcutaneous vein shadows under 630nm red LED skin glow
        optCtx.strokeStyle = `rgba(55, 28, 78, ${(alpha * 0.42).toFixed(3)})`;
        optCtx.lineWidth = baseWidth + 3.2;
        drawSmoothPolyline(optCtx, pixelPts);
        optCtx.stroke();

        optCtx.strokeStyle = `rgba(26, 20, 62, ${(alpha * 0.78).toFixed(3)})`;
        optCtx.lineWidth = baseWidth * 0.92;
        drawSmoothPolyline(optCtx, pixelPts);
        optCtx.stroke();

        // Subtle deep indigo core on systolic beat
        optCtx.strokeStyle = `rgba(19, 14, 46, ${((0.45 + pulseWave * 0.25) * alpha).toFixed(3)})`;
        optCtx.lineWidth = Math.max(0.8, baseWidth * 0.42);
        drawSmoothPolyline(optCtx, pixelPts);
        optCtx.stroke();
      } else {
        // thermal: Blood-flow thermal gradient (red -> orange -> yellow)
        optCtx.strokeStyle = `rgba(220, 38, 38, ${(alpha * 0.62).toFixed(3)})`;
        optCtx.lineWidth = baseWidth + 4.5;
        drawSmoothPolyline(optCtx, pixelPts);
        optCtx.stroke();

        optCtx.strokeStyle = `rgba(249, 115, 22, ${(alpha * 0.90).toFixed(3)})`;
        optCtx.lineWidth = baseWidth * 0.78;
        drawSmoothPolyline(optCtx, pixelPts);
        optCtx.stroke();

        optCtx.strokeStyle = `rgba(253, 224, 71, ${((0.50 + pulseWave * 0.45 * pulseMultiplier) * alpha).toFixed(3)})`;
        optCtx.lineWidth = Math.max(0.9, baseWidth * 0.34);
        drawSmoothPolyline(optCtx, pixelPts);
        optCtx.stroke();
      }
      optCtx.restore();

      // Traveling venous blood flow micro-pulse inside the illuminated spot
      if (vessel.layer !== "capillary" || penetration > 0.65) {
        renderVenousFlowPacket(
          optCtx,
          pixelPts,
          vessel,
          nowSec,
          beatsPerSec,
          penetration,
          mode,
          pulseMultiplier
        );
      }
    }

    // 3) Apply soft-edged radial spotlight alpha mask (destination-in)
    optCtx.globalCompositeOperation = "destination-in";
    const softMask = optCtx.createRadialGradient(
      beamX,
      beamY,
      beamRadius * 0.18,
      beamX,
      beamY,
      beamRadius
    );
    softMask.addColorStop(0.0, "rgba(0, 0, 0, 1.0)");
    softMask.addColorStop(0.55, "rgba(0, 0, 0, 0.94)");
    softMask.addColorStop(0.80, "rgba(0, 0, 0, 0.48)");
    softMask.addColorStop(1.0, "rgba(0, 0, 0, 0.0)");
    optCtx.fillStyle = softMask;
    optCtx.fillRect(0, 0, w, h);
    optCtx.restore();

    // 4) Composite Soft-Edged Optical Spotlight onto Forearm
    ctx.save();
    ctx.drawImage(opticalLayer, 0, 0, w, h);

    // 5) 1W 630nm Red-Green Soft Optical Beam Halo & Rim
    traceForearmPath(ctx, geom);
    ctx.clip();

    const ledHalo = ctx.createRadialGradient(
      beamX,
      beamY,
      beamRadius * 0.42,
      beamX,
      beamY,
      beamRadius * 1.12
    );
    ledHalo.addColorStop(0.0, "rgba(0, 0, 0, 0)");
    ledHalo.addColorStop(
      0.66,
      mode === "clinical_green"
        ? `rgba(16, 185, 129, ${(0.08 + intensityNorm * 0.12).toFixed(3)})`
        : `rgba(239, 68, 68, ${(0.08 + intensityNorm * 0.14).toFixed(3)})`
    );
    ledHalo.addColorStop(0.86, `rgba(239, 68, 68, ${(0.18 + intensityNorm * 0.24).toFixed(3)})`);
    ledHalo.addColorStop(1.0, "rgba(239, 68, 68, 0)");

    ctx.globalCompositeOperation = "screen";
    ctx.fillStyle = ledHalo;
    ctx.fillRect(0, 0, w, h);
    ctx.restore();

    // Update detected vein diameter telemetry
    if (closestVein && closestDist2 < beamRadius * beamRadius * 0.55) {
      interaction.detectedDiameterMm = closestVein.diameterMm;
      interaction.detectedVeinName = closestVein.name;
    } else {
      interaction.detectedDiameterMm = activeVNorm < 0.35 ? 3.4 : activeVNorm < 0.72 ? 2.4 : 2.1;
    }
    telemetryDiameter.textContent = `${interaction.detectedDiameterMm.toFixed(1)} mm`;

    // Subtle Optical Reticle & 630nm Laser Sweep Line
    renderProbeAperture(beamX, beamY, beamRadius, nowSec, intensityNorm, mode);
  }

  function renderVenousFlowPacket(
    targetCtx,
    pixelPts,
    vessel,
    nowSec,
    beatsPerSec,
    penetration,
    mode,
    pulseMultiplier
  ) {
    if (pixelPts.length < 3) return;
    const flowOffset = 1 - ((nowSec * beatsPerSec * 0.48 + vessel.flowPhase) % 1);
    const idxFloat = flowOffset * (pixelPts.length - 1);
    const idx0 = clamp(Math.floor(idxFloat), 0, pixelPts.length - 2);
    const frac = idxFloat - idx0;

    const px = pixelPts[idx0].x + (pixelPts[idx0 + 1].x - pixelPts[idx0].x) * frac;
    const py = pixelPts[idx0].y + (pixelPts[idx0 + 1].y - pixelPts[idx0].y) * frac;

    const r = Math.max(3, vessel.diameterMm * 2.2) * (pulseMultiplier > 1 ? 1.25 : 1);
    let glowColor = `rgba(110, 231, 183, ${(0.55 * penetration).toFixed(3)})`;
    if (mode === "thermal") {
      glowColor = `rgba(254, 240, 138, ${(0.62 * penetration).toFixed(3)})`;
    } else if (mode === "natural_skin") {
      glowColor = `rgba(76, 29, 149, ${(0.28 * penetration).toFixed(3)})`;
    }

    const g = targetCtx.createRadialGradient(px, py, 0.5, px, py, r * 2.4);
    g.addColorStop(0, glowColor);
    g.addColorStop(1, "rgba(0, 0, 0, 0)");

    targetCtx.save();
    targetCtx.fillStyle = g;
    targetCtx.beginPath();
    targetCtx.arc(px, py, r * 2.4, 0, Math.PI * 2);
    targetCtx.fill();
    targetCtx.restore();
  }

  function renderProbeAperture(cx, cy, radius, nowSec, intensityNorm, mode) {
    ctx.save();
    const ringRadius = radius * 0.86;

    // Soft outer 630nm red LED indicator arc
    ctx.strokeStyle = `rgba(239, 68, 68, ${0.26 + intensityNorm * 0.36})`;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(cx, cy, ringRadius, 0, Math.PI * 2);
    ctx.stroke();

    // Inner dashed emerald reticle circle
    ctx.strokeStyle =
      mode === "thermal"
        ? "rgba(251, 191, 36, 0.42)"
        : "rgba(16, 185, 129, 0.42)";
    ctx.lineWidth = 1.1;
    ctx.setLineDash([5, 6]);
    ctx.beginPath();
    ctx.arc(cx, cy, ringRadius * 0.94, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);

    // Moving optical laser sweep line inside spotlight
    const sweepOffset = Math.sin(nowSec * 2.3) * (ringRadius * 0.68);
    const halfSpan = Math.sqrt(Math.max(0, ringRadius * ringRadius - sweepOffset * sweepOffset)) * 0.88;
    const sweepGrad = ctx.createLinearGradient(cx - halfSpan, cy + sweepOffset, cx + halfSpan, cy + sweepOffset);
    sweepGrad.addColorStop(0, "rgba(239, 68, 68, 0)");
    sweepGrad.addColorStop(0.5, `rgba(239, 68, 68, ${0.32 + intensityNorm * 0.44})`);
    sweepGrad.addColorStop(1, "rgba(239, 68, 68, 0)");
    ctx.strokeStyle = sweepGrad;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(cx - halfSpan, cy + sweepOffset);
    ctx.lineTo(cx + halfSpan, cy + sweepOffset);
    ctx.stroke();

    // Precision target crosshair at beam center
    ctx.strokeStyle = "rgba(52, 211, 153, 0.55)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx - 9, cy);
    ctx.lineTo(cx + 9, cy);
    ctx.moveTo(cx, cy - 9);
    ctx.lineTo(cx, cy + 9);
    ctx.stroke();
    ctx.restore();
  }

  function getAnatomicalRegionLabel(scanNorm) {
    if (scanNorm < 0.30) {
      return { upper: "DİRSƏK İÇİ (CUBITAL)", short: "DİRSƏK İÇİ", en: "Cubital Fossa" };
    }
    if (scanNorm < 0.72) {
      return { upper: "ORTA ÖN QOL", short: "ÖN QOL", en: "Medial Forearm" };
    }
    return { upper: "BİLƏK (DISTAL)", short: "BİLƏK", en: "Distal Wrist" };
  }

  function resizeCanvasIfNeeded() {
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.max(1, Math.round(rect.width * dpr));
    const targetH = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    return { width: rect.width, height: rect.height, dpr };
  }

  function renderFrame(timestampMs) {
    const { width, height, dpr } = resizeCanvasIfNeeded();
    if (width > 2 && height > 2) {
      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const geom = getForearmGeometry(width, height);
      renderForearmBase(width, height, geom);
      renderOpticalSpotlight(width, height, dpr, geom, timestampMs * 0.001);
      ctx.restore();
    }
    window.requestAnimationFrame(renderFrame);
  }

  // UI Synchronization
  function syncUIWithState() {
    const canonicalMode = normalizeMode(state.mode);
    state.mode = canonicalMode;

    if (state.laser_active) {
      systemStatusPill.classList.add("is-active");
      systemStatusPill.classList.remove("is-standby");
      systemStatusText.textContent = "OPTİK SKAN AKTİV";
      viewportFrame.classList.add("laser-on");
      laserToggleBtn.classList.add("is-on");
      laserToggleBtn.classList.remove("is-off");
      laserToggleText.textContent = "OPTİK LED SKANERİ DAYANDIR";
    } else {
      systemStatusPill.classList.remove("is-active");
      systemStatusPill.classList.add("is-standby");
      systemStatusText.textContent = "GÖZLƏMƏ REJİMİ";
      viewportFrame.classList.remove("laser-on");
      laserToggleBtn.classList.remove("is-on");
      laserToggleBtn.classList.add("is-off");
      laserToggleText.textContent = "OPTİK LED SKANERİ BAŞLAT";
    }

    if (state.esp32_online) {
      esp32StatusPill.classList.add("is-online");
      esp32StatusPill.classList.remove("is-standby");
      esp32StatusText.textContent = "ESP32 HARDWARE: ONLINE";
      intensitySourceBadge.textContent = "ESP32 POT SYNC";
      intensitySourceBadge.classList.add("is-esp32");
    } else {
      esp32StatusPill.classList.remove("is-online");
      esp32StatusPill.classList.add("is-standby");
      esp32StatusText.textContent = "SIMULATION STANDBY";
      intensitySourceBadge.textContent = "MANUAL / POT";
      intensitySourceBadge.classList.remove("is-esp32");
    }

    modeButtons.forEach((btn) => {
      const selected = btn.dataset.mode === canonicalMode;
      btn.classList.toggle("is-selected", selected);
      btn.setAttribute("aria-pressed", selected ? "true" : "false");
    });

    const modeLabels = {
      clinical_green: "MODE: CLN-GREEN 630nm",
      natural_skin: "MODE: AR NATURAL SKIN",
      thermal: "MODE: THERMAL BLOOD FLOW",
    };
    hudModeChip.textContent = modeLabels[canonicalMode] || "MODE: CLN-GREEN 630nm";

    if (!interaction.draggingIntensity) {
      intensitySlider.value = String(state.intensity);
    }
    if (!interaction.draggingScanPos) {
      scanPosSlider.value = String(state.scan_pos);
    }

    intensityValueLabel.textContent = `${state.intensity}%`;
    depthValueLabel.textContent = `${Number(state.depth_mm).toFixed(1)} mm`;
    scanPosValueLabel.textContent = `${state.scan_pos}%`;

    telemetryDepth.textContent = `${Number(state.depth_mm).toFixed(1)} mm`;
    telemetryPulse.textContent = `${state.heart_rate} BPM`;
    voltageReadout.textContent = `${Number(state.voltage).toFixed(2)} V`;
    currentReadout.textContent = `${state.current_ma} mA`;

    const loadPct = clamp((state.current_ma / 472) * 100, 0, 100);
    currentLoadBar.style.width = `${loadPct.toFixed(1)}%`;
  }

  async function postControl(partial) {
    try {
      const resp = await fetch(API_CONTROL_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...partial, source: "web" }),
      });
      if (!resp.ok) return;
      const updated = await resp.json();
      Object.assign(state, updated);
      syncUIWithState();
    } catch {
      // Keep responsive local state if network temporarily unavailable
    }
  }

  function scheduleControlUpdate(partial) {
    if (interaction.pendingControlTimer) {
      clearTimeout(interaction.pendingControlTimer);
    }
    interaction.pendingControlTimer = setTimeout(() => {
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
      if (interaction.draggingIntensity) {
        delete remote.intensity;
        delete remote.depth_mm;
      }
      if (interaction.draggingScanPos || interaction.followMouse) {
        delete remote.scan_pos;
      }
      Object.assign(state, remote);
      syncUIWithState();
    } catch {
      // Ignore transient polling failures
    } finally {
      pollingInFlight = false;
    }
  }

  // Event Listeners
  modeButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.mode;
      if (!mode) return;
      state.mode = mode;
      syncUIWithState();
      postControl({ mode });
    });
  });

  intensitySlider.addEventListener("pointerdown", () => {
    interaction.draggingIntensity = true;
  });
  const clearDragLocks = () => {
    interaction.draggingIntensity = false;
    interaction.draggingScanPos = false;
  };
  window.addEventListener("pointerup", clearDragLocks);
  window.addEventListener("pointercancel", clearDragLocks);
  window.addEventListener("blur", clearDragLocks);

  intensitySlider.addEventListener("input", () => {
    const intensity = Number(intensitySlider.value);
    state.intensity = intensity;
    state.depth_mm = Number((1.2 + (intensity / 100) * (8.5 - 1.2)).toFixed(1));
    state.current_ma = state.laser_active ? Math.round((intensity / 100) * 472) : 0;
    syncUIWithState();
    scheduleControlUpdate({ intensity });
  });

  scanPosSlider.addEventListener("pointerdown", () => {
    interaction.draggingScanPos = true;
    interaction.followMouse = false;
  });
  scanPosSlider.addEventListener("input", () => {
    interaction.followMouse = false;
    const scan_pos = Number(scanPosSlider.value);
    state.scan_pos = scan_pos;
    syncUIWithState();
    scheduleControlUpdate({ scan_pos });
  });

  laserToggleBtn.addEventListener("click", () => {
    state.laser_active = !state.laser_active;
    state.current_ma = state.laser_active ? Math.round((state.intensity / 100) * 472) : 0;
    syncUIWithState();
    postControl({ laser_active: state.laser_active });
  });

  pulseTestBtn.addEventListener("click", () => {
    const nowSec = performance.now() * 0.001;
    interaction.pulseBoostUntil = nowSec + 4.5;
    pulseTestBtn.classList.add("is-pulsing");
    setTimeout(() => {
      pulseTestBtn.classList.remove("is-pulsing");
    }, 4500);
  });

  // Mouse Hover & Touch Tracking along the Forearm
  function handleCanvasPointer(e) {
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const xNorm = clamp((e.clientX - rect.left) / rect.width, 0, 1);
    const yNorm = clamp((e.clientY - rect.top) / rect.height, 0, 1);

    interaction.pointerXNorm = xNorm;
    interaction.pointerYNorm = yNorm;
    interaction.pointerInside = true;
    interaction.followMouse = true;

    // Reflect longitudinal position along forearm onto Probe Position control
    const mappedScanPos = Math.round(clamp(((yNorm - 0.16) / 0.68) * 100, 0, 100));
    if (mappedScanPos !== state.scan_pos) {
      state.scan_pos = mappedScanPos;
      syncUIWithState();

      const now = performance.now();
      if (now - interaction.lastMouseSyncMs > 180) {
        interaction.lastMouseSyncMs = now;
        scheduleControlUpdate({ scan_pos: mappedScanPos });
      }
    }
  }

  canvas.addEventListener("pointerdown", handleCanvasPointer);
  canvas.addEventListener("pointermove", handleCanvasPointer);
  canvas.addEventListener("pointerleave", () => {
    interaction.pointerInside = false;
    interaction.followMouse = false;
  });

  // Initialize
  syncUIWithState();
  pollServerState();
  setInterval(pollServerState, POLL_INTERVAL_MS);
  window.requestAnimationFrame(renderFrame);
})();
