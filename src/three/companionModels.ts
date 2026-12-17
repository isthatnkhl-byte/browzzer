import * as THREE from 'three';

export type CompanionVariant =
  | 'mira'
  | 'orin'
  | 'koda'
  | 'rhea'
  | 'typist'
  | 'vex'
  | 'sit'
  | 'custom';

export type CompanionActivity =
  | 'idle'
  | 'thinking'
  | 'searching'
  | 'reading'
  | 'typing'
  | 'waiting'
  | 'greet'
  | 'celebrate';

export type CompanionPoseMode = 'full' | 'bust';

export interface CompanionPresetMeta {
  id: CompanionVariant;
  name: string;
  tagline: string;
  accentHex: string;
}

export interface CompanionAnimationMeta {
  id: CompanionActivity;
  label: string;
}

export const COMPANION_ANIMATION_SETS: readonly CompanionAnimationMeta[] = [
  { id: 'idle', label: 'Stand' },
  { id: 'greet', label: 'Greet' },
  { id: 'thinking', label: 'Think' },
  { id: 'searching', label: 'Search' },
  { id: 'reading', label: 'Read' },
  { id: 'typing', label: 'Type' },
  { id: 'celebrate', label: 'Cheer' },
];

export const COMPANION_PRESETS: readonly CompanionPresetMeta[] = [
  { id: 'mira', name: 'Mira', tagline: 'Adaptive pilot', accentHex: '#3b82f6' },
  { id: 'orin', name: 'Orin', tagline: 'Deep strategist', accentHex: '#8b5cf6' },
  { id: 'koda', name: 'Koda', tagline: 'Web detective', accentHex: '#c26b67' },
  { id: 'rhea', name: 'Rhea', tagline: 'Page reader', accentHex: '#2f855a' },
  { id: 'typist', name: 'Byte', tagline: 'Code & forms', accentHex: '#0284c7' },
  { id: 'vex', name: 'Vex', tagline: 'Fast executor', accentHex: '#c25e4f' },
  { id: 'sit', name: 'Luma', tagline: 'Workspace mate', accentHex: '#6d5bd0' },
];

export interface CompanionRig {
  variant: CompanionVariant;
  activity: CompanionActivity;
  pose: CompanionPoseMode;
  root: THREE.Group;
  bodyGroup: THREE.Group;
  headGroup: THREE.Group;
  eyesGroup: THREE.Group;
  leftPupil: THREE.Group;
  rightPupil: THREE.Group;
  leftBrow: THREE.Object3D;
  rightBrow: THREE.Object3D;
  leftArmPivot: THREE.Group;
  rightArmPivot: THREE.Group;
  leftLegPivot: THREE.Group;
  rightLegPivot: THREE.Group;
  keyboardGroup: THREE.Group;
  keyboardKeys: THREE.InstancedMesh;
  bookGroup: THREE.Group;
  turningPagePivot: THREE.Group;
  magGroup: THREE.Group;
  lensGleam: THREE.Mesh;
  ideaSparkle: THREE.Group;
  currentYaw: number;
  currentPitch: number;
  headYaw: number;
  headPitch: number;
  blinkTimer: number;
  blinkProgress: number;
  bounceVelocity: number;
  bounceOffset: number;
  hoverAmount: number;
  baseY: number;
}

export interface BuiltCompanion {
  group: THREE.Group;
  rig: CompanionRig;
  dispose: () => void;
}

interface CompanionPalette {
  skin: number;
  body: number;
  hair: number;
  hairAlt: number;
  glasses: number;
}

const PALETTES: Record<CompanionVariant, CompanionPalette> = {
  sit: {
    skin: 0xbcb3eb,
    body: 0x7b74a8,
    hair: 0x765fb3,
    hairAlt: 0x8772c4,
    glasses: 0x5c4c8f,
  },
  typist: {
    skin: 0xa2cedc,
    body: 0x6f9cab,
    hair: 0x457d94,
    hairAlt: 0x538da3,
    glasses: 0x3e7187,
  },
  vex: {
    skin: 0xe7b698,
    body: 0xab7164,
    hair: 0xb55e54,
    hairAlt: 0xc46d62,
    glasses: 0x221b1a,
  },
  rhea: {
    skin: 0xa8d6b0,
    body: 0x6f9e7a,
    hair: 0x4d8759,
    hairAlt: 0x699e74,
    glasses: 0x5d9468,
  },
  mira: {
    skin: 0x95c8e3,
    body: 0x507d9e,
    hair: 0x4882b8,
    hairAlt: 0x5e96cc,
    glasses: 0xdff0fa,
  },
  orin: {
    skin: 0xc8a3e6,
    body: 0x7a5c9e,
    hair: 0x995bc4,
    hairAlt: 0xae72d6,
    glasses: 0x854eb0,
  },
  koda: {
    skin: 0xd99893,
    body: 0xa36e6b,
    hair: 0x8a4b49,
    hairAlt: 0x9e5956,
    glasses: 0x191717,
  },
  custom: {
    skin: 0xe3e0de,
    body: 0xdcd9d6,
    hair: 0xd7d4d1,
    hairAlt: 0xdcd9d6,
    glasses: 0xc8c4c0,
  },
};

let sharedToonGradient: THREE.DataTexture | null = null;
function getToonGradientMap(): THREE.DataTexture {
  if (sharedToonGradient) return sharedToonGradient;
  const colors = new Uint8Array([
    202, 202, 202, 255,
    228, 228, 228, 255,
    246, 246, 246, 255,
    255, 255, 255, 255,
  ]);
  sharedToonGradient = new THREE.DataTexture(colors, 4, 1, THREE.RGBAFormat);
  sharedToonGradient.minFilter = THREE.NearestFilter;
  sharedToonGradient.magFilter = THREE.NearestFilter;
  sharedToonGradient.generateMipmaps = false;
  sharedToonGradient.needsUpdate = true;
  return sharedToonGradient;
}

let sharedShadowTexture: THREE.CanvasTexture | null = null;
function getSoftShadowTexture(): THREE.CanvasTexture | null {
  if (sharedShadowTexture) return sharedShadowTexture;
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = 96;
  canvas.height = 96;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const grad = ctx.createRadialGradient(48, 48, 6, 48, 48, 44);
  grad.addColorStop(0, 'rgba(20, 20, 22, 0.22)');
  grad.addColorStop(0.6, 'rgba(20, 20, 22, 0.08)');
  grad.addColorStop(1, 'rgba(20, 20, 22, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 96, 96);
  sharedShadowTexture = new THREE.CanvasTexture(canvas);
  sharedShadowTexture.colorSpace = THREE.SRGBColorSpace;
  return sharedShadowTexture;
}

interface SharedGeos {
  shadowPlane: THREE.PlaneGeometry;
  torso: THREE.LatheGeometry;
  neck: THREE.CylinderGeometry;
  leg: THREE.LatheGeometry;
  foot: THREE.SphereGeometry;
  shoulderCap: THREE.SphereGeometry;
  arm: THREE.CapsuleGeometry;
  hand: THREE.SphereGeometry;
  thumb: THREE.CapsuleGeometry;
  head: THREE.BufferGeometry;
  ear: THREE.SphereGeometry;
  brow: THREE.BoxGeometry;
  sclera: THREE.SphereGeometry;
  pupil: THREE.SphereGeometry;
  key: THREE.BoxGeometry;
  bookCover: THREE.BoxGeometry;
  bookPage: THREE.BoxGeometry;
  bookLine: THREE.BoxGeometry;
  bookTurnPage: THREE.BoxGeometry;
  magHandle: THREE.CapsuleGeometry;
  magRing: THREE.TorusGeometry;
  magLens: THREE.CircleGeometry;
  lensGleam: THREE.PlaneGeometry;
  sparkle: THREE.OctahedronGeometry;
}

let sharedGeosCache: SharedGeos | null = null;

function createRoundedRect(w: number, h: number, r: number): THREE.Shape {
  const s = new THREE.Shape();
  const hw = w / 2;
  const hh = h / 2;
  const rad = Math.min(r, hw, hh);
  s.moveTo(-hw + rad, -hh);
  s.lineTo(hw - rad, -hh);
  s.quadraticCurveTo(hw, -hh, hw, -hh + rad);
  s.lineTo(hw, hh - rad);
  s.quadraticCurveTo(hw, hh, hw - rad, hh);
  s.lineTo(-hw + rad, hh);
  s.quadraticCurveTo(-hw, hh, -hw, hh - rad);
  s.lineTo(-hw, -hh + rad);
  s.quadraticCurveTo(-hw, -hh, -hw + rad, -hh);
  return s;
}

function createReferenceHeadGeo(): THREE.BufferGeometry {
  const geo = new THREE.SphereGeometry(0.53, 30, 24);
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    let x = pos.getX(i);
    let y = pos.getY(i);
    let z = pos.getZ(i);

    const ny = y / 0.53;
    const chinTaper = ny < -0.15 ? 1 - 0.16 * Math.pow((-ny - 0.15) / 0.85, 1.45) : 1;
    const cheekFull = 1 + 0.055 * Math.exp(-Math.pow((ny + 0.12) / 0.38, 2));
    const faceFlat = z > 0.18 ? 0.9 : 0.96;

    x *= 1.03 * chinTaper * cheekFull;
    y *= 0.95;
    z *= faceFlat;

    pos.setXYZ(i, x, y, z);
  }
  geo.computeVertexNormals();
  return geo;
}

