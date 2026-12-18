import React, { useEffect, useRef, useState } from "react";
import * as THREE from "three";

export interface SampledParticle {
  nx: number;
  ny: number;
  z: number;
  r: number;
  g: number;
  b: number;
  lum: number;
  size: number;
  phase: number;
}

/**
 * Sample luminous non-transparent pixels from an RGBA buffer into 3D depth-layered points.
 * Uses adaptive grid striding so the WebGL point cloud stays crisp and fluid at high FPS.
 */
export function sampleParticlesFromRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  maxParticles = 5200
): SampledParticle[] {
  if (width <= 0 || height <= 0 || rgba.length < width * height * 4) return [];

  const litOffsets: number[] = [];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      const a = rgba[idx + 3];
      if (a <= 36) continue;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      const lum = Math.max(r, g, b);
      if (lum > 28) {
        litOffsets.push(y * width + x);
      }
    }
  }

  if (litOffsets.length === 0) return [];

  const stride = Math.max(1, Math.ceil(litOffsets.length / maxParticles));
  const out: SampledParticle[] = [];

  for (let i = 0; i < litOffsets.length; i += stride) {
    const pixelIndex = litOffsets[i];
    const x = pixelIndex % width;
    const y = Math.floor(pixelIndex / width);
    const idx = pixelIndex * 4;
    const r = rgba[idx];
    const g = rgba[idx + 1];
    const b = rgba[idx + 2];
    const a = rgba[idx + 3] / 255;
    const lumNorm = (0.299 * r + 0.587 * g + 0.114 * b) / 255;

    // Deterministic pseudo-random per pixel so 3D depth stratification stays consistent across reloads.
    const hash = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
    const rand = hash - Math.floor(hash);
    const hash2 = Math.sin(x * 39.346 + y * 11.135) * 24634.6345;
    const rand2 = hash2 - Math.floor(hash2);

    // Depth factor in [0.45, 1.35] (tested) weighted by pixel luminance for 3D volumetric relief.
    const z = Number((0.45 + 0.58 * lumNorm + 0.32 * rand).toFixed(3));
    const size = Number((2.3 + 2.9 * Math.pow(lumNorm, 0.78) + 1.05 * rand2).toFixed(2));

    out.push({
      nx: x / width,
      ny: y / height,
      z,
      r: Math.min(255, Math.round(r * (0.9 + 0.25 * a))),
      g: Math.min(255, Math.round(g * (0.92 + 0.2 * a))),
      b: Math.min(255, Math.round(b * (0.9 + 0.25 * a))),
      lum: lumNorm,
      size,
      phase: rand * Math.PI * 2
    });
  }

  return out;
}

const VERTEX_SHADER = `
  attribute float aSize;
  attribute float aEnergy;
  attribute vec3 aColor;
  uniform float uPixelRatio;
  uniform float uCamDist;
  varying vec3 vColor;
  varying float vEnergy;

  void main() {
    vColor = aColor;
    vEnergy = aEnergy;
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    float perspective = uCamDist / max(90.0, -mvPosition.z);
    gl_PointSize = clamp(aSize * uPixelRatio * perspective * (0.42 + aEnergy * 0.28), 1.35, 9.5);
    gl_Position = projectionMatrix * mvPosition;
  }
`;

const FRAGMENT_SHADER = `
  uniform vec3 uAccentColor;
  uniform float uIsLight;
  varying vec3 vColor;
  varying float vEnergy;

  void main() {
    vec2 uv = gl_PointCoord - vec2(0.5);
    float d = length(uv);
    if (d > 0.5) discard;

    float core = smoothstep(0.49, 0.08, d);
    float hotCenter = smoothstep(0.24, 0.0, d);
    float luma = clamp(dot(vColor, vec3(0.299, 0.587, 0.114)), 0.0, 1.0);
    float midRamp = smoothstep(0.14, 0.78, luma);
    float whiteHot = pow(smoothstep(0.62, 0.98, luma), 1.35);

    if (uIsLight > 0.5) {
      vec3 deepInk = mix(uAccentColor * 0.52, uAccentColor * 0.18, midRamp);
      vec3 edgeAccent = uAccentColor * 1.12;
      vec3 dotCol = mix(edgeAccent, deepInk, clamp(0.45 + 0.55 * midRamp, 0.0, 1.0));
      vec3 glint = mix(dotCol, uAccentColor * 1.28 + vec3(0.16), hotCenter * (0.22 + vEnergy * 0.38));
      float alpha = clamp((core * 0.88 + hotCenter * 0.32) * (0.86 + vEnergy * 0.14), 0.0, 1.0);
      gl_FragColor = vec4(glint, alpha);
    } else {
      vec3 shadowTint = uAccentColor * (0.36 + 0.72 * midRamp);
      vec3 vividMid = mix(shadowTint, uAccentColor * 1.24, midRamp);
      vec3 peakWhite = mix(uAccentColor, vec3(1.0, 1.0, 1.0), 0.72);
      float highlightMix = clamp(whiteHot * 0.28 + hotCenter * (0.22 + vEnergy * 0.45), 0.0, 0.78);
      vec3 finalColor = mix(vividMid, peakWhite, highlightMix);
      float alpha = (core * 0.62 + hotCenter * 0.34) * (0.68 + 0.18 * midRamp + vEnergy * 0.22);
      gl_FragColor = vec4(finalColor * alpha, alpha);
    }
  }
`;

