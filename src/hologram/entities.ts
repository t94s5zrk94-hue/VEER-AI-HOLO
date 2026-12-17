import * as THREE from 'three';
import {
  createBeamConeMaterial,
  createHoloPointsMaterial,
  createLightingFlareMaterial,
  createPhotoHoloShaderMaterial,
} from './shaders';

export interface ParticleFieldState {
  count: number;
  baseAngle: Float32Array;
  baseRadius: Float32Array;
  phase: Float32Array;
  speedMul: Float32Array;
  offset: Float32Array;
  velocity: Float32Array;
  heat: Float32Array;
  positions: Float32Array;
  positionAttr: THREE.BufferAttribute;
  heatAttr: THREE.BufferAttribute;
}

export interface HologramEntityHandles {
  root: THREE.Group;
  auraGroup: THREE.Group;
  prismGroup: THREE.Group;
  lotusGroup: THREE.Group;
  photoGroup: THREE.Group;
  photoBillboard: THREE.Group; // 3D Head Pivot carrying the sculpted face + Aura cranium
  photoCore: THREE.Mesh;
  photoRings: THREE.Mesh[];
  photoVocalBars: THREE.Mesh[];
  photoMaterial: THREE.ShaderMaterial;
  pedestalGroup: THREE.Group;
  vocalBars: THREE.Mesh[];
  auraHalos: THREE.Mesh[];
  auraCore: THREE.Mesh;
  prismRings: THREE.Mesh[];
  prismSatellites: THREE.Group;
  prismCore: THREE.Mesh;
  lotusPetals: Array<{ pivot: THREE.Group; baseTilt: number; tier: number; index: number }>;
  lotusCore: THREE.Mesh;
  lotusMandala: THREE.Mesh;
  beamMaterial: THREE.ShaderMaterial;
  pointsMaterial: THREE.ShaderMaterial;
  particleState: ParticleFieldState;
  flareGroup: THREE.Group;
  flarePointLight: THREE.PointLight;
  primaryFlareMesh: THREE.Mesh;
  ghostFlareMesh: THREE.Mesh;
  primaryFlareMat: THREE.ShaderMaterial;
  ghostFlareMat: THREE.ShaderMaterial;
  pedestalGlowRing: THREE.MeshStandardMaterial;
  accentMaterial: THREE.MeshBasicMaterial;
  wireMaterial: THREE.MeshBasicMaterial;
  disposables: Array<{ dispose: () => void }>;
}

function createDialTexture(maxAnisotropy: number): THREE.CanvasTexture {
  const size = 512;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, size, size);
    const cx = size / 2;
    const cy = size / 2;

    // Fine calibrated circular projection ring markings
    ctx.strokeStyle = 'rgba(224, 242, 254, 0.55)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(cx, cy, 214, 0, Math.PI * 2);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(186, 230, 253, 0.3)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(cx, cy, 178, 0, Math.PI * 2);
    ctx.stroke();

    for (let i = 0; i < 72; i++) {
      const a = (i / 72) * Math.PI * 2;
      const major = i % 6 === 0;
      const r1 = major ? 182 : 196;
      const r2 = 212;
      ctx.strokeStyle = major
        ? 'rgba(240, 249, 255, 0.78)'
        : 'rgba(186, 230, 253, 0.35)';
      ctx.lineWidth = major ? 2.4 : 1.2;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
      ctx.lineTo(cx + Math.cos(a) * r2, cy + Math.sin(a) * r2);
      ctx.stroke();
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = maxAnisotropy;
  return tex;
}