function createReferenceTorsoGeo(): THREE.LatheGeometry {
  const pts = [
    new THREE.Vector2(0.0, -0.4),
    new THREE.Vector2(0.24, -0.39),
    new THREE.Vector2(0.3, -0.28),
    new THREE.Vector2(0.29, -0.06),
    new THREE.Vector2(0.27, 0.12),
    new THREE.Vector2(0.24, 0.24),
    new THREE.Vector2(0.15, 0.3),
    new THREE.Vector2(0.0, 0.31),
  ];
  return new THREE.LatheGeometry(pts, 24);
}

function getSharedGeos(): SharedGeos {
  if (sharedGeosCache) return sharedGeosCache;

  const bookTurnPage = new THREE.BoxGeometry(0.37, 0.014, 0.42);
  bookTurnPage.translate(0.185, 0, 0);

  sharedGeosCache = {
    shadowPlane: new THREE.PlaneGeometry(1.25, 1.25),
    torso: createReferenceTorsoGeo(),
    neck: new THREE.CylinderGeometry(0.11, 0.14, 0.16, 14),
    leg: new THREE.LatheGeometry(
      [
        new THREE.Vector2(0.0, -0.46),
        new THREE.Vector2(0.115, -0.46),
        new THREE.Vector2(0.112, -0.36),
        new THREE.Vector2(0.118, -0.18),
        new THREE.Vector2(0.132, 0.0),
        new THREE.Vector2(0.115, 0.06),
        new THREE.Vector2(0.0, 0.07),
      ],
      18
    ),
    foot: new THREE.SphereGeometry(0.112, 14, 10),
    shoulderCap: new THREE.SphereGeometry(0.095, 14, 12),
    arm: new THREE.CapsuleGeometry(0.088, 0.3, 6, 14),
    hand: new THREE.SphereGeometry(0.095, 12, 10),
    thumb: new THREE.CapsuleGeometry(0.03, 0.055, 5, 8),
    head: createReferenceHeadGeo(),
    ear: new THREE.SphereGeometry(0.125, 14, 12),
    brow: new THREE.BoxGeometry(0.145, 0.048, 0.036),
    sclera: new THREE.SphereGeometry(0.115, 18, 14),
    pupil: new THREE.SphereGeometry(0.068, 16, 12),
    key: new THREE.BoxGeometry(0.145, 0.042, 0.11),
    bookCover: new THREE.BoxGeometry(0.43, 0.028, 0.48),
    bookPage: new THREE.BoxGeometry(0.39, 0.036, 0.44),
    bookLine: new THREE.BoxGeometry(0.25, 0.008, 0.022),
    bookTurnPage,
    magHandle: new THREE.CapsuleGeometry(0.028, 0.22, 6, 10),
    magRing: new THREE.TorusGeometry(0.165, 0.032, 10, 24),
    magLens: new THREE.CircleGeometry(0.145, 20),
    lensGleam: new THREE.PlaneGeometry(0.04, 0.2),
    sparkle: new THREE.OctahedronGeometry(0.075, 0),
  };
  return sharedGeosCache;
}

const _dummy = new THREE.Object3D();
const _keyColor = new THREE.Color();
const _whiteColor = new THREE.Color(0xffffff);
const KEY_PALETTE = [0x829ab5, 0x9080b8, 0x739eb0, 0x8ea3b8, 0x7a8fa6, 0x968bc2];

function makeToonMat(hex: number, emissiveBoost = 0.08): THREE.MeshToonMaterial {
  const c = new THREE.Color(hex);
  return new THREE.MeshToonMaterial({
    color: c,
    emissive: c,
    emissiveIntensity: emissiveBoost,
    gradientMap: getToonGradientMap(),
  });
}

function createLegMesh(bodyMat: THREE.Material, geos: SharedGeos): THREE.Group {
  const grp = new THREE.Group();
  grp.add(new THREE.Mesh(geos.leg, bodyMat));
  const foot = new THREE.Mesh(geos.foot, bodyMat);
  foot.scale.set(0.98, 0.56, 1.38);
  foot.position.set(0, -0.41, 0.055);
  grp.add(foot);
  return grp;
}

function createArmPivot(
  side: -1 | 1,
  bodyMat: THREE.Material,
  handMat: THREE.Material,
  geos: SharedGeos,
  seamlessShoulder: boolean
): THREE.Group {
  const pivot = new THREE.Group();
  pivot.position.set(
    side * (seamlessShoulder ? 0.265 : 0.3),
    seamlessShoulder ? -0.115 : -0.14,
    0.02
  );

  if (seamlessShoulder) {
    const cap = new THREE.Mesh(geos.shoulderCap, bodyMat);
    cap.position.set(0, -0.02, 0);
    pivot.add(cap);
  }

  const arm = new THREE.Mesh(geos.arm, bodyMat);
  arm.position.y = -0.18;
  pivot.add(arm);

  const hand = new THREE.Mesh(geos.hand, handMat);
  hand.scale.set(0.95, 1.05, 0.65);
  hand.position.y = -0.39;
  pivot.add(hand);

  const thumb = new THREE.Mesh(geos.thumb, handMat);
  thumb.position.set(-side * 0.072, -0.36, 0.03);
  thumb.rotation.z = side * 0.62;
  pivot.add(thumb);

  return pivot;
}

function buildKeyboardProp(
  geos: SharedGeos,
  trackGeo: <T extends THREE.BufferGeometry>(g: T) => T,
  trackMat: <T extends THREE.Material>(m: T) => T
): { group: THREE.Group; keys: THREE.InstancedMesh } {
  const kb = new THREE.Group();

  const trayShape = createRoundedRect(1.12, 0.34, 0.04);
  const trayGeo = trackGeo(
    new THREE.ExtrudeGeometry(trayShape, {
      depth: 0.055,
      bevelEnabled: true,
      bevelThickness: 0.01,
      bevelSize: 0.01,
      bevelSegments: 2,
    })
  );
  trayGeo.center();
  trayGeo.rotateX(Math.PI / 2);
  const trayMat = trackMat(makeToonMat(0xb2b7bd, 0.1));
  kb.add(new THREE.Mesh(trayGeo, trayMat));

  const keyMat = trackMat(makeToonMat(0xffffff, 0.12));
  const rows = 2;
  const cols = 6;
  const keys = new THREE.InstancedMesh(geos.key, keyMat, rows * cols);
  const tmpC = new THREE.Color();

  let idx = 0;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      _dummy.position.set(-0.42 + c * 0.168, 0.044, -0.068 + r * 0.136);
      _dummy.rotation.set(0, 0, 0);
      _dummy.scale.set(1, 1, 1);
      _dummy.updateMatrix();
      keys.setMatrixAt(idx, _dummy.matrix);
      tmpC.setHex(KEY_PALETTE[(r * 3 + c) % KEY_PALETTE.length]);
      keys.setColorAt(idx, tmpC);
      idx++;
    }
  }
  keys.instanceMatrix.needsUpdate = true;
  if (keys.instanceColor) keys.instanceColor.needsUpdate = true;
  kb.add(keys);
  kb.position.set(0, -0.38, 0.39);
  kb.rotation.x = 0.28;
  return { group: kb, keys };
}