const FIELD_FOV_DEG = 38;
const BLEED_X = 140;
const BLEED_Y = 100;

const ARCHED_GLYPHS: ReadonlyArray<{
  char: string;
  xFrac: number;
  topFrac: number;
  heightFrac: number;
  weight: number;
  widthScale: number;
}> = [
  { char: "V", xFrac: 0.084, topFrac: 0.07, heightFrac: 0.84, weight: 700, widthScale: 0.84 },
  { char: "I", xFrac: 0.196, topFrac: 0.085, heightFrac: 0.68, weight: 700, widthScale: 0.8 },
  { char: "Z", xFrac: 0.33, topFrac: 0.1, heightFrac: 0.44, weight: 600, widthScale: 0.82 },
  { char: "Z", xFrac: 0.482, topFrac: 0.105, heightFrac: 0.39, weight: 600, widthScale: 0.82 },
  { char: "A", xFrac: 0.634, topFrac: 0.1, heightFrac: 0.44, weight: 600, widthScale: 0.84 },
  { char: "R", xFrac: 0.782, topFrac: 0.085, heightFrac: 0.68, weight: 700, widthScale: 0.82 },
  { char: "D", xFrac: 0.916, topFrac: 0.07, heightFrac: 0.84, weight: 700, widthScale: 0.84 },
];

/**
 * Computes the vertical arch profile (`heightFraction`) across [0..1] for VIZZARD
 * where outer V/I and R/D sweep taller downward around a curved center hollow under ZZA.
 */
export function computeArchedLetterHeightFrac(xFrac: number): number {
  const distFromCenter = Math.min(1, Math.abs(xFrac - 0.5) * 2);
  const eased = Math.pow(distFromCenter, 1.85);
  return 0.39 + eased * 0.45;
}

/**
 * Rasterizes the sculptural arched "VIZZARD" wordmark onto an offscreen canvas so outer
 * V/I and R/D form curved pillars framing a center hollow arch beneath ZZA with zero inter-glyph bleed.
 */
export function renderArchedWordmarkCanvas(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
): void {
  ctx.clearRect(0, 0, width, height);
  const fontFamily = '"Inter", "Space Grotesk", "Segoe UI", system-ui, sans-serif';

  for (const g of ARCHED_GLYPHS) {
    const cx = g.xFrac * width;
    const topY = g.topFrac * height;
    const targetH = g.heightFrac * height;

    // Draw each glyph crisp without blur/stroke halo so counters (A, R, D) stay completely open.
    const tmp = document.createElement("canvas");
    tmp.width = 220;
    tmp.height = 220;
    const tctx = tmp.getContext("2d");
    if (!tctx) continue;

    tctx.font = `${g.weight} 152px ${fontFamily}`;
    tctx.textAlign = "center";
    tctx.textBaseline = "alphabetic";
    const metrics = tctx.measureText(g.char);
    const ascent = metrics.actualBoundingBoxAscent || 114;
    const descent = metrics.actualBoundingBoxDescent || 4;
    const inkH = Math.max(1, ascent + descent);
    const inkW = Math.max(24, metrics.width);

    const yBase = 24 + ascent;
    const grad = tctx.createLinearGradient(110 - inkW * 0.35, 24, 110 + inkW * 0.35, yBase + descent);
    grad.addColorStop(0, "rgba(255, 255, 255, 0.96)");
    grad.addColorStop(0.55, "rgba(180, 212, 255, 0.88)");
    grad.addColorStop(1, "rgba(116, 178, 224, 0.84)");

    tctx.fillStyle = grad;
    tctx.fillText(g.char, 110, yBase);

    const drawW = (inkW / inkH) * targetH * g.widthScale;
    ctx.drawImage(
      tmp,
      110 - inkW * 0.52,
      23,
      inkW * 1.04,
      inkH + 2,
      cx - drawW * 0.52,
      topY,
      drawW * 1.04,
      targetH,
    );
  }
}

