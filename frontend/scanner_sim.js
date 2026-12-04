/**
 * VEINOPTIX CLINICAL OS v4.2 - Vascular Optical Console Engine
 * Team VenoTech
 *
 * - Zero mouse positioning on scan viewport (strictly physical motion: /sensor gyro + CV optical tracking)
 * - Photorealistic dermal pores, refraction sheen, peripheral Gaussian lens defocus & vignette
 * - Automatic 1.5s dwell venipuncture TARGET LOCKED analysis
 * - Live scrolling 74 BPM Photoplethysmogram (PPG) waveform + Web Audio API clinical tones
 */
(() => {
  "use strict";

  const API_STATE_URL = "/api/state";
  const API_CONTROL_URL = "/api/control";
  const API_RESET_URL = "/api/vision/reset";
  const API_VEIN_MAP_URL = "/api/vision/vein_map";
  const POLL_INTERVAL_MS = 180;
  const TARGET_DWELL_SEC = 1.5;

  // DOM References
  const canvas = document.getElementById("veinCanvas");
  const ctx = canvas.getContext("2d");
  const ppgCanvas = document.getElementById("ppgCanvas");
  const ppgCtx = ppgCanvas.getContext("2d");
  const viewportFrame = document.getElementById("viewportFrame");

  const systemStatusPill = document.getElementById("systemStatusPill");
  const systemStatusText = document.getElementById("systemStatusText");
  const esp32StatusPill = document.getElementById("esp32StatusPill");
  const esp32StatusText = document.getElementById("esp32StatusText");
  const clinicalClock = document.getElementById("clinicalClock");

  const audioToggleBtn = document.getElementById("audioToggleBtn");
  const audioIconOn = document.getElementById("audioIconOn");
  const audioIconOff = document.getElementById("audioIconOff");
  const audioLabel = document.getElementById("audioLabel");

  const hudModeChip = document.getElementById("hudModeChip");
  const hudRegionChip = document.getElementById("hudRegionChip");
  const hudLockChip = document.getElementById("hudLockChip");

  const telemetryDepth = document.getElementById("telemetryDepth");
  const telemetryDiameter = document.getElementById("telemetryDiameter");
  const telemetryPulse = document.getElementById("telemetryPulse");
  const telemetrySpo2 = document.getElementById("telemetrySpo2");
  const pulseBeatDot = document.getElementById("pulseBeatDot");

  const modeButtons = Array.from(document.querySelectorAll(".mode-btn"));
  const intensitySlider = document.getElementById("intensitySlider");
  const intensityValueLabel = document.getElementById("intensityValueLabel");
  const depthValueLabel = document.getElementById("depthValueLabel");
  const intensitySourceBadge = document.getElementById("intensitySourceBadge");

  const trackingModeBadge = document.getElementById("trackingModeBadge");
  const scanCoordsLabel = document.getElementById("scanCoordsLabel");
  const motionVectorLabel = document.getElementById("motionVectorLabel");
  const sensorLinkStatus = document.getElementById("sensorLinkStatus");
  const cameraStatusLabel = document.getElementById("cameraStatusLabel");
  const recenterBtn = document.getElementById("recenterBtn");

  const voltageReadout = document.getElementById("voltageReadout");
  const currentReadout = document.getElementById("currentReadout");
  const ledTempReadout = document.getElementById("ledTempReadout");
  const currentLoadBar = document.getElementById("currentLoadBar");

  const laserToggleBtn = document.getElementById("laserToggleBtn");
  const laserToggleText = document.getElementById("laserToggleText");
  const pulseTestBtn = document.getElementById("pulseTestBtn");

  // Authoritative Console State
  const state = {
    laser_active: true,
    intensity: 72,
    depth_mm: 6.5,
    mode: "clinical_green",
    scan_x: 50.0,
    scan_y: 50.0,
    dx: 0.0,
    dy: 0.0,
    tracking_mode: "standby",
    camera_online: false,
    gyro_online: false,
    vein_confidence: 0.0,
    heart_rate: 74,
    spo2: 98,
    voltage: 4.2,
    current_ma: 340,
    led_temp_c: 36.8,
    esp32_online: false,
  };

  // Smooth Optical Motion & Target Lock State
  const optical = {
    beamXNorm: 0.5,
    beamYNorm: 0.5,
    lastStableScanX: 50.0,
    lastStableScanY: 50.0,
    dwellSeconds: 0.0,
    lastFrameSec: null,
    targetLocked: false,
    lockedTarget: null, // { x, y, angle, vesselName, diameterMm, depthMm }
    draggingIntensity: false,
    pendingControlTimer: null,
    pulseBoostUntil: 0,
    prevRemoteMode: state.mode,
    prevRemoteLaser: state.laser_active,
  };

  // Web Audio API Clinical Tone Synthesizer
  const audio = {
    ctx: null,
    enabled: true,
    unlock() {
      if (!this.enabled) return null;
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return null;
      if (!this.ctx) {
        this.ctx = new AudioCtx();
      }
      if (this.ctx.state === "suspended") {
        this.ctx.resume().catch(() => {});
      }
      return this.ctx;
    },
    tone(freq, startOffsetSec, durationSec, gainPeak = 0.06, type = "sine") {
      if (!this.enabled) return;
      const ac = this.unlock();
      if (!ac || ac.state !== "running") return;
      const t0 = ac.currentTime + startOffsetSec;
      const osc = ac.createOscillator();
      const gain = ac.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, t0);
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(gainPeak, t0 + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + durationSec);
      osc.connect(gain);
      gain.connect(ac.destination);
      osc.start(t0);
      osc.stop(t0 + durationSec + 0.015);
    },
    playPowerOn() {
      this.tone(880, 0, 0.075, 0.055, "sine");
      this.tone(1320, 0.085, 0.11, 0.06, "sine");
    },
    playPowerOff() {
      this.tone(660, 0, 0.075, 0.045, "sine");
      this.tone(440, 0.085, 0.11, 0.045, "sine");
    },
    playModeBeep() {
      this.tone(1046.5, 0, 0.055, 0.05, "triangle");
    },
    playTargetLocked() {
      this.tone(1480, 0, 0.065, 0.055, "sine");
      this.tone(1975.5, 0.085, 0.095, 0.06, "sine");
    },
  };

  // Unlock AudioContext on first interaction anywhere in console
  window.addEventListener("pointerdown", () => audio.unlock(), { once: true });

  // Offscreen High-Definition Dermal Texture Tile (512x512)
  const skinTileCanvas = document.createElement("canvas");
  skinTileCanvas.width = 512;
  skinTileCanvas.height = 512;
  buildDermalTextureTile(skinTileCanvas);

  // Separate Epidermal Pore Refraction Overlay Tile (composited ABOVE subdermal veins!)
  const poreOverlayTile = document.createElement("canvas");
  poreOverlayTile.width = 512;
  poreOverlayTile.height = 512;
  buildEpidermalRefractionTile(poreOverlayTile);

  // Offscreen Optical Focus Layers (Sharp Focal Center + Defocused Gaussian Blur Edge Ring)
  const sharpLayer = document.createElement("canvas");
  const sharpCtx = sharpLayer.getContext("2d");
  const blurLayer = document.createElement("canvas");
  const blurCtx = blurLayer.getContext("2d");

  // Live Camera CLAHE + Frangi Vein Shadow Image Cache
  const liveVeinMapImg = new Image();
  let liveVeinMapReady = false;
  let lastVeinMapFetchMs = 0;
  liveVeinMapImg.onload = () => {
    liveVeinMapReady = true;
  };

  // PPG Rolling Oscilloscope Buffer
  const ppgState = {
    buffer: new Float32Array(260),
    cursor: 0,
    lastSampleMs: 0,
  };

  // Anatomical Vascular Network (1.4 - 3.8 mm widths, 1.5 - 8.0 mm depths)
  const vessels = buildAnatomicalVascularNetwork();

  function buildDermalTextureTile(tile) {
    const tctx = tile.getContext("2d");
    const w = tile.width;
    const h = tile.height;
    tctx.clearRect(0, 0, w, h);

    let seed = 80421;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };

    // Subtle dermal melanin & capillary warmth patches
    for (let i = 0; i < 65; i++) {
      const x = rand() * w;
      const y = rand() * h;
      const r = 18 + rand() * 46;
      const warm = rand() > 0.45;
      const g = tctx.createRadialGradient(x, y, 0, x, y, r);
      g.addColorStop(
        0,
        warm ? "rgba(195, 118, 96, 0.055)" : "rgba(118, 76, 56, 0.045)"
      );
      g.addColorStop(1, "rgba(0, 0, 0, 0)");
      tctx.fillStyle = g;
      tctx.beginPath();
      tctx.arc(x, y, r, 0, Math.PI * 2);
      tctx.fill();
    }

    // Langer's skin tension micro-facets (polygonal epidermal mesh)
    tctx.lineWidth = 0.65;
    for (let i = 0; i < 380; i++) {
      const x = rand() * w;
      const y = rand() * h;
      const len = 10 + rand() * 24;
      const ang = (rand() > 0.5 ? 0.22 : -0.22) + (rand() - 0.5) * 0.25;
      tctx.strokeStyle = `rgba(62, 32, 20, ${0.025 + rand() * 0.04})`;
      tctx.beginPath();
      tctx.moveTo(x, y);
      tctx.lineTo(x + Math.cos(ang) * len, y + Math.sin(ang) * len);
      tctx.stroke();
    }

    // Clustered follicular pores with micro-shadow pit + specular rim
    for (let i = 0; i < 2400; i++) {
      const x = rand() * w;
      const y = rand() * h;
      const r = 0.45 + rand() * 1.05;
      tctx.fillStyle = `rgba(48, 22, 14, ${0.045 + rand() * 0.065})`;
      tctx.beginPath();
      tctx.arc(x, y, r, 0, Math.PI * 2);
      tctx.fill();

      // Subtle oblique light refraction highlight beside pore
      tctx.fillStyle = `rgba(255, 228, 208, ${0.03 + rand() * 0.045})`;
      tctx.beginPath();
      tctx.arc(x + 0.6, y + 0.6, r * 0.62, 0, Math.PI * 2);
      tctx.fill();
    }
  }

  function buildEpidermalRefractionTile(tile) {
    const tctx = tile.getContext("2d");
    const w = tile.width;
    const h = tile.height;
    tctx.clearRect(0, 0, w, h);

    let seed = 42917;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };

    // Ultra-fine surface pores & micro-specular glints rendered ON TOP of subdermal veins
    for (let i = 0; i < 1900; i++) {
      const x = rand() * w;
      const y = rand() * h;
      const r = 0.35 + rand() * 0.8;
      if (rand() > 0.35) {
        tctx.fillStyle = `rgba(255, 240, 226, ${0.025 + rand() * 0.04})`;
      } else {
        tctx.fillStyle = `rgba(18, 10, 6, ${0.03 + rand() * 0.05})`;
      }
      tctx.beginPath();
      tctx.arc(x, y, r, 0, Math.PI * 2);
      tctx.fill();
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

  function sampleBezierChain(segments, samplesPerSegment = 20) {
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
      samples = 20,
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

    // Vena cephalica (lateral trunk)
    addVessel({
      id: "cephalic_main",
      name: "Vena cephalica",
      layer: "trunk",
      depthMm: 2.2,
      diameterMm: 3.1,
      flowPhase: 0.12,
      segments: [
        [
          { u: -0.44, v: 0.96 },
          { u: -0.50, v: 0.80 },
          { u: -0.46, v: 0.64 },
          { u: -0.43, v: 0.49 },
        ],
        [
          { u: -0.43, v: 0.49 },
          { u: -0.39, v: 0.34 },
          { u: -0.44, v: 0.21 },
          { u: -0.48, v: 0.04 },
        ],
      ],
    });

    // Vena basilica (medial trunk)
    addVessel({
      id: "basilic_main",
      name: "Vena basilica",
      layer: "trunk",
      depthMm: 3.0,
      diameterMm: 2.9,
      flowPhase: 0.44,
      segments: [
        [
          { u: 0.43, v: 0.96 },
          { u: 0.47, v: 0.78 },
          { u: 0.44, v: 0.61 },
          { u: 0.41, v: 0.46 },
        ],
        [
          { u: 0.41, v: 0.46 },
          { u: 0.37, v: 0.31 },
          { u: 0.43, v: 0.17 },
          { u: 0.46, v: 0.04 },
        ],
      ],
    });

    // Vena mediana cubiti (diagonal cubital fossa venipuncture trunk)
    addVessel({
      id: "median_cubital",
      name: "Vena mediana cubiti",
      layer: "trunk",
      depthMm: 1.7,
      diameterMm: 3.8,
      flowPhase: 0.27,
      segments: [
        [
          { u: -0.45, v: 0.26 },
          { u: -0.22, v: 0.22 },
          { u: 0.12, v: 0.16 },
          { u: 0.42, v: 0.13 },
        ],
      ],
    });

    // Vena mediana antebrachii (central forearm trunk)
    addVessel({
      id: "median_antebrachial",
      name: "Vena mediana antebrachii",
      layer: "trunk",
      depthMm: 3.1,
      diameterMm: 2.6,
      flowPhase: 0.68,
      segments: [
        [
          { u: 0.02, v: 0.96 },
          { u: -0.05, v: 0.80 },
          { u: 0.05, v: 0.64 },
          { u: -0.01, v: 0.48 },
        ],
        [
          { u: -0.01, v: 0.48 },
          { u: -0.06, v: 0.35 },
          { u: -0.01, v: 0.24 },
          { u: 0.09, v: 0.17 },
        ],
      ],
    });

    // Mid & Deep tributaries
    addVessel({
      id: "accessory_cephalic",
      name: "V. cephalica accessoria",
      layer: "branch",
      depthMm: 4.3,
      diameterMm: 2.1,
      flowPhase: 0.33,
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
      name: "V. mediana basilica",
      layer: "branch",
      depthMm: 3.8,
      diameterMm: 2.3,
      flowPhase: 0.56,
      segments: [
        [
          { u: -0.01, v: 0.48 },
          { u: 0.13, v: 0.40 },
          { u: 0.26, v: 0.33 },
          { u: 0.40, v: 0.28 },
        ],
      ],
    });

    addVessel({
      id: "deep_radial_plexus",
      name: "V. radialis profunda",
      layer: "branch",
      depthMm: 6.1,
      diameterMm: 2.0,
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
      name: "V. ulnaris profunda",
      layer: "branch",
      depthMm: 6.8,
      diameterMm: 1.9,
      flowPhase: 0.19,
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
      name: "V. interossea anterior",
      layer: "branch",
      depthMm: 7.7,
      diameterMm: 1.7,
      flowPhase: 0.64,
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
      { d: 2.1, dia: 1.5, p: [{ u: -0.43, v: 0.68 }, { u: -0.32, v: 0.64 }, { u: -0.22, v: 0.60 }, { u: -0.12, v: 0.54 }] },
      { d: 2.6, dia: 1.4, p: [{ u: 0.42, v: 0.71 }, { u: 0.30, v: 0.67 }, { u: 0.20, v: 0.62 }, { u: 0.09, v: 0.58 }] },
      { d: 3.1, dia: 1.5, p: [{ u: -0.41, v: 0.39 }, { u: -0.29, v: 0.43 }, { u: -0.16, v: 0.38 }, { u: -0.06, v: 0.41 }] },
      { d: 4.1, dia: 1.4, p: [{ u: 0.01, v: 0.78 }, { u: 0.14, v: 0.74 }, { u: 0.24, v: 0.80 }, { u: 0.34, v: 0.75 }] },
      { d: 4.9, dia: 1.4, p: [{ u: -0.03, v: 0.62 }, { u: -0.16, v: 0.58 }, { u: -0.26, v: 0.65 }, { u: -0.35, v: 0.61 }] },
      { d: 5.4, dia: 1.4, p: [{ u: 0.41, v: 0.52 }, { u: 0.28, v: 0.49 }, { u: 0.19, v: 0.53 }, { u: 0.11, v: 0.46 }] },
      { d: 5.9, dia: 1.4, p: [{ u: -0.27, v: 0.86 }, { u: -0.14, v: 0.83 }, { u: -0.04, v: 0.87 }, { u: 0.06, v: 0.82 }] },
      { d: 6.5, dia: 1.4, p: [{ u: -0.36, v: 0.21 }, { u: -0.25, v: 0.15 }, { u: -0.12, v: 0.13 }, { u: -0.03, v: 0.08 }] },
      { d: 7.2, dia: 1.4, p: [{ u: 0.19, v: 0.26 }, { u: 0.28, v: 0.21 }, { u: 0.36, v: 0.24 }, { u: 0.43, v: 0.19 }] },
      { d: 7.8, dia: 1.4, p: [{ u: -0.18, v: 0.44 }, { u: -0.09, v: 0.39 }, { u: 0.06, v: 0.36 }, { u: 0.18, v: 0.33 }] },
    ];

    capillarySpecs.forEach((spec, idx) => {
      addVessel({
        id: `venule_${idx + 1}`,
        name: "Venula subdermalis",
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
    const topY = h * 0.07;
    const bottomY = h * 0.87;
    const armLen = bottomY - topY;
    const maxHalfW = Math.min(w * 0.31, armLen * 0.40);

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
    const systolic = Math.exp(-Math.pow((phase - 0.17) / 0.085, 2));
    const diastolic = 0.46 * Math.exp(-Math.pow((phase - 0.43) / 0.135, 2));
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

  function normalizeMode(rawMode) {
    if (rawMode === "bw_contrast" || rawMode === "high_contrast_bw") return "bw_contrast";
    if (rawMode === "dual_overlay" || rawMode === "natural_skin") return "dual_overlay";
    if (rawMode === "thermal") return "thermal";
    return "clinical_green";
  }

  function renderForearmBase(w, h, geom) {
    const bgGrad = ctx.createRadialGradient(
      geom.centerX,
      h * 0.46,
      20,
      geom.centerX,
      h * 0.46,
      Math.max(w, h) * 0.72
    );
    bgGrad.addColorStop(0, "#08101c");
    bgGrad.addColorStop(0.65, "#040810");
    bgGrad.addColorStop(1, "#020408");
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, w, h);

    // Soft shadow behind forearm
    ctx.save();
    traceForearmPath(ctx, geom);
    ctx.shadowColor = "rgba(0, 0, 0, 0.92)";
    ctx.shadowBlur = 42;
    ctx.shadowOffsetY = 14;
    ctx.fillStyle = "#100a08";
    ctx.fill();
    ctx.restore();

    // Realistic skin shading clipped to anatomical forearm
    ctx.save();
    traceForearmPath(ctx, geom);
    ctx.clip();

    const skinCyl = ctx.createLinearGradient(
      geom.centerX - geom.maxHalfW,
      0,
      geom.centerX + geom.maxHalfW,
      0
    );
    skinCyl.addColorStop(0.0, "#43281d");
    skinCyl.addColorStop(0.14, "#855742");
    skinCyl.addColorStop(0.36, "#c79377");
    skinCyl.addColorStop(0.52, "#dbb098");
    skinCyl.addColorStop(0.74, "#bd856b");
    skinCyl.addColorStop(0.90, "#754937");
    skinCyl.addColorStop(1.0, "#3b2218");
    ctx.fillStyle = skinCyl;
    ctx.fillRect(0, 0, w, h);

    // Anisotropic subsurface skin light refraction sheen
    const sheen = ctx.createLinearGradient(
      geom.centerX - geom.maxHalfW * 0.35,
      geom.topY,
      geom.centerX + geom.maxHalfW * 0.25,
      geom.bottomY
    );
    sheen.addColorStop(0.0, "rgba(255, 232, 214, 0.14)");
    sheen.addColorStop(0.45, "rgba(255, 226, 208, 0.08)");
    sheen.addColorStop(1.0, "rgba(110, 62, 46, 0.20)");
    ctx.fillStyle = sheen;
    ctx.fillRect(0, 0, w, h);

    // Cubital fossa and wrist flexor creases
    const creaseY = geom.topY + geom.armLen * 0.13;
    ctx.strokeStyle = "rgba(68, 34, 24, 0.25)";
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(geom.centerX - geom.maxHalfW * 0.72, creaseY - 6);
    ctx.quadraticCurveTo(geom.centerX, creaseY + 12, geom.centerX + geom.maxHalfW * 0.72, creaseY - 5);
    ctx.stroke();

    for (let c = 0; c < 2; c++) {
      const wy = geom.topY + geom.armLen * (0.91 + c * 0.024);
      ctx.strokeStyle = `rgba(62, 30, 22, ${0.22 - c * 0.06})`;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(geom.centerX - geom.maxHalfW * 0.45, wy);
      ctx.quadraticCurveTo(geom.centerX, wy + 5, geom.centerX + geom.maxHalfW * 0.45, wy);
      ctx.stroke();
    }

    const pattern = ctx.createPattern(skinTileCanvas, "repeat");
    if (pattern) {
      ctx.fillStyle = pattern;
      ctx.fillRect(0, 0, w, h);
    }

    ctx.restore();

    ctx.save();
    traceForearmPath(ctx, geom);
    ctx.strokeStyle = "rgba(248, 214, 194, 0.16)";
    ctx.lineWidth = 1.2;
    ctx.stroke();
    ctx.restore();
  }

  /**
   * Renders subdermal veins into a target optical buffer (sharp or defocused edge pass)
   */
  function drawOpticalSceneToBuffer(
    targetCtx,
    w,
    h,
    dpr,
    geom,
    beamX,
    beamY,
    beamRadius,
    mode,
    intensityNorm,
    activeDepthMm,
    pulseWave,
    beatsPerSec,
    nowSec,
    extraBlurPx
  ) {
    targetCtx.save();
    targetCtx.setTransform(1, 0, 0, 1, 0, 0);
    targetCtx.clearRect(0, 0, w * dpr, h * dpr);
    targetCtx.setTransform(dpr, 0, 0, dpr, 0, 0);

    traceForearmPath(targetCtx, geom);
    targetCtx.clip();

    // 1) Optical Lens Interior Background per Hospital Mode
    if (mode === "clinical_green") {
      const gBg = targetCtx.createRadialGradient(beamX, beamY, 8, beamX, beamY, beamRadius);
      gBg.addColorStop(0, `rgba(5, 36, 24, ${(0.76 + intensityNorm * 0.18).toFixed(3)})`);
      gBg.addColorStop(0.68, "rgba(3, 18, 13, 0.90)");
      gBg.addColorStop(1, "rgba(2, 9, 7, 0.96)");
      targetCtx.fillStyle = gBg;
      targetCtx.fillRect(0, 0, w, h);
    } else if (mode === "bw_contrast") {
      // X-ray / Ultrasound monochrome high-contrast floor
      const bwBg = targetCtx.createRadialGradient(beamX, beamY, 8, beamX, beamY, beamRadius);
      bwBg.addColorStop(0, "rgba(18, 22, 28, 0.90)");
      bwBg.addColorStop(0.68, "rgba(10, 13, 17, 0.94)");
      bwBg.addColorStop(1, "rgba(4, 6, 8, 0.97)");
      targetCtx.fillStyle = bwBg;
      targetCtx.fillRect(0, 0, w, h);
    } else if (mode === "thermal") {
      const thBg = targetCtx.createRadialGradient(beamX, beamY, 8, beamX, beamY, beamRadius);
      thBg.addColorStop(0, "rgba(18, 14, 52, 0.88)");
      thBg.addColorStop(1, "rgba(6, 8, 22, 0.94)");
      targetCtx.fillStyle = thBg;
      targetCtx.fillRect(0, 0, w, h);
    } else {
      // DUAL-WAVELENGTH OVERLAY: Keep real skin tone, illuminate with 630nm subsurface red glow
      const dualBg = targetCtx.createRadialGradient(beamX, beamY, 6, beamX, beamY, beamRadius);
      dualBg.addColorStop(0, `rgba(239, 68, 68, ${(0.09 + intensityNorm * 0.22).toFixed(3)})`);
      dualBg.addColorStop(0.60, `rgba(220, 38, 38, ${(0.06 + intensityNorm * 0.14).toFixed(3)})`);
      dualBg.addColorStop(1, "rgba(20, 10, 14, 0.25)");
      targetCtx.fillStyle = dualBg;
      targetCtx.fillRect(0, 0, w, h);
    }

    // 2) Subdermal Tissue Shadow Vessels (sorted deepest -> superficial)
    const sortedVessels = [...vessels].sort((a, b) => b.depthMm - a.depthMm);
    const focusSharpness = 1.0 - intensityNorm * 0.35;
    const brightnessGain = 0.36 + intensityNorm * 0.64;

    for (const vessel of sortedVessels) {
      // In HIGH-CONTRAST B&W mode, deep thin vessels receive boosted sensitivity
      const depthBoost = mode === "bw_contrast" ? 0.85 : 0.0;
      const penetration = smoothstep(
        vessel.depthMm - 1.55 - depthBoost,
        vessel.depthMm + 0.55,
        activeDepthMm
      );
      if (penetration <= 0.02) continue;

      const pixelPts = vessel.points.map((pt) => geom.toPixel(pt.u, pt.v));
      const pulseDilation = 1 + pulseWave * 0.045;
      const baseWidth = Math.max(1.3, vessel.diameterMm * 2.15 * pulseDilation);
      const baseScatter = Math.max(
        0.75,
        (vessel.depthMm - 1.0) * 0.52 * focusSharpness * (1.28 - penetration * 0.5)
      );
      const totalBlur = baseScatter + extraBlurPx;
      const alpha = clamp(penetration * brightnessGain, 0.06, 0.98);

      targetCtx.save();
      targetCtx.lineCap = "round";
      targetCtx.lineJoin = "round";
      targetCtx.filter = `blur(${totalBlur.toFixed(1)}px)`;

      if (mode === "clinical_green") {
        // Soft tissue scatter shadow + luminous clinical phosphor green core
        targetCtx.strokeStyle = `rgba(6, 78, 59, ${(alpha * 0.55).toFixed(3)})`;
        targetCtx.lineWidth = baseWidth + 6.0;
        drawSmoothPolyline(targetCtx, pixelPts);
        targetCtx.stroke();

        targetCtx.strokeStyle = `rgba(16, 185, 129, ${(alpha * 0.86).toFixed(3)})`;
        targetCtx.lineWidth = baseWidth + 1.2;
        drawSmoothPolyline(targetCtx, pixelPts);
        targetCtx.stroke();

        targetCtx.strokeStyle = `rgba(110, 231, 183, ${((0.36 + pulseWave * 0.38) * alpha).toFixed(3)})`;
        targetCtx.lineWidth = Math.max(1.0, baseWidth * 0.38);
        drawSmoothPolyline(targetCtx, pixelPts);
        targetCtx.stroke();
      } else if (mode === "bw_contrast") {
        // High-Contrast X-ray / Ultrasound Deep Vessel imaging
        targetCtx.strokeStyle = `rgba(148, 163, 184, ${(alpha * 0.36).toFixed(3)})`;
        targetCtx.lineWidth = baseWidth + 4.8;
        drawSmoothPolyline(targetCtx, pixelPts);
        targetCtx.stroke();

        targetCtx.strokeStyle = `rgba(226, 232, 240, ${(alpha * 0.88).toFixed(3)})`;
        targetCtx.lineWidth = baseWidth * 0.92;
        drawSmoothPolyline(targetCtx, pixelPts);
        targetCtx.stroke();

        targetCtx.strokeStyle = `rgba(255, 255, 255, ${((0.45 + pulseWave * 0.42) * alpha).toFixed(3)})`;
        targetCtx.lineWidth = Math.max(0.9, baseWidth * 0.34);
        drawSmoothPolyline(targetCtx, pixelPts);
        targetCtx.stroke();
      } else if (mode === "thermal") {
        targetCtx.strokeStyle = `rgba(220, 38, 38, ${(alpha * 0.62).toFixed(3)})`;
        targetCtx.lineWidth = baseWidth + 4.5;
        drawSmoothPolyline(targetCtx, pixelPts);
        targetCtx.stroke();

        targetCtx.strokeStyle = `rgba(249, 115, 22, ${(alpha * 0.90).toFixed(3)})`;
        targetCtx.lineWidth = baseWidth * 0.78;
        drawSmoothPolyline(targetCtx, pixelPts);
        targetCtx.stroke();

        targetCtx.strokeStyle = `rgba(253, 224, 71, ${((0.48 + pulseWave * 0.44) * alpha).toFixed(3)})`;
        targetCtx.lineWidth = Math.max(0.9, baseWidth * 0.32);
        drawSmoothPolyline(targetCtx, pixelPts);
        targetCtx.stroke();
      } else {
        // DUAL-WAVELENGTH OVERLAY: Realistic tissue-embedded dark blue-violet subdermal shadow
        targetCtx.strokeStyle = `rgba(55, 26, 74, ${(alpha * 0.40).toFixed(3)})`;
        targetCtx.lineWidth = baseWidth + 4.4;
        drawSmoothPolyline(targetCtx, pixelPts);
        targetCtx.stroke();

        targetCtx.strokeStyle = `rgba(26, 18, 56, ${(alpha * 0.78).toFixed(3)})`;
        targetCtx.lineWidth = baseWidth * 0.95;
        drawSmoothPolyline(targetCtx, pixelPts);
        targetCtx.stroke();

        targetCtx.strokeStyle = `rgba(18, 12, 42, ${((0.40 + pulseWave * 0.25) * alpha).toFixed(3)})`;
        targetCtx.lineWidth = Math.max(0.9, baseWidth * 0.44);
        drawSmoothPolyline(targetCtx, pixelPts);
        targetCtx.stroke();
      }
      targetCtx.restore();

      // Synchronized blood flow wave along vessel
      if (vessel.layer !== "capillary" || penetration > 0.65) {
        renderVenousFlowPacket(
          targetCtx,
          pixelPts,
          vessel,
          nowSec,
          beatsPerSec,
          penetration,
          mode
        );
      }
    }

    // 3) Live Camera CLAHE + Frangi / Top-Hat shadow integration (when physical cam is online)
    if (state.camera_online && liveVeinMapReady) {
      targetCtx.save();
      targetCtx.globalAlpha = 0.36;
      targetCtx.globalCompositeOperation = mode === "dual_overlay" ? "multiply" : "screen";
      targetCtx.drawImage(
        liveVeinMapImg,
        beamX - beamRadius * 0.85,
        beamY - beamRadius * 0.85,
        beamRadius * 1.7,
        beamRadius * 1.7
      );
      targetCtx.restore();
    }

    // 4) Epidermal Pores & Micro-Refraction Overlay ABOVE Subdermal Veins (sells depth!)
    targetCtx.save();
    if (extraBlurPx > 0.5) {
      targetCtx.filter = `blur(${(extraBlurPx * 0.55).toFixed(1)}px)`;
    }
    const porePattern = targetCtx.createPattern(poreOverlayTile, "repeat");
    if (porePattern) {
      targetCtx.globalAlpha = mode === "dual_overlay" ? 0.88 : 0.45;
      targetCtx.fillStyle = porePattern;
      targetCtx.fillRect(0, 0, w, h);
    }
    targetCtx.restore();

    targetCtx.restore();
  }

  function renderVenousFlowPacket(
    targetCtx,
    pixelPts,
    vessel,
    nowSec,
    beatsPerSec,
    penetration,
    mode
  ) {
    if (pixelPts.length < 3) return;
    const flowOffset = 1 - ((nowSec * beatsPerSec * 0.5 + vessel.flowPhase) % 1);
    const idxFloat = flowOffset * (pixelPts.length - 1);
    const idx0 = clamp(Math.floor(idxFloat), 0, pixelPts.length - 2);
    const frac = idxFloat - idx0;

    const px = pixelPts[idx0].x + (pixelPts[idx0 + 1].x - pixelPts[idx0].x) * frac;
    const py = pixelPts[idx0].y + (pixelPts[idx0 + 1].y - pixelPts[idx0].y) * frac;

    const r = Math.max(3.2, vessel.diameterMm * 2.1);
    let glowColor = `rgba(110, 231, 183, ${(0.48 * penetration).toFixed(3)})`;
    if (mode === "bw_contrast") {
      glowColor = `rgba(255, 255, 255, ${(0.48 * penetration).toFixed(3)})`;
    } else if (mode === "thermal") {
      glowColor = `rgba(254, 240, 138, ${(0.58 * penetration).toFixed(3)})`;
    } else if (mode === "dual_overlay") {
      glowColor = `rgba(76, 29, 149, ${(0.28 * penetration).toFixed(3)})`;
    }

    const g = targetCtx.createRadialGradient(px, py, 0.5, px, py, r * 2.3);
    g.addColorStop(0, glowColor);
    g.addColorStop(1, "rgba(0, 0, 0, 0)");

    targetCtx.save();
    targetCtx.fillStyle = g;
    targetCtx.beginPath();
    targetCtx.arc(px, py, r * 2.3, 0, Math.PI * 2);
    targetCtx.fill();
    targetCtx.restore();
  }

  /**
   * Analyze straightest & thickest accessible vessel inside the scan aperture after 1.5s dwell.
   */
  function findOptimalVenipunctureTarget(geom, beamX, beamY, beamRadius, activeDepthMm) {
    let bestScore = -1;
    let bestTarget = null;
    const searchRadius2 = Math.pow(beamRadius * 0.62, 2);

    for (const vessel of vessels) {
      if (vessel.depthMm > activeDepthMm + 0.35) continue;
      const pts = vessel.points.map((pt) => geom.toPixel(pt.u, pt.v));

      for (let i = 2; i < pts.length - 2; i++) {
        const p = pts[i];
        const dx = p.x - beamX;
        const dy = p.y - beamY;
        const d2 = dx * dx + dy * dy;
        if (d2 > searchRadius2) continue;

        // Measure local segment straightness (angle change between prev->curr and curr->next)
        const v1x = p.x - pts[i - 2].x;
        const v1y = p.y - pts[i - 2].y;
        const v2x = pts[i + 2].x - p.x;
        const v2y = pts[i + 2].y - p.y;
        const n1 = Math.hypot(v1x, v1y) || 1;
        const n2 = Math.hypot(v2x, v2y) || 1;
        const cosAngle = clamp((v1x * v2x + v1y * v2y) / (n1 * n2), -1, 1);
        const straightness = (cosAngle + 1) * 0.5; // 1.0 = perfectly straight

        // Favor thick, straight, shallow-to-optimal depth vessels centered near probe
        const centerBonus = 1.0 - (d2 / searchRadius2) * 0.45;
        const depthAccessibility = vessel.depthMm <= 4.5 ? 1.25 : 0.85;
        const score = vessel.diameterMm * straightness * centerBonus * depthAccessibility;

        if (score > bestScore) {
          bestScore = score;
          bestTarget = {
            x: p.x,
            y: p.y,
            angle: Math.atan2(v2y + v1y, v2x + v1x),
            vesselName: vessel.name,
            diameterMm: vessel.diameterMm,
            depthMm: vessel.depthMm,
          };
        }
      }
    }
    return bestTarget;
  }

  function updateTargetLockDwell(geom, beamX, beamY, beamRadius, activeDepthMm, nowSec) {
    if (optical.lastFrameSec === null) {
      optical.lastFrameSec = nowSec;
      return;
    }
    const dt = clamp(nowSec - optical.lastFrameSec, 0, 0.25);
    optical.lastFrameSec = nowSec;

    if (!state.laser_active) {
      optical.dwellSeconds = 0;
      optical.targetLocked = false;
      optical.lockedTarget = null;
      hudLockChip.textContent = "EMITTER OFF";
      hudLockChip.classList.remove("is-locked");
      return;
    }

    const movedDist = Math.hypot(
      state.scan_x - optical.lastStableScanX,
      state.scan_y - optical.lastStableScanY
    );

    if (movedDist < 0.65) {
      optical.dwellSeconds += dt;
    } else {
      optical.lastStableScanX = state.scan_x;
      optical.lastStableScanY = state.scan_y;
      optical.dwellSeconds = 0;
      optical.targetLocked = false;
      optical.lockedTarget = null;
    }

    if (optical.dwellSeconds >= TARGET_DWELL_SEC) {
      const candidate = findOptimalVenipunctureTarget(
        geom,
        beamX,
        beamY,
        beamRadius,
        activeDepthMm
      );
      if (candidate) {
        const wasLocked = optical.targetLocked;
        optical.targetLocked = true;
        optical.lockedTarget = candidate;
        hudLockChip.textContent = `TARGET LOCKED • Ø ${candidate.diameterMm.toFixed(1)} mm`;
        hudLockChip.classList.add("is-locked");
        telemetryDiameter.textContent = `${candidate.diameterMm.toFixed(1)} mm`;
        if (!wasLocked) {
          audio.playTargetLocked();
        }
        return;
      }
    }

    optical.targetLocked = false;
    optical.lockedTarget = null;
    const pct = Math.min(99, Math.round((optical.dwellSeconds / TARGET_DWELL_SEC) * 100));
    hudLockChip.textContent = `LOCKING VESSEL... ${pct}%`;
    hudLockChip.classList.remove("is-locked");
  }

  function renderTargetLockOverlay(target) {
    if (!target) return;
    const { x, y, angle, diameterMm, depthMm, vesselName } = target;

    ctx.save();
    ctx.translate(x, y);

    // Subtle rotating medical target ring
    ctx.strokeStyle = "#fde047";
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(0, 0, 17, 0, Math.PI * 2);
    ctx.stroke();

    // Axis ticks aligned with vessel flow direction
    ctx.save();
    ctx.rotate(angle);
    ctx.strokeStyle = "#34d399";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(-24, 0);
    ctx.lineTo(-12, 0);
    ctx.moveTo(12, 0);
    ctx.lineTo(24, 0);
    ctx.moveTo(0, -14);
    ctx.lineTo(0, -8);
    ctx.moveTo(0, 8);
    ctx.lineTo(0, 14);
    ctx.stroke();
    ctx.restore();

    // Clinical Venipuncture Callout Tag
    const line1 = "TARGET LOCKED";
    const line2 = `Ø ${diameterMm.toFixed(1)} mm | DEPTH: ${depthMm.toFixed(1)} mm | OPTIMAL ACCESS`;
    const boxW = 296;
    const boxH = 38;
    const offsetX = 24;
    const offsetY = -20;

    // Leader line
    ctx.strokeStyle = "rgba(253, 224, 71, 0.8)";
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    ctx.moveTo(14, -6);
    ctx.lineTo(offsetX, offsetY + 14);
    ctx.stroke();

    ctx.fillStyle = "rgba(4, 9, 18, 0.88)";
    ctx.strokeStyle = "rgba(253, 224, 71, 0.72)";
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.roundRect(offsetX, offsetY, boxW, boxH, 7);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = "#fde047";
    ctx.font = "700 10px 'JetBrains Mono', monospace";
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillText(`${line1} (${vesselName})`, offsetX + 9, offsetY + 6);

    ctx.fillStyle = "#6ee7b7";
    ctx.font = "600 9.5px 'JetBrains Mono', monospace";
    ctx.fillText(line2, offsetX + 9, offsetY + 20);

    ctx.restore();
  }

  function renderOpticalAperture(w, h, dpr, geom, nowSec) {
    // Map physical device coordinates (scan_x, scan_y in 0..100%) to forearm optical zone
    const xNorm = clamp(state.scan_x / 100, 0, 1);
    const yNorm = clamp(state.scan_y / 100, 0, 1);

    const targetBeamX = geom.centerX + (xNorm - 0.5) * geom.maxHalfW * 1.45;
    const targetBeamY = geom.topY + (0.10 + yNorm * 0.78) * geom.armLen;

    const targetXNorm = targetBeamX / Math.max(1, w);
    const targetYNorm = targetBeamY / Math.max(1, h);

    optical.beamXNorm += (targetXNorm - optical.beamXNorm) * 0.25;
    optical.beamYNorm += (targetYNorm - optical.beamYNorm) * 0.25;

    const beamX = optical.beamXNorm * w;
    const beamY = optical.beamYNorm * h;
    const intensityNorm = clamp(state.intensity / 100, 0, 1);
    const beamRadius =
      Math.max(122, Math.min(geom.maxHalfW * 1.38, geom.armLen * 0.30)) *
      (0.88 + intensityNorm * 0.16);

    // Cardiac Pulse Synchronization (74 BPM)
    const bpm = clamp(state.heart_rate || 74, 35, 200);
    const beatsPerSec = bpm / 60;
    const beatCycle = (nowSec * beatsPerSec) % 1;
    const boostMul = nowSec < optical.pulseBoostUntil ? 1.45 : 1.0;
    const pulseWave = clamp(cardiacPulseWave(beatCycle) * boostMul, 0, 1.35);

    if (state.laser_active && beatCycle < 0.22) {
      pulseBeatDot.classList.add("is-beating");
    } else {
      pulseBeatDot.classList.remove("is-beating");
    }

    const regionLabel = getAnatomicalRegionLabel(yNorm);
    hudRegionChip.textContent = `REGION: ${regionLabel.upper}`;

    const activeDepthMm = clamp(state.depth_mm || 1.2 + intensityNorm * 7.3, 1.2, 8.5);
    updateTargetLockDwell(geom, beamX, beamY, beamRadius, activeDepthMm, nowSec);

    if (!state.laser_active) {
      telemetryDiameter.textContent = "-- mm";
      renderGlobalLensVignette(w, h);
      return;
    }

    const mode = normalizeMode(state.mode);
    const pixW = canvas.width;
    const pixH = canvas.height;
    if (sharpLayer.width !== pixW || sharpLayer.height !== pixH) {
      sharpLayer.width = pixW;
      sharpLayer.height = pixH;
      blurLayer.width = pixW;
      blurLayer.height = pixH;
    }

    // Periodically pull live CLAHE + Frangi map when physical camera is active
    if (state.camera_online && performance.now() - lastVeinMapFetchMs > 220) {
      lastVeinMapFetchMs = performance.now();
      liveVeinMapImg.src = `${API_VEIN_MAP_URL}?t=${Date.now()}`;
    }

    // Pass A: Crisp Focal Plane Center
    drawOpticalSceneToBuffer(
      sharpCtx, w, h, dpr, geom, beamX, beamY, beamRadius,
      mode, intensityNorm, activeDepthMm, pulseWave, beatsPerSec, nowSec, 0.0
    );
    sharpCtx.save();
    sharpCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    sharpCtx.globalCompositeOperation = "destination-in";
    const sharpMask = sharpCtx.createRadialGradient(
      beamX, beamY, beamRadius * 0.20,
      beamX, beamY, beamRadius * 0.78
    );
    sharpMask.addColorStop(0.0, "rgba(0,0,0,1)");
    sharpMask.addColorStop(0.65, "rgba(0,0,0,0.85)");
    sharpMask.addColorStop(1.0, "rgba(0,0,0,0)");
    sharpCtx.fillStyle = sharpMask;
    sharpCtx.fillRect(0, 0, w, h);
    sharpCtx.restore();

    // Pass B: Peripheral Optical Focus Gaussian Blur Ring (kənarlarda fokus bulanıqlığı)
    drawOpticalSceneToBuffer(
      blurCtx, w, h, dpr, geom, beamX, beamY, beamRadius,
      mode, intensityNorm, activeDepthMm, pulseWave, beatsPerSec, nowSec, 4.8
    );
    blurCtx.save();
    blurCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    blurCtx.globalCompositeOperation = "destination-in";
    const blurMask = blurCtx.createRadialGradient(
      beamX, beamY, beamRadius * 0.35,
      beamX, beamY, beamRadius
    );
    blurMask.addColorStop(0.0, "rgba(0,0,0,0)");
    blurMask.addColorStop(0.45, "rgba(0,0,0,0.65)");
    blurMask.addColorStop(0.76, "rgba(0,0,0,0.72)");
    blurMask.addColorStop(1.0, "rgba(0,0,0,0)");
    blurCtx.fillStyle = blurMask;
    blurCtx.fillRect(0, 0, w, h);
    blurCtx.restore();

    // Composite blurred peripheral focus ring + sharp focal center onto main canvas
    ctx.drawImage(blurLayer, 0, 0, w, h);
    ctx.drawImage(sharpLayer, 0, 0, w, h);

    // 630nm Red Optical Illumination Halo & Optical Vignette
    ctx.save();
    traceForearmPath(ctx, geom);
    ctx.clip();

    const ledHalo = ctx.createRadialGradient(
      beamX, beamY, beamRadius * 0.45,
      beamX, beamY, beamRadius * 1.1
    );
    ledHalo.addColorStop(0.0, "rgba(0, 0, 0, 0)");
    ledHalo.addColorStop(
      0.66,
      mode === "clinical_green"
        ? `rgba(16, 185, 129, ${(0.07 + intensityNorm * 0.11).toFixed(3)})`
        : `rgba(239, 68, 68, ${(0.09 + intensityNorm * 0.16).toFixed(3)})`
    );
    ledHalo.addColorStop(0.86, `rgba(239, 68, 68, ${(0.18 + intensityNorm * 0.25).toFixed(3)})`);
    ledHalo.addColorStop(1.0, "rgba(239, 68, 68, 0)");
    ctx.globalCompositeOperation = "screen";
    ctx.fillStyle = ledHalo;
    ctx.fillRect(0, 0, w, h);
    ctx.restore();

    // Subtle Optical Lens Frame & Global Vignette
    renderProbeLensRing(beamX, beamY, beamRadius, intensityNorm, mode);
    renderGlobalLensVignette(w, h);

    if (optical.targetLocked && optical.lockedTarget) {
      renderTargetLockOverlay(optical.lockedTarget);
    } else {
      const nearest = findOptimalVenipunctureTarget(
        geom, beamX, beamY, beamRadius, activeDepthMm
      );
      if (nearest) {
        telemetryDiameter.textContent = `${nearest.diameterMm.toFixed(1)} mm`;
      }
    }
  }

  function renderProbeLensRing(cx, cy, radius, intensityNorm, mode) {
    ctx.save();
    const r = radius * 0.88;
    ctx.strokeStyle = `rgba(239, 68, 68, ${0.28 + intensityNorm * 0.36})`;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();

    ctx.strokeStyle =
      mode === "bw_contrast"
        ? "rgba(226, 232, 240, 0.38)"
        : "rgba(16, 185, 129, 0.38)";
    ctx.lineWidth = 1.0;
    ctx.setLineDash([4, 6]);
    ctx.beginPath();
    ctx.arc(cx, cy, r * 0.94, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();
  }

  function renderGlobalLensVignette(w, h) {
    const cx = w * 0.5;
    const cy = h * 0.48;
    const maxR = Math.hypot(w, h) * 0.56;
    const vig = ctx.createRadialGradient(cx, cy, maxR * 0.42, cx, cy, maxR);
    vig.addColorStop(0, "rgba(0, 0, 0, 0)");
    vig.addColorStop(0.75, "rgba(2, 5, 10, 0.32)");
    vig.addColorStop(1, "rgba(1, 3, 7, 0.82)");
    ctx.fillStyle = vig;
    ctx.fillRect(0, 0, w, h);
  }

  /**
   * Real-Time Scrolling Hospital PPG Plethysmogram Waveform (74 BPM synchronized)
   */
  function renderPpgWaveform(nowSec) {
    const rect = ppgCanvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    if (ppgCanvas.width !== w * dpr || ppgCanvas.height !== h * dpr) {
      ppgCanvas.width = w * dpr;
      ppgCanvas.height = h * dpr;
    }

    const nowMs = nowSec * 1000;
    const bpm = clamp(state.heart_rate || 74, 35, 200);
    const beatsPerSec = bpm / 60;

    if (nowMs - ppgState.lastSampleMs >= 16) {
      ppgState.lastSampleMs = nowMs;
      const phase = (nowSec * beatsPerSec) % 1;
      const boostMul = nowSec < optical.pulseBoostUntil ? 1.25 : 1.0;
      const val = clamp(cardiacPulseWave(phase) * boostMul, 0, 1.0);
      ppgState.buffer[ppgState.cursor] = val;
      ppgState.cursor = (ppgState.cursor + 1) % ppgState.buffer.length;
    }

    ppgCtx.save();
    ppgCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ppgCtx.clearRect(0, 0, w, h);

    // Subtle oscilloscope grid
    ppgCtx.strokeStyle = "rgba(16, 185, 129, 0.08)";
    ppgCtx.lineWidth = 1;
    ppgCtx.beginPath();
    ppgCtx.moveTo(0, h * 0.5);
    ppgCtx.lineTo(w, h * 0.5);
    ppgCtx.stroke();

    const len = ppgState.buffer.length;
    const stepX = w / (len - 1);

    // Draw trailing phosphor sweep curve (skip narrow erase gap right ahead of write cursor)
    ppgCtx.lineWidth = 1.8;
    ppgCtx.lineJoin = "round";
    for (let i = 1; i < len; i++) {
      const idxA = (ppgState.cursor + i - 1) % len;
      const idxB = (ppgState.cursor + i) % len;
      if (i < 10) continue; // Sweep eraser gap like real clinical monitors

      const ageAlpha = Math.pow(i / len, 1.35);
      const yA = h * 0.84 - ppgState.buffer[idxA] * (h * 0.68);
      const yB = h * 0.84 - ppgState.buffer[idxB] * (h * 0.68);

      ppgCtx.strokeStyle = `rgba(52, 211, 153, ${(0.15 + ageAlpha * 0.85).toFixed(3)})`;
      ppgCtx.beginPath();
      ppgCtx.moveTo((i - 1) * stepX, yA);
      ppgCtx.lineTo(i * stepX, yB);
      ppgCtx.stroke();
    }

    // Bright leading phosphor dot
    const lastIdx = (ppgState.cursor - 1 + len) % len;
    const leadX = (len - 1) * stepX;
    const leadY = h * 0.84 - ppgState.buffer[lastIdx] * (h * 0.68);
    ppgCtx.fillStyle = "#a7f3d0";
    ppgCtx.shadowColor = "#10b981";
    ppgCtx.shadowBlur = 8;
    ppgCtx.beginPath();
    ppgCtx.arc(leadX, leadY, 2.3, 0, Math.PI * 2);
    ppgCtx.fill();

    ppgCtx.restore();
  }

  function getAnatomicalRegionLabel(yNorm) {
    if (yNorm < 0.30) return { upper: "DİRSƏK İÇİ (CUBITAL)" };
    if (yNorm < 0.72) return { upper: "ORTA ÖN QOL" };
    return { upper: "BİLƏK (DISTAL)" };
  }

  function resizeMainCanvas() {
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
    const nowSec = timestampMs * 0.001;
    const { width, height, dpr } = resizeMainCanvas();
    if (width > 2 && height > 2) {
      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const geom = getForearmGeometry(width, height);
      renderForearmBase(width, height, geom);
      renderOpticalAperture(width, height, dpr, geom, nowSec);
      ctx.restore();
    }
    renderPpgWaveform(nowSec);
    window.requestAnimationFrame(renderFrame);
  }

  // Clinical Clock
  function updateClock() {
    const d = new Date();
    clinicalClock.textContent = d.toTimeString().slice(0, 8);
  }
  updateClock();
  setInterval(updateClock, 1000);

  // UI Synchronization
  function syncUIWithState() {
    const canonicalMode = normalizeMode(state.mode);
    state.mode = canonicalMode;

    if (state.laser_active) {
      systemStatusPill.classList.add("is-active");
      systemStatusPill.classList.remove("is-standby");
      systemStatusText.textContent = "EMITTER ACTIVE";
      viewportFrame.classList.add("laser-on");
      laserToggleBtn.classList.add("is-on");
      laserToggleBtn.classList.remove("is-off");
      laserToggleText.textContent = "OPTİK LED SKANERİ DAYANDIR";
    } else {
      systemStatusPill.classList.remove("is-active");
      systemStatusPill.classList.add("is-standby");
      systemStatusText.textContent = "EMITTER STANDBY";
      viewportFrame.classList.remove("laser-on");
      laserToggleBtn.classList.remove("is-on");
      laserToggleBtn.classList.add("is-off");
      laserToggleText.textContent = "OPTİK LED SKANERİ BAŞLAT";
    }

    if (state.esp32_online) {
      esp32StatusPill.classList.add("is-online");
      esp32StatusPill.classList.remove("is-standby");
      esp32StatusText.textContent = "ESP32 TELEMETRY: ACTIVE";
      intensitySourceBadge.textContent = "ESP32 SYNC";
      intensitySourceBadge.classList.add("is-esp32");
    } else {
      esp32StatusPill.classList.remove("is-online");
      esp32StatusPill.classList.add("is-standby");
      esp32StatusText.textContent = "SIMULATION STANDBY";
      intensitySourceBadge.textContent = "GPIO 34 POT";
      intensitySourceBadge.classList.remove("is-esp32");
    }

    modeButtons.forEach((btn) => {
      const selected = btn.dataset.mode === canonicalMode;
      btn.classList.toggle("is-selected", selected);
      btn.setAttribute("aria-pressed", selected ? "true" : "false");
    });

    const modeLabels = {
      clinical_green: "INVERSE GREEN (CLINICAL)",
      bw_contrast: "HIGH-CONTRAST B&W (DEEP)",
      dual_overlay: "DUAL-WAVELENGTH OVERLAY",
      thermal: "THERMAL BLOOD FLOW",
    };
    hudModeChip.textContent = modeLabels[canonicalMode] || "INVERSE GREEN (CLINICAL)";

    if (!optical.draggingIntensity) {
      intensitySlider.value = String(state.intensity);
    }

    intensityValueLabel.textContent = `${state.intensity}%`;
    depthValueLabel.textContent = `${Number(state.depth_mm).toFixed(1)} mm`;
    telemetryDepth.textContent = `${Number(state.depth_mm).toFixed(1)} mm`;
    telemetryPulse.textContent = `${state.heart_rate} BPM`;
    telemetrySpo2.innerHTML = `SpO<sub>2</sub> / Hb Contrast: ${state.spo2 || 98}%`;

    // Physical Motion & Gyroscope Telemetry
    scanCoordsLabel.textContent = `${Number(state.scan_x).toFixed(1)}% / ${Number(state.scan_y).toFixed(1)}%`;
    const dxSign = state.dx >= 0 ? "+" : "";
    const dySign = state.dy >= 0 ? "+" : "";
    motionVectorLabel.textContent = `${dxSign}${Number(state.dx).toFixed(1)} / ${dySign}${Number(state.dy).toFixed(1)}`;
    trackingModeBadge.textContent = String(state.tracking_mode || "standby").toUpperCase();
    trackingModeBadge.classList.toggle("is-live", state.camera_online || state.gyro_online);

    sensorLinkStatus.textContent = state.gyro_online ? "GYRO /sensor: ACTIVE" : "GYRO /sensor: STANDBY";
    sensorLinkStatus.classList.toggle("is-live", state.gyro_online);

    cameraStatusLabel.textContent = state.camera_online ? "OPTIC CAM: LIVE" : "OPTIC CAM: STANDBY";
    cameraStatusLabel.classList.toggle("is-live", state.camera_online);

    // ZK-SJVA-4X Buck-Boost & Thermal Readouts
    voltageReadout.textContent = `${Number(state.voltage).toFixed(2)} V`;
    currentReadout.textContent = `${state.current_ma} mA`;
    ledTempReadout.textContent = `${Number(state.led_temp_c || 36.8).toFixed(1)}°C`;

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
      optical.prevRemoteMode = normalizeMode(state.mode);
      optical.prevRemoteLaser = state.laser_active;
      syncUIWithState();
    } catch {
      // Keep responsive local state
    }
  }

  function scheduleControlUpdate(partial) {
    if (optical.pendingControlTimer) {
      clearTimeout(optical.pendingControlTimer);
    }
    optical.pendingControlTimer = setTimeout(() => {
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
      if (optical.draggingIntensity) {
        delete remote.intensity;
        delete remote.depth_mm;
      }

      // Play clinical audio feedback when hardware (ESP32 GPIO 26) toggles mode or laser
      const nextMode = normalizeMode(remote.mode);
      if (nextMode !== optical.prevRemoteMode) {
        optical.prevRemoteMode = nextMode;
        audio.playModeBeep();
      }
      if (typeof remote.laser_active === "boolean" && remote.laser_active !== optical.prevRemoteLaser) {
        optical.prevRemoteLaser = remote.laser_active;
        if (remote.laser_active) audio.playPowerOn();
        else audio.playPowerOff();
      }

      Object.assign(state, remote);
      syncUIWithState();
    } catch {
      // Ignore transient polling failures
    } finally {
      pollingInFlight = false;
    }
  }

  // Control Panel Event Listeners (No canvas mousemove/click position handlers!)
  audioToggleBtn.addEventListener("click", () => {
    audio.enabled = !audio.enabled;
    audioToggleBtn.classList.toggle("is-muted", !audio.enabled);
    audioToggleBtn.classList.toggle("is-unmuted", audio.enabled);
    audioToggleBtn.setAttribute("aria-pressed", audio.enabled ? "true" : "false");
    audioIconOn.classList.toggle("hidden", !audio.enabled);
    audioIconOff.classList.toggle("hidden", audio.enabled);
    audioLabel.textContent = audio.enabled ? "BEEP ON" : "MUTED";
    if (audio.enabled) {
      audio.playModeBeep();
    }
  });

  modeButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.mode;
      if (!mode) return;
      state.mode = mode;
      optical.prevRemoteMode = mode;
      audio.playModeBeep();
      syncUIWithState();
      postControl({ mode });
    });
  });

  intensitySlider.addEventListener("pointerdown", () => {
    optical.draggingIntensity = true;
  });
  const clearDragLocks = () => {
    optical.draggingIntensity = false;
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

  recenterBtn.addEventListener("click", async () => {
    audio.playModeBeep();
    try {
      const resp = await fetch(API_RESET_URL, { method: "POST" });
      if (resp.ok) {
        Object.assign(state, await resp.json());
        optical.dwellSeconds = 0;
        optical.targetLocked = false;
        optical.lockedTarget = null;
        syncUIWithState();
      }
    } catch {
      // Ignore transient network errors
    }
  });

  laserToggleBtn.addEventListener("click", () => {
    state.laser_active = !state.laser_active;
    optical.prevRemoteLaser = state.laser_active;
    state.current_ma = state.laser_active ? Math.round((state.intensity / 100) * 472) : 0;
    if (state.laser_active) audio.playPowerOn();
    else audio.playPowerOff();
    syncUIWithState();
    postControl({ laser_active: state.laser_active });
  });

  pulseTestBtn.addEventListener("click", () => {
    audio.playModeBeep();
    optical.pulseBoostUntil = performance.now() * 0.001 + 4.5;
    pulseTestBtn.classList.add("is-pulsing");
    setTimeout(() => {
      pulseTestBtn.classList.remove("is-pulsing");
    }, 4500);
  });

  // Start Polling & Animation
  syncUIWithState();
  pollServerState();
  setInterval(pollServerState, POLL_INTERVAL_MS);
  window.requestAnimationFrame(renderFrame);
})();