function buildBookProp(
  coverMat: THREE.Material,
  geos: SharedGeos,
  trackMat: <T extends THREE.Material>(m: T) => T
): { group: THREE.Group; turningPagePivot: THREE.Group } {
  const book = new THREE.Group();
  book.position.set(0, -0.32, 0.38);
  book.rotation.x = 0.56;

  const pageMat = trackMat(makeToonMat(0xffffff, 0.22));
  const turnPageMat = trackMat(makeToonMat(0xf4e8d8, 0.22));
  const textLineMat = trackMat(makeToonMat(0x7ca686, 0.1));

  [-1, 1].forEach((side) => {
    const cover = new THREE.Mesh(geos.bookCover, coverMat);
    cover.position.set(side * 0.195, 0, 0);
    cover.rotation.z = side * 0.26;

    const pageHolder = new THREE.Group();
    pageHolder.position.set(side * 0.185, 0.028, 0);
    pageHolder.rotation.z = side * 0.26;
    pageHolder.add(new THREE.Mesh(geos.bookPage, pageMat));

    [-0.12, -0.04, 0.04, 0.12].forEach((lz, lIdx) => {
      const line = new THREE.Mesh(geos.bookLine, textLineMat);
      line.scale.x = lIdx === 3 ? 0.65 : 1;
      line.position.set(lIdx === 3 ? -0.04 : 0, 0.021, lz);
      pageHolder.add(line);
    });

    book.add(cover, pageHolder);
  });

  const turningPagePivot = new THREE.Group();
  turningPagePivot.position.set(0, 0.048, 0);
  turningPagePivot.add(new THREE.Mesh(geos.bookTurnPage, turnPageMat));

  [-0.1, -0.02, 0.06, 0.13].forEach((lz, lIdx) => {
    const topLine = new THREE.Mesh(geos.bookLine, textLineMat);
    topLine.scale.x = lIdx === 3 ? 0.6 : 0.92;
    topLine.position.set(0.185, 0.009, lz);
    const botLine = new THREE.Mesh(geos.bookLine, textLineMat);
    botLine.scale.x = lIdx === 2 ? 0.7 : 0.92;
    botLine.position.set(0.185, -0.009, lz);
    turningPagePivot.add(topLine, botLine);
  });

  turningPagePivot.rotation.z = 0.26;
  book.add(turningPagePivot);

  return { group: book, turningPagePivot };
}

function buildMagnifyingGlassProp(
  rimMat: THREE.Material,
  geos: SharedGeos,
  trackMat: <T extends THREE.Material>(m: T) => T
): { group: THREE.Group; lensGleam: THREE.Mesh } {
  const mag = new THREE.Group();
  // Anchored in hand (-0.39 along arm); extends well forward in front of the left eye (+X)
  mag.position.set(0.06, -0.82, 0.08);
  mag.rotation.set(1.96, 0, 0.08);

  const magHandle = new THREE.Mesh(geos.magHandle, rimMat);
  magHandle.scale.set(1, 1.55, 1);
  magHandle.position.y = 0.02;

  const magRing = new THREE.Mesh(geos.magRing, rimMat);
  magRing.position.y = 0.28;

  const magLens = new THREE.Mesh(
    geos.magLens,
    trackMat(
      new THREE.MeshBasicMaterial({
        color: 0xeaf6ff,
        transparent: true,
        opacity: 0.36,
        side: THREE.DoubleSide,
      })
    )
  );
  magLens.position.y = 0.28;

  const lensGleam = new THREE.Mesh(
    geos.lensGleam,
    trackMat(
      new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.5,
        side: THREE.DoubleSide,
      })
    )
  );
  lensGleam.position.set(-0.04, 0.29, 0.006);
  lensGleam.rotation.z = -0.52;

  mag.add(magHandle, magRing, magLens, lensGleam);
  return { group: mag, lensGleam };
}

export function applyRigActivityProps(rig: CompanionRig, activity: CompanionActivity): void {
  rig.activity = activity;
  // All props stay tucked away when standing straight (idle), greet, wait, or celebrate
  rig.keyboardGroup.visible = activity === 'typing';
  rig.bookGroup.visible = activity === 'reading';
  rig.magGroup.visible = activity === 'searching';
  rig.ideaSparkle.visible = activity === 'thinking' || activity === 'celebrate';
}