function createContactShadowTexture(): THREE.CanvasTexture {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const grad = ctx.createRadialGradient(128, 128, 12, 128, 128, 124);
    grad.addColorStop(0, 'rgba(0, 0, 0, 0.72)');
    grad.addColorStop(0.55, 'rgba(0, 0, 0, 0.32)');
    grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function buildHologramWorld(
  holoMaterial: THREE.ShaderMaterial,
  primaryHex: string,
  coreHex: string,
  isSoftwareGl: boolean,
  maxAnisotropy: number,
): HologramEntityHandles {
  const disposables: Array<{ dispose: () => void }> = [];
  const track = <T extends { dispose: () => void }>(item: T): T => {
    disposables.push(item);
    return item;
  };

  const root = new THREE.Group();

  const wireMaterial = track(
    new THREE.MeshBasicMaterial({
      color: new THREE.Color(primaryHex),
      wireframe: true,
      transparent: true,
      opacity: 0.16,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    }),
  );

  const accentMaterial = track(
    new THREE.MeshBasicMaterial({
      color: new THREE.Color(coreHex),
      transparent: true,
      opacity: 0.92,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    }),
  );

  // =========================================================================
  // 1. GROUNDED OPTICAL PROJECTOR PEDESTAL (Composite 7-part THREE.Group)
  // =========================================================================
  const pedestalGroup = new THREE.Group();
  pedestalGroup.position.set(0, -1.35, 0);

  // Part 1: Brushed dark titanium outer emitter chassis (LatheGeometry)
  const chassisPoints = [
    new THREE.Vector2(0.0, 0.0),
    new THREE.Vector2(1.22, 0.0),
    new THREE.Vector2(1.26, 0.05),
    new THREE.Vector2(1.16, 0.16),
    new THREE.Vector2(0.96, 0.21),
    new THREE.Vector2(0.84, 0.18),
    new THREE.Vector2(0.82, 0.11),
    new THREE.Vector2(0.0, 0.11),
  ];
  const chassisGeo = track(new THREE.LatheGeometry(chassisPoints, 56));
  const chassisMat = track(
    new THREE.MeshStandardMaterial({
      color: 0x111824,
      metalness: 0.86,
      roughness: 0.26,
    }),
  );
  const chassisMesh = new THREE.Mesh(chassisGeo, chassisMat);
  chassisMesh.receiveShadow = !isSoftwareGl;
  pedestalGroup.add(chassisMesh);

  // Part 2: Matte anodized recessed baffle ring (varied roughness delta >= 0.3)
  const baffleGeo = track(new THREE.RingGeometry(0.68, 0.94, 48));
  baffleGeo.rotateX(-Math.PI / 2);
  const baffleMat = track(
    new THREE.MeshStandardMaterial({
      color: 0x090d14,
      metalness: 0.35,
      roughness: 0.68,
    }),
  );
  const baffleMesh = new THREE.Mesh(baffleGeo, baffleMat);
  baffleMesh.position.y = 0.205;
  pedestalGroup.add(baffleMesh);

  // Part 3: Calibrated optical azimuth dial decal
  const dialTex = track(createDialTexture(maxAnisotropy));
  const dialGeo = track(new THREE.PlaneGeometry(2.15, 2.15));
  dialGeo.rotateX(-Math.PI / 2);
  const dialMat = track(
    new THREE.MeshBasicMaterial({
      map: dialTex,
      color: new THREE.Color(primaryHex),
      transparent: true,
      opacity: 0.55,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    }),
  );
  const dialMesh = new THREE.Mesh(dialGeo, dialMat);
  dialMesh.position.y = 0.22;
  pedestalGroup.add(dialMesh);

  // Part 4: Emissive optical aperture ring
  const glowRingGeo = track(new THREE.TorusGeometry(0.72, 0.022, 16, 64));
  glowRingGeo.rotateX(Math.PI / 2);
  const pedestalGlowRing = track(
    new THREE.MeshStandardMaterial({
      color: new THREE.Color(primaryHex),
      emissive: new THREE.Color(primaryHex),
      emissiveIntensity: 1.8,
      roughness: 0.2,
      metalness: 0.2,
    }),
  );
  const glowRingMesh = new THREE.Mesh(glowRingGeo, pedestalGlowRing);
  glowRingMesh.position.y = 0.21;
  pedestalGroup.add(glowRingMesh);

  // Part 5: Convex optical condenser lens
  const lensGeo = track(
    new THREE.SphereGeometry(0.66, 36, 18, 0, Math.PI * 2, 0, Math.PI * 0.32),
  );
  const lensMat = track(
    new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(primaryHex),
      metalness: 0.05,
      roughness: 0.08,
      clearcoat: 1.0,
      clearcoatRoughness: 0.06,
      transparent: true,
      opacity: isSoftwareGl ? 0.35 : 0.42,
      depthWrite: false,
    }),
  );
  const lensMesh = new THREE.Mesh(lensGeo, lensMat);
  lensMesh.position.y = -0.34;
  lensMesh.renderOrder = 2;
  pedestalGroup.add(lensMesh);

  // Part 6: 4 precision machined alignment lugs
  const lugShape = new THREE.Shape();
  lugShape.moveTo(-0.08, 0);
  lugShape.lineTo(0.08, 0);
  lugShape.lineTo(0.05, 0.22);
  lugShape.lineTo(-0.05, 0.22);
  lugShape.closePath();
  const lugGeo = track(
    new THREE.ExtrudeGeometry(lugShape, {
      depth: 0.07,
      bevelEnabled: true,
      bevelThickness: 0.014,
      bevelSize: 0.014,
      bevelSegments: 2,
    }),
  );
  lugGeo.center();
  const lugMat = track(
    new THREE.MeshStandardMaterial({
      color: 0x263244,
      metalness: 0.9,
      roughness: 0.22,
    }),
  );
  for (let i = 0; i < 4; i++) {
    const angle = (i * Math.PI) / 2 + Math.PI / 4;
    const lug = new THREE.Mesh(lugGeo, lugMat);
    lug.position.set(Math.cos(angle) * 1.08, 0.14, Math.sin(angle) * 1.08);
    lug.rotation.y = -angle + Math.PI / 2;
    lug.rotation.x = 0.22;
    pedestalGroup.add(lug);
  }

  // Part 7: Grounded soft radial contact shadow
  const shadowTex = track(createContactShadowTexture());
  const shadowGeo = track(new THREE.PlaneGeometry(3.5, 3.5));
  shadowGeo.rotateX(-Math.PI / 2);
  const shadowMat = track(
    new THREE.MeshBasicMaterial({
      map: shadowTex,
      transparent: true,
      depthWrite: false,
      opacity: 0.7,
    }),
  );
  const shadowMesh = new THREE.Mesh(shadowGeo, shadowMat);
  shadowMesh.position.y = -0.02;
  pedestalGroup.add(shadowMesh);

  // Volumetric upward projection cone
  const beamGeo = track(new THREE.CylinderGeometry(1.52, 0.68, 2.55, 48, 1, true));
  const beamMaterial = track(createBeamConeMaterial(primaryHex, coreHex));
  const beamMesh = new THREE.Mesh(beamGeo, beamMaterial);
  beamMesh.position.y = 1.48;
  beamMesh.renderOrder = 1;
  pedestalGroup.add(beamMesh);

  root.add(pedestalGroup);

  // =========================================================================
  // 2. FORM A: AURA — Sculpted Holographic Humanoid AI Bust (10-part Group)
  // =========================================================================
  const auraGroup = new THREE.Group();
  auraGroup.position.set(0, 0.08, 0);

  // Sculpted humanoid head profile via LatheGeometry
  const headProfile = [
    new THREE.Vector2(0.0, -0.34),
    new THREE.Vector2(0.16, -0.32),
    new THREE.Vector2(0.28, -0.22),
    new THREE.Vector2(0.35, -0.06),
    new THREE.Vector2(0.4, 0.12),
    new THREE.Vector2(0.41, 0.34),
    new THREE.Vector2(0.37, 0.52),
    new THREE.Vector2(0.26, 0.64),
    new THREE.Vector2(0.11, 0.71),
    new THREE.Vector2(0.0, 0.73),
  ];
  const headGeo = track(new THREE.LatheGeometry(headProfile, 40));
  headGeo.scale(0.88, 1.0, 1.02); // Anatomical oval proportion
  const headMesh = new THREE.Mesh(headGeo, holoMaterial);
  headMesh.position.y = 0.24;
  auraGroup.add(headMesh);

  // Outer geodesic wireframe echo around cranium
  const headWire = new THREE.Mesh(headGeo, wireMaterial);
  headWire.position.y = 0.24;
  headWire.scale.set(1.035, 1.025, 1.035);
  auraGroup.add(headWire);

  // Sculpted neck column & collar mantle
  const torsoProfile = [
    new THREE.Vector2(0.0, -0.95),
    new THREE.Vector2(0.68, -0.92),
    new THREE.Vector2(0.76, -0.78),
    new THREE.Vector2(0.62, -0.58),
    new THREE.Vector2(0.34, -0.45),
    new THREE.Vector2(0.18, -0.36),
    new THREE.Vector2(0.16, -0.14),
    new THREE.Vector2(0.18, -0.05),
  ];
  const torsoGeo = track(new THREE.LatheGeometry(torsoProfile, 40));
  torsoGeo.scale(1.12, 1.0, 0.62); // Broader shoulder silhouette
  const torsoMesh = new THREE.Mesh(torsoGeo, holoMaterial);
  torsoMesh.position.y = 0.0;
  auraGroup.add(torsoMesh);

  const torsoWire = new THREE.Mesh(torsoGeo, wireMaterial);
  torsoWire.scale.set(1.02, 1.01, 1.03);
  auraGroup.add(torsoWire);

  // Luminous curved optic visor spanning the eye line
  const visorGeo = track(
    new THREE.CylinderGeometry(0.39, 0.37, 0.11, 32, 1, true, -Math.PI * 0.34, Math.PI * 0.68),
  );
  const visorMesh = new THREE.Mesh(visorGeo, accentMaterial);
  visorMesh.position.set(0, 0.45, 0.04);
  auraGroup.add(visorMesh);

  // Twin brow contour lines
  const browRingGeo = track(
    new THREE.TorusGeometry(0.395, 0.008, 8, 36, Math.PI * 0.72),
  );
  const browRing = new THREE.Mesh(browRingGeo, accentMaterial);
  browRing.position.set(0, 0.52, 0.04);
  browRing.rotation.x = Math.PI / 2;
  browRing.rotation.z = Math.PI * 0.14;
  auraGroup.add(browRing);

  // Audio-reactive vocal aperture: 9 curved resonant light bars along lower face
  const vocalBars: THREE.Mesh[] = [];
  const barGeo = track(new THREE.BoxGeometry(0.022, 0.065, 0.018));
  const barCount = 9;
  for (let i = 0; i < barCount; i++) {
    const t = (i / (barCount - 1)) * 2 - 1; // -1 to 1
    const angle = t * 0.56;
    const bar = new THREE.Mesh(barGeo, accentMaterial);
    const radius = 0.345;
    bar.position.set(
      Math.sin(angle) * radius,
      0.165 - Math.abs(t) * 0.018,
      Math.cos(angle) * radius + 0.02,
    );
    bar.rotation.y = angle;
    auraGroup.add(bar);
    vocalBars.push(bar);
  }

  // Inner crystalline neural core suspended inside the head
  const auraCoreGeo = track(new THREE.OctahedronGeometry(0.14, 0));
  const auraCore = new THREE.Mesh(auraCoreGeo, accentMaterial);
  auraCore.position.set(0, 0.44, 0);
  auraGroup.add(auraCore);

  // Dual floating orbital halo rings framing the bust
  const auraHalos: THREE.Mesh[] = [];
  const halo1Geo = track(new THREE.TorusGeometry(0.76, 0.01, 12, 72));
  const halo1 = new THREE.Mesh(halo1Geo, accentMaterial);
  halo1.position.set(0, 0.32, 0);
  halo1.rotation.set(Math.PI * 0.38, 0.25, 0);
  auraGroup.add(halo1);
  auraHalos.push(halo1);

  const halo2Geo = track(new THREE.TorusGeometry(0.92, 0.008, 12, 84));
  const halo2 = new THREE.Mesh(halo2Geo, holoMaterial);
  halo2.position.set(0, 0.12, 0);
  halo2.rotation.set(Math.PI * 0.56, -0.32, 0);
  auraGroup.add(halo2);
  auraHalos.push(halo2);

  root.add(auraGroup);

  // =========================================================================
  // 3. FORM B: PRISM — Articulated Harmonic Core Astrolabe (9-part Group)
  // =========================================================================
  const prismGroup = new THREE.Group();
  prismGroup.position.set(0, 0.12, 0);
  prismGroup.visible = false;

  const prismOuterGeo = track(new THREE.IcosahedronGeometry(0.46, 1));
  const prismOuter = new THREE.Mesh(prismOuterGeo, holoMaterial);
  prismGroup.add(prismOuter);

  const prismOuterWire = new THREE.Mesh(prismOuterGeo, wireMaterial);
  prismOuterWire.scale.setScalar(1.06);
  prismGroup.add(prismOuterWire);

  const prismCoreGeo = track(new THREE.OctahedronGeometry(0.22, 0));
  const prismCore = new THREE.Mesh(prismCoreGeo, accentMaterial);
  prismGroup.add(prismCore);

  const prismRings: THREE.Mesh[] = [];
  const ringRadii = [0.64, 0.8, 0.96];
  ringRadii.forEach((radius, idx) => {
    const rGeo = track(new THREE.TorusGeometry(radius, 0.018 - idx * 0.003, 14, 72));
    const rMesh = new THREE.Mesh(rGeo, idx === 0 ? accentMaterial : holoMaterial);
    rMesh.rotation.set(idx * 0.7, idx * 0.9, idx * 0.4);
    prismGroup.add(rMesh);
    prismRings.push(rMesh);
  });

  const prismSatellites = new THREE.Group();
  const satGeo = track(new THREE.CylinderGeometry(0.04, 0.04, 0.16, 6));
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    const sat = new THREE.Mesh(satGeo, accentMaterial);
    sat.position.set(Math.cos(a) * 0.86, Math.sin(a * 2) * 0.14, Math.sin(a) * 0.86);
    sat.rotation.z = Math.PI / 4;
    prismSatellites.add(sat);
  }
  prismGroup.add(prismSatellites);
  root.add(prismGroup);

  // =========================================================================
  // 4. FORM C: LOTUS — Sculpted Geometric Holographic Kamal (14-part Group)
  // =========================================================================
  const lotusGroup = new THREE.Group();
  lotusGroup.position.set(0, -0.04, 0);
  lotusGroup.visible = false;

  const petalShape = new THREE.Shape();
  petalShape.moveTo(0, 0);
  petalShape.quadraticCurveTo(0.24, 0.32, 0.15, 0.72);
  petalShape.quadraticCurveTo(0.06, 0.94, 0, 1.02);
  petalShape.quadraticCurveTo(-0.06, 0.94, -0.15, 0.72);
  petalShape.quadraticCurveTo(-0.24, 0.32, 0, 0);

  const petalGeo = track(
    new THREE.ExtrudeGeometry(petalShape, {
      depth: 0.025,
      bevelEnabled: true,
      bevelThickness: 0.012,
      bevelSize: 0.012,
      bevelSegments: 2,
    }),
  );
  petalGeo.translate(0, 0, -0.0125);

  const lotusPetals: Array<{ pivot: THREE.Group; baseTilt: number; tier: number; index: number }> = [];
  const tiers = [
    { count: 6, radius: 0.16, scale: 0.68, baseTilt: 0.36, y: 0.05 },
    { count: 8, radius: 0.24, scale: 0.86, baseTilt: 0.72, y: -0.02 },
    { count: 8, radius: 0.3, scale: 0.96, baseTilt: 1.08, y: -0.08 },
  ];

  tiers.forEach((tier, tIdx) => {
    for (let i = 0; i < tier.count; i++) {
      const a = (i / tier.count) * Math.PI * 2 + tIdx * 0.35;
      const radialHolder = new THREE.Group();
      radialHolder.rotation.y = a;

      const pivot = new THREE.Group();
      pivot.position.set(0, tier.y, tier.radius);
      pivot.rotation.x = tier.baseTilt;

      const petalMesh = new THREE.Mesh(petalGeo, holoMaterial);
      petalMesh.scale.setScalar(tier.scale);
      pivot.add(petalMesh);

      if (tIdx === 0) {
        const pWire = new THREE.Mesh(petalGeo, wireMaterial);
        pWire.scale.setScalar(tier.scale * 1.02);
        pivot.add(pWire);
      }

      radialHolder.add(pivot);
      lotusGroup.add(radialHolder);
      lotusPetals.push({ pivot, baseTilt: tier.baseTilt, tier: tIdx, index: i });
    }
  });

  const lotusCoreGeo = track(new THREE.OctahedronGeometry(0.19, 1));
  const lotusCore = new THREE.Mesh(lotusCoreGeo, accentMaterial);
  lotusCore.position.y = 0.36;
  lotusGroup.add(lotusCore);

  const mandalaGeo = track(new THREE.TorusGeometry(0.84, 0.012, 10, 64));
  mandalaGeo.rotateX(Math.PI / 2);
  const lotusMandala = new THREE.Mesh(mandalaGeo, accentMaterial);
  lotusMandala.position.y = -0.22;
  lotusGroup.add(lotusMandala);

  root.add(lotusGroup);

  // =========================================================================
  // 4B. 3D AURA-STYLE HUMAN FACE SCULPTURE BUST (Full Volumetric 3D Head + Torso)
  // =========================================================================
  const photoGroup = new THREE.Group();
  photoGroup.position.set(0, 0.08, 0);
  photoGroup.visible = false;

  // Sculpted Aura Neck & Shoulder Mantle (matches Aura bust silhouette!)
  const photoTorsoMesh = new THREE.Mesh(torsoGeo, holoMaterial);
  photoTorsoMesh.position.y = 0.0;
  photoGroup.add(photoTorsoMesh);

  const photoTorsoWire = new THREE.Mesh(torsoGeo, wireMaterial);
  photoTorsoWire.scale.set(1.025, 1.01, 1.03);
  photoGroup.add(photoTorsoWire);

  // Articulated 3D Head Pivot (nods, tilts, turns naturally while speaking & listening!)
  const photoBillboard = new THREE.Group();
  photoBillboard.position.set(0, 0.42, 0);
  photoGroup.add(photoBillboard);

  // 3D Aura Holographic Cranium Shell (backs and encloses the sculpted face so side/back views are full 3D!)
  const photoHeadBack = new THREE.Mesh(headGeo, holoMaterial);
  photoHeadBack.position.set(0, -0.18, -0.05);
  photoHeadBack.scale.set(1.02, 1.03, 0.96);
  photoBillboard.add(photoHeadBack);

  // Outer Geodesic Wireframe Echo around the 3D sculpted head (signature Aura style!)
  const photoHeadWire = new THREE.Mesh(headGeo, wireMaterial);
  photoHeadWire.position.set(0, -0.18, -0.03);
  photoHeadWire.scale.set(1.09, 1.07, 1.08);
  photoBillboard.add(photoHeadWire);

  // Inner Crystalline Aura Neural Core pulsing gently inside the cranium
  const photoCore = new THREE.Mesh(auraCoreGeo, accentMaterial);
  photoCore.position.set(0, 0.02, -0.06);
  photoCore.scale.setScalar(0.85);
  photoBillboard.add(photoCore);

  // High-Resolution 96x96 3D Vertex-Sculpted Human Face Relief Mesh (molded onto the front of the 3D head!)
  const photoMaterial = track(createPhotoHoloShaderMaterial(primaryHex, coreHex));
  const faceSegments = isSoftwareGl ? 56 : 96;
  const photoFaceGeo = track(
    new THREE.PlaneGeometry(1.16, 1.24, faceSegments, faceSegments),
  );
  const photoFaceMesh = new THREE.Mesh(photoFaceGeo, photoMaterial);
  photoFaceMesh.position.set(0, 0.03, 0.06);
  photoFaceMesh.renderOrder = 3;
  photoBillboard.add(photoFaceMesh);

  // Dual Floating Tilted Aura Halo Rings framing the 3D Human Sculpture Bust
  const photoRings: THREE.Mesh[] = [];
  const pRingGeo1 = track(new THREE.TorusGeometry(0.78, 0.011, 12, 72));
  const pRing1 = new THREE.Mesh(pRingGeo1, accentMaterial);
  pRing1.position.set(0, 0.34, 0);
  pRing1.rotation.set(Math.PI * 0.38, 0.25, 0);
  photoGroup.add(pRing1);
  photoRings.push(pRing1);

  const pRingGeo2 = track(new THREE.TorusGeometry(0.96, 0.008, 12, 84));
  const pRing2 = new THREE.Mesh(pRingGeo2, holoMaterial);
  pRing2.position.set(0, 0.12, 0);
  pRing2.rotation.set(Math.PI * 0.56, -0.32, 0);
  photoGroup.add(pRing2);
  photoRings.push(pRing2);

  // 9 Curved Audio-Reactive Vocal Resonance Bars floating along the sculpted chest collar
  const photoVocalBars: THREE.Mesh[] = [];
  const pBarGeo = track(new THREE.BoxGeometry(0.024, 0.07, 0.018));
  for (let i = 0; i < 9; i++) {
    const t = (i / 8) * 2 - 1;
    const angle = t * 0.58;
    const radius = 0.42;
    const bar = new THREE.Mesh(pBarGeo, accentMaterial);
    bar.position.set(
      Math.sin(angle) * radius,
      -0.38 - Math.abs(t) * 0.04,
      Math.cos(angle) * radius + 0.04,
    );
    bar.rotation.y = angle;
    photoGroup.add(bar);
    photoVocalBars.push(bar);
  }

  root.add(photoGroup);

  // =========================================================================
  // 5. RISING HOLOGRAPHIC LIGHT MOTES (Interactive Spring-Repulsion Particle Field)
  // =========================================================================
  const particleCount = 340;
  const baseAngle = new Float32Array(particleCount);
  const baseRadius = new Float32Array(particleCount);
  const speedMul = new Float32Array(particleCount);
  const offset = new Float32Array(particleCount * 3);
  const velocity = new Float32Array(particleCount * 3);
  const heat = new Float32Array(particleCount);
  const positions = new Float32Array(particleCount * 3);
  const scales = new Float32Array(particleCount);
  const phases = new Float32Array(particleCount);

  for (let i = 0; i < particleCount; i++) {
    const angle = Math.random() * Math.PI * 2;
    const radius = 0.28 + Math.random() * 1.15;
    const phaseVal = Math.random();
    baseAngle[i] = angle;
    baseRadius[i] = radius;
    phases[i] = phaseVal;
    speedMul[i] = 0.78 + Math.random() * 0.55;
    scales[i] = 0.52 + Math.random() * 1.38;

    const y = -1.25 + phaseVal * 2.75;
    const swayAngle = angle + phaseVal * 1.4;
    positions[i * 3] = Math.cos(swayAngle) * radius;
    positions[i * 3 + 1] = y;
    positions[i * 3 + 2] = Math.sin(swayAngle) * radius;
  }

  const pointsGeo = track(new THREE.BufferGeometry());
  const positionAttr = new THREE.BufferAttribute(positions, 3);
  positionAttr.setUsage(THREE.DynamicDrawUsage);
  const heatAttr = new THREE.BufferAttribute(heat, 1);
  heatAttr.setUsage(THREE.DynamicDrawUsage);

  pointsGeo.setAttribute('position', positionAttr);
  pointsGeo.setAttribute('aScale', new THREE.BufferAttribute(scales, 1));
  pointsGeo.setAttribute('aPhase', new THREE.BufferAttribute(phases, 1));
  pointsGeo.setAttribute('aHeat', heatAttr);

  const pointsMaterial = track(createHoloPointsMaterial(primaryHex, coreHex));
  const points = new THREE.Points(pointsGeo, pointsMaterial);
  points.frustumCulled = false;
  root.add(points);

  const particleState: ParticleFieldState = {
    count: particleCount,
    baseAngle,
    baseRadius,
    phase: phases,
    speedMul,
    offset,
    velocity,
    heat,
    positions,
    positionAttr,
    heatAttr,
  };

  // =========================================================================
  // 6. INTERACTIVE DRAG LIGHTING FLARE RIG (Dynamic PointLight + Optical Billboards)
  // =========================================================================
  const flareGroup = new THREE.Group();
  flareGroup.visible = false;

  const flarePointLight = new THREE.PointLight(new THREE.Color(primaryHex), 0, 5.8, 1.8);
  flareGroup.add(flarePointLight);

  const primaryFlareGeo = track(new THREE.PlaneGeometry(1.75, 1.75));
  const primaryFlareMat = track(createLightingFlareMaterial(primaryHex, coreHex, false));
  const primaryFlareMesh = new THREE.Mesh(primaryFlareGeo, primaryFlareMat);
  primaryFlareMesh.renderOrder = 12;
  primaryFlareMesh.frustumCulled = false;
  flareGroup.add(primaryFlareMesh);

  const ghostFlareGeo = track(new THREE.PlaneGeometry(0.95, 0.95));
  const ghostFlareMat = track(createLightingFlareMaterial(primaryHex, coreHex, true));
  const ghostFlareMesh = new THREE.Mesh(ghostFlareGeo, ghostFlareMat);
  ghostFlareMesh.renderOrder = 11;
  ghostFlareMesh.frustumCulled = false;
  flareGroup.add(ghostFlareMesh);

  root.add(flareGroup);

  return {
    root,
    auraGroup,
    prismGroup,
    lotusGroup,
    photoGroup,
    photoBillboard,
    photoCore,
    photoRings,
    photoVocalBars,
    photoMaterial,
    pedestalGroup,
    vocalBars,
    auraHalos,
    auraCore,
    prismRings,
    prismSatellites,
    prismCore,
    lotusPetals,
    lotusCore,
    lotusMandala,
    beamMaterial,
    pointsMaterial,
    particleState,
    flareGroup,
    flarePointLight,
    primaryFlareMesh,
    ghostFlareMesh,
    primaryFlareMat,
    ghostFlareMat,
    pedestalGlowRing,
    accentMaterial,
    wireMaterial,
    disposables,
  };
}
