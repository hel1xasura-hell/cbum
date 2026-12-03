(() => {
  'use strict';

  const DATA = window.PORTRAIT_DATA;
  if (!DATA || !DATA.cells) {
    console.error('Portrait data missing.');
    return;
  }

  // Region identifiers matching portrait-data.js
  // (this portrait is a side profile: no visible eyes / bindi / hand regions,
  //  so those ids simply never occur in the data and their code paths stay idle)
  const R_HAIR  = 1;
  const R_FACE  = 2;
  const R_EYE_L = 3;
  const R_EYE_R = 4;
  const R_BINDI = 5;
  const R_HAND  = 6;
  const R_BODY  = 7;

  const COLS = DATA.cols;
  const ROWS = DATA.rows;
  const SRC_W = DATA.srcW;
  const SRC_H = DATA.srcH;
  const CELL_W = SRC_W / COLS;
  const CELL_H = SRC_H / ROWS;
  const RAMP = DATA.ramp;
  const RAMP_LEN = RAMP.length;
  const FALL_GLYPHS = ['.', ':', ',', ';', '-', '~', '+', '*', '!', '?'];
  const LID_SKIN_RAMP = [4, 6, 7, 8, 9, 12, 13, 14, 15]; // smooth skin texture chars: ;-~=+*#%@0

  const FACE_CX = DATA.faceCenter[0] * SRC_W;
  const FACE_CY = DATA.faceCenter[1] * SRC_H;
  // Profile portrait has no eye data; gaze logic falls back to the face centre
  const EYE_MID_X = DATA.eyes ? ((DATA.eyes.left.cx + DATA.eyes.right.cx) * 0.5) * SRC_W : FACE_CX;
  const EYE_MID_Y = DATA.eyes ? ((DATA.eyes.left.cy + DATA.eyes.right.cy) * 0.5) * SRC_H : FACE_CY;

  // Timeline constants (seconds)
  const PHASE1_END = 5.0;     // 0–5s: top-to-bottom portrait materialization
  const REVEAL_END = 7.0;     // 5–7s: 2-second full portrait reveal hold
  const ZOOM_END   = 10.4;    // 7–10.4s: smooth cinematic zoom toward face
  const FACE_ZOOM_FACTOR = 1.3; // Change this: 1.0=no zoom, 1.3=subtle, 1.6=medium, 2.0=strong

  // Canvas setup
  const canvas = document.getElementById('wallpaper');
  const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });

  // Offscreen lightweight bloom canvas (1/4 resolution) for subtle silver-white highlight glow
  const glowCanvas = document.createElement('canvas');
  const glowCtx = glowCanvas.getContext('2d', { alpha: true });

  // Monochrome / cool-silver palette buckets (16 levels, pure black background)
  const BUCKETS = 16;
  const PALETTE = new Array(BUCKETS);
  for (let i = 0; i < BUCKETS; i++) {
    const t = i / (BUCKETS - 1);
    const v = Math.round(32 + t * 223);
    // Very subtle cool-silver sheen on brightest highlights while remaining crisp monochrome
    const r = Math.min(255, Math.round(v * (0.97 + 0.03 * t)));
    const g = Math.min(255, Math.round(v * (0.985 + 0.015 * t)));
    const b = Math.min(255, Math.round(v + (t > 0.65 ? (t - 0.65) * 10 : 0)));
    PALETTE[i] = `rgb(${r},${g},${b})`;
  }

  // Deterministic pseudo-random helper
  function hash01(n) {
    const s = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
    return s - Math.floor(s);
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function smoothstep(edge0, edge1, x) {
    const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
  }

  function smootherstep(edge0, edge1, x) {
    const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * t * (t * (t * 6 - 15) + 10);
  }

  // =========================================================================
  // CELL STORAGE (Typed arrays for zero-GC 60 FPS performance)
  // =========================================================================
  const rawCells = DATA.cells;
  const N = rawCells.length;

  const baseX       = new Float32Array(N);
  const baseY       = new Float32Array(N);
  const baseIdx     = new Uint8Array(N);
  const baseLum     = new Uint8Array(N);
  const regionArr   = new Uint8Array(N);
  const hairWeight  = new Float32Array(N);
  const hairStrand  = new Uint8Array(N);
  const hairZone    = new Uint8Array(N);
  const eyeU        = new Float32Array(N);
  const eyeV        = new Float32Array(N);
  const isHairEdge  = new Uint8Array(N);

  // Per-cell deterministic animation seeds
  const seedA       = new Float32Array(N);
  const seedB       = new Float32Array(N);
  const seedC       = new Float32Array(N);

  // Phase 1 materialization schedule per cell
  const spawnTime   = new Float32Array(N);
  const lockTime    = new Float32Array(N);
  const fallStartY  = new Float32Array(N);
  const fallDriftX  = new Float32Array(N);
  const floatHold   = new Float32Array(N); // >0 for cells that briefly float before locking

  // Interactive cursor spring-damper state per cell
  const curOffX     = new Float32Array(N);
  const curOffY     = new Float32Array(N);
  const curVelX     = new Float32Array(N);
  const curVelY     = new Float32Array(N);

  // Outer hair edge indices for stray drifting hair characters
  const hairEdgeIndices = [];

  for (let i = 0; i < N; i++) {
    const cell = rawCells[i];
    const col = cell[0];
    const row = cell[1];
    const idx = cell[2];
    const lum = cell[3];
    const reg = cell[4];
    const hw  = cell[5] / 100;
    const hs  = cell[6];
    const hz  = cell[7];
    const uOrEdge = cell[8];
    const vInt    = cell[9];

    baseX[i]      = (col + 0.5) * CELL_W;
    baseY[i]      = (row + 0.5) * CELL_H;
    baseIdx[i]    = idx;
    baseLum[i]    = lum;
    regionArr[i]  = reg;
    hairWeight[i] = hw;
    hairStrand[i] = hs;
    hairZone[i]   = hz;

    if (reg === R_EYE_L || reg === R_EYE_R) {
      eyeU[i] = uOrEdge / 100;
      eyeV[i] = vInt / 100;
    } else if (reg === R_HAIR && uOrEdge === 1) {
      isHairEdge[i] = 1;
      hairEdgeIndices.push(i);
    }

    const r1 = hash01(i * 1.13 + row * 7.3 + col * 3.1);
    const r2 = hash01(i * 2.71 + col * 11.9 + row * 1.7);
    const r3 = hash01(i * 4.37 + row * 5.9 + col * 13.3);
    seedA[i] = r1;
    seedB[i] = r2;
    seedC[i] = r3;

    // Top-to-bottom progressive materialization across 0.0s – 5.0s
    const rowFrac = row / (ROWS - 1);
    // Organic lateral ripple so each row builds gracefully instead of like a rigid scanline
    const colWave = Math.sin(col * 0.075 + row * 0.04) * 0.14 + (r1 - 0.5) * 0.24;
    const targetT = 0.58 + rowFrac * 4.05 + colWave;
    const fallDur = 0.58 + r2 * 0.68;

    lockTime[i]   = clamp(targetT, 0.35, PHASE1_END - 0.06);
    spawnTime[i]  = Math.max(0.02, lockTime[i] - fallDur);
    fallStartY[i] = -(115 + r3 * 225 + (1 - rowFrac) * 55);
    fallDriftX[i] = (r1 - 0.5) * 56;
    // ~24% of characters briefly hover/float before locking softly into place
    floatHold[i]  = r3 > 0.76 ? (0.14 + (r3 - 0.76) * 0.72) : 0;
  }

  // Pre-allocated bucket draw buffers for main pass (zero per-frame GC)
  const bucketChar = Array.from({ length: BUCKETS }, () => new Uint8Array(N));
  const bucketX    = Array.from({ length: BUCKETS }, () => new Float32Array(N));
  const bucketY    = Array.from({ length: BUCKETS }, () => new Float32Array(N));
  const bucketCnt  = new Int32Array(BUCKETS);

  // Pre-allocated glow pass buffer (only brightest highlights + eye shimmer)
  const glowChar = new Uint8Array(N);
  const glowX    = new Float32Array(N);
  const glowY    = new Float32Array(N);
  const glowAlpha = new Float32Array(N);
  let glowCnt = 0;

  // =========================================================================
  // 1. VIEWPORT & CAMERA SYSTEM (Phase 2 Cinematic Face Zoom + Responsive Fit)
  // =========================================================================
  let vw = window.innerWidth;
  let vh = window.innerHeight;
  let dpr = Math.min(window.devicePixelRatio || 1, 2);

  const camera = {
    scale: 1,
    offsetX: 0,
    offsetY: 0,
    baseScale: 1,
    baseOffsetX: 0,
    baseOffsetY: 0,
    zoomProgress: 0,

    resize() {
      vw = window.innerWidth;
      vh = window.innerHeight;
      dpr = Math.min(window.devicePixelRatio || 1, 2);

      canvas.width = Math.round(vw * dpr);
      canvas.height = Math.round(vh * dpr);
      canvas.style.width = vw + 'px';
      canvas.style.height = vh + 'px';

      glowCanvas.width = Math.max(1, Math.round(vw * 0.28));
      glowCanvas.height = Math.max(1, Math.round(vh * 0.28));

      // Base framing: the whole source image (1067x1131, near-square) is fitted
      // inside the viewport ("contain") and centred, so the subject, the shirt
      // and the phone on the left are never cropped on any screen shape.
      const fit = Math.min(vw / SRC_W, vh / SRC_H);
      this.baseScale = fit * 0.98;
      this.baseOffsetX = (vw - SRC_W * this.baseScale) * 0.5;
      this.baseOffsetY = (vh - SRC_H * this.baseScale) * 0.5;
    },

    update(elapsed) {
      // Phase 2: Smooth cinematic face zoom from 7.0s to 10.4s
      const zp = smootherstep(REVEAL_END, ZOOM_END, elapsed);
      this.zoomProgress = zp;

      // Target close-up framing: profile of the face (nose, lips, ear) with the hair above it
      const targetScale = this.baseScale * FACE_ZOOM_FACTOR;

      // Subtle living micro-breathing drift after zoom settles (never resets to black)
      const postZoom = smoothstep(ZOOM_END, ZOOM_END + 2.5, elapsed);
      const breathZoom = postZoom * (Math.sin((elapsed - ZOOM_END) * 0.34) * 0.022);
      const breathPanX = postZoom * (Math.sin((elapsed - ZOOM_END) * 0.23) * 4.5);
      const breathPanY = postZoom * (Math.cos((elapsed - ZOOM_END) * 0.29) * 3.0);

      // Focus point in portrait coordinates: centre of the face profile
      const focusX = FACE_CX + breathPanX;
      const focusY = FACE_CY + breathPanY;

      const curScale = this.baseScale + (targetScale - this.baseScale) * zp;
      const finalScale = curScale * (1 + breathZoom);

      const closeOffsetX = vw * 0.5 - focusX * finalScale;
      const closeOffsetY = vh * 0.5 - focusY * finalScale;

      // Smoothly interpolate full-portrait anchor to face-centered close-up anchor
      // Exact match at zp = 0
      const startOX = this.baseOffsetX;
      const startOY = this.baseOffsetY;

      this.scale = finalScale;
      this.offsetX = startOX + (closeOffsetX - startOX) * zp;
      this.offsetY = startOY + (closeOffsetY - startOY) * zp;
    },

    screenToPortraitX(sx) {
      return (sx - this.offsetX) / this.scale;
    },

    screenToPortraitY(sy) {
      return (sy - this.offsetY) / this.scale;
    }
  };

  // =========================================================================
  // 2. FALLING AMBIENT DIGITAL DUST (Phase 1 Top-to-Bottom Materialization)
  // =========================================================================
  const INTRO_PARTICLES = 135;
  const introP = Array.from({ length: INTRO_PARTICLES }, (_, k) => ({
    x: 20 + hash01(k * 9.1) * (SRC_W - 40),
    y: -hash01(k * 5.7) * 380,
    speed: 90 + hash01(k * 3.3) * 155,
    swayAmp: 3 + hash01(k * 7.9) * 8,
    swayFreq: 1.2 + hash01(k * 2.1) * 1.8,
    phase: hash01(k * 13.7) * Math.PI * 2,
    glyphIdx: 1 + Math.floor(hash01(k * 17.3) * 5),
    lum: 75 + Math.floor(hash01(k * 19.1) * 115),
  }));

  // =========================================================================
  // 3. INDEPENDENT LAYER 1: CONTINUOUS FLOWING HAIR + STRAY DRIFT PARTICLES
  // =========================================================================
  const STRAY_COUNT = 54;
  const strayParticles = [];
  if (hairEdgeIndices.length > 0) {
    for (let k = 0; k < STRAY_COUNT; k++) {
      const homeIdx = hairEdgeIndices[Math.floor(hash01(k * 11.7 + 3.1) * hairEdgeIndices.length)];
      strayParticles.push({
        homeIdx,
        phase: hash01(k * 6.3 + 1.9) * 14.0,
        period: 4.8 + hash01(k * 8.9) * 4.4,
        driftX: (baseX[homeIdx] < FACE_CX + 80 ? -1 : 1) * (16 + hash01(k * 4.7) * 38),
        driftY: -8 + hash01(k * 15.1) * 34,
        curlFreq: 1.4 + hash01(k * 3.9) * 1.6,
        glyphIdx: 1 + Math.floor(hash01(k * 19.3) * 6),
      });
    }
  }

  // Smooth organic invisible-breeze gust envelope (runs continuously forever)
  function computeWindState(t) {
    // Layered slow harmonic gusts so wind swells & softens organically, never mechanical
    const gust = 0.72
      + 0.28 * Math.sin(t * 0.41)
      + 0.18 * Math.sin(t * 0.73 + 1.4)
      + 0.12 * Math.cos(t * 0.19 - 0.8);
    const crossDraft = Math.sin(t * 0.33 + 0.6) * 0.55 + Math.cos(t * 0.58) * 0.3;
    return { gust, crossDraft };
  }

  // =========================================================================
  // 4. INDEPENDENT LAYER 2: REALISTIC ASCII EYES (BLINKING + GAZE TRACKING)
  // =========================================================================
  const eyeSystem = {
    blink: 0,               // 0 = fully open, 1 = fully closed
    blinkState: 'idle',     // 'idle' | 'closing' | 'hold' | 'opening'
    blinkTimer: 0,
    nextBlinkIn: 6.25,      // First natural blink right near end of 2-second reveal!
    doubleBlinkPending: false,
    forcedBlink: null,      // Optional inspection override

    gazeX: 0,               // Normalized horizontal iris shift [-0.28 .. 0.28]
    gazeY: 0,               // Normalized vertical iris shift [-0.18 .. 0.18]
    targetGazeX: 0,
    targetGazeY: 0,
    idleSaccadeTimer: 2.2,
    idleTargetX: 0,
    idleTargetY: 0,
    shimmerPulse: 0,

    update(dt, elapsed, cursor) {
      // 1) Irregular natural blinking state machine
      if (this.forcedBlink !== null) {
        this.blink = this.forcedBlink;
      } else if (elapsed > 4.6) {
        if (this.blinkState === 'idle') {
          this.nextBlinkIn -= dt;
          if (this.nextBlinkIn <= 0) {
            this.blinkState = 'closing';
            this.blinkTimer = 0;
          }
        } else if (this.blinkState === 'closing') {
          const closeDur = 0.078;
          this.blinkTimer += dt;
          const p = clamp(this.blinkTimer / closeDur, 0, 1);
          // Natural smooth ease-in acceleration of upper eyelid
          this.blink = p * p * (2.2 - 1.2 * p);
          if (p >= 1) {
            this.blink = 1;
            this.blinkState = 'hold';
            this.blinkTimer = 0;
          }
        } else if (this.blinkState === 'hold') {
          const holdDur = 0.036;
          this.blinkTimer += dt;
          this.blink = 1;
          if (this.blinkTimer >= holdDur) {
            this.blinkState = 'opening';
            this.blinkTimer = 0;
          }
        } else if (this.blinkState === 'opening') {
          const openDur = 0.145;
          this.blinkTimer += dt;
          const p = clamp(this.blinkTimer / openDur, 0, 1);
          // Smooth silky reopen ease-out
          const inv = 1 - p;
          this.blink = inv * inv * inv;
          if (p >= 1) {
            this.blink = 0;
            this.blinkState = 'idle';
            if (this.doubleBlinkPending) {
              this.doubleBlinkPending = false;
              this.nextBlinkIn = 0.19 + Math.random() * 0.11;
            } else {
              // Natural irregular human blink interval (2.7s – 6.4s)
              this.nextBlinkIn = 2.7 + Math.random() * 3.7;
              this.doubleBlinkPending = Math.random() < 0.17;
            }
          }
        }
      }

      // 2) Subtle eye tracking (follows cursor naturally, plus calm micro-movements when idle)
      this.idleSaccadeTimer -= dt;
      if (this.idleSaccadeTimer <= 0) {
        this.idleSaccadeTimer = 2.2 + Math.random() * 3.6;
        // Very subtle contemplative idle glance
        this.idleTargetX = (Math.random() - 0.5) * 0.14;
        this.idleTargetY = (Math.random() - 0.5) * 0.08;
      }

      const cursorActiveWeight = cursor.active ? clamp(1 - cursor.idleTime / 4.5, 0, 1) : 0;
      if (cursorActiveWeight > 0.02 && elapsed > 4.2) {
        const dx = cursor.px - EYE_MID_X;
        const dy = cursor.py - EYE_MID_Y;
        // Soft atan curve so nearby cursor tracking feels fluid and distant cursor stays natural
        const cx = Math.atan(dx / 155) * (2 / Math.PI) * 0.27;
        const cy = Math.atan(dy / 135) * (2 / Math.PI) * 0.17;
        this.targetGazeX = cx * cursorActiveWeight + this.idleTargetX * (1 - cursorActiveWeight);
        this.targetGazeY = cy * cursorActiveWeight + this.idleTargetY * (1 - cursorActiveWeight);
      } else {
        this.targetGazeX = this.idleTargetX;
        this.targetGazeY = this.idleTargetY;
      }

      // Smooth organic eye-muscle damping
      const lerpRate = 1 - Math.exp(-dt * 5.8);
      this.gazeX += (this.targetGazeX - this.gazeX) * lerpRate;
      this.gazeY += (this.targetGazeY - this.gazeY) * lerpRate;

      // Delicate white shimmer around the eyes
      this.shimmerPulse = 0.5 + 0.5 * Math.sin(elapsed * 2.15) * Math.cos(elapsed * 0.87 + 0.5);
    },

    // Compute live ASCII luminance & glyph index for an eye cell purely via ASCII structure
    evaluateEyeCell(i, origLum) {
      const u = eyeU[i];
      const v = eyeV[i];
      const b = this.blink;

      // Curved almond eyelid sweep boundaries (gently curved downward crescent at closed)
      const lidTop = -1.06 + b * 1.76; // sweeps smoothly top -> lower-middle crescent
      const lidBot =  1.06 - b * 0.18; // subtle natural lower-lid rise

      // Smooth rounded eyelid dome shading: brighter at center-lower dome, softly shaded at corners & upper crease
      const dome = Math.cos(u * 1.25) * 34 + Math.sin((v + 0.55) * 1.25) * 24;
      const creaseShadow = smoothstep(-0.35, -1.0, v) * 36;
      const microTex = (seedA[i] - 0.5) * 14;
      const lidSkinLum = clamp(154 + dome - creaseShadow + microTex, 68, 212);

      // 1) Covered by descending upper eyelid
      if (v < lidTop - 0.19) {
        return { lum: lidSkinLum, shimmer: 0, isLidSkin: true };
      }

      // 2) Graceful dark eyelash crescent along the moving eyelid edge
      if (b > 0.05 && v <= lidTop + 0.18) {
        const edgeDist = Math.abs(v - lidTop) / 0.185;
        // Crisp dark lash arc that preserves the natural almond eye curve when closed
        const lashLum = 8 + edgeDist * edgeDist * 42;
        return { lum: lashLum, shimmer: 0, isLidSkin: false };
      }

      // 3) Subtle lower lid rise during full blink
      if (b > 0.18 && v > lidBot) {
        return { lum: clamp(lidSkinLum * 0.90, 58, 185), shimmer: 0, isLidSkin: true };
      }

      // 4) Open eye region: original eye ASCII + smooth cursor-tracked iris/catchlight shift
      let lum = origLum;
      const gx = this.gazeX;
      const gy = this.gazeY;

      // Resting iris center in normalized almond coords
      const restU = -0.05;
      const restV = -0.04;
      const irisRU = 0.42;
      const irisRV = 0.66;

      const dRest = Math.hypot((u - restU) / irisRU, (v - restV) / irisRV);
      const dNew  = Math.hypot((u - (restU + gx)) / irisRU, (v - (restV + gy)) / irisRV);

      const mRest = 1 - smoothstep(0.55, 1.15, dRest);
      const mNew  = 1 - smoothstep(0.55, 1.15, dNew);

      // Transfer iris darkness cleanly from resting position to live gaze position
      // (At gx=0, gy=0 -> mRest === mNew, preserving the reference eye 100% identically!)
      const deltaIris = mNew - mRest;
      lum -= deltaIris * 128;

      // Subtle sclera luminance balance where iris vacated
      if (deltaIris < -0.08) {
        lum = Math.max(lum, 138 + (-deltaIris) * 58);
      }

      // Delicate specular white catchlight moving softly with her iris
      const catchU = restU + gx + 0.18;
      const catchV = restV + gy - 0.22;
      const dCatch = Math.hypot((u - catchU) / 0.25, (v - catchV) / 0.36);
      const catchAmt = (1 - smoothstep(0.0, 1.0, dCatch)) * (1 - b);

      // Delicate white shimmer along eye catchlight & inner eye highlight
      const shimmerStrength = catchAmt * (0.72 + 0.28 * this.shimmerPulse);
      lum += catchAmt * (64 + 28 * this.shimmerPulse);

      // Soft upper-lid ambient shadow when eyelid is partially closing
      if (b > 0.05) {
        const shadowNearLid = 1 - smoothstep(0.18, 0.56, v - lidTop);
        lum *= (1 - shadowNearLid * 0.35 * b);
      }

      return { lum: clamp(lum, 0, 255), shimmer: shimmerStrength, isLidSkin: false };
    }
  };

  // =========================================================================
  // 5. INDEPENDENT LAYER 5: INTERACTIVE CURSOR + RIPPLE WAVES
  // ========================