export const ParticleWordmark: React.FC<{
  src?: string;
  alt?: string;
  accentHex?: string;
  theme?: "dark" | "light";
}> = ({
  src = "",
  alt = "Vizzard",
  accentHex = "#10b981",
  theme = "dark"
}) => {
  const wrapRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const materialRef = useRef<THREE.ShaderMaterial | null>(null);
  const accentRef = useRef(accentHex);
  const themeRef = useRef(theme);
  const [webglReady, setWebglReady] = useState(false);

  accentRef.current = accentHex;
  themeRef.current = theme;

  useEffect(() => {
    const mat = materialRef.current;
    if (!mat) return;
    try {
      (mat.uniforms.uAccentColor.value as THREE.Color).set(accentHex);
    } catch {
      // Keep existing uniform on malformed color
    }
    const isLight = theme === "light";
    mat.uniforms.uIsLight.value = isLight ? 1 : 0;
    const targetBlending = isLight ? THREE.NormalBlending : THREE.AdditiveBlending;
    if (mat.blending !== targetBlending) {
      mat.blending = targetBlending;
      mat.needsUpdate = true;
    }
  }, [accentHex, theme]);

  useEffect(() => {
    const wrap = wrapRef.current;
    const host = hostRef.current;
    if (!wrap || !host) return;

    let cancelled = false;
    let rafId = 0;
    let initializedParticles = false;
    let contextLostListener: ((e: Event) => void) | null = null;
    let visibilityListener: (() => void) | null = null;
    let renderer: THREE.WebGLRenderer | null = null;
    let geometry: THREE.BufferGeometry | null = null;
    let material: THREE.ShaderMaterial | null = null;
    let resizeObserver: ResizeObserver | null = null;

    let count = 0;
    let boxW = Math.max(320, wrap.clientWidth || 680);
    let boxH = Math.max(100, wrap.clientHeight || 200);
    let canvasW = boxW + BLEED_X * 2;
    let canvasH = boxH + BLEED_Y * 2;
    let camDist = (canvasH * 0.5) / Math.tan(THREE.MathUtils.degToRad(FIELD_FOV_DEG * 0.5));

    // Typed physics arrays populated after decoding the wordmark PNG.
    let homeX = new Float32Array(0);
    let homeY = new Float32Array(0);
    let homeZ = new Float32Array(0);
    let posArr = new Float32Array(0);
    let velX = new Float32Array(0);
    let velY = new Float32Array(0);
    let velZ = new Float32Array(0);
    let energyArr = new Float32Array(0);
    let zDepthArr = new Float32Array(0);
    let phaseArr = new Float32Array(0);
    let normX = new Float32Array(0);
    let normY = new Float32Array(0);

    const pointer = {
      active: false,
      x: 0,
      y: 0,
      lastX: 0,
      lastY: 0,
      speed: 0,
      ndcX: 0,
      ndcY: 0
    };

    try {
      renderer = new THREE.WebGLRenderer({
        alpha: true,
        antialias: true,
        powerPreference: "high-performance"
      });
    } catch {
      try {
        renderer = new THREE.WebGLRenderer({
          alpha: true,
          antialias: false
        });
      } catch {
        return;
      }
    }

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    renderer.setPixelRatio(dpr);
    renderer.setClearColor(0x000000, 0);
    renderer.setSize(canvasW, canvasH, false);
    renderer.domElement.style.width = "100%";
    renderer.domElement.style.height = "100%";
    renderer.domElement.style.display = "block";
    const onContextLost = (ev: Event) => {
      ev.preventDefault();
    };
    contextLostListener = onContextLost;
    renderer.domElement.addEventListener("webglcontextlost", onContextLost);
    host.replaceChildren(renderer.domElement);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(FIELD_FOV_DEG, canvasW / canvasH, 1, 4000);
    camera.position.set(0, 0, camDist);

    const cloudGroup = new THREE.Group();
    scene.add(cloudGroup);

    const recomputeHomePositions = () => {
      if (count === 0) return;
      for (let i = 0; i < count; i += 1) {
        const hx = (normX[i] - 0.5) * boxW;
        const hy = (0.5 - normY[i]) * boxH;
        const hz = (zDepthArr[i] - 0.85) * 64;
        homeX[i] = hx;
        homeY[i] = hy;
        homeZ[i] = hz;
      }
    };

    const syncMetrics = () => {
      const rect = wrap.getBoundingClientRect();
      if (rect.width < 40 || rect.height < 20) return;
      boxW = rect.width;
      boxH = rect.height;
      canvasW = boxW + BLEED_X * 2;
      canvasH = boxH + BLEED_Y * 2;
      camDist = (canvasH * 0.5) / Math.tan(THREE.MathUtils.degToRad(FIELD_FOV_DEG * 0.5));

      camera.aspect = canvasW / canvasH;
      camera.position.z = camDist;
      camera.updateProjectionMatrix();
      renderer?.setSize(canvasW, canvasH, false);
      if (material) {
        material.uniforms.uCamDist.value = camDist;
      }
      recomputeHomePositions();
    };

    const onPointerMove = (e: PointerEvent) => {
      const rect = wrap.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const cx = rect.left + rect.width * 0.5;
      const cy = rect.top + rect.height * 0.5;
      const wx = e.clientX - cx;
      const wy = -(e.clientY - cy);

      const insideField =
        Math.abs(wx) <= rect.width * 0.66 && Math.abs(wy) <= rect.height * 0.92;

      if (insideField) {
        const dx = pointer.active ? wx - pointer.x : 0;
        const dy = pointer.active ? wy - pointer.y : 0;
        pointer.speed = Math.min(48, Math.hypot(dx, dy));
        pointer.lastX = pointer.x;
        pointer.lastY = pointer.y;
        pointer.x = wx;
        pointer.y = wy;
        pointer.active = true;
      } else {
        pointer.active = false;
        pointer.speed = 0;
      }

      pointer.ndcX = THREE.MathUtils.clamp((e.clientX - cx) / (window.innerWidth * 0.5), -1, 1);
      pointer.ndcY = THREE.MathUtils.clamp((e.clientY - cy) / (window.innerHeight * 0.5), -1, 1);
    };

    const onPointerLeave = () => {
      pointer.active = false;
      pointer.speed = 0;
      pointer.ndcX = 0;
      pointer.ndcY = 0;
    };

    window.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("pointerleave", onPointerLeave);
    window.addEventListener("blur", onPointerLeave);

    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(syncMetrics);
      resizeObserver.observe(wrap);
    }

    const initParticlesFromArchedWordmark = () => {
      if (cancelled || !renderer || initializedParticles) return;
      initializedParticles = true;
      const sampleW = 920;
      const sampleH = 280;
      const off = document.createElement("canvas");
      off.width = sampleW;
      off.height = sampleH;
      const octx = off.getContext("2d");
      if (!octx) return;

      renderArchedWordmarkCanvas(octx, sampleW, sampleH);
      const imageData = octx.getImageData(0, 0, sampleW, sampleH);
      const sampled = sampleParticlesFromRgba(imageData.data, sampleW, sampleH, 4800);
      if (sampled.length === 0) return;

      count = sampled.length;
      homeX = new Float32Array(count);
      homeY = new Float32Array(count);
      homeZ = new Float32Array(count);
      posArr = new Float32Array(count * 3);
      velX = new Float32Array(count);
      velY = new Float32Array(count);
      velZ = new Float32Array(count);
      energyArr = new Float32Array(count);
      zDepthArr = new Float32Array(count);
      phaseArr = new Float32Array(count);
      normX = new Float32Array(count);
      normY = new Float32Array(count);

      const colors = new Float32Array(count * 3);
      const sizes = new Float32Array(count);

      syncMetrics();

      for (let i = 0; i < count; i += 1) {
        const p = sampled[i];
        normX[i] = p.nx;
        normY[i] = p.ny;
        zDepthArr[i] = p.z;
        phaseArr[i] = p.phase;
        sizes[i] = p.size;

        colors[i * 3] = p.r / 255;
        colors[i * 3 + 1] = p.g / 255;
        colors[i * 3 + 2] = p.b / 255;

        const hx = (p.nx - 0.5) * boxW;
        const hy = (0.5 - p.ny) * boxH;
        const hz = (p.z - 0.85) * 64;

        homeX[i] = hx;
        homeY[i] = hy;
        homeZ[i] = hz;

        // Subtle entrance coalesce from diffused 3D cloud into razor-sharp typography.
        posArr[i * 3] = hx + Math.cos(p.phase) * 18;
        posArr[i * 3 + 1] = hy + Math.sin(p.phase) * 14;
        posArr[i * 3 + 2] = hz + (p.z - 0.9) * 52;
      }

      geometry = new THREE.BufferGeometry();
      const posAttr = new THREE.BufferAttribute(posArr, 3);
      posAttr.setUsage(THREE.DynamicDrawUsage);
      const energyAttr = new THREE.BufferAttribute(energyArr, 1);
      energyAttr.setUsage(THREE.DynamicDrawUsage);

      geometry.setAttribute("position", posAttr);
      geometry.setAttribute("aColor", new THREE.BufferAttribute(colors, 3));
      geometry.setAttribute("aSize", new THREE.BufferAttribute(sizes, 1));
      geometry.setAttribute("aEnergy", energyAttr);

      const initialAccent = new THREE.Color("#10b981");
      try {
        initialAccent.set(accentRef.current);
      } catch {
        // Fallback to emerald
      }
      const isLightInit = themeRef.current === "light";

      material = new THREE.ShaderMaterial({
        uniforms: {
          uPixelRatio: { value: dpr },
          uCamDist: { value: camDist },
          uAccentColor: { value: initialAccent },
          uIsLight: { value: isLightInit ? 1 : 0 }
        },
        vertexShader: VERTEX_SHADER,
        fragmentShader: FRAGMENT_SHADER,
        transparent: true,
        depthWrite: false,
        blending: isLightInit ? THREE.NormalBlending : THREE.AdditiveBlending
      });
      materialRef.current = material;

      const points = new THREE.Points(geometry, material);
      cloudGroup.add(points);
      setWebglReady(true);

      let t = 0;
      const animate = () => {
        if (cancelled || !renderer || !geometry) return;
        if (document.hidden) {
          rafId = 0;
          return;
        }
        t += 0.016;
        pointer.speed *= 0.85;

        // Gentle 3D depth parallax tilt toward pointer across the logo stage.
        const targetRotY = pointer.ndcX * 0.095;
        const targetRotX = -pointer.ndcY * 0.068;
        cloudGroup.rotation.y += (targetRotY - cloudGroup.rotation.y) * 0.07;
        cloudGroup.rotation.x += (targetRotX - cloudGroup.rotation.x) * 0.07;

        const influenceRadius = Math.max(68, boxH * 0.46);
        const radiusSq = influenceRadius * influenceRadius;
        const speedBoost = 1 + Math.min(0.45, pointer.speed * 0.015);

        for (let i = 0; i < count; i += 1) {
          const idx3 = i * 3;
          let x = posArr[idx3];
          let y = posArr[idx3 + 1];
          let z = posArr[idx3 + 2];

          const hx = homeX[i];
          const hy = homeY[i];
          const hz = homeZ[i];
          const phase = phaseArr[i];
          const depth = zDepthArr[i];
          const flowPhase = normX[i] * 7.5 + normY[i] * 3.5;

          let vx = velX[i];
          let vy = velY[i];
          let vz = velZ[i];

          // Subtle continuous internal circulation and depth wave keeping typography sharp.
          const wave = Math.sin(t * 1.35 - flowPhase);
          const orbitX = Math.cos(t * 1.1 + phase) * 0.85 + Math.cos(t * 0.8 - flowPhase) * 0.4;
          const orbitY = Math.sin(t * 1.0 + phase * 1.1) * 0.72 + wave * 0.55;
          const orbitZ = Math.sin(t * 1.25 + phase * 0.9 - flowPhase * 0.6) * 6.5;

          const idleX = orbitX * depth;
          const idleY = orbitY * depth;
          const idleZ = orbitZ * depth;

          let targetEnergy =
            0.06 + 0.12 * (0.5 + 0.5 * Math.sin(t * 1.65 - flowPhase + phase * 0.4));

          if (pointer.active) {
            const dx = x - pointer.x;
            const dy = y - pointer.y;
            const dSq = dx * dx + dy * dy;

            if (dSq < radiusSq) {
              const dist = Math.sqrt(dSq) || 0.001;
              const falloff = 1 - dist / influenceRadius;
              const power = falloff * falloff * speedBoost;
              const nx = dx / dist;
              const ny = dy / dist;

              // Low-turbulence parting with smooth depth separation and gentle gravity drift.
              const swirlSign = Math.sin(phase) >= 0 ? 1 : -1;
              const curlX = -ny * swirlSign * 0.28;
              const curlY = nx * swirlSign * 0.28;
              const zDrift = Math.sin(phase * 2.1) * 2.4 * power * depth;

              vx += (nx * 2.85 * power + curlX * 0.9 * power) * depth;
              vy += (ny * 2.75 * power + curlY * 0.9 * power - 1.1 * falloff) * depth;
              vz += zDrift;
              targetEnergy = Math.max(targetEnergy, 0.25 + falloff * 0.6);
            }
          }

          const dispX = x - hx;
          const dispY = y - hy;
          const dispZ = z - hz;
          const disp = Math.hypot(dispX, dispY, dispZ * 0.5);

          // Soft gravity settle when drifting outside the continuous letterform orbit.
          if (disp > 6) {
            vy -= Math.min(0.22, disp * 0.004);
            targetEnergy = Math.max(targetEnergy, Math.min(0.85, disp / 95));
          }

          // Smooth spring keeping particles flowing inside their cohesive letterforms.
          const spring = pointer.active ? 0.088 : 0.11;
          vx += (hx + idleX - x) * spring;
          vy += (hy + idleY - y) * spring;
          vz += (hz + idleZ - z) * (spring * 0.9);

          vx *= 0.855;
          vy *= 0.855;
          vz *= 0.865;

          x += vx;
          y += vy;
          z += vz;

          posArr[idx3] = x;
          posArr[idx3 + 1] = y;
          posArr[idx3 + 2] = z;

          velX[i] = vx;
          velY[i] = vy;
          velZ[i] = vz;

          energyArr[i] += (targetEnergy - energyArr[i]) * 0.14;
        }

        posAttr.needsUpdate = true;
        energyAttr.needsUpdate = true;

        renderer.render(scene, camera);
        rafId = window.requestAnimationFrame(animate);
      };

      const onVisibilityChange = () => {
        if (document.hidden) {
          window.cancelAnimationFrame(rafId);
          rafId = 0;
        } else if (!cancelled && rafId === 0) {
          rafId = window.requestAnimationFrame(animate);
        }
      };
      visibilityListener = onVisibilityChange;
      document.addEventListener("visibilitychange", onVisibilityChange);
      if (!document.hidden) {
        rafId = window.requestAnimationFrame(animate);
      }
    };

    initParticlesFromArchedWordmark();

    return () => {
      cancelled = true;
      window.cancelAnimationFrame(rafId);
      if (contextLostListener && renderer) {
        renderer.domElement.removeEventListener("webglcontextlost", contextLostListener);
      }
      if (visibilityListener) {
        document.removeEventListener("visibilitychange", visibilityListener);
      }
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerleave", onPointerLeave);
      window.removeEventListener("blur", onPointerLeave);
      resizeObserver?.disconnect();
      materialRef.current = null;
      geometry?.dispose();
      material?.dispose();
      renderer?.dispose();
      host.replaceChildren();
    };
  }, [src]);

  const fallbackSvg = (
    <svg
      viewBox="0 0 920 280"
      className={webglReady ? "uxp-logo-img uxp-logo-img-hidden" : "uxp-logo-img"}
      role="img"
      aria-label={alt}
    >
      <defs>
        <linearGradient id="vz-arch-grad" x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stopColor="var(--accent-secondary)" />
          <stop offset="55%" stopColor="var(--accent)" />
          <stop offset="100%" stopColor="var(--uxp-text)" stopOpacity="0.92" />
        </linearGradient>
      </defs>
      {ARCHED_GLYPHS.map((g, idx) => (
        <text
          key={`${g.char}-${idx}`}
          x={g.xFrac * 920}
          y={g.topFrac * 280 + 185 * (g.heightFrac / 0.85)}
          textAnchor="middle"
          fill="url(#vz-arch-grad)"
          fontFamily='"Space Grotesk", "Montserrat", "Segoe UI", system-ui, sans-serif'
          fontWeight={g.weight}
          fontSize="168"
          transform={`translate(${g.xFrac * 920}, ${g.topFrac * 280}) scale(${g.widthScale}, ${g.heightFrac / 0.85}) translate(${-g.xFrac * 920}, ${-g.topFrac * 280})`}
        >
          {g.char}
        </text>
      ))}
    </svg>
  );

  return (
    <div ref={wrapRef} className="uxp-logo-wrap uxp-particle-logo" data-src={src ? "configured" : "procedural"}>
      {fallbackSvg}
      <div ref={hostRef} className="uxp-particle-canvas" aria-hidden="true" />
    </div>
  );
};