export function buildCompanionRig(
  variant: CompanionVariant,
  initialActivity: CompanionActivity = 'idle',
  pose: CompanionPoseMode = 'full'
): BuiltCompanion {
  const pal = PALETTES[variant];
  const isGhost = variant === 'custom';
  const geos = getSharedGeos();

  const localGeometries: THREE.BufferGeometry[] = [];
  const materials: THREE.Material[] = [];

  const trackGeo = <T extends THREE.BufferGeometry>(g: T): T => {
    localGeometries.push(g);
    return g;
  };
  const trackMat = <T extends THREE.Material>(m: T): T => {
    materials.push(m);
    return m;
  };

  const skinMat = trackMat(makeToonMat(pal.skin, isGhost ? 0.18 : 0.12));
  const bodyMat = trackMat(makeToonMat(pal.body, isGhost ? 0.18 : 0.1));
  const hairMat = trackMat(makeToonMat(pal.hair, isGhost ? 0.18 : 0.08));
  const hairAltMat = trackMat(makeToonMat(pal.hairAlt, 0.1));
  const glassesMat = trackMat(makeToonMat(pal.glasses, 0.08));
  const whiteEyeMat = trackMat(new THREE.MeshBasicMaterial({ color: 0xffffff }));
  const darkPupilMat = trackMat(new THREE.MeshBasicMaterial({ color: 0x111111 }));

  const root = new THREE.Group();
  const bodyGroup = new THREE.Group();
  root.add(bodyGroup);

  if (pose === 'full') {
    const shadowTex = getSoftShadowTexture();
    if (shadowTex) {
      const shadowMat = trackMat(
        new THREE.MeshBasicMaterial({
          map: shadowTex,
          transparent: true,
          depthWrite: false,
        })
      );
      const shadow = new THREE.Mesh(geos.shadowPlane, shadowMat);
      shadow.rotation.x = -Math.PI / 2;
      shadow.position.y = -1.14;
      root.add(shadow);
    }
  }

  const torso = new THREE.Mesh(geos.torso, bodyMat);
  torso.position.y = -0.28;
  torso.scale.set(1.0, 1.0, 0.86);
  bodyGroup.add(torso);

  const neck = new THREE.Mesh(geos.neck, bodyMat);
  neck.position.y = 0.04;
  bodyGroup.add(neck);

  // All companions stand cleanly upright with straight legs initially
  const leftLegPivot = createLegMesh(bodyMat, geos);
  leftLegPivot.position.set(-0.14, -0.66, 0);
  leftLegPivot.rotation.set(0, 0.06, 0);

  const rightLegPivot = createLegMesh(bodyMat, geos);
  rightLegPivot.position.set(0.14, -0.66, 0);
  rightLegPivot.rotation.set(0, -0.06, 0);
  bodyGroup.add(leftLegPivot, rightLegPivot);

  const handMaterial = isGhost ? bodyMat : skinMat;
  const leftArmPivot = createArmPivot(-1, bodyMat, handMaterial, geos, !isGhost);
  const rightArmPivot = createArmPivot(1, bodyMat, handMaterial, geos, !isGhost);
  leftArmPivot.rotation.set(0.03, 0, -0.1);
  rightArmPivot.rotation.set(0.03, 0, 0.1);
  bodyGroup.add(leftArmPivot, rightArmPivot);

  const headGroup = new THREE.Group();
  headGroup.position.set(0, 0.5, 0);
  bodyGroup.add(headGroup);

  headGroup.add(new THREE.Mesh(geos.head, skinMat));

  [-1, 1].forEach((side) => {
    const ear = new THREE.Mesh(geos.ear, skinMat);
    ear.scale.set(0.68, 0.96, 0.56);
    ear.position.set(side * 0.535, -0.05, -0.01);
    headGroup.add(ear);
  });

  const eyesGroup = new THREE.Group();
  headGroup.add(eyesGroup);
  const leftPupil = new THREE.Group();
  const rightPupil = new THREE.Group();
  const leftBrow = new THREE.Mesh(geos.brow, hairMat);
  const rightBrow = new THREE.Mesh(geos.brow, hairMat);

  if (!isGhost) {
    const buildEye = (side: -1 | 1, pupilGrp: THREE.Group) => {
      const wrap = new THREE.Group();
      wrap.position.set(side * 0.195, -0.035, 0.455);
      wrap.rotation.y = side * 0.18;
      wrap.rotation.z = side * 0.08;

      const sclera = new THREE.Mesh(geos.sclera, whiteEyeMat);
      sclera.scale.set(1.06, 0.88, 0.26);
      wrap.add(sclera);

      pupilGrp.position.set(side * -0.014, 0, 0.02);
      const pupil = new THREE.Mesh(geos.pupil, darkPupilMat);
      pupil.scale.set(0.84, 1.12, 0.32);
      pupilGrp.add(pupil);

      const lidCurve = new THREE.QuadraticBezierCurve3(
        new THREE.Vector3(-0.105, 0.035, 0.024),
        new THREE.Vector3(0, 0.095, 0.032),
        new THREE.Vector3(0.105, 0.035, 0.024)
      );
      const lidGeo = trackGeo(new THREE.TubeGeometry(lidCurve, 10, 0.016, 6, false));
      wrap.add(new THREE.Mesh(lidGeo, darkPupilMat));

      wrap.add(pupilGrp);
      eyesGroup.add(wrap);
    };

    if (variant !== 'vex') {
      buildEye(-1, leftPupil);
      buildEye(1, rightPupil);
    }

    const browBaseY = variant === 'mira' || variant === 'typist' ? 0.138 : 0.115;
    leftBrow.position.set(-0.2, browBaseY, 0.465);
    leftBrow.rotation.set(0, -0.2, 0.14);
    rightBrow.position.set(0.2, browBaseY, 0.465);
    rightBrow.rotation.set(0, 0.2, -0.14);
    if (variant === 'vex') {
      leftBrow.visible = false;
      rightBrow.visible = false;
    }
    headGroup.add(leftBrow, rightBrow);

    const smileCurve = new THREE.QuadraticBezierCurve3(
      new THREE.Vector3(-0.072, -0.165, 0.468),
      new THREE.Vector3(0, -0.208, 0.482),
      new THREE.Vector3(0.072, -0.165, 0.468)
    );
    headGroup.add(
      new THREE.Mesh(trackGeo(new THREE.TubeGeometry(smileCurve, 12, 0.019, 6, false)), hairMat)
    );
  } else {
    leftBrow.visible = false;
    rightBrow.visible = false;
    headGroup.add(leftBrow, rightBrow);
  }

  const addRectGlasses = (mat: THREE.Material, slim = false) => {
    const grp = new THREE.Group();
    grp.position.set(0, -0.035, 0.495);

    const outer = slim
      ? createRoundedRect(0.26, 0.175, 0.062)
      : createRoundedRect(0.275, 0.2, 0.055);
    const hole = slim
      ? createRoundedRect(0.21, 0.125, 0.042)
      : createRoundedRect(0.195, 0.125, 0.032);
    outer.holes.push(hole);
    const frameGeo = trackGeo(
      new THREE.ExtrudeGeometry(outer, {
        depth: slim ? 0.022 : 0.028,
        bevelEnabled: true,
        bevelThickness: slim ? 0.006 : 0.008,
        bevelSize: slim ? 0.004 : 0.006,
        bevelSegments: 2,
      })
    );
    frameGeo.center();

    [-1, 1].forEach((side) => {
      const f = new THREE.Mesh(frameGeo, mat);
      f.position.set(side * 0.19, 0, 0);
      f.rotation.y = side * 0.16;
      grp.add(f);
    });
    const bridge = new THREE.Mesh(
      trackGeo(new THREE.BoxGeometry(0.11, slim ? 0.026 : 0.036, slim ? 0.022 : 0.028)),
      mat
    );
    bridge.position.set(0, 0.015, 0.008);
    grp.add(bridge);
    headGroup.add(grp);
  };

  const addRoundGlasses = (radius = 0.162, thickness = 0.028, mat: THREE.Material = glassesMat) => {
    const grp = new THREE.Group();
    grp.position.set(0, -0.03, 0.498);

    const rimGeo = trackGeo(new THREE.TorusGeometry(radius, thickness, 10, 24));
    [-1, 1].forEach((side) => {
      const r = new THREE.Mesh(rimGeo, mat);
      r.position.set(side * 0.195, 0, 0);
      r.rotation.y = side * 0.16;
      grp.add(r);
    });
    const bridge = new THREE.Mesh(trackGeo(new THREE.CapsuleGeometry(0.018, 0.075, 5, 8)), mat);
    bridge.rotation.z = Math.PI / 2;
    bridge.position.set(0, 0.01, 0.01);
    grp.add(bridge);
    headGroup.add(grp);
  };

  if (variant === 'sit') {
    const crown = new THREE.Mesh(
      trackGeo(new THREE.SphereGeometry(0.555, 30, 22, 0, Math.PI * 2, 0, Math.PI * 0.56)),
      hairMat
    );
    crown.scale.set(1.06, 0.96, 1.0);
    crown.position.set(0, 0.1, -0.07);
    crown.rotation.x = -0.36;
    headGroup.add(crown);

    const back = new THREE.Mesh(trackGeo(new THREE.SphereGeometry(0.53, 26, 20)), hairMat);
    back.scale.set(1.05, 1.16, 0.76);
    back.position.set(0, -0.1, -0.18);
    headGroup.add(back);

    const leftSwoop = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-0.08, 0.47, 0.34),
      new THREE.Vector3(-0.34, 0.38, 0.38),
      new THREE.Vector3(-0.52, 0.14, 0.2),
    ]);
    const rightSwoop = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-0.06, 0.47, 0.35),
      new THREE.Vector3(0.24, 0.41, 0.4),
      new THREE.Vector3(0.49, 0.2, 0.24),
    ]);
    headGroup.add(
      new THREE.Mesh(trackGeo(new THREE.TubeGeometry(leftSwoop, 16, 0.115, 12, false)), hairMat),
      new THREE.Mesh(trackGeo(new THREE.TubeGeometry(rightSwoop, 16, 0.12, 12, false)), hairMat)
    );

    const flareGeo = trackGeo(new THREE.SphereGeometry(0.22, 18, 14));
    [-1, 1].forEach((side) => {
      const f = new THREE.Mesh(flareGeo, hairMat);
      f.scale.set(0.86, 1.22, 0.84);
      f.position.set(side * 0.48, -0.22, -0.14);
      f.rotation.z = side * 0.24;
      headGroup.add(f);
    });
  } else if (variant === 'typist') {
    const crown = new THREE.Mesh(
      trackGeo(new THREE.SphereGeometry(0.55, 30, 22, 0, Math.PI * 2, 0, Math.PI * 0.56)),
      hairMat
    );
    crown.scale.set(1.05, 0.94, 0.98);
    crown.position.set(0, 0.11, -0.08);
    crown.rotation.x = -0.38;
    headGroup.add(crown);

    const back = new THREE.Mesh(trackGeo(new THREE.SphereGeometry(0.525, 26, 20)), hairMat);
    back.scale.set(1.04, 0.94, 0.76);
    back.position.set(0, 0.02, -0.18);
    headGroup.add(back);

    const ridgeGeo = trackGeo(new THREE.CapsuleGeometry(0.132, 0.22, 8, 14));
    const ridges: [number, number, number, number, number][] = [
      [-0.29, 0.44, 0.08, 0.14, 0.14],
      [-0.1, 0.5, 0.12, 0.04, 0.06],
      [0.11, 0.49, 0.12, -0.05, -0.05],
      [0.3, 0.42, 0.08, -0.14, -0.14],
      [0.0, 0.47, -0.12, 0.0, -0.22],
    ];
    ridges.forEach(([x, y, z, rz, rx]) => {
      const r = new THREE.Mesh(ridgeGeo, hairMat);
      r.position.set(x, y, z);
      r.rotation.set(rx, 0, rz);
      headGroup.add(r);
    });

    addRectGlasses(glassesMat, true);
  } else if (variant === 'vex') {
    const crown = new THREE.Mesh(
      trackGeo(new THREE.SphereGeometry(0.555, 30, 22, 0, Math.PI * 2, 0, Math.PI * 0.58)),
      hairMat
    );
    crown.scale.set(1.06, 0.96, 1.0);
    crown.position.set(0, 0.09, -0.07);
    crown.rotation.x = -0.34;
    headGroup.add(crown);

    const back = new THREE.Mesh(trackGeo(new THREE.SphereGeometry(0.535, 28, 20)), hairMat);
    back.scale.set(1.05, 0.98, 0.78);
    back.position.set(0, 0.0, -0.16);
    headGroup.add(back);

    const bunGeo = trackGeo(new THREE.SphereGeometry(0.205, 20, 16));
    [-1, 1].forEach((side) => {
      const bun = new THREE.Mesh(bunGeo, hairMat);
      bun.position.set(side * 0.37, 0.47, -0.02);
      headGroup.add(bun);
    });

    const leftBang = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-0.02, 0.43, 0.36),
      new THREE.Vector3(-0.22, 0.34, 0.44),
      new THREE.Vector3(-0.44, 0.16, 0.32),
      new THREE.Vector3(-0.52, -0.03, 0.1),
    ]);
    const rightBang = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0.02, 0.43, 0.36),
      new THREE.Vector3(0.22, 0.34, 0.44),
      new THREE.Vector3(0.44, 0.16, 0.32),
      new THREE.Vector3(0.52, -0.03, 0.1),
    ]);
    headGroup.add(
      new THREE.Mesh(trackGeo(new THREE.TubeGeometry(leftBang, 16, 0.125, 12, false)), hairMat),
      new THREE.Mesh(trackGeo(new THREE.TubeGeometry(rightBang, 16, 0.125, 12, false)), hairMat)
    );

    const centerPuff = new THREE.Mesh(trackGeo(new THREE.SphereGeometry(0.145, 16, 12)), hairMat);
    centerPuff.scale.set(1.15, 0.85, 0.72);
    centerPuff.position.set(0, 0.36, 0.41);
    headGroup.add(centerPuff);

    const shades = new THREE.Group();
    shades.position.set(0, -0.03, 0.495);
    const shadeGeo = trackGeo(new THREE.SphereGeometry(0.14, 18, 14));
    [-1, 1].forEach((side) => {
      const s = new THREE.Mesh(shadeGeo, glassesMat);
      s.scale.set(1.18, 0.76, 0.24);
      s.position.set(side * 0.195, 0, 0);
      s.rotation.y = side * 0.18;
      shades.add(s);
    });
    const sBridge = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.12, 0.03, 0.024)), glassesMat);
    sBridge.position.set(0, 0.02, 0.01);
    shades.add(sBridge);
    headGroup.add(shades);
  } else if (variant === 'rhea') {
    const crown = new THREE.Mesh(
      trackGeo(new THREE.SphereGeometry(0.555, 30, 22, 0, Math.PI * 2, 0, Math.PI * 0.56)),
      hairMat
    );
    crown.scale.set(1.05, 0.96, 1.0);
    crown.position.set(0, 0.1, -0.06);
    crown.rotation.x = -0.32;
    headGroup.add(crown);

    const back = new THREE.Mesh(trackGeo(new THREE.SphereGeometry(0.535, 26, 20)), hairMat);
    back.scale.set(1.04, 1.08, 0.78);
    back.position.set(0, -0.05, -0.16);
    headGroup.add(back);

    const cap = new THREE.Mesh(
      trackGeo(new THREE.SphereGeometry(0.55, 28, 18, 0, Math.PI * 2, 0, Math.PI * 0.52)),
      hairAltMat
    );
    cap.scale.set(1.03, 1.02, 1.0);
    cap.position.set(0, 0.15, -0.04);
    cap.rotation.x = -0.18;
    headGroup.add(cap);

    const curlGeo = trackGeo(new THREE.SphereGeometry(0.145, 16, 12));
    [
      [-0.44, 0.14, 0.14],
      [0.44, 0.14, 0.14],
      [-0.47, -0.06, 0.02],
      [0.47, -0.06, 0.02],
      [-0.42, -0.22, -0.08],
      [0.42, -0.22, -0.08],
      [-0.2, 0.36, 0.34],
      [0.2, 0.36, 0.34],
    ].forEach(([x, y, z]) => {
      const c = new THREE.Mesh(curlGeo, hairMat);
      c.position.set(x, y, z);
      headGroup.add(c);
    });

    addRoundGlasses(0.155, 0.024, glassesMat);
  } else if (variant === 'mira') {
    const crown = new THREE.Mesh(
      trackGeo(new THREE.SphereGeometry(0.555, 30, 22, 0, Math.PI * 2, 0, Math.PI * 0.58)),
      hairMat
    );
    crown.scale.set(1.06, 0.96, 1.0);
    crown.position.set(0, 0.08, -0.06);
    crown.rotation.x = -0.32;
    headGroup.add(crown);

    const back = new THREE.Mesh(trackGeo(new THREE.SphereGeometry(0.535, 28, 20)), hairMat);
    back.scale.set(1.05, 0.98, 0.78);
    back.position.set(0, 0.0, -0.17);
    headGroup.add(back);

    const sweepRight = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-0.22, 0.46, 0.3),
      new THREE.Vector3(0.08, 0.46, 0.42),
      new THREE.Vector3(0.38, 0.32, 0.34),
      new THREE.Vector3(0.52, 0.08, 0.12),
    ]);
    const sweepLeft = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-0.2, 0.46, 0.3),
      new THREE.Vector3(-0.42, 0.3, 0.32),
      new THREE.Vector3(-0.52, 0.06, 0.1),
    ]);
    const topWave = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-0.34, 0.38, 0.06),
      new THREE.Vector3(-0.02, 0.54, 0.14),
      new THREE.Vector3(0.34, 0.42, 0.08),
    ]);
    headGroup.add(
      new THREE.Mesh(trackGeo(new THREE.TubeGeometry(sweepRight, 16, 0.13, 12, false)), hairMat),
      new THREE.Mesh(trackGeo(new THREE.TubeGeometry(sweepLeft, 16, 0.12, 12, false)), hairMat),
      new THREE.Mesh(trackGeo(new THREE.TubeGeometry(topWave, 16, 0.125, 12, false)), hairMat)
    );

    addRectGlasses(glassesMat, true);
  } else if (variant === 'orin') {
    const backHair = new THREE.Mesh(trackGeo(new THREE.SphereGeometry(0.54, 30, 22)), hairMat);
    backHair.scale.set(1.03, 1.04, 0.86);
    backHair.position.set(0, -0.06, -0.11);
    headGroup.add(backHair);

    const beanieDome = new THREE.Mesh(
      trackGeo(new THREE.SphereGeometry(0.568, 32, 24, 0, Math.PI * 2, 0, Math.PI * 0.6)),
      hairAltMat
    );
    beanieDome.scale.set(1.04, 1.1, 1.06);
    beanieDome.position.set(0, 0.12, -0.05);
    beanieDome.rotation.x = -0.24;
    headGroup.add(beanieDome);

    const cuff = new THREE.Mesh(
      trackGeo(new THREE.TorusGeometry(0.558, 0.095, 16, 40)),
      hairAltMat
    );
    cuff.rotation.x = Math.PI / 2 - 0.24;
    cuff.position.set(0, 0.145, -0.035);
    headGroup.add(cuff);

    const waveGeo = trackGeo(new THREE.SphereGeometry(0.155, 16, 12));
    [-1, 1].forEach((side) => {
      const sideWave = new THREE.Mesh(waveGeo, hairMat);
      sideWave.scale.set(0.82, 1.18, 0.86);
      sideWave.position.set(side * 0.49, -0.14, -0.04);
      sideWave.rotation.z = side * -0.18;

      const lowerWave = new THREE.Mesh(waveGeo, hairMat);
      lowerWave.scale.set(0.92, 1.05, 0.92);
      lowerWave.position.set(side * 0.36, -0.26, -0.22);
      headGroup.add(sideWave, lowerWave);
    });

    addRoundGlasses(0.165, 0.026, glassesMat);
  } else if (variant === 'koda') {
    const crown = new THREE.Mesh(
      trackGeo(new THREE.SphereGeometry(0.555, 30, 22, 0, Math.PI * 2, 0, Math.PI * 0.55)),
      hairMat
    );
    crown.scale.set(1.06, 0.96, 1.0);
    crown.position.set(0, 0.11, -0.07);
    crown.rotation.x = -0.36;
    headGroup.add(crown);

    const back = new THREE.Mesh(trackGeo(new THREE.SphereGeometry(0.54, 28, 20)), hairMat);
    back.scale.set(1.06, 1.14, 0.8);
    back.position.set(0, -0.08, -0.16);
    headGroup.add(back);

    const leftBobSweep = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-0.02, 0.47, 0.34),
      new THREE.Vector3(-0.28, 0.39, 0.4),
      new THREE.Vector3(-0.48, 0.14, 0.24),
      new THREE.Vector3(-0.5, -0.18, 0.04),
    ]);
    const rightBobSweep = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0.02, 0.47, 0.34),
      new THREE.Vector3(0.28, 0.39, 0.4),
      new THREE.Vector3(0.48, 0.14, 0.24),
      new THREE.Vector3(0.5, -0.18, 0.04),
    ]);
    headGroup.add(
      new THREE.Mesh(trackGeo(new THREE.TubeGeometry(leftBobSweep, 18, 0.118, 12, false)), hairMat),
      new THREE.Mesh(trackGeo(new THREE.TubeGeometry(rightBobSweep, 18, 0.118, 12, false)), hairMat)
    );

    const tuckGeo = trackGeo(new THREE.SphereGeometry(0.175, 16, 12));
    [-1, 1].forEach((side) => {
      const tuck = new THREE.Mesh(tuckGeo, hairMat);
      tuck.scale.set(0.78, 1.15, 0.88);
      tuck.position.set(side * 0.47, -0.22, -0.1);
      tuck.rotation.z = side * -0.16;
      headGroup.add(tuck);
    });
  } else {
    const crown = new THREE.Mesh(
      trackGeo(new THREE.SphereGeometry(0.565, 28, 20, 0, Math.PI * 2, 0, Math.PI * 0.62)),
      hairMat
    );
    crown.scale.set(1.06, 0.98, 1.02);
    crown.position.set(0, 0.07, -0.04);
    crown.rotation.x = -0.26;
    headGroup.add(crown);

    const back = new THREE.Mesh(trackGeo(new THREE.SphereGeometry(0.53, 24, 18)), hairMat);
    back.scale.set(1.05, 1.18, 0.72);
    back.position.set(0, -0.1, -0.18);
    headGroup.add(back);

    const topBun = new THREE.Mesh(trackGeo(new THREE.SphereGeometry(0.19, 16, 12)), hairMat);
    topBun.position.set(-0.14, 0.58, 0.02);
    headGroup.add(topBun);
  }

  const builtKb = buildKeyboardProp(geos, trackGeo, trackMat);
  bodyGroup.add(builtKb.group);

  const builtBook = buildBookProp(hairAltMat, geos, trackMat);
  bodyGroup.add(builtBook.group);

  const builtMag = buildMagnifyingGlassProp(glassesMat, geos, trackMat);
  rightArmPivot.add(builtMag.group);

  const ideaSparkle = new THREE.Group();
  ideaSparkle.position.set(0.36, 0.72, 0.14);
  const sparkMesh = new THREE.Mesh(
    geos.sparkle,
    trackMat(new THREE.MeshBasicMaterial({ color: 0xf7d774 }))
  );
  sparkMesh.scale.set(0.85, 1.35, 0.85);
  ideaSparkle.add(sparkMesh);
  ideaSparkle.scale.setScalar(0.001);
  headGroup.add(ideaSparkle);

  const rig: CompanionRig = {
    variant,
    activity: initialActivity,
    pose,
    root,
    bodyGroup,
    headGroup,
    eyesGroup,
    leftPupil,
    rightPupil,
    leftBrow,
    rightBrow,
    leftArmPivot,
    rightArmPivot,
    leftLegPivot,
    rightLegPivot,
    keyboardGroup: builtKb.group,
    keyboardKeys: builtKb.keys,
    bookGroup: builtBook.group,
    turningPagePivot: builtBook.turningPagePivot,
    magGroup: builtMag.group,
    lensGleam: builtMag.lensGleam,
    ideaSparkle,
    currentYaw: 0,
    currentPitch: 0,
    headYaw: 0,
    headPitch: 0,
    blinkTimer: 1.5 + Math.random() * 2.5,
    blinkProgress: 0,
    bounceVelocity: 0,
    bounceOffset: 0,
    hoverAmount: 0,
    baseY: 0,
  };

  applyRigActivityProps(rig, initialActivity);

  const dispose = () => {
    for (const g of localGeometries) g.dispose();
    for (const m of materials) m.dispose();
  };

  return { group: root, rig, dispose };
}

