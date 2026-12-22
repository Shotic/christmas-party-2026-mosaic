(() => {
  "use strict";

  const TILE_LOD_1_PX = 22;
  const TILE_LOD_2_PX = 150;
  const TIER2_MAX_VISIBLE_TILES = 30;
  const ORIGINAL_CACHE_MAX = 36;
  const ORIGINAL_MAX_CONCURRENT = 4;
  const CLICK_MOVE_THRESHOLD_PX = 6;
  const DBLCLICK_DISAMBIGUATE_MS = 220;
  const GUIDE_STORAGE_KEY = "dbm_mosaic_hide_guide";

  const dom = {
    canvas: document.getElementById("mosaic-canvas"),
    hudTitle: document.getElementById("hud-title"),
    hudStats: document.getElementById("hud-stats"),
    hudZoomBadge: document.getElementById("hud-zoom-badge"),
    hudLodBadge: document.getElementById("hud-lod-badge"),
    hudStreamBadge: document.getElementById("hud-stream-badge"),
    peekBanner: document.getElementById("peek-banner"),
    btnZoomOut: document.getElementById("btn-zoom-out"),
    btnZoomReset: document.getElementById("btn-zoom-reset"),
    btnZoomIn: document.getElementById("btn-zoom-in"),
    btnRandomMemory: document.getElementById("btn-random-memory"),
    btnPeekTarget: document.getElementById("btn-peek-target"),
    btnTintAuto: document.getElementById("btn-tint-auto"),
    sliderTint: document.getElementById("slider-tint"),
    tintValue: document.getElementById("tint-value"),
    btnHelp: document.getElementById("btn-help"),
    loadingScreen: document.getElementById("loading-screen"),
    loadingTitle: document.getElementById("loading-title"),
    loadingSubtitle: document.getElementById("loading-subtitle"),
    loadingBarFill: document.getElementById("loading-bar-fill"),
    loadingStatus: document.getElementById("loading-status"),
    loadingPct: document.getElementById("loading-pct"),
    loadingError: document.getElementById("loading-error"),
    loadingErrorMsg: document.getElementById("loading-error-msg"),
    btnRetryLoad: document.getElementById("btn-retry-load"),
    welcomeGuide: document.getElementById("welcome-guide"),
    welcomeBackdrop: document.getElementById("welcome-backdrop"),
    welcomeSkip: document.getElementById("welcome-skip"),
    welcomeStart: document.getElementById("welcome-start"),
    welcomeDontShow: document.getElementById("welcome-dont-show"),
    lightbox: document.getElementById("lightbox"),
    lightboxBackdrop: document.getElementById("lightbox-backdrop"),
    lightboxClose: document.getElementById("lightbox-close"),
    lightboxImg: document.getElementById("lightbox-img"),
    lightboxSpinner: document.getElementById("lightbox-spinner"),
    lightboxImgError: document.getElementById("lightbox-img-error"),
    lightboxFilename: document.getElementById("lightbox-filename"),
    lightboxResolution: document.getElementById("lightbox-resolution"),
    lightboxTileMeta: document.getElementById("lightbox-tile-meta"),
    lightboxDownload: document.getElementById("lightbox-download"),
  };

  const ctx = dom.canvas.getContext("2d", { alpha: false });

  function clamp(val, min, max) {
    return val < min ? min : val > max ? max : val;
  }

  function isImageReady(img) {
    return Boolean(img && img.complete && img.naturalWidth > 0);
  }

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.decoding = "async";
      img.onload = () => {
        if (typeof img.decode === "function") {
          img.decode().then(() => resolve(img)).catch(() => resolve(img));
        } else {
          resolve(img);
        }
      };
      img.onerror = () => reject(new Error(`Failed to load image: ${src}`));
      img.src = src;
    });
  }

  class OriginalTileCache {
    constructor(maxEntries, maxConcurrent, onReady) {
      this.maxEntries = maxEntries;
      this.maxConcurrent = maxConcurrent;
      this.onReady = onReady;
      this.entries = new Map();
      this.inFlight = 0;
      this.queue = [];
    }

    getIfReady(src) {
      const entry = this.entries.get(src);
      if (!entry) return null;
      this.entries.delete(src);
      this.entries.set(src, entry);
      return entry.status === "loaded" ? entry.img : null;
    }

    syncWanted(wantedSrcs, protectedSet) {
      const queuedSet = new Set();
      const nextQueue = [];
      for (const src of wantedSrcs) {
        if (!src || queuedSet.has(src)) continue;
        queuedSet.add(src);
        const existing = this.entries.get(src);
        if (!existing) {
          nextQueue.push(src);
        } else {
          this.entries.delete(src);
          this.entries.set(src, existing);
        }
      }
      this.queue = nextQueue;
      this.evict(protectedSet);
      this.pump();
    }

    evict(protectedSet) {
      if (this.entries.size <= this.maxEntries) return;
      for (const [key, entry] of this.entries) {
        if (this.entries.size <= this.maxEntries) break;
        if (entry.status === "loading" || (protectedSet && protectedSet.has(key))) continue;
        this.entries.delete(key);
      }
      while (this.entries.size > this.maxEntries) {
        const oldestKey = this.entries.keys().next().value;
        const entry = this.entries.get(oldestKey);
        if (entry && entry.status === "loading") break;
        this.entries.delete(oldestKey);
      }
    }

    pump() {
      while (this.inFlight < this.maxConcurrent && this.queue.length > 0) {
        const src = this.queue.shift();
        if (!src || this.entries.has(src)) continue;
        const entry = { status: "loading", img: null };
        this.entries.set(src, entry);
        this.inFlight += 1;

        loadImage(src)
          .then((img) => {
            if (this.entries.get(src) === entry) {
              entry.status = "loaded";
              entry.img = img;
            }
            this.onReady();
          })
          .catch(() => {
            if (this.entries.get(src) === entry) {
              entry.status = "error";
            }
          })
          .finally(() => {
            this.inFlight -= 1;
            this.evict(null);
            this.pump();
          });
      }
    }
  }

  const state = {
    manifest: null,
    ready: false,
    vw: window.innerWidth,
    vh: window.innerHeight,
    dpr: Math.min(window.devicePixelRatio || 1, 3),
    baseScale: 1,
    minZoom: 0.6,
    maxZoom: 120,
    cam: { cx: 0, cy: 0, zoom: 1 },
    velocity: { vx: 0, vy: 0 },
    wheelTarget: null,
    anim: null,
    highlight: null,
    tintAuto: true,
    manualTintAlpha: 0.28,
    overviewAlpha: 0.28,
    fadeStartZoom: 2.5,
    fadeEndZoom: 9.0,
    isPeeking: false,
    assets: {
      overviewTinted: null,
      overviewTarget: null,
      atlas128: null,
      untintedOverview: null,
      atlas512Sheets: [],
    },
    pointers: new Map(),
    dragMovedDist: 0,
    isDragging: false,
    wasPinch: false,
    lastPinch: null,
    lastMoveTime: 0,
    lastTouchTap: null,
    pendingClickTimer: null,
    rafId: 0,
    lastFrameTime: 0,
    lastStatsKey: "",
  };

  const originalCache = new OriginalTileCache(
    ORIGINAL_CACHE_MAX,
    ORIGINAL_MAX_CONCURRENT,
    () => requestRender()
  );

  function setLoadingProgress(pct, statusText) {
    const clamped = clamp(Math.round(pct), 0, 100);
    dom.loadingBarFill.style.width = `${clamped}%`;
    dom.loadingPct.textContent = `${clamped}%`;
    if (statusText) dom.loadingStatus.textContent = statusText;
  }

  function showLoadingError(message) {
    dom.loadingErrorMsg.textContent = message;
    dom.loadingError.classList.remove("is-hidden");
    dom.loadingStatus.textContent = "Unable to load mosaic";
  }

  function getGridDims() {
    const g = state.manifest.grid;
    const cols = g.cols;
    const rows = g.rows;
    const W = g.canvas_virtual_width || cols * g.tile_virtual_px;
    const H = g.canvas_virtual_height || rows * g.tile_virtual_px;
    return { cols, rows, W, H, tileW: W / cols, tileH: H / rows };
  }

  function updateViewportMetrics(resetCamera) {
    state.vw = Math.max(1, window.innerWidth);
    state.vh = Math.max(1, window.innerHeight);
    state.dpr = Math.min(window.devicePixelRatio || 1, 3);

    dom.canvas.width = Math.max(1, Math.round(state.vw * state.dpr));
    dom.canvas.height = Math.max(1, Math.round(state.vh * state.dpr));

    if (!state.manifest) return;

    const { W, H, tileW } = getGridDims();
    const padX = state.vw < 720 ? 24 : 72;
    const padY = state.vw < 720 ? 156 : 168;
    const availW = Math.max(80, state.vw - padX);
    const availH = Math.max(80, state.vh - padY);

    state.baseScale = Math.min(availW / W, availH / H);
    state.minZoom = 0.6;
    state.maxZoom = Math.max(
      1.5 / state.baseScale,
      state.fadeEndZoom * 2.5,
      480 / Math.max(1, tileW * state.baseScale),
      24
    );

    if (resetCamera) {
      state.cam.cx = W / 2;
      state.cam.cy = H / 2;
      state.cam.zoom = 1.0;
    } else {
      state.cam.zoom = clamp(state.cam.zoom, state.minZoom, state.maxZoom);
      clampCameraCenter();
    }
  }

  function clampCameraCenter() {
    if (!state.manifest) return;
    const { W, H } = getGridDims();
    state.cam.cx = clamp(state.cam.cx, 0, W);
    state.cam.cy = clamp(state.cam.cy, 0, H);
  }

  function getCurrentScale() {
    return state.baseScale * state.cam.zoom;
  }

  function computeTintAlpha() {
    if (!state.tintAuto) return state.manualTintAlpha;
    const z = state.cam.zoom;
    if (z <= state.fadeStartZoom) return state.overviewAlpha;
    if (z >= state.fadeEndZoom) return 0;
    const t = (z - state.fadeStartZoom) / Math.max(0.001, state.fadeEndZoom - state.fadeStartZoom);
    const smooth = t * t * (3 - 2 * t);
    return state.overviewAlpha * (1 - smooth);
  }

  function syncTintUI(alpha) {
    const pct = Math.round(alpha * 100);
    dom.btnTintAuto.classList.toggle("is-active", state.tintAuto);
    dom.btnTintAuto.setAttribute("aria-pressed", String(state.tintAuto));
    if (state.tintAuto) {
      dom.sliderTint.value = String(clamp(pct, 0, 50));
      dom.tintValue.textContent = `${pct}%`;
    } else {
      const mPct = Math.round(state.manualTintAlpha * 100);
      dom.tintValue.textContent = `${mPct}%`;
    }
  }

  function buildUntintedOverviewCanvas() {
    const atlas = state.assets.atlas128;
    if (!isImageReady(atlas) || !state.manifest) return;
    const { cols, rows } = getGridDims();
    const { assets, photos, cells } = state.manifest;
    const cols128 = assets.atlas_128_cols || Math.ceil(Math.sqrt(photos.length));
    const tile128 = assets.atlas_128_tile || 128;
    const thumbPx = Math.max(8, Math.min(32, Math.floor(2048 / Math.max(cols, rows))));

    const offscreen = document.createElement("canvas");
    offscreen.width = cols * thumbPx;
    offscreen.height = rows * thumbPx;
    const octx = offscreen.getContext("2d", { alpha: false });
    if (!octx) return;

    for (let r = 0; r < rows; r += 1) {
      for (let c = 0; c < cols; c += 1) {
        const photoIdx = cells[r * cols + c];
        const photo = photos[photoIdx];
        if (!photo) continue;
        const aIdx = photo.atlas_idx !== undefined ? photo.atlas_idx : photoIdx;
        const sc = (aIdx % cols128) * tile128;
        const sr = Math.floor(aIdx / cols128) * tile128;
        octx.drawImage(atlas, sc, sr, tile128, tile128, c * thumbPx, r * thumbPx, thumbPx, thumbPx);
      }
    }
    state.assets.untintedOverview = offscreen;
  }

  function drawTileFromAtlas(photoIdx, dx, dy, dw, dh) {
    const { assets, photos } = state.manifest;
    const photo = photos[photoIdx];
    if (!photo) return;
    const aIdx = photo.atlas_idx !== undefined ? photo.atlas_idx : photoIdx;

    const perSheet = assets.atlas_512_per_sheet || 64;
    const grid512 = assets.atlas_512_grid || 8;
    const tile512 = assets.atlas_512_tile || 512;
    const sheetIdx = Math.floor(aIdx / perSheet);
    const sheetImg = state.assets.atlas512Sheets[sheetIdx];

    if (isImageReady(sheetImg)) {
      const localIdx = aIdx % perSheet;
      const sx = (localIdx % grid512) * tile512;
      const sy = Math.floor(localIdx / grid512) * tile512;
      ctx.drawImage(sheetImg, sx, sy, tile512, tile512, dx, dy, dw, dh);
      return;
    }

    const atlas128 = state.assets.atlas128;
    if (isImageReady(atlas128)) {
      const cols128 = assets.atlas_128_cols || Math.ceil(Math.sqrt(photos.length));
      const tile128 = assets.atlas_128_tile || 128;
      const sx = (aIdx % cols128) * tile128;
      const sy = Math.floor(aIdx / cols128) * tile128;
      ctx.drawImage(atlas128, sx, sy, tile128, tile128, dx, dy, dw, dh);
    }
  }

  function drawTargetOverlay(visL, visT, visR, visB, alpha) {
    const targetImg = state.assets.overviewTarget;
    if (!isImageReady(targetImg) || alpha <= 0.002) return;
    const { W, H } = getGridDims();
    if (visR <= visL || visB <= visT) return;

    const scale = getCurrentScale();
    const u0 = (visL / W) * targetImg.naturalWidth;
    const v0 = (visT / H) * targetImg.naturalHeight;
    const uw = ((visR - visL) / W) * targetImg.naturalWidth;
    const vh = ((visB - visT) / H) * targetImg.naturalHeight;

    const dx = state.vw / 2 + (visL - state.cam.cx) * scale;
    const dy = state.vh / 2 + (visT - state.cam.cy) * scale;
    const dw = (visR - visL) * scale;
    const dh = (visB - visT) * scale;

    ctx.save();
    ctx.globalAlpha = clamp(alpha, 0, 1);
    ctx.drawImage(targetImg, u0, v0, uw, vh, dx, dy, dw, dh);
    ctx.restore();
  }

  function updateHudBadges(lodLabel) {
    const zoomStr = state.cam.zoom >= 10
      ? `${state.cam.zoom.toFixed(0)}×`
      : `${state.cam.zoom.toFixed(1)}×`;
    const key = `${zoomStr}|${lodLabel}`;
    if (key === state.lastStatsKey) return;
    state.lastStatsKey = key;
    dom.hudZoomBadge.textContent = zoomStr;
    dom.hudLodBadge.textContent = lodLabel;
  }

  function renderFrame(now) {
    state.rafId = 0;
    if (!state.ready || !state.manifest) return;

    const dt = state.lastFrameTime ? Math.min(0.05, (now - state.lastFrameTime) / 1000) : 0.016;
    state.lastFrameTime = now;
    let needsMoreFrames = false;

    if (state.anim) {
      const elapsed = now - state.anim.startTime;
      const t = clamp(elapsed / state.anim.duration, 0, 1);
      const ease = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;

      const logZ0 = Math.log(state.anim.fromZoom);
      const logZ1 = Math.log(state.anim.toZoom);
      state.cam.zoom = Math.exp(logZ0 + (logZ1 - logZ0) * ease);
      state.cam.cx = state.anim.fromCx + (state.anim.toCx - state.anim.fromCx) * ease;
      state.cam.cy = state.anim.fromCy + (state.anim.toCy - state.anim.fromCy) * ease;
      clampCameraCenter();

      if (t >= 1) {
        state.anim = null;
      } else {
        needsMoreFrames = true;
      }
    } else if (state.wheelTarget) {
      const wt = state.wheelTarget;
      const factor = 1 - Math.exp(-18 * dt);
      const logCur = Math.log(state.cam.zoom);
      const logDst = Math.log(wt.zoom);
      const nextZoom = Math.abs(logDst - logCur) < 0.002 ? wt.zoom : Math.exp(logCur + (logDst - logCur) * factor);

      state.cam.zoom = clamp(nextZoom, state.minZoom, state.maxZoom);
      const newScale = getCurrentScale();
      state.cam.cx = wt.vx - (wt.ax - state.vw / 2) / newScale;
      state.cam.cy = wt.vy - (wt.ay - state.vh / 2) / newScale;
      clampCameraCenter();

      if (Math.abs(Math.log(wt.zoom) - Math.log(state.cam.zoom)) < 0.002) {
        state.wheelTarget = null;
      } else {
        needsMoreFrames = true;
      }
    } else if (!state.isDragging && (Math.abs(state.velocity.vx) > 0.5 || Math.abs(state.velocity.vy) > 0.5)) {
      const scale = getCurrentScale();
      state.cam.cx -= (state.velocity.vx * dt) / scale;
      state.cam.cy -= (state.velocity.vy * dt) / scale;
      clampCameraCenter();
      const decay = Math.pow(0.06, dt);
      state.velocity.vx *= decay;
      state.velocity.vy *= decay;
      needsMoreFrames = true;
    }

    ctx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
    ctx.fillStyle = "#070d11";
    ctx.fillRect(0, 0, state.vw, state.vh);

    const { cols, rows, W, H, tileW, tileH } = getGridDims();
    const { photos, cells } = state.manifest;
    const scale = getCurrentScale();
    const tileScreenPx = tileW * scale;

    const vLeft = state.cam.cx - (state.vw / 2) / scale;
    const vRight = state.cam.cx + (state.vw / 2) / scale;
    const vTop = state.cam.cy - (state.vh / 2) / scale;
    const vBottom = state.cam.cy + (state.vh / 2) / scale;

    const c0 = Math.max(0, Math.floor(vLeft / tileW));
    const c1 = Math.min(cols - 1, Math.floor(vRight / tileW));
    const r0 = Math.max(0, Math.floor(vTop / tileH));
    const r1 = Math.min(rows - 1, Math.floor(vBottom / tileH));
    const visibleTileCount = Math.max(0, c1 - c0 + 1) * Math.max(0, r1 - r0 + 1);

    const tintAlpha = computeTintAlpha();
    syncTintUI(tintAlpha);

    const mx0 = state.vw / 2 + (0 - state.cam.cx) * scale;
    const my0 = state.vh / 2 + (0 - state.cam.cy) * scale;
    const mw = W * scale;
    const mh = H * scale;

    let lodLabel = "Overview";

    if (tileScreenPx < TILE_LOD_1_PX) {
      lodLabel = "Overview";
      const tinted = state.assets.overviewTinted;
      const untinted = state.assets.untintedOverview;
      if (state.tintAuto && Math.abs(tintAlpha - state.overviewAlpha) < 0.008 && isImageReady(tinted)) {
        ctx.drawImage(tinted, mx0, my0, mw, mh);
      } else if (untinted) {
        ctx.drawImage(untinted, mx0, my0, mw, mh);
        if (tintAlpha > 0.003) {
          drawTargetOverlay(0, 0, W, H, tintAlpha);
        }
      } else if (isImageReady(tinted)) {
        ctx.drawImage(tinted, mx0, my0, mw, mh);
      }
    } else {
      const useTier2 = tileScreenPx >= TILE_LOD_2_PX && visibleTileCount <= TIER2_MAX_VISIBLE_TILES;
      lodLabel = useTier2 ? "Native HD" : "Tile Grid";

      if (useTier2) {
        const wanted = [];
        const protectedSet = new Set();
        for (let r = r0; r <= r1; r += 1) {
          for (let c = c0; c <= c1; c += 1) {
            const p = photos[cells[r * cols + c]];
            if (!p || !p.src) continue;
            protectedSet.add(p.src);
            const tcx = (c + 0.5) * tileW;
            const tcy = (r + 0.5) * tileH;
            const dist2 = (tcx - state.cam.cx) ** 2 + (tcy - state.cam.cy) ** 2;
            wanted.push({ src: p.src, dist2 });
          }
        }
        wanted.sort((a, b) => a.dist2 - b.dist2);
        originalCache.syncWanted(wanted.map((item) => item.src), protectedSet);
      }

      const tw = tileW * scale;
      const th = tileH * scale;
      // Small +0.6px bleed prevents subpixel hairline seams between adjacent tiles while panning.
      const bleedW = tw + 0.6;
      const bleedH = th + 0.6;

      for (let r = r0; r <= r1; r += 1) {
        const dy = state.vh / 2 + (r * tileH - state.cam.cy) * scale;
        for (let c = c0; c <= c1; c += 1) {
          const dx = state.vw / 2 + (c * tileW - state.cam.cx) * scale;
          const photoIdx = cells[r * cols + c];
          const photo = photos[photoIdx];
          if (!photo) continue;

          if (useTier2) {
            const nativeImg = originalCache.getIfReady(photo.src);
            if (nativeImg) {
              const sx = clamp(photo.cx ?? 0, 0, Math.max(0, nativeImg.naturalWidth - 1));
              const sy = clamp(photo.cy ?? 0, 0, Math.max(0, nativeImg.naturalHeight - 1));
              const fallbackSize = Math.min(nativeImg.naturalWidth, nativeImg.naturalHeight);
              const cs = clamp(photo.cs ?? fallbackSize, 1, Math.min(nativeImg.naturalWidth - sx, nativeImg.naturalHeight - sy));
              ctx.drawImage(nativeImg, sx, sy, cs, cs, dx, dy, bleedW, bleedH);
              continue;
            }
          }

          drawTileFromAtlas(photoIdx, dx, dy, bleedW, bleedH);
        }
      }

      if (tintAlpha > 0.003 && !state.isPeeking) {
        const visL = Math.max(0, vLeft);
        const visT = Math.max(0, vTop);
        const visR = Math.min(W, vRight);
        const visB = Math.min(H, vBottom);
        drawTargetOverlay(visL, visT, visR, visB, tintAlpha);
      }
    }

    if (state.isPeeking) {
      const visL = Math.max(0, vLeft);
      const visT = Math.max(0, vTop);
      const visR = Math.min(W, vRight);
      const visB = Math.min(H, vBottom);
      drawTargetOverlay(visL, visT, visR, visB, 1.0);
    }

    ctx.strokeStyle = "rgba(245, 196, 81, 0.25)";
    ctx.lineWidth = 1;
    ctx.strokeRect(mx0, my0, mw, mh);

    if (state.highlight) {
      const hl = state.highlight;
      if (now < hl.endTime) {
        const progress = (now - hl.startTime) / (hl.endTime - hl.startTime);
        const alpha = progress < 0.7 ? 1 : 1 - (progress - 0.7) / 0.3;
        const pulse = 1 + Math.sin(progress * Math.PI * 6) * 0.025;
        const rx = state.vw / 2 + (hl.col * tileW - state.cam.cx) * scale;
        const ry = state.vh / 2 + (hl.row * tileH - state.cam.cy) * scale;
        const rw = tileW * scale;
        const rh = tileH * scale;
        const pad = (pulse - 1) * rw * 0.5;

        ctx.save();
        ctx.strokeStyle = `rgba(245, 196, 81, ${alpha.toFixed(3)})`;
        ctx.lineWidth = Math.max(2.5, Math.min(6, rw * 0.025));
        ctx.shadowColor = "rgba(245, 196, 81, 0.8)";
        ctx.shadowBlur = 16;
        ctx.strokeRect(rx - pad, ry - pad, rw + pad * 2, rh + pad * 2);
        ctx.restore();
        needsMoreFrames = true;
      } else {
        state.highlight = null;
      }
    }

    updateHudBadges(lodLabel);

    if (needsMoreFrames) {
      requestRender();
    }
  }

  function requestRender() {
    if (state.rafId) return;
    state.rafId = window.requestAnimationFrame(renderFrame);
  }

  function zoomAroundPoint(nextZoom, ax, ay) {
    if (!state.manifest) return;
    const clampedZoom = clamp(nextZoom, state.minZoom, state.maxZoom);
    const oldScale = getCurrentScale();
    const vx = state.cam.cx + (ax - state.vw / 2) / oldScale;
    const vy = state.cam.cy + (ay - state.vh / 2) / oldScale;

    state.cam.zoom = clampedZoom;
    const newScale = getCurrentScale();
    state.cam.cx = vx - (ax - state.vw / 2) / newScale;
    state.cam.cy = vy - (ay - state.vh / 2) / newScale;
    clampCameraCenter();
    requestRender();
  }

  function animateCamera(toCx, toCy, toZoom, duration = 520) {
    state.wheelTarget = null;
    state.velocity.vx = 0;
    state.velocity.vy = 0;
    state.anim = {
      startTime: performance.now(),
      duration,
      fromCx: state.cam.cx,
      fromCy: state.cam.cy,
      fromZoom: state.cam.zoom,
      toCx,
      toCy,
      toZoom: clamp(toZoom, state.minZoom, state.maxZoom),
    };
    requestRender();
  }

  function animateZoomMultiplier(multiplier) {
    if (!state.manifest) return;
    const targetZoom = clamp(state.cam.zoom * multiplier, state.minZoom, state.maxZoom);
    animateCamera(state.cam.cx, state.cam.cy, targetZoom, 240);
  }

  function resetView() {
    if (!state.manifest) return;
    const { W, H } = getGridDims();
    animateCamera(W / 2, H / 2, 1.0, 420);
  }

  function findRandomMemory() {
    if (!state.manifest) return;
    const { cols, rows, tileW, tileH } = getGridDims();
    const total = cols * rows;
    if (total <= 0) return;

    let col = Math.floor(Math.random() * cols);
    let row = Math.floor(Math.random() * rows);
    if (total > 1) {
      const curCol = Math.floor(state.cam.cx / tileW);
      const curRow = Math.floor(state.cam.cy / tileH);
      if (col === curCol && row === curRow) {
        col = (col + Math.max(1, Math.floor(cols / 3))) % cols;
      }
    }

    const targetCx = (col + 0.5) * tileW;
    const targetCy = (row + 0.5) * tileH;
    const desiredTilePx = clamp(Math.min(state.vw, state.vh) * 0.42, 190, 420);
    const targetZoom = Math.max(
      desiredTilePx / Math.max(1, tileW * state.baseScale),
      state.fadeEndZoom * 1.15
    );

    const now = performance.now();
    state.highlight = {
      col,
      row,
      startTime: now,
      endTime: now + 2800,
    };
    animateCamera(targetCx, targetCy, targetZoom, 780);
  }

  function openLightboxAtClientPoint(clientX, clientY) {
    if (!state.manifest) return;
    const rect = dom.canvas.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    const scale = getCurrentScale();

    const vx = state.cam.cx + (sx - state.vw / 2) / scale;
    const vy = state.cam.cy + (sy - state.vh / 2) / scale;
    const { cols, rows, W, H, tileW, tileH } = getGridDims();
    if (vx < 0 || vx >= W || vy < 0 || vy >= H) return;

    const col = clamp(Math.floor(vx / tileW), 0, cols - 1);
    const row = clamp(Math.floor(vy / tileH), 0, rows - 1);
    const photoIdx = state.manifest.cells[row * cols + col];
    const photo = state.manifest.photos[photoIdx];
    if (!photo) return;

    showLightbox(photo, col, row);
  }

  function zoomInAtClientPoint(clientX, clientY) {
    const rect = dom.canvas.getBoundingClientRect();
    const ax = clientX - rect.left;
    const ay = clientY - rect.top;
    const scale = getCurrentScale();
    const vx = state.cam.cx + (ax - state.vw / 2) / scale;
    const vy = state.cam.cy + (ay - state.vh / 2) / scale;
    const targetZoom = clamp(state.cam.zoom * 2.5, state.minZoom, state.maxZoom);
    const targetScale = state.baseScale * targetZoom;
    const targetCx = vx - (ax - state.vw / 2) / targetScale;
    const targetCy = vy - (ay - state.vh / 2) / targetScale;
    animateCamera(targetCx, targetCy, targetZoom, 320);
  }

  function showLightbox(photo, col, row) {
    dom.lightboxImg.classList.remove("is-loaded");
    dom.lightboxImgError.classList.add("is-hidden");
    dom.lightboxSpinner.classList.remove("is-hidden");

    const fileName = photo.name || `${photo.id}.jpg`;
    dom.lightboxFilename.textContent = fileName;
    dom.lightboxResolution.textContent = `${Number(photo.w).toLocaleString()} × ${Number(photo.h).toLocaleString()} px`;
    dom.lightboxTileMeta.textContent = `Tile (${col + 1}, ${row + 1}) • ${photo.id}`;
    dom.lightboxDownload.href = photo.src;
    dom.lightboxDownload.setAttribute("download", fileName);

    dom.lightboxImg.onload = () => {
      dom.lightboxSpinner.classList.add("is-hidden");
      dom.lightboxImg.classList.add("is-loaded");
    };
    dom.lightboxImg.onerror = () => {
      dom.lightboxSpinner.classList.add("is-hidden");
      dom.lightboxImgError.classList.remove("is-hidden");
    };
    dom.lightboxImg.alt = `${fileName} (${photo.w} × ${photo.h})`;
    dom.lightboxImg.src = photo.src;

    dom.lightbox.classList.remove("is-hidden");
  }

  function closeLightbox() {
    dom.lightbox.classList.add("is-hidden");
    dom.lightboxImg.onload = null;
    dom.lightboxImg.onerror = null;
    dom.lightboxImg.removeAttribute("src");
  }

  function shouldHideWelcomeGuide() {
    try {
      return window.localStorage.getItem(GUIDE_STORAGE_KEY) === "1";
    } catch (_err) {
      return false;
    }
  }

  function openWelcomeGuide() {
    dom.welcomeDontShow.checked = shouldHideWelcomeGuide();
    dom.welcomeGuide.classList.remove("is-hidden");
    dom.welcomeGuide.classList.remove("is-animating");
    void dom.welcomeGuide.offsetWidth;
    dom.welcomeGuide.classList.add("is-animating");
  }

  function closeWelcomeGuide() {
    try {
      if (dom.welcomeDontShow.checked) {
        window.localStorage.setItem(GUIDE_STORAGE_KEY, "1");
      } else {
        window.localStorage.removeItem(GUIDE_STORAGE_KEY);
      }
    } catch (_err) {
      // Ignore storage restrictions in private WebViews.
    }
    dom.welcomeGuide.classList.add("is-hidden");
    dom.welcomeGuide.classList.remove("is-animating");
  }

  function setPeeking(active) {
    if (state.isPeeking === active) return;
    state.isPeeking = active;
    dom.peekBanner.classList.toggle("is-hidden", !active);
    dom.btnPeekTarget.classList.toggle("is-active", active);
    requestRender();
  }

  function attachEvents() {
    dom.canvas.addEventListener("pointerdown", (e) => {
      if (!state.ready) return;
      if (e.button !== 0 && e.pointerType === "mouse") return;

      dom.canvas.setPointerCapture(e.pointerId);
      state.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      state.anim = null;
      state.wheelTarget = null;
      state.velocity.vx = 0;
      state.velocity.vy = 0;

      if (state.pointers.size === 1) {
        state.isDragging = true;
        state.dragMovedDist = 0;
        state.wasPinch = false;
        state.lastPinch = null;
        state.lastMoveTime = performance.now();
        dom.canvas.classList.add("is-dragging");
      } else if (state.pointers.size === 2) {
        state.wasPinch = true;
        const pts = Array.from(state.pointers.values());
        state.lastPinch = {
          mx: (pts[0].x + pts[1].x) * 0.5,
          my: (pts[0].y + pts[1].y) * 0.5,
          dist: Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y),
        };
      }
    });

    dom.canvas.addEventListener("pointermove", (e) => {
      if (!state.pointers.has(e.pointerId)) return;
      const prev = state.pointers.get(e.pointerId);
      const curr = { x: e.clientX, y: e.clientY };
      state.pointers.set(e.pointerId, curr);

      if (state.pointers.size === 1 && state.isDragging && !state.wasPinch) {
        const dx = curr.x - prev.x;
        const dy = curr.y - prev.y;
        state.dragMovedDist += Math.hypot(dx, dy);

        const scale = getCurrentScale();
        state.cam.cx -= dx / scale;
        state.cam.cy -= dy / scale;
        clampCameraCenter();

        const now = performance.now();
        const dt = Math.max(0.004, (now - state.lastMoveTime) / 1000);
        state.lastMoveTime = now;
        const instVx = dx / dt;
        const instVy = dy / dt;
        state.velocity.vx = state.velocity.vx * 0.55 + instVx * 0.45;
        state.velocity.vy = state.velocity.vy * 0.55 + instVy * 0.45;

        requestRender();
      } else if (state.pointers.size === 2) {
        const pts = Array.from(state.pointers.values());
        const mx = (pts[0].x + pts[1].x) * 0.5;
        const my = (pts[0].y + pts[1].y) * 0.5;
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);

        if (state.lastPinch && state.lastPinch.dist > 4 && dist > 4) {
          const panDx = mx - state.lastPinch.mx;
          const panDy = my - state.lastPinch.my;
          const scale = getCurrentScale();
          state.cam.cx -= panDx / scale;
          state.cam.cy -= panDy / scale;

          const rect = dom.canvas.getBoundingClientRect();
          const ratio = dist / state.lastPinch.dist;
          zoomAroundPoint(state.cam.zoom * ratio, mx - rect.left, my - rect.top);
        }
        state.lastPinch = { mx, my, dist };
      }
    });

    function finishPointer(e, canceled) {
      if (!state.pointers.has(e.pointerId)) return;
      state.pointers.delete(e.pointerId);

      if (state.pointers.size < 2) {
        state.lastPinch = null;
      }

      if (state.pointers.size === 0) {
        const wasTap = !canceled && !state.wasPinch && state.dragMovedDist < CLICK_MOVE_THRESHOLD_PX;
        state.isDragging = false;
        dom.canvas.classList.remove("is-dragging");

        if (performance.now() - state.lastMoveTime > 90) {
          state.velocity.vx = 0;
          state.velocity.vy = 0;
        } else {
          requestRender();
        }

        if (wasTap) {
          const tapX = e.clientX;
          const tapY = e.clientY;
          const now = performance.now();
          if (
            e.pointerType !== "mouse" &&
            state.lastTouchTap &&
            now - state.lastTouchTap.time < 280 &&
            Math.hypot(tapX - state.lastTouchTap.x, tapY - state.lastTouchTap.y) < 30
          ) {
            state.lastTouchTap = null;
            window.clearTimeout(state.pendingClickTimer);
            state.pendingClickTimer = null;
            zoomInAtClientPoint(tapX, tapY);
            return;
          }

          if (e.pointerType !== "mouse") {
            state.lastTouchTap = { x: tapX, y: tapY, time: now };
          }
          window.clearTimeout(state.pendingClickTimer);
          state.pendingClickTimer = window.setTimeout(() => {
            state.pendingClickTimer = null;
            state.lastTouchTap = null;
            openLightboxAtClientPoint(tapX, tapY);
          }, DBLCLICK_DISAMBIGUATE_MS);
        }
      }
    }

    dom.canvas.addEventListener("pointerup", (e) => finishPointer(e, false));
    dom.canvas.addEventListener("pointercancel", (e) => finishPointer(e, true));

    dom.canvas.addEventListener("dblclick", (e) => {
      if (!state.ready) return;
      window.clearTimeout(state.pendingClickTimer);
      state.pendingClickTimer = null;
      state.lastTouchTap = null;
      zoomInAtClientPoint(e.clientX, e.clientY);
    });

    dom.canvas.addEventListener("wheel", (e) => {
      if (!state.ready) return;
      e.preventDefault();
      state.anim = null;
      state.velocity.vx = 0;
      state.velocity.vy = 0;

      let dy = e.deltaY;
      if (e.deltaMode === 1) dy *= 32;
      else if (e.deltaMode === 2) dy *= state.vh;

      const rect = dom.canvas.getBoundingClientRect();
      const ax = e.clientX - rect.left;
      const ay = e.clientY - rect.top;
      const factor = Math.exp(clamp(-dy * 0.0017, -0.45, 0.45));

      const baseZoom = state.wheelTarget ? state.wheelTarget.zoom : state.cam.zoom;
      const nextZoom = clamp(baseZoom * factor, state.minZoom, state.maxZoom);
      const curScale = getCurrentScale();

      state.wheelTarget = {
        zoom: nextZoom,
        ax,
        ay,
        vx: state.cam.cx + (ax - state.vw / 2) / curScale,
        vy: state.cam.cy + (ay - state.vh / 2) / curScale,
      };
      requestRender();
    }, { passive: false });

    dom.btnZoomIn.addEventListener("click", () => animateZoomMultiplier(1.55));
    dom.btnZoomOut.addEventListener("click", () => animateZoomMultiplier(1 / 1.55));
    dom.btnZoomReset.addEventListener("click", resetView);
    dom.btnRandomMemory.addEventListener("click", findRandomMemory);

    dom.btnPeekTarget.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      setPeeking(true);
    });
    const endPeek = () => setPeeking(false);
    dom.btnPeekTarget.addEventListener("pointerup", endPeek);
    dom.btnPeekTarget.addEventListener("pointerleave", endPeek);
    dom.btnPeekTarget.addEventListener("pointercancel", endPeek);
    dom.btnPeekTarget.addEventListener("blur", endPeek);

    dom.btnTintAuto.addEventListener("click", () => {
      state.tintAuto = true;
      requestRender();
    });

    dom.sliderTint.addEventListener("input", () => {
      state.tintAuto = false;
      state.manualTintAlpha = clamp(Number(dom.sliderTint.value) / 100, 0, 0.5);
      requestRender();
    });

    dom.btnHelp.addEventListener("click", openWelcomeGuide);
    dom.welcomeSkip.addEventListener("click", closeWelcomeGuide);
    dom.welcomeStart.addEventListener("click", closeWelcomeGuide);
    dom.welcomeBackdrop.addEventListener("click", closeWelcomeGuide);

    dom.lightboxClose.addEventListener("click", closeLightbox);
    dom.lightboxBackdrop.addEventListener("click", closeLightbox);

    dom.btnRetryLoad.addEventListener("click", () => {
      dom.loadingError.classList.add("is-hidden");
      initViewer();
    });

    // Guard against iOS Safari / Facebook WKWebView native page-pinch hijack.
    document.addEventListener("gesturestart", (e) => e.preventDefault(), { passive: false });
    document.addEventListener("gesturechange", (e) => e.preventDefault(), { passive: false });

    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if (!dom.lightbox.classList.contains("is-hidden")) closeLightbox();
        if (!dom.welcomeGuide.classList.contains("is-hidden")) closeWelcomeGuide();
        return;
      }

      const modalOpen = !dom.lightbox.classList.contains("is-hidden") || !dom.welcomeGuide.classList.contains("is-hidden");
      if (modalOpen || !state.ready) return;

      if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        animateZoomMultiplier(1.5);
      } else if (e.key === "-" || e.key === "_") {
        e.preventDefault();
        animateZoomMultiplier(1 / 1.5);
      } else if (e.key === "0" || e.key === "r" || e.key === "R") {
        e.preventDefault();
        resetView();
      } else if (e.key === "f" || e.key === "F") {
        e.preventDefault();
        findRandomMemory();
      }
    });

    const handleViewportResize = () => {
      updateViewportMetrics(false);
      requestRender();
    };
    window.addEventListener("resize", handleViewportResize);
    if (window.visualViewport) {
      window.visualViewport.addEventListener("resize", handleViewportResize);
    }
  }

  async function streamAtlas512Sheets(sheetPaths) {
    if (!Array.isArray(sheetPaths) || sheetPaths.length === 0) return;
    state.assets.atlas512Sheets = new Array(sheetPaths.length).fill(null);
    dom.hudStreamBadge.classList.remove("is-hidden");

    let loadedCount = 0;
    const concurrency = 2;
    let cursor = 0;

    async function worker() {
      while (cursor < sheetPaths.length) {
        const idx = cursor;
        cursor += 1;
        const path = sheetPaths[idx];
        try {
          const img = await loadImage(path);
          state.assets.atlas512Sheets[idx] = img;
          loadedCount += 1;
          dom.hudStreamBadge.textContent = `HD tiles ${loadedCount}/${sheetPaths.length}`;
          requestRender();
        } catch (_err) {
          // Keep atlas_128 fallback if an optional 512px sheet fails.
        }
      }
    }

    await Promise.all(
      Array.from({ length: Math.min(concurrency, sheetPaths.length) }, () => worker())
    );
    dom.hudStreamBadge.classList.add("is-hidden");
  }

  async function initViewer() {
    state.ready = false;
    setLoadingProgress(5, "Fetching manifest.json…");

    try {
      const resp = await fetch("manifest.json", { cache: "no-cache" });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} while loading manifest.json`);
      }
      const manifest = await resp.json();
      if (!manifest || !manifest.grid || !manifest.assets || !Array.isArray(manifest.photos) || !Array.isArray(manifest.cells)) {
        throw new Error("manifest.json is missing required grid, assets, photos, or cells fields.");
      }

      state.manifest = manifest;
      state.overviewAlpha = clamp(Number(manifest.blend?.overview_alpha ?? 0.28), 0, 0.5);
      state.manualTintAlpha = state.overviewAlpha;
      state.fadeStartZoom = Number(manifest.blend?.fade_start_zoom ?? 2.5);
      state.fadeEndZoom = Math.max(state.fadeStartZoom + 0.01, Number(manifest.blend?.fade_end_zoom ?? 9.0));
      dom.sliderTint.value = String(Math.round(state.overviewAlpha * 100));

      const titleText = manifest.title || "Christmas Party 2026";
      dom.hudTitle.textContent = titleText;
      dom.loadingTitle.textContent = titleText;
      document.title = `Dream Builder Ministry • ${titleText} Interactive Photomosaic`;

      const { W, H } = getGridDims();
      const gp = (W * H) / 1e9;
      dom.hudStats.textContent = `${manifest.photos.length.toLocaleString()} Photos • ${W.toLocaleString()}×${H.toLocaleString()} px (${gp.toFixed(1)} GP)`;

      setLoadingProgress(20, "Loading mosaic overviews & tile atlas…");

      const essential = [
        { key: "overviewTinted", src: manifest.assets.overview_tinted, label: "overview" },
        { key: "overviewTarget", src: manifest.assets.overview_target, label: "target map" },
        { key: "atlas128", src: manifest.assets.atlas_128, label: "tile atlas" },
      ];

      let completed = 0;
      await Promise.all(
        essential.map(async (item) => {
          if (!item.src) return;
          const img = await loadImage(item.src);
          state.assets[item.key] = img;
          completed += 1;
          setLoadingProgress(20 + (completed / essential.length) * 75, `Loaded ${item.label}…`);
        })
      );

      buildUntintedOverviewCanvas();
      updateViewportMetrics(true);
      state.ready = true;
      setLoadingProgress(100, "Ready!");
      requestRender();

      dom.loadingScreen.classList.add("is-fading");
      window.setTimeout(() => {
        dom.loadingScreen.classList.add("is-hidden");
        if (!shouldHideWelcomeGuide()) {
          openWelcomeGuide();
        }
      }, 360);

      streamAtlas512Sheets(manifest.assets.atlas_512_sheets || []);
    } catch (err) {
      const protocolHint = window.location.protocol === "file:"
        ? " Cannot load manifest.json over file://. Serve the dist folder with: py -m http.server 8000 --directory dist"
        : "";
      showLoadingError(`${err.message}.${protocolHint}`);
    }
  }

  attachEvents();
  initViewer();
})();
