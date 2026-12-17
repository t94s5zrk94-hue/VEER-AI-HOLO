import React, { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import {
  AssistantState,
  CustomHoloImage,
  HOLOGRAM_PALETTES,
  HologramForm,
  HologramPaletteId,
  ProjectionMode,
} from '../types';
import { createHologramShaderMaterial } from '../hologram/shaders';
import { buildHologramWorld, HologramEntityHandles } from '../hologram/entities';

export interface AudioTelemetry {
  level: number; // 0..1 normalized audio amplitude
  bands: number[]; // 9 spectral bands (0..1)
  isOutputActive: boolean;
}

interface HologramCanvasProps {
  form: HologramForm;
  paletteId: HologramPaletteId;
  projectionMode: ProjectionMode;
  assistantState: AssistantState;
  showPyramidGuide: boolean;
  customHoloImage: CustomHoloImage | null;
  faceDemoTrigger?: number;
  getAudioTelemetry: () => AudioTelemetry;
}

// Reusable module-scope math helpers (zero GC in render loop)
const _targetPrimary = new THREE.Color();
const _targetSecondary = new THREE.Color();
const _targetCore = new THREE.Color();
const _stageBg = new THREE.Color(0x030508);
const _pyramidBg = new THREE.Color(0x000000);
const _gestureEuler = new THREE.Euler(0, 0, 0, 'YXZ');
const _gestureQuat = new THREE.Quaternion();
const _raycaster = new THREE.Raycaster();
const _pointerNdc = new THREE.Vector2();
const _stageCenter = new THREE.Vector3(0, 0.08, 0);
const _camForward = new THREE.Vector3();
const _camRight = new THREE.Vector3();
const _camUp = new THREE.Vector3();
const _dragPlane = new THREE.Plane();
const _dragIntersect = new THREE.Vector3();
const _dragWorldTarget = new THREE.Vector3();
const _dragWorldSmooth = new THREE.Vector3(0, 0.08, 0);
const _prevDragWorld = new THREE.Vector3(0, 0.08, 0);
const _dragVelocity = new THREE.Vector3();
const _ghostFlarePos = new THREE.Vector3();

function detectSoftwareGl(): boolean {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    if (!gl) return true;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
    const gpu = String(gl.getParameter(param) ?? '');
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch {
    return true;
  }
}

export const HologramCanvas: React.FC<HologramCanvasProps> = ({
  form,
  paletteId,
  projectionMode,
  assistantState,
  showPyramidGuide,
  customHoloImage,
  faceDemoTrigger,
  getAudioTelemetry,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [webglUnavailable, setWebglUnavailable] = useState(false);
  const demoEndTimeRef = useRef(0);

  useEffect(() => {
    if (faceDemoTrigger && faceDemoTrigger > 0) {
      demoEndTimeRef.current = performance.now() + 5200;
    }
  }, [faceDemoTrigger]);

  // Store mutable React props in refs so WebGL never tears down on UI updates
  const propsRef = useRef({
    form,
    paletteId,
    projectionMode,
    assistantState,
    customHoloImage,
    getAudioTelemetry,
  });
  const materializeTriggerRef = useRef(0);
  const prevFormRef = useRef<HologramForm>(form);
  const prevPhotoUrlRef = useRef<string | null>(customHoloImage?.dataUrl ?? null);

  useEffect(() => {
    propsRef.current = {
      form,
      paletteId,
      projectionMode,
      assistantState,
      customHoloImage,
      getAudioTelemetry,
    };
    const nextPhotoUrl = customHoloImage?.dataUrl ?? null;
    if (prevFormRef.current !== form || prevPhotoUrlRef.current !== nextPhotoUrl) {
      prevFormRef.current = form;
      prevPhotoUrlRef.current = nextPhotoUrl;
      materializeTriggerRef.current = 0; // Replay hologram boot-up sweep
    }
  }, [
    form,
    paletteId,
    projectionMode,
    assistantState,
    customHoloImage,
    getAudioTelemetry,
  ]);

  useEffect(() => {
    const mountEl = containerRef.current;
    if (!mountEl) return;

    const isSoftwareGl = detectSoftwareGl();

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: !isSoftwareGl,
        powerPreference: 'high-performance',
        alpha: false,
      });
    } catch {
      setWebglUnavailable(true);
      return;
    }

    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.12;
    renderer.setPixelRatio(
      isSoftwareGl ? 1 : Math.min(window.devicePixelRatio || 1, 2),
    );
    renderer.shadowMap.enabled = !isSoftwareGl;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.setClearColor(_stageBg, 1);

    const canvas = renderer.domElement;
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.display = 'block';
    canvas.style.touchAction = 'none';
    mountEl.appendChild(canvas);

    const scene = new THREE.Scene();
    scene.background = _stageBg.clone();
    scene.fog = new THREE.FogExp2(0x030508, 0.085);

    // Studio environment reflections (PMREM RoomEnvironment)
    const pmremGenerator = new THREE.PMREMGenerator(renderer);
    const envTarget = pmremGenerator.fromScene(new RoomEnvironment(), 0.04);
    scene.environment = envTarget.texture;
    pmremGenerator.dispose();

    // Warm/cool 3-point studio lighting rig for pedestal metallic realism
    const hemiLight = new THREE.HemisphereLight(0x8ec5fc, 0x0a0f18, 0.85);
    scene.add(hemiLight);

    const keyLight = new THREE.DirectionalLight(0xfff1dc, 1.35);
    keyLight.position.set(3.2, 5.2, 4.0);
    if (!isSoftwareGl) {
      keyLight.castShadow = true;
      keyLight.shadow.mapSize.set(512, 512);
      keyLight.shadow.camera.near = 0.5;
      keyLight.shadow.camera.far = 14;
      keyLight.shadow.camera.left = -2.5;
      keyLight.shadow.camera.right = 2.5;
      keyLight.shadow.camera.top = 2.5;
      keyLight.shadow.camera.bottom = -2.5;
      keyLight.shadow.bias = -0.0005;
      keyLight.shadow.normalBias = 0.02;
    }
    scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0x38bdf8, 1.15);
    rimLight.position.set(-3.5, 2.5, -3.5);
    scene.add(rimLight);

    // Subtle floor reference horizon disk in stage mode
    const floorGeo = new THREE.CircleGeometry(7.5, 64);
    floorGeo.rotateX(-Math.PI / 2);
    const floorMat = new THREE.MeshStandardMaterial({
      color: 0x050810,
      metalness: 0.45,
      roughness: 0.72,
    });
    const floorMesh = new THREE.Mesh(floorGeo, floorMat);
    floorMesh.position.y = -1.38;
    floorMesh.receiveShadow = !isSoftwareGl;
    scene.add(floorMesh);

    // Main stage camera
    const initialW = mountEl.clientWidth || window.innerWidth;
    const initialH = mountEl.clientHeight || window.innerHeight;
    const stageCamera = new THREE.PerspectiveCamera(40, initialW / initialH, 0.1, 40);
    const updateCameraDistance = (w: number, h: number) => {
      const portrait = h > w;
      stageCamera.position.set(0, portrait ? 0.35 : 0.28, portrait ? 4.95 : 4.25);
      stageCamera.aspect = w / Math.max(1, h);
      stageCamera.updateProjectionMatrix();
    };
    updateCameraDistance(initialW, initialH);

    // OrbitControls for interactive 360-degree touch & mouse inspection
    const controls = new OrbitControls(stageCamera, canvas);
    controls.target.set(0, -0.05, 0);
    controls.enablePan = false;
    controls.enableDamping = !isSoftwareGl;
    controls.dampingFactor = 0.06;
    controls.minDistance = 2.4;
    controls.maxDistance = 7.2;
    controls.minPolarAngle = Math.PI * 0.22;
    controls.maxPolarAngle = Math.PI * 0.62;
    controls.update();

    // 4 orthogonal Pepper's Ghost Pyramid cameras (Front, Back, Left, Right)
    // Positioned so base of hologram faces center pyramid apex and head points outward
    const pyramidDist = 3.15;
    const pyramidCameras: THREE.PerspectiveCamera[] = [];

    // 0: Top viewport (Front view, head UP away from center)
    const camTop = new THREE.PerspectiveCamera(38, 1, 0.1, 20);
    camTop.position.set(0, 0.12, pyramidDist);
    camTop.up.set(0, 1, 0);
    camTop.lookAt(0, 0.08, 0);
    pyramidCameras.push(camTop);

    // 1: Bottom viewport (Back view, upside-down so head points DOWN away from center)
    const camBottom = new THREE.PerspectiveCamera(38, 1, 0.1, 20);
    camBottom.position.set(0, 0.12, -pyramidDist);
    camBottom.up.set(0, -1, 0);
    camBottom.lookAt(0, 0.08, 0);
    pyramidCameras.push(camBottom);

    // 2: Left viewport (Left view, rotated so head points LEFT away from center)
    const camLeft = new THREE.PerspectiveCamera(38, 1, 0.1, 20);
    camLeft.position.set(-pyramidDist, 0.12, 0);
    camLeft.up.set(0, 0, 1);
    camLeft.lookAt(0, 0.08, 0);
    pyramidCameras.push(camLeft);

    // 3: Right viewport (Right view, rotated so head points RIGHT away from center)
    const camRight = new THREE.PerspectiveCamera(38, 1, 0.1, 20);
    camRight.position.set(pyramidDist, 0.12, 0);
    camRight.up.set(0, 0, 1);
    camRight.lookAt(0, 0.08, 0);
    pyramidCameras.push(camRight);

    // Build holographic entity + optical emitter
    const initialPalette = HOLOGRAM_PALETTES[propsRef.current.paletteId];
    const holoMaterial = createHologramShaderMaterial(
      initialPalette.primaryHex,
      initialPalette.secondaryHex,
      initialPalette.coreHex,
    );
    const maxAnisotropy = renderer.capabilities.getMaxAnisotropy();
    const world: HologramEntityHandles = buildHologramWorld(
      holoMaterial,
      initialPalette.primaryHex,
      initialPalette.coreHex,
      isSoftwareGl,
      maxAnisotropy,
    );
    scene.add(world.root);

    world.pointsMaterial.uniforms.uPixelRatio.value = renderer.getPixelRatio();

    if (!isSoftwareGl) {
      renderer.compile(scene, stageCamera);
    }

    let width = initialW;
    let height = initialH;
    renderer.setSize(width, height, false);

    const handleResize = () => {
      if (!mountEl) return;
      width = mountEl.clientWidth || window.innerWidth;
      height = mountEl.clientHeight || window.innerHeight;
      renderer.setSize(width, height, false);
      updateCameraDistance(width, height);
      world.pointsMaterial.uniforms.uPixelRatio.value = renderer.getPixelRatio();
    };

    const resizeObserver = new ResizeObserver(handleResize);
    resizeObserver.observe(mountEl);

    let contextLost = false;
    const onContextLost = (e: Event) => {
      e.preventDefault();
      contextLost = true;
    };
    const onContextRestored = () => {
      contextLost = false;
    };
    canvas.addEventListener('webglcontextlost', onContextLost);
    canvas.addEventListener('webglcontextrestored', onContextRestored);

    // Interactive pointer-drag state for particle repulsion + lighting flares (zero OrbitControls interference)
    let isDragging = false;
    let activePointerId: number | null = null;
    let pointerNdcX = 0;
    let pointerNdcY = 0;
    let pointerNeedsInitialSnap = false;
    let dragEnergy = 0;
    let dragSpeedSmooth = 0;
    let dragAngle = 0;
    let burstImpulse = 0;

    const updatePointerNdc = (clientX: number, clientY: number) => {
      const rect = canvas.getBoundingClientRect();
      const rw = rect.width || width || 1;
      const rh = rect.height || height || 1;
      pointerNdcX = ((clientX - rect.left) / rw) * 2 - 1;
      pointerNdcY = -((clientY - rect.top) / rh) * 2 + 1;
    };

    const onPointerDown = (e: PointerEvent) => {
      if (propsRef.current.projectionMode === 'pyramid') return;
      activePointerId = e.pointerId;
      updatePointerNdc(e.clientX, e.clientY);
      isDragging = true;
      pointerNeedsInitialSnap = true;
      burstImpulse = 1.0;
    };

    const onPointerMove = (e: PointerEvent) => {
      if (!isDragging) return;
      if (activePointerId !== null && e.pointerId !== activePointerId) return;
      if (propsRef.current.projectionMode === 'pyramid') {
        isDragging = false;
        activePointerId = null;
        return;
      }
      updatePointerNdc(e.clientX, e.clientY);
    };

    const onPointerEnd = (e: PointerEvent) => {
      if (e.type !== 'pointerleave' && activePointerId !== null && e.pointerId !== activePointerId) {
        return;
      }
      isDragging = false;
      activePointerId = null;
    };

    canvas.addEventListener('pointerdown', onPointerDown, { passive: true });
    canvas.addEventListener('pointermove', onPointerMove, { passive: true });
    canvas.addEventListener('pointerup', onPointerEnd, { passive: true });
    canvas.addEventListener('pointercancel', onPointerEnd, { passive: true });
    canvas.addEventListener('pointerleave', onPointerEnd, { passive: true });

    let frameId = 0;
    let disposed = false;
    let lastTime = performance.now();
    let elapsed = 0;
    let smoothAudio = 0;
    let smoothSpeaking = 0;
    let smoothListening = 0;
    let smoothMouthOpen = 0;
    let smoothMouthWide = 0;
    let smoothSmile = 0;
    let smoothNodX = 0;
    let smoothTurnY = 0;
    let smoothTiltZ = 0;
    let nextBlinkAt = 2.2;
    let blinkProgress = -1; // -1 = not blinking, 0..1 = active blink cycle
    let loadedPhotoUrl: string | null = null;
    let activePhotoTexture: THREE.Texture | null = null;

    const syncCustomPhotoTexture = (nextUrl: string | null) => {
      if (nextUrl === loadedPhotoUrl) return;
      loadedPhotoUrl = nextUrl;

      if (!nextUrl) {
        world.photoMaterial.uniforms.uTexture.value = null;
        world.photoMaterial.uniforms.uHasTexture.value = 0;
        if (activePhotoTexture) {
          activePhotoTexture.dispose();
          activePhotoTexture = null;
        }
        return;
      }

      const img = new Image();
      img.onload = () => {
        if (disposed || loadedPhotoUrl !== nextUrl) return;
        const tex = new THREE.Texture(img);
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.minFilter = THREE.LinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.generateMipmaps = false;
        tex.anisotropy = maxAnisotropy;
        tex.needsUpdate = true;

        if (activePhotoTexture) {
          activePhotoTexture.dispose();
        }
        activePhotoTexture = tex;
        world.photoMaterial.uniforms.uTexture.value = tex;
        world.photoMaterial.uniforms.uHasTexture.value = 1;
      };
      img.src = nextUrl;
    };

    const afterDraw = (cb: () => void) => {
      const gl = renderer.getContext() as WebGL2RenderingContext;
      if (typeof gl.fenceSync === 'function') {
        const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        gl.flush();
        const poll = () => {
          if (disposed) return;
          const status = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
          if (status === gl.UNSIGNALED) {
            frameId = window.setTimeout(poll, 5);
          } else {
            if (sync) gl.deleteSync(sync);
            frameId = window.setTimeout(cb, 80);
          }
        };
        frameId = window.setTimeout(poll, 5);
      } else {
        frameId = window.setTimeout(cb, 90);
      }
    };

    const tick = () => {
      if (disposed) return;

      const now = performance.now();
      const delta = Math.min((now - lastTime) / 1000, 0.1);
      lastTime = now;
      elapsed += delta;

      if (!contextLost) {
        const {
          form: activeForm,
          paletteId: activePaletteId,
          projectionMode: activeProjection,
          assistantState: activeState,
          customHoloImage: activePhoto,
          getAudioTelemetry: sampleAudio,
        } = propsRef.current;

        syncCustomPhotoTexture(activePhoto?.dataUrl ?? null);

        const telemetry = sampleAudio();
        const isSpeaking =
          activeState === 'speaking' || telemetry.isOutputActive;
        const isListening = activeState === 'listening';
        const isThinking =
          activeState === 'thinking' || activeState === 'connecting';

        // Smooth frame-rate independent audio & state damping
        const targetAudio = Math.min(
          1,
          telemetry.level + (isThinking ? 0.18 + Math.sin(elapsed * 6) * 0.08 : 0),
        );
        smoothAudio = THREE.MathUtils.damp(smoothAudio, targetAudio, 12, delta);
        smoothSpeaking = THREE.MathUtils.damp(
          smoothSpeaking,
          isSpeaking ? 1 : 0,
          7,
          delta,
        );
        smoothListening = THREE.MathUtils.damp(
          smoothListening,
          isListening ? 1 : 0,
          7,
          delta,
        );

        // Smooth bottom-to-top holographic materialization sweep
        materializeTriggerRef.current = THREE.MathUtils.damp(
          materializeTriggerRef.current,
          1.18,
          2.8,
          delta,
        );

        // Smooth palette transition
        const palette = HOLOGRAM_PALETTES[activePaletteId];
        _targetPrimary.set(palette.primaryHex);
        _targetSecondary.set(palette.secondaryHex);
        _targetCore.set(palette.coreHex);

        const uColor = holoMaterial.uniforms.uColor.value as THREE.Color;
        const uSecondary = holoMaterial.uniforms.uSecondaryColor.value as THREE.Color;
        const uCore = holoMaterial.uniforms.uCoreColor.value as THREE.Color;

        const colorLerp = 1 - Math.exp(-6 * delta);
        uColor.lerp(_targetPrimary, colorLerp);
        uSecondary.lerp(_targetSecondary, colorLerp);
        uCore.lerp(_targetCore, colorLerp);

        (world.beamMaterial.uniforms.uColor.value as THREE.Color).copy(uColor);
        (world.beamMaterial.uniforms.uCoreColor.value as THREE.Color).copy(uCore);
        (world.pointsMaterial.uniforms.uColor.value as THREE.Color).copy(uColor);
        (world.pointsMaterial.uniforms.uCoreColor.value as THREE.Color).copy(uCore);
        (world.primaryFlareMat.uniforms.uColor.value as THREE.Color).copy(uColor);
        (world.primaryFlareMat.uniforms.uCoreColor.value as THREE.Color).copy(uCore);
        (world.ghostFlareMat.uniforms.uColor.value as THREE.Color).copy(uColor);
        (world.ghostFlareMat.uniforms.uCoreColor.value as THREE.Color).copy(uCore);
        world.flarePointLight.color.copy(uCore);
        (world.photoMaterial.uniforms.uColor.value as THREE.Color).copy(uColor);
        (world.photoMaterial.uniforms.uCoreColor.value as THREE.Color).copy(uCore);
        world.wireMaterial.color.copy(uColor);
        world.accentMaterial.color.copy(uCore);
        world.pedestalGlowRing.color.copy(uColor);
        world.pedestalGlowRing.emissive.copy(uColor);
        world.pedestalGlowRing.emissiveIntensity = 1.45 + smoothAudio * 1.65;
        rimLight.color.copy(uColor);

        // Update shader uniforms
        holoMaterial.uniforms.uTime.value = elapsed;
        holoMaterial.uniforms.uAudioLevel.value = smoothAudio;
        holoMaterial.uniforms.uSpeaking.value = smoothSpeaking;
        holoMaterial.uniforms.uListening.value = smoothListening;
        holoMaterial.uniforms.uMaterialize.value = materializeTriggerRef.current;

        world.photoMaterial.uniforms.uTime.value = elapsed;
        world.photoMaterial.uniforms.uAudioLevel.value = smoothAudio;
        world.photoMaterial.uniforms.uSpeaking.value = smoothSpeaking;
        world.photoMaterial.uniforms.uListening.value = smoothListening;
        world.photoMaterial.uniforms.uMaterialize.value = materializeTriggerRef.current;
        world.photoMaterial.uniforms.uHoloTint.value = THREE.MathUtils.damp(
          world.photoMaterial.uniforms.uHoloTint.value as number,
          activePhoto?.effect === 'holo' ? 1 : 0,
          8,
          delta,
        );

        // Real-Time 3D Talking Human Sculpture Animation State
        const rig = activePhoto?.faceRig;
        const talkingOn =
          activePhoto?.talkingEnabled !== false &&
          Boolean(activePhoto?.dataUrl) &&
          Boolean(rig && rig.hasFace);

        const isDemoActive = talkingOn && now < demoEndTimeRef.current;
        const effectiveSpeaking = isSpeaking || isDemoActive;

        world.photoMaterial.uniforms.uFaceActive.value = talkingOn ? 1 : 0;
        if (rig) {
          (world.photoMaterial.uniforms.uLeftEye.value as THREE.Vector2).set(
            rig.leftEye.x,
            rig.leftEye.y,
          );
          (world.photoMaterial.uniforms.uRightEye.value as THREE.Vector2).set(
            rig.rightEye.x,
            rig.rightEye.y,
          );
          world.photoMaterial.uniforms.uEyeRadius.value = rig.eyeRadius;
          (world.photoMaterial.uniforms.uMouthCenter.value as THREE.Vector2).set(
            rig.mouthCenter.x,
            rig.mouthCenter.y,
          );
          (world.photoMaterial.uniforms.uMouthSize.value as THREE.Vector2).set(
            rig.mouthWidth,
            rig.mouthHeight,
          );
          world.photoMaterial.uniforms.uChinY.value = rig.chinY;
          (world.photoMaterial.uniforms.uHeadCenter.value as THREE.Vector2).set(
            rig.headCenter.x,
            rig.headCenter.y,
          );
        }

        // Natural human eye-blink cycle (every 2.4 - 4.4s; faster during live demo so user immediately sees it!)
        if (isDemoActive && nextBlinkAt > elapsed + 1.35) {
          nextBlinkAt = elapsed + 0.65;
        }
        if (elapsed >= nextBlinkAt && blinkProgress < 0) {
          blinkProgress = 0;
          const isDouble = Math.random() < 0.16;
          nextBlinkAt =
            elapsed +
            (isDemoActive
              ? 1.55
              : isDouble
                ? 0.36
                : 2.4 + Math.random() * 2.1);
        }
        let blinkVal = 0;
        if (blinkProgress >= 0) {
          blinkProgress += delta / 0.19;
          if (blinkProgress >= 1) {
            blinkProgress = -1;
            blinkVal = 0;
          } else {
            blinkVal = Math.pow(Math.sin(blinkProgress * Math.PI), 0.78);
          }
        }

        // Phoneme-aware 3D lip-sync driven ONLY when Veer is speaking (or during 1-tap Test Demo)
        const bands = telemetry.bands;
        const lowFormant = ((bands[1] ?? 0) + (bands[2] ?? 0) + (bands[3] ?? 0)) / 3;
        const highFormant = ((bands[5] ?? 0) + (bands[6] ?? 0) + (bands[7] ?? 0)) / 3;
        const syllableRipple =
          0.52 +
          0.48 * Math.abs(Math.sin(elapsed * 11.5 + Math.cos(elapsed * 4.8)));
        const demoSpeechEnv = isDemoActive
          ? 0.35 +
            0.62 *
              Math.abs(Math.sin(elapsed * 8.4)) *
              (0.65 + 0.35 * Math.sin(elapsed * 3.1))
          : 0;
        const speakingEnergy = effectiveSpeaking
          ? Math.max(
              demoSpeechEnv,
              telemetry.level * 1.45,
              lowFormant * 1.55,
              0.22 * syllableRipple,
            )
          : 0;
        const targetMouthOpen = talkingOn
          ? Math.min(0.98, speakingEnergy * (0.76 + syllableRipple * 0.36))
          : 0;
        const targetMouthWide =
          talkingOn && effectiveSpeaking
            ? isDemoActive
              ? Math.sin(elapsed * 5.6) * 0.38
              : THREE.MathUtils.clamp((highFormant - lowFormant) * 1.45, -0.48, 0.48)
            : 0;
        const targetSmile = talkingOn
          ? effectiveSpeaking
            ? 0.28 + smoothAudio * 0.18
            : isListening
              ? 0.36 + Math.sin(elapsed * 0.9) * 0.06
              : 0.16
          : 0;

        smoothMouthOpen = THREE.MathUtils.damp(smoothMouthOpen, targetMouthOpen, 20, delta);
        smoothMouthWide = THREE.MathUtils.damp(smoothMouthWide, targetMouthWide, 14, delta);
        smoothSmile = THREE.MathUtils.damp(smoothSmile, targetSmile, 5, delta);

        const breathWave = Math.sin(elapsed * 1.75) * 0.5 + 0.5;
        const gazeX = talkingOn
          ? isSpeaking
            ? Math.sin(elapsed * 1.4) * 0.18
            : Math.sin(elapsed * 0.7) * 0.45
          : 0;
        const gazeY = talkingOn
          ? isThinking
            ? 0.35 + Math.sin(elapsed * 1.1) * 0.12
            : Math.cos(elapsed * 0.55) * 0.14
          : 0;

        world.photoMaterial.uniforms.uMouthOpen.value = smoothMouthOpen;
        world.photoMaterial.uniforms.uMouthWide.value = smoothMouthWide;
        world.photoMaterial.uniforms.uBlink.value = talkingOn ? blinkVal : 0;
        world.photoMaterial.uniforms.uSmile.value = smoothSmile;
        world.photoMaterial.uniforms.uBreath.value = talkingOn ? breathWave : 0;
        (world.photoMaterial.uniforms.uGazeOffset.value as THREE.Vector2).set(
          gazeX,
          gazeY,
        );

        // Conversational 3D human head gestures (micro-nods, attentive tilt, speaking emphasis)
        const targetNodX = talkingOn
          ? isSpeaking
            ? Math.sin(elapsed * 3.8) * 0.045 + smoothMouthOpen * 0.055
            : isListening
              ? Math.sin(elapsed * 1.9) * 0.028 * (0.4 + smoothAudio * 1.8)
              : Math.sin(elapsed * 0.85) * 0.015
          : 0;
        const targetTurnY = talkingOn
          ? isSpeaking
            ? Math.sin(elapsed * 1.65) * 0.075
            : isThinking
              ? Math.sin(elapsed * 0.9) * 0.09
              : Math.sin(elapsed * 0.55) * 0.04
          : 0;
        const targetTiltZ = talkingOn
          ? isSpeaking
            ? Math.cos(elapsed * 1.35) * 0.045
            : isListening
              ? 0.032 + Math.sin(elapsed * 0.7) * 0.018
              : Math.sin(elapsed * 0.48) * 0.018
          : 0;

        smoothNodX = THREE.MathUtils.damp(smoothNodX, targetNodX, 7, delta);
        smoothTurnY = THREE.MathUtils.damp(smoothTurnY, targetTurnY, 5, delta);
        smoothTiltZ = THREE.MathUtils.damp(smoothTiltZ, targetTiltZ, 5, delta);
        _gestureEuler.set(smoothNodX, smoothTurnY, smoothTiltZ);
        _gestureQuat.setFromEuler(_gestureEuler);

        world.beamMaterial.uniforms.uTime.value = elapsed;
        world.beamMaterial.uniforms.uAudioLevel.value = smoothAudio;
        world.pointsMaterial.uniforms.uTime.value = elapsed;
        world.pointsMaterial.uniforms.uAudioLevel.value = smoothAudio;

        // =====================================================================
        // INTERACTIVE MOUSE-DRAG PARTICLE REPULSION & STAGE LIGHTING FLARE
        // =====================================================================
        if (activeProjection === 'pyramid') {
          isDragging = false;
          activePointerId = null;
          dragEnergy = 0;
          dragSpeedSmooth = 0;
          burstImpulse = 0;
        } else {
          stageCamera.getWorldDirection(_camForward);
          _dragPlane.setFromNormalAndCoplanarPoint(_camForward, _stageCenter);

          if (isDragging) {
            _pointerNdc.set(pointerNdcX, pointerNdcY);
            _raycaster.setFromCamera(_pointerNdc, stageCamera);
            if (_raycaster.ray.intersectPlane(_dragPlane, _dragIntersect)) {
              _dragWorldTarget.copy(_dragIntersect);
              _dragWorldTarget.y = THREE.MathUtils.clamp(_dragWorldTarget.y, -1.2, 1.55);
              const radialSq =
                _dragWorldTarget.x * _dragWorldTarget.x +
                _dragWorldTarget.z * _dragWorldTarget.z;
              const maxRadius = 2.9;
              if (radialSq > maxRadius * maxRadius) {
                const invLen = maxRadius / Math.sqrt(radialSq);
                _dragWorldTarget.x *= invLen;
                _dragWorldTarget.z *= invLen;
              }

              if (pointerNeedsInitialSnap) {
                _dragWorldSmooth.copy(_dragWorldTarget);
                _prevDragWorld.copy(_dragWorldTarget);
                pointerNeedsInitialSnap = false;
              } else {
                _prevDragWorld.copy(_dragWorldSmooth);
                const followLerp = 1 - Math.exp(-26 * delta);
                _dragWorldSmooth.lerp(_dragWorldTarget, followLerp);
              }

              const invDt = 1 / Math.max(delta, 0.008);
              _dragVelocity
                .subVectors(_dragWorldSmooth, _prevDragWorld)
                .multiplyScalar(invDt);

              _camRight.setFromMatrixColumn(stageCamera.matrixWorld, 0);
              _camUp.setFromMatrixColumn(stageCamera.matrixWorld, 1);
              const vxScreen = _dragVelocity.dot(_camRight);
              const vyScreen = _dragVelocity.dot(_camUp);
              const screenSpeed = Math.hypot(vxScreen, vyScreen);
              const instSpeed = Math.min(1.6, screenSpeed * 0.14);
              dragSpeedSmooth = THREE.MathUtils.damp(dragSpeedSmooth, instSpeed, 14, delta);

              if (screenSpeed > 0.25) {
                const targetAngle = Math.atan2(vyScreen, vxScreen);
                let angleDiff = targetAngle - dragAngle;
                while (angleDiff > Math.PI) angleDiff -= Math.PI * 2;
                while (angleDiff < -Math.PI) angleDiff += Math.PI * 2;
                dragAngle += angleDiff * (1 - Math.exp(-14 * delta));
              }
            }
          } else {
            _dragVelocity.multiplyScalar(Math.exp(-10 * delta));
            dragSpeedSmooth = THREE.MathUtils.damp(dragSpeedSmooth, 0, 9, delta);
          }

          const targetEnergy = isDragging
            ? Math.min(1.35, 0.72 + dragSpeedSmooth * 0.45 + burstImpulse * 0.38)
            : 0;
          dragEnergy = THREE.MathUtils.damp(
            dragEnergy,
            targetEnergy,
            isDragging ? 18 : 5.5,
            delta,
          );
          burstImpulse *= Math.exp(-7.5 * delta);
        }

        // Simulate 340 rising holographic light motes with spring-return + drag repulsion
        const {
          count: particleCount,
          baseAngle,
          baseRadius,
          phase: particlePhase,
          speedMul,
          offset: pOffset,
          velocity: pVelocity,
          heat: pHeat,
          positions: pPositions,
          positionAttr,
          heatAttr,
        } = world.particleState;

        const dragPhysicsActive = activeProjection !== 'pyramid' && dragEnergy > 0.008;
        const repulseRadius = 1.18 + dragSpeedSmooth * 0.35;
        const repulseRadiusSq = repulseRadius * repulseRadius;
        const repulseStrength =
          (5.4 + burstImpulse * 7.8 + dragSpeedSmooth * 4.6) * dragEnergy;
        const swirlStrength = (2.8 + dragSpeedSmooth * 3.5) * dragEnergy;
        const springK = 14.5;
        const dampFactor = Math.exp(-5.4 * delta);
        const heatDecay = Math.exp(-2.8 * delta);

        const fx = _dragWorldSmooth.x;
        const fy = _dragWorldSmooth.y;
        const fz = _dragWorldSmooth.z;
        const vxDrag = _dragVelocity.x;
        const vyDrag = _dragVelocity.y;
        const vzDrag = _dragVelocity.z;
        const camFx = _camForward.x;
        const camFy = _camForward.y;
        const camFz = _camForward.z;

        for (let i = 0; i < particleCount; i++) {
          const i3 = i * 3;
          const p = (particlePhase[i] + elapsed * 0.068 * speedMul[i]) % 1.0;
          const by = -1.25 + p * 2.75;
          const swayAngle = baseAngle[i] + elapsed * 0.24 * speedMul[i] + p * 1.4;
          const rPulse =
            baseRadius[i] *
            (1.0 + smoothAudio * 0.24 * Math.sin(elapsed * 3.2 + p * 6.28318));
          const bx = Math.cos(swayAngle) * rPulse;
          const bz = Math.sin(swayAngle) * rPulse;

          let ox = pOffset[i3];
          let oy = pOffset[i3 + 1];
          let oz = pOffset[i3 + 2];
          let pvx = pVelocity[i3];
          let pvy = pVelocity[i3 + 1];
          let pvz = pVelocity[i3 + 2];

          if (dragPhysicsActive) {
            const dx = bx + ox - fx;
            const dy = by + oy - fy;
            const dz = bz + oz - fz;
            const distSq = dx * dx + dy * dy + dz * dz;
            if (distSq < repulseRadiusSq) {
              const dist = Math.sqrt(distSq) + 0.0001;
              const falloff = 1.0 - dist / repulseRadius;
              const falloff2 = falloff * falloff;
              const invDist = 1.0 / dist;
              const nx = dx * invDist;
              const ny = dy * invDist;
              const nz = dz * invDist;

              const push = repulseStrength * falloff2 * delta;
              pvx += nx * push;
              pvy += ny * push;
              pvz += nz * push;

              // Tangential swirl around camera view axis + subtle drag wake
              const tx = camFy * nz - camFz * ny;
              const ty = camFz * nx - camFx * nz;
              const tz = camFx * ny - camFy * nx;
              const swirl = swirlStrength * falloff2 * delta;
              const wake = 0.14 * falloff * delta;
              pvx += tx * swirl + vxDrag * wake;
              pvy += ty * swirl + vyDrag * wake;
              pvz += tz * swirl + vzDrag * wake;

              const targetHeat = Math.min(
                1.0,
                falloff * (0.68 + dragSpeedSmooth * 0.45 + burstImpulse * 0.35),
              );
              if (targetHeat > pHeat[i]) {
                pHeat[i] = targetHeat;
              }
            }
          }

          pvx = (pvx - springK * ox * delta) * dampFactor;
          pvy = (pvy - springK * oy * delta) * dampFactor;
          pvz = (pvz - springK * oz * delta) * dampFactor;

          ox += pvx * delta;
          oy += pvy * delta;
          oz += pvz * delta;

          const dispSq = ox * ox + oy * oy + oz * oz;
          if (dispSq > 4.84) {
            const clampScale = 2.2 / Math.sqrt(dispSq);
            ox *= clampScale;
            oy *= clampScale;
            oz *= clampScale;
          }

          pOffset[i3] = ox;
          pOffset[i3 + 1] = oy;
          pOffset[i3 + 2] = oz;
          pVelocity[i3] = pvx;
          pVelocity[i3 + 1] = pvy;
          pVelocity[i3 + 2] = pvz;
          pHeat[i] *= heatDecay;

          pPositions[i3] = bx + ox;
          pPositions[i3 + 1] = by + oy;
          pPositions[i3 + 2] = bz + oz;
        }

        positionAttr.needsUpdate = true;
        heatAttr.needsUpdate = true;

        // Drive WebGL dynamic PointLight + optical drag flare + hologram proximity lighting
        if (activeProjection !== 'pyramid' && dragEnergy > 0.004) {
          world.flareGroup.visible = true;
          world.flarePointLight.position.copy(_dragWorldSmooth);
          world.flarePointLight.intensity =
            dragEnergy * (2.6 + dragSpeedSmooth * 1.4 + burstImpulse * 1.2);

          world.primaryFlareMesh.position.copy(_dragWorldSmooth);
          world.primaryFlareMesh.quaternion.copy(stageCamera.quaternion);
          world.primaryFlareMesh.scale.setScalar(
            0.85 + dragEnergy * 0.55 + dragSpeedSmooth * 0.28 + burstImpulse * 0.25,
          );

          _ghostFlarePos.copy(_stageCenter).multiplyScalar(2).sub(_dragWorldSmooth);
          _ghostFlarePos.lerp(_stageCenter, 0.35);
          world.ghostFlareMesh.position.copy(_ghostFlarePos);
          world.ghostFlareMesh.quaternion.copy(stageCamera.quaternion);
          world.ghostFlareMesh.scale.setScalar(0.65 + dragEnergy * 0.45);

          world.primaryFlareMat.uniforms.uTime.value = elapsed;
          world.primaryFlareMat.uniforms.uIntensity.value = Math.min(1.0, dragEnergy);
          world.primaryFlareMat.uniforms.uSpeed.value = dragSpeedSmooth;
          world.primaryFlareMat.uniforms.uDragAngle.value = dragAngle;

          world.ghostFlareMat.uniforms.uTime.value = elapsed;
          world.ghostFlareMat.uniforms.uIntensity.value = Math.min(1.0, dragEnergy * 0.85);
          world.ghostFlareMat.uniforms.uSpeed.value = dragSpeedSmooth;
          world.ghostFlareMat.uniforms.uDragAngle.value = dragAngle;

          (holoMaterial.uniforms.uFlarePos.value as THREE.Vector3).copy(_dragWorldSmooth);
          holoMaterial.uniforms.uFlareIntensity.value = Math.min(1.0, dragEnergy);
          (world.beamMaterial.uniforms.uFlarePos.value as THREE.Vector3).copy(_dragWorldSmooth);
          world.beamMaterial.uniforms.uFlareIntensity.value = Math.min(1.0, dragEnergy);
        } else {
          world.flareGroup.visible = false;
          world.flarePointLight.intensity = 0;
          world.primaryFlareMat.uniforms.uIntensity.value = 0;
          world.ghostFlareMat.uniforms.uIntensity.value = 0;
          holoMaterial.uniforms.uFlareIntensity.value = 0;
          world.beamMaterial.uniforms.uFlareIntensity.value = 0;
        }

        // Toggle active form group (gracefully show aura if photo selected before upload)
        const showPhoto =
          activeForm === 'photo' && Boolean(activePhoto?.dataUrl);
        world.photoGroup.visible = showPhoto;
        world.auraGroup.visible =
          activeForm === 'aura' || (activeForm === 'photo' && !showPhoto);
        world.prismGroup.visible = activeForm === 'prism';
        world.lotusGroup.visible = activeForm === 'lotus';

        // Floating levitation + responsive animation per hologram form
        const bobY = Math.sin(elapsed * 1.6) * 0.045;

        if (showPhoto) {
          // True 3D Aura-Style Human Bust Sculpture (user can freely orbit in 3D view!)
          world.photoGroup.position.y = 0.08 + bobY;
          world.photoGroup.rotation.y =
            Math.sin(elapsed * 0.42) * 0.16 +
            (activeProjection === 'pyramid' ? elapsed * 0.22 : 0);

          // Articulated 3D Head Pivot nods, turns & tilts naturally on top of the Aura shoulders
          world.photoBillboard.quaternion.copy(_gestureQuat);
          const headPulse = 1 + smoothAudio * 0.025 + breathWave * 0.008;
          world.photoBillboard.scale.setScalar(
            THREE.MathUtils.damp(world.photoBillboard.scale.x, headPulse, 12, delta),
          );

          // Spin inner Aura neural core & dual tilted halo rings
          const spinBoost =
            1 +
            (isDemoActive ? 1.8 : smoothAudio * 3.0) +
            (isThinking ? 1.8 : 0);
          world.photoCore.rotation.y += delta * 0.9 * spinBoost;
          world.photoCore.rotation.x += delta * 0.5 * spinBoost;
          world.photoRings[0].rotation.z += delta * 0.35 * spinBoost;
          world.photoRings[1].rotation.z -= delta * 0.24 * spinBoost;

          world.photoVocalBars.forEach((bar, i) => {
            const centerWeight = 1 - Math.abs((i - 4) / 4.5);
            const bandVal = isDemoActive
              ? 0.45 + 0.45 * Math.abs(Math.sin(elapsed * 9.5 + i * 0.7))
              : (bands[i] ?? smoothAudio);
            const idleWave =
              0.32 + Math.sin(elapsed * 3.4 + i * 0.6) * 0.14 * centerWeight;
            const activeWave =
              0.42 +
              bandVal *
                (3.0 * centerWeight + 0.85) *
                (0.4 + (effectiveSpeaking ? 0.9 : smoothSpeaking * 0.85) + smoothListening * 0.45);
            const targetScaleY = Math.max(idleWave, activeWave);
            bar.scale.y = THREE.MathUtils.damp(bar.scale.y, targetScaleY, 18, delta);
          });
        } else if (world.auraGroup.visible) {
          world.auraGroup.position.y = 0.08 + bobY;
          world.auraGroup.rotation.y =
            Math.sin(elapsed * 0.45) * 0.18 +
            (activeProjection === 'pyramid' ? elapsed * 0.25 : 0);

          // Animate vocal aperture bars with live spectral bands
          const bands = telemetry.bands;
          world.vocalBars.forEach((bar, i) => {
            const centerWeight = 1 - Math.abs((i - 4) / 4.5);
            const bandVal = bands[i] ?? smoothAudio;
            const idleWave =
              0.32 + Math.sin(elapsed * 3.4 + i * 0.6) * 0.14 * centerWeight;
            const activeWave =
              0.45 +
              bandVal * (3.2 * centerWeight + 0.9) * (0.4 + smoothSpeaking * 0.85 + smoothListening * 0.45);
            const targetScaleY = Math.max(idleWave, activeWave);
            bar.scale.y = THREE.MathUtils.damp(bar.scale.y, targetScaleY, 18, delta);
          });

          // Spin inner neural core & floating halo rings
          const spinBoost = 1 + smoothAudio * 3.2 + (isThinking ? 1.8 : 0);
          world.auraCore.rotation.y += delta * 0.9 * spinBoost;
          world.auraCore.rotation.x += delta * 0.5 * spinBoost;
          const coreScale = 1 + smoothAudio * 0.35;
          world.auraCore.scale.setScalar(
            THREE.MathUtils.damp(world.auraCore.scale.x, coreScale, 12, delta),
          );

          world.auraHalos[0].rotation.z += delta * 0.35 * spinBoost;
          world.auraHalos[1].rotation.z -= delta * 0.24 * spinBoost;
        } else if (activeForm === 'prism') {
          world.prismGroup.position.y = 0.14 + bobY;
          const spinBoost = 1 + smoothAudio * 3.5 + (isThinking ? 2.0 : 0);
          world.prismCore.rotation.y += delta * 1.2 * spinBoost;
          world.prismCore.rotation.x += delta * 0.75 * spinBoost;
          const coreScale = 1 + smoothAudio * 0.45;
          world.prismCore.scale.setScalar(
            THREE.MathUtils.damp(world.prismCore.scale.x, coreScale, 14, delta),
          );

          world.prismRings.forEach((ring, idx) => {
            const dir = idx % 2 === 0 ? 1 : -1;
            ring.rotation.x += delta * (0.35 + idx * 0.14) * dir * spinBoost;
            ring.rotation.y += delta * (0.28 + idx * 0.1) * spinBoost;
          });
          world.prismSatellites.rotation.y -= delta * 0.55 * spinBoost;
        } else if (activeForm === 'lotus') {
          world.lotusGroup.position.y = -0.02 + bobY;
          world.lotusGroup.rotation.y += delta * (0.26 + smoothAudio * 0.7);
          const bloomOpen =
            0.05 + smoothAudio * 0.42 + smoothSpeaking * 0.12 - smoothListening * 0.06;
          world.lotusPetals.forEach((p) => {
            const wave = Math.sin(elapsed * 2.1 + p.index * 0.8 + p.tier) * 0.04;
            const targetTilt = p.baseTilt + bloomOpen * (0.55 + p.tier * 0.35) + wave;
            p.pivot.rotation.x = THREE.MathUtils.damp(
              p.pivot.rotation.x,
              targetTilt,
              8,
              delta,
            );
          });
          world.lotusCore.rotation.y += delta * (1.1 + smoothAudio * 2.8);
          const coreScale = 1 + smoothAudio * 0.38;
          world.lotusCore.scale.setScalar(
            THREE.MathUtils.damp(world.lotusCore.scale.x, coreScale, 12, delta),
          );
          world.lotusMandala.rotation.z -= delta * (0.32 + smoothAudio * 0.9);
        }

        // Render Stage View OR True 4-Way Pepper's Ghost Pyramid Projection
        if (activeProjection === 'pyramid') {
          world.pedestalGroup.visible = false;
          floorMesh.visible = false;
          controls.enabled = false;
          scene.background = _pyramidBg;
          if (scene.fog instanceof THREE.FogExp2) {
            scene.fog.density = 0;
          }

          renderer.setScissorTest(false);
          renderer.setViewport(0, 0, width, height);
          renderer.setClearColor(_pyramidBg, 1);
          renderer.clear();

          // Compute centered square layout for 4-way pyramid projection
          // Leaves a clean black center square for the physical transparent pyramid tip
          const minDim = Math.min(width, height);
          const cellSize = Math.floor(minDim * 0.31);
          const centerOffset = Math.floor(minDim * 0.165);
          const cx = Math.floor(width / 2);
          const cy = Math.floor(height / 2);

          // WebGL viewport origin (0,0) is bottom-left
          const slots: Array<{ x: number; y: number; cam: THREE.PerspectiveCamera }> = [
            // Top slot (high Y in WebGL)
            { x: cx - cellSize / 2, y: cy + centerOffset, cam: pyramidCameras[0] },
            // Bottom slot (low Y in WebGL)
            {
              x: cx - cellSize / 2,
              y: cy - centerOffset - cellSize,
              cam: pyramidCameras[1],
            },
            // Left slot
            {
              x: cx - centerOffset - cellSize,
              y: cy - cellSize / 2,
              cam: pyramidCameras[2],
            },
            // Right slot
            { x: cx + centerOffset, y: cy - cellSize / 2, cam: pyramidCameras[3] },
          ];

          renderer.setScissorTest(true);
          for (const slot of slots) {
            const sx = Math.max(0, Math.floor(slot.x));
            const sy = Math.max(0, Math.floor(slot.y));
            const sw = Math.max(1, Math.min(cellSize, width - sx));
            const sh = Math.max(1, Math.min(cellSize, height - sy));
            slot.cam.aspect = sw / sh;
            slot.cam.updateProjectionMatrix();
            renderer.setViewport(sx, sy, sw, sh);
            renderer.setScissor(sx, sy, sw, sh);
            renderer.render(scene, slot.cam);
          }
          renderer.setScissorTest(false);
        } else {
          world.pedestalGroup.visible = true;
          floorMesh.visible = true;
          controls.enabled = true;
          scene.background = _stageBg;
          if (scene.fog instanceof THREE.FogExp2) {
            scene.fog.density = 0.085;
          }

          renderer.setScissorTest(false);
          renderer.setViewport(0, 0, width, height);
          controls.update();
          renderer.render(scene, stageCamera);
        }
      }

      if (isSoftwareGl) {
        afterDraw(tick);
      } else {
        frameId = requestAnimationFrame(tick);
      }
    };

    tick();

    return () => {
      disposed = true;
      cancelAnimationFrame(frameId);
      clearTimeout(frameId);
      resizeObserver.disconnect();
      canvas.removeEventListener('webglcontextlost', onContextLost);
      canvas.removeEventListener('webglcontextrestored', onContextRestored);
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerEnd);
      canvas.removeEventListener('pointercancel', onPointerEnd);
      canvas.removeEventListener('pointerleave', onPointerEnd);
      controls.dispose();
      envTarget.dispose();
      floorGeo.dispose();
      floorMat.dispose();
      holoMaterial.dispose();
      if (activePhotoTexture) {
        activePhotoTexture.dispose();
      }
      world.disposables.forEach((d) => d.dispose());
      renderer.dispose();
      if (canvas.parentElement === mountEl) {
        mountEl.removeChild(canvas);
      }
    };
  }, []);

  if (webglUnavailable) {
    return (
      <div className="fixed inset-0 flex items-center justify-center bg-[#030508] text-slate-300">
        <div className="text-center px-6 max-w-sm">
          <div className="mx-auto mb-4 h-28 w-28 rounded-full border border-sky-400/40 bg-sky-500/10 flex items-center justify-center">
            <div className="h-14 w-14 rounded-full border border-sky-300/70 bg-sky-400/20" />
          </div>
          <p className="font-display text-lg font-semibold text-white">Veer</p>
          <p className="mt-2 text-sm text-slate-400">
            WebGL 3D projection is unavailable in this browser, but voice and chat conversation remain active.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="fixed inset-0 w-full h-full overflow-hidden bg-[#030508]">
      {/* Dedicated isolated WebGL canvas container */}
      <div
        ref={containerRef}
        className={`w-full h-full ${projectionMode === 'stage' ? 'cursor-grab active:cursor-grabbing' : ''}`}
      />

      {/* Optional subtle physical pyramid placement crosshair (only in Pyramid 4x mode) */}
      {projectionMode === 'pyramid' && showPyramidGuide && (
        <div
          className="pointer-events-none fixed inset-0 flex items-center justify-center"
          aria-hidden="true"
        >
          <div
            className="relative border border-white/25 rotate-45"
            style={{
              width: 'min(22vw, 22vh)',
              height: 'min(22vw, 22vh)',
            }}
          >
            <div className="absolute inset-0 flex items-center justify-center -rotate-45">
              <div className="w-2.5 h-2.5 border border-white/40 rounded-full" />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