export function triggerCompanionHop(rig: CompanionRig): void {
  rig.bounceVelocity = 2.65;
}

export function updateCompanionAnimation(
  rig: CompanionRig,
  elapsed: number,
  delta: number,
  pointerX: number,
  pointerY: number,
  targetDragYaw: number,
  targetDragPitch: number,
  isHovered: boolean,
  reducedMotion: boolean
): void {
  const dt = Math.min(delta, 0.05);

  rig.currentYaw = THREE.MathUtils.damp(rig.currentYaw, targetDragYaw, 8, dt);
  rig.currentPitch = THREE.MathUtils.damp(rig.currentPitch, targetDragPitch, 8, dt);
  rig.hoverAmount = THREE.MathUtils.damp(rig.hoverAmount, isHovered ? 1 : 0, 7, dt);

  rig.root.rotation.y = rig.currentYaw;
  rig.root.rotation.x = rig.currentPitch;

  if (rig.bounceOffset > 0 || rig.bounceVelocity !== 0) {
    rig.bounceOffset += rig.bounceVelocity * dt;
    rig.bounceVelocity -= 12.0 * dt;
    if (rig.bounceOffset <= 0) {
      rig.bounceOffset = 0;
      rig.bounceVelocity = 0;
    }
  }

  const mode = rig.activity;
  const idleMotionScale = reducedMotion ? 0.35 : 1;
  const phase = rig.variant.length * 1.13;
  const breathe = Math.sin(elapsed * 2.1 + phase) * idleMotionScale;
  rig.bodyGroup.position.y =
    rig.baseY + breathe * 0.018 + rig.hoverAmount * 0.024 + rig.bounceOffset;
  rig.bodyGroup.scale.setScalar(1 + rig.hoverAmount * 0.02);
  rig.bodyGroup.rotation.y = 0;

  const desiredHeadYaw = THREE.MathUtils.clamp(pointerX * 0.36, -0.4, 0.4);
  const desiredHeadPitch = THREE.MathUtils.clamp(-pointerY * 0.2, -0.22, 0.22);
  rig.headYaw = THREE.MathUtils.damp(rig.headYaw, desiredHeadYaw, 7, dt);
  rig.headPitch = THREE.MathUtils.damp(rig.headPitch, desiredHeadPitch, 7, dt);

  const baseNod = Math.sin(elapsed * 1.35 + phase) * 0.022 * idleMotionScale;

  rig.headGroup.rotation.y = rig.headYaw + Math.sin(elapsed * 0.8 + phase) * 0.03 * idleMotionScale;
  rig.headGroup.rotation.x = rig.headPitch + baseNod;
  rig.headGroup.rotation.z = Math.sin(elapsed * 1.05 + phase) * 0.02 * idleMotionScale;

  const shiftX = THREE.MathUtils.clamp(pointerX * 0.024, -0.026, 0.026);
  const shiftY = THREE.MathUtils.clamp(pointerY * 0.018, -0.02, 0.02);
  rig.leftPupil.position.x = 0.014 + shiftX;
  rig.leftPupil.position.y = shiftY;
  rig.rightPupil.position.x = -0.014 + shiftX;
  rig.rightPupil.position.y = shiftY;

  const browBaseY = rig.variant === 'mira' || rig.variant === 'typist' ? 0.138 : 0.115;
  if (rig.variant !== 'custom' && rig.variant !== 'vex') {
    rig.blinkTimer -= dt;
    if (rig.blinkTimer <= 0) {
      rig.blinkProgress += dt * 9.5;
      if (rig.blinkProgress >= Math.PI) {
        rig.blinkProgress = 0;
        rig.blinkTimer = 2.4 + Math.random() * 3.0;
      }
      rig.eyesGroup.scale.y = Math.max(0.1, 1 - Math.sin(rig.blinkProgress) * 0.9);
    } else {
      rig.eyesGroup.scale.y = 1;
    }

    const browLift = rig.hoverAmount * 0.014 + rig.bounceOffset * 0.07;
    rig.leftBrow.position.y = browBaseY + browLift;
    rig.rightBrow.position.y = browBaseY + browLift;
  }

  // Neutral straight standing targets by default
  let targetLeftArmX = 0.03;
  let targetLeftArmZ = -0.1;
  let targetRightArmX = 0.03;
  let targetRightArmY = 0;
  let targetRightArmZ = 0.1;
  let targetLeftLegX = 0;
  let targetRightLegX = 0;
  rig.rightArmPivot.rotation.order = mode === 'searching' ? 'YXZ' : 'XYZ';

  if (mode === 'typing') {
    const bustLift = rig.pose === 'bust' ? 0.15 : 0;
    const fastTempo = rig.variant === 'typist' || rig.variant === 'vex' ? 18.0 : 15.0;
    const cycle = elapsed % 2.8;
    const isBursting = cycle < 2.25;
    const enterHit =
      cycle > 2.25 && cycle < 2.7 ? Math.sin(((cycle - 2.25) / 0.45) * Math.PI) : 0;

    const leftTap = isBursting ? Math.sin(elapsed * fastTempo) : 0;
    const rightTap = isBursting ? Math.sin(elapsed * fastTempo + Math.PI * 0.92) : 0;

    targetLeftArmX = -1.08 + leftTap * 0.28 - bustLift * 0.45;
    targetLeftArmZ = 0.16 + (isBursting ? Math.sin(elapsed * 3.4) * 0.1 : 0);
    targetRightArmX = -1.08 + rightTap * 0.28 - enterHit * 0.38 - bustLift * 0.45;
    targetRightArmZ =
      -0.16 + (isBursting ? Math.cos(elapsed * 3.1) * 0.1 : 0) - enterHit * 0.14;

    rig.headGroup.rotation.x =
      rig.headPitch * 0.25 + 0.22 + Math.abs(leftTap) * 0.04 + enterHit * 0.07;
    rig.headGroup.rotation.y =
      rig.headYaw * 0.25 + (isBursting ? Math.sin(elapsed * 2.2) * 0.09 : 0.08);
    rig.leftPupil.position.y = -0.015;
    rig.rightPupil.position.y = -0.015;

    rig.keyboardGroup.position.set(
      0,
      -0.38 + bustLift + Math.sin(elapsed * 2.6) * 0.008 - enterHit * 0.028,
      0.39
    );

    const activeLeftCol = Math.floor((elapsed * 5.8) % 3);
    const activeLeftRow = Math.floor((elapsed * 2.9) % 2);
    const activeRightCol = enterHit > 0.18 ? 5 : 3 + Math.floor((elapsed * 6.2) % 3);
    const activeRightRow = enterHit > 0.18 ? 1 : Math.floor((elapsed * 3.3 + 1) % 2);

    let idx = 0;
    for (let r = 0; r < 2; r++) {
      for (let c = 0; c < 6; c++) {
        let press = 0;
        if (isBursting && c === activeLeftCol && r === activeLeftRow && leftTap > 0.12) {
          press = (leftTap - 0.12) * 0.045;
        } else if (
          ((isBursting && rightTap > 0.12) || enterHit > 0.18) &&
          c === activeRightCol &&
          r === activeRightRow
        ) {
          press = Math.max(isBursting ? rightTap - 0.12 : 0, enterHit) * 0.048;
        }

        _dummy.position.set(-0.42 + c * 0.168, 0.044 - press, -0.068 + r * 0.136);
        _dummy.rotation.set(0, 0, 0);
        _dummy.scale.set(1, 1, 1);
        _dummy.updateMatrix();
        rig.keyboardKeys.setMatrixAt(idx, _dummy.matrix);

        _keyColor.setHex(KEY_PALETTE[(r * 3 + c) % KEY_PALETTE.length]);
        if (press > 0.008) {
          _keyColor.lerp(_whiteColor, Math.min(press * 24, 0.78));
        }
        rig.keyboardKeys.setColorAt(idx, _keyColor);
        idx++;
      }
    }
    rig.keyboardKeys.instanceMatrix.needsUpdate = true;
    if (rig.keyboardKeys.instanceColor) rig.keyboardKeys.instanceColor.needsUpdate = true;
  } else if (mode === 'reading') {
    const bustLift = rig.pose === 'bust' ? 0.14 : 0;
    const cycle = elapsed % 3.2;
    const isTurning = cycle > 1.95;
    const turnT = isTurning ? (cycle - 1.95) / 1.25 : 0;
    const flipFrac = Math.min(1, turnT / 0.72);
    const flipSmooth = flipFrac * flipFrac * (3 - 2 * flipFrac);
    const returnT = turnT > 0.72 ? (turnT - 0.72) / 0.28 : 0;
    const returnSmooth = returnT * returnT * (3 - 2 * returnT);
    const handSweep = isTurning ? (turnT <= 0.72 ? flipSmooth : 1 - returnSmooth) : 0;
    const handArc = isTurning ? Math.sin(Math.min(1, turnT / 0.78) * Math.PI) : 0;

    // Head looks down into open book, scans lines, and turns right-to-left following the flipping page
    const readScan = isTurning
      ? THREE.MathUtils.lerp(0.24, -0.24, flipSmooth)
      : THREE.MathUtils.lerp(-0.22, 0.24, cycle / 1.95);

    rig.headGroup.rotation.x =
      rig.headPitch * 0.15 + 0.42 + (isTurning ? handArc * 0.045 : Math.sin(elapsed * 3.1) * 0.035);
    rig.headGroup.rotation.y = rig.headYaw * 0.15 + readScan;
    rig.headGroup.rotation.z = -handArc * 0.09 + Math.sin(elapsed * 1.4) * 0.015;
    rig.leftPupil.position.x = 0.014 + readScan * 0.075;
    rig.rightPupil.position.x = -0.014 + readScan * 0.075;
    rig.leftPupil.position.y = -0.022;
    rig.rightPupil.position.y = -0.022;

    const sway = Math.sin(elapsed * 1.8) * 0.02;
    targetLeftArmX = -1.04 + sway - bustLift * 0.45;
    targetLeftArmZ = 0.17;
    targetRightArmX = -1.04 + sway - handArc * 0.62 - bustLift * 0.45;
    targetRightArmZ = -0.17 - handSweep * 0.88;

    rig.bookGroup.position.set(0, -0.32 + bustLift + sway * 0.2, 0.38);
    rig.turningPagePivot.rotation.z = THREE.MathUtils.lerp(
      0.26,
      Math.PI - 0.26,
      isTurning ? flipSmooth : 0
    );
    rig.turningPagePivot.position.y = 0.048 + handArc * 0.038;
  } else if (mode === 'searching') {
    const scanSpeed = rig.variant === 'koda' ? 2.1 : 1.85;
    const scanT = elapsed * scanSpeed;
    // Hold lens forward in front of the left eye (+X = +0.195) and sweep horizontally right-to-left without plastering on face
    const scanX = Math.cos(scanT);
    const scanY = Math.sin(scanT * 2) * 0.035;
    const bustLift = rig.pose === 'bust' ? 0.08 : 0;

    targetRightArmX = -1.91 + scanY - bustLift * 0.25;
    targetRightArmY = 0.02 + scanX * 0.24;
    targetRightArmZ = -0.14;
    targetLeftArmX = rig.variant === 'koda' ? -0.22 : 0.04;
    targetLeftArmZ = -0.14 + Math.sin(elapsed * 1.6) * 0.04;

    rig.magGroup.rotation.set(1.91 + bustLift * 0.25, -0.02 - scanX * 0.24, 0.06);

    rig.headGroup.rotation.y = rig.headYaw * 0.15 + scanX * 0.34;
    rig.headGroup.rotation.x = rig.headPitch * 0.15 + 0.02 + scanY * 0.45;
    rig.headGroup.rotation.z = -scanX * 0.045;
    rig.leftPupil.position.x = 0.014 + scanX * 0.024;
    rig.rightPupil.position.x = -0.014 + scanX * 0.024;
    rig.lensGleam.position.x = -0.04 + scanX * 0.06;
  } else if (mode === 'thinking') {
    const cycle = elapsed % 3.6;
    const isAha = cycle > 2.55;
    const ahaEnv = isAha ? Math.sin(((cycle - 2.55) / 1.05) * Math.PI) : 0;

    targetLeftArmX = rig.variant === 'orin' ? -0.78 + Math.sin(elapsed * 1.7) * 0.04 : -0.58;
    targetLeftArmZ = rig.variant === 'orin' ? 0.72 : 0.48;
    targetRightArmX = -1.32 + (isAha ? -ahaEnv * 0.24 : Math.sin(elapsed * 5.0) * 0.065);
    targetRightArmZ = -0.52;

    rig.headGroup.rotation.z += isAha ? 0 : Math.sin(elapsed * 1.6) * 0.085;
    rig.headGroup.rotation.x += isAha
      ? Math.sin(((cycle - 2.55) / 1.05) * Math.PI * 2) * 0.12
      : 0.04;
    rig.bodyGroup.position.y += ahaEnv * 0.036;
    rig.leftBrow.position.y += ahaEnv * 0.028;
    rig.rightBrow.position.y += ahaEnv * 0.028;

    const s = Math.max(0.001, ahaEnv * 1.12);
    rig.ideaSparkle.scale.setScalar(s);
    rig.ideaSparkle.position.y = 0.68 + ahaEnv * 0.12;
    rig.ideaSparkle.rotation.y = elapsed * 4.5;
  } else if (mode === 'greet') {
    // Expressive continuous greeting wave across every companion variant
    const waveEnv = 0.65 + 0.35 * Math.sin(elapsed * 2.2);
    const waveOsc = Math.sin(elapsed * 8.5) * 0.38 * waveEnv;

    if (rig.variant === 'sit') {
      targetLeftArmZ = -2.1 - waveOsc * 0.9;
      targetLeftArmX = -0.3 - waveEnv * 0.14;
      targetRightArmZ = 2.1 + waveOsc;
      targetRightArmX = -0.3 - waveEnv * 0.14;
    } else if (rig.variant === 'koda' || rig.variant === 'vex') {
      targetLeftArmX = 0.04;
      targetLeftArmZ = -0.14;
      targetRightArmX = -0.45 - waveEnv * 0.18;
      targetRightArmZ = 2.0 + waveOsc;
    } else {
      targetLeftArmX = 0.04;
      targetLeftArmZ = -0.14 + Math.sin(elapsed * 2.0) * 0.05;
      targetRightArmZ = 2.25 + waveOsc;
      targetRightArmX = -0.32 - waveEnv * 0.14;
    }
    rig.headGroup.rotation.z += waveEnv * 0.09;
    rig.headGroup.rotation.y += Math.sin(elapsed * 4.2) * 0.08;
    rig.leftBrow.position.y += waveEnv * 0.02;
    rig.rightBrow.position.y += waveEnv * 0.02;
  } else if (mode === 'celebrate') {
    const hopCycle = Math.abs(Math.sin(elapsed * 5.6));
    rig.bodyGroup.position.y += hopCycle * 0.11;
    targetLeftArmX = -0.38;
    targetLeftArmZ = -2.32 - Math.sin(elapsed * 10) * 0.22;
    targetRightArmX = -0.38;
    targetRightArmZ = 2.32 + Math.sin(elapsed * 10) * 0.22;
    targetLeftLegX = Math.sin(elapsed * 5.6) * 0.18;
    targetRightLegX = -Math.sin(elapsed * 5.6) * 0.18;
    rig.headGroup.rotation.z += Math.sin(elapsed * 4.8) * 0.09;
    rig.leftBrow.position.y += 0.026;
    rig.rightBrow.position.y += 0.026;
    rig.ideaSparkle.scale.setScalar(0.95 + Math.sin(elapsed * 8) * 0.22);
    rig.ideaSparkle.position.y = 0.74;
    rig.ideaSparkle.rotation.y = elapsed * 5.5;
  } else if (mode === 'waiting') {
    const beckon = Math.sin(elapsed * 4.0) * 0.14;
    targetLeftArmX = 0.04;
    targetLeftArmZ = -0.14;
    targetRightArmX = -0.45 + beckon * 0.35;
    targetRightArmZ = 1.9 + beckon;
    rig.headGroup.rotation.z += 0.06 + Math.sin(elapsed * 2.0) * 0.04;
    rig.leftBrow.position.y += 0.02;
    rig.rightBrow.position.y += 0.02;
  } else {
    // Default idle: standing cleanly straight with gentle breathing and relaxed arms
    const gentleArmSway = Math.sin(elapsed * 1.4 + phase) * 0.022 * idleMotionScale;
    targetLeftArmX = 0.03;
    targetLeftArmZ = -0.1 - gentleArmSway;
    targetRightArmX = 0.03;
    targetRightArmZ = 0.1 + gentleArmSway;
  }

  const dampSpeed = mode !== 'idle' ? 18 : 11;
  rig.leftArmPivot.rotation.x = THREE.MathUtils.damp(
    rig.leftArmPivot.rotation.x,
    targetLeftArmX,
    dampSpeed,
    dt
  );
  rig.leftArmPivot.rotation.z = THREE.MathUtils.damp(
    rig.leftArmPivot.rotation.z,
    targetLeftArmZ,
    dampSpeed,
    dt
  );
  rig.rightArmPivot.rotation.x = THREE.MathUtils.damp(
    rig.rightArmPivot.rotation.x,
    targetRightArmX,
    dampSpeed,
    dt
  );
  rig.rightArmPivot.rotation.y = THREE.MathUtils.damp(
    rig.rightArmPivot.rotation.y,
    targetRightArmY,
    dampSpeed,
    dt
  );
  rig.rightArmPivot.rotation.z = THREE.MathUtils.damp(
    rig.rightArmPivot.rotation.z,
    targetRightArmZ,
    dampSpeed,
    dt
  );
  rig.leftLegPivot.rotation.x = THREE.MathUtils.damp(
    rig.leftLegPivot.rotation.x,
    targetLeftLegX,
    12,
    dt
  );
  rig.rightLegPivot.rotation.x = THREE.MathUtils.damp(
    rig.rightLegPivot.rotation.x,
    targetRightLegX,
    12,
    dt
  );
}
