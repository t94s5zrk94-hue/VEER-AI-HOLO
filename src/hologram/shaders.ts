import * as THREE from 'three';

export interface HologramShaderUniforms {
  [uniform: string]: THREE.IUniform<unknown>;
  uTime: THREE.IUniform<number>;
  uAudioLevel: THREE.IUniform<number>;
  uSpeaking: THREE.IUniform<number>;
  uListening: THREE.IUniform<number>;
  uMaterialize: THREE.IUniform<number>;
  uColor: THREE.IUniform<THREE.Color>;
  uSecondaryColor: THREE.IUniform<THREE.Color>;
  uCoreColor: THREE.IUniform<THREE.Color>;
  uOpacity: THREE.IUniform<number>;
  uFlarePos: THREE.IUniform<THREE.Vector3>;
  uFlareIntensity: THREE.IUniform<number>;
}

export function createHologramShaderMaterial(
  primaryHex: string,
  secondaryHex: string,
  coreHex: string,
  opacity = 0.88,
): THREE.ShaderMaterial {
  const uniforms: HologramShaderUniforms = {
    uTime: { value: 0 },
    uAudioLevel: { value: 0 },
    uSpeaking: { value: 0 },
    uListening: { value: 0 },
    uMaterialize: { value: 0 },
    uColor: { value: new THREE.Color(primaryHex) },
    uSecondaryColor: { value: new THREE.Color(secondaryHex) },
    uCoreColor: { value: new THREE.Color(coreHex) },
    uOpacity: { value: opacity },
    uFlarePos: { value: new THREE.Vector3(0, 0, 0) },
    uFlareIntensity: { value: 0 },
  };

  return new THREE.ShaderMaterial({
    uniforms,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    vertexShader: `
      uniform float uTime;
      uniform float uAudioLevel;
      uniform float uSpeaking;
      uniform float uMaterialize;

      varying vec3 vNormalWorld;
      varying vec3 vWorldPos;
      varying vec3 vLocalPos;
      varying float vGlitch;

      float hash(float n) {
        return fract(sin(n) * 43758.5453123);
      }

      void main() {
        vLocalPos = position;
        vec3 pos = position;

        // Subtle organic holographic ripple amplified by voice amplitude
        float wave = sin(pos.y * 9.0 - uTime * 4.2) * cos(pos.x * 6.0 + uTime * 2.1);
        float audioBoost = (0.006 + uAudioLevel * 0.065) * (0.5 + uSpeaking * 0.8);
        pos += normal * wave * audioBoost;

        // Occasional fine horizontal scan-glitch when speaking loudly
        float glitchTime = floor(uTime * 14.0);
        float glitchTrigger = step(0.92, hash(glitchTime)) * (0.2 + uAudioLevel * 1.4);
        float band = sin(pos.y * 22.0 + uTime * 24.0);
        pos.x += band * 0.018 * glitchTrigger;
        vGlitch = glitchTrigger;

        vec4 worldPos = modelMatrix * vec4(pos, 1.0);
        vWorldPos = worldPos.xyz;
        vNormalWorld = normalize(mat3(modelMatrix) * normal);

        gl_Position = projectionMatrix * viewMatrix * worldPos;
      }
    `,
    fragmentShader: `
      uniform float uTime;
      uniform float uAudioLevel;
      uniform float uSpeaking;
      uniform float uListening;
      uniform float uMaterialize;
      uniform vec3 uColor;
      uniform vec3 uSecondaryColor;
      uniform vec3 uCoreColor;
      uniform float uOpacity;
      uniform vec3 uFlarePos;
      uniform float uFlareIntensity;

      varying vec3 vNormalWorld;
      varying vec3 vWorldPos;
      varying vec3 vLocalPos;
      varying float vGlitch;

      void main() {
        // Bottom-to-top holographic projection sweep on mount/form switch
        float heightNorm = clamp((vLocalPos.y + 1.15) / 2.3, 0.0, 1.0);
        if (heightNorm > uMaterialize) {
          discard;
        }
        float materializeEdge = smoothstep(uMaterialize - 0.12, uMaterialize, heightNorm);

        vec3 viewDir = normalize(cameraPosition - vWorldPos);
        vec3 n = normalize(vNormalWorld);
        if (!gl_FrontFacing) {
          n = -n;
        }

        // Fresnel holographic silhouette glow
        float ndotv = abs(dot(viewDir, n));
        float fresnel = pow(1.0 - clamp(ndotv, 0.0, 1.0), 2.15);

        // Crisp optical scanlines
        float scan = sin(vWorldPos.y * 78.0 - uTime * 5.2) * 0.5 + 0.5;
        scan = mix(0.68, 1.0, smoothstep(0.15, 0.9, scan));

        // Upward sweeping projection pulse band
        float sweepPos = fract(uTime * 0.28);
        float sweepBand = exp(-pow((heightNorm - sweepPos) * 14.0, 2.0)) * 0.55;

        // Vertical fade near very bottom for clean projection emergence
        float bottomFade = smoothstep(-1.12, -0.78, vLocalPos.y);

        // Color blend between secondary depth, primary holographic cyan/amber/jade, and bright core edge
        vec3 baseCol = mix(uSecondaryColor, uColor, clamp(fresnel * 1.25 + 0.28, 0.0, 1.0));
        float energyBoost = uAudioLevel * (0.75 + uSpeaking * 0.9) + uListening * 0.16;
        vec3 finalCol = mix(baseCol, uCoreColor, clamp(fresnel * 0.6 + sweepBand + energyBoost * 0.55 + materializeEdge, 0.0, 1.0));

        // Add slight shimmer on glitch frames
        finalCol += uCoreColor * vGlitch * 0.25;

        // Interactive mouse-drag lighting flare proximity highlight
        float flareDist = length(vWorldPos - uFlarePos);
        float flareProx = exp(-flareDist * flareDist * 1.45) * uFlareIntensity;
        finalCol += mix(uCoreColor, vec3(1.0), 0.28) * flareProx * (0.48 + fresnel * 0.72);

        float alpha = (0.16 + fresnel * 0.82 + sweepBand * 0.4 + materializeEdge * 0.9) * scan * bottomFade * uOpacity;
        alpha = clamp(alpha * (1.0 + energyBoost * 0.45) + flareProx * 0.24, 0.0, 1.0);

        gl_FragColor = vec4(finalCol, alpha);
      }
    `,
  });
}

export function createBeamConeMaterial(
  primaryHex: string,
  coreHex = primaryHex,
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uAudioLevel: { value: 0 },
      uColor: { value: new THREE.Color(primaryHex) },
      uCoreColor: { value: new THREE.Color(coreHex) },
      uFlarePos: { value: new THREE.Vector3(0, 0, 0) },
      uFlareIntensity: { value: 0 },
    },
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    vertexShader: `
      varying vec2 vUv;
      varying vec3 vNormalWorld;
      varying vec3 vWorldPos;

      void main() {
        vUv = uv;
        vec4 worldPos = modelMatrix * vec4(position, 1.0);
        vWorldPos = worldPos.xyz;
        vNormalWorld = normalize(mat3(modelMatrix) * normal);
        gl_Position = projectionMatrix * viewMatrix * worldPos;
      }
    `,
    fragmentShader: `
      uniform float uTime;
      uniform float uAudioLevel;
      uniform vec3 uColor;
      uniform vec3 uCoreColor;
      uniform vec3 uFlarePos;
      uniform float uFlareIntensity;

      varying vec2 vUv;
      varying vec3 vNormalWorld;
      varying vec3 vWorldPos;

      void main() {
        vec3 viewDir = normalize(cameraPosition - vWorldPos);
        float edgeFade = pow(abs(dot(viewDir, normalize(vNormalWorld))), 0.75);

        // Fade smoothly upward from emitter lens
        float verticalFade = pow(1.0 - vUv.y, 1.75) * smoothstep(0.0, 0.08, vUv.y);

        // Subtle rotating vertical optical light shafts
        float angle = vUv.x * 6.2831853;
        float rays = sin(angle * 10.0 + uTime * 0.9) * 0.5 + 0.5;
        rays *= sin(angle * 6.0 - uTime * 0.55) * 0.5 + 0.5;

        float flareDist = length(vWorldPos - uFlarePos);
        float flareProx = exp(-flareDist * flareDist * 1.15) * uFlareIntensity;

        float intensity = (0.14 + rays * 0.14 + uAudioLevel * 0.14 + flareProx * 0.24) * verticalFade * edgeFade;
        vec3 col = mix(uColor, uCoreColor, clamp(flareProx * 0.75, 0.0, 1.0));
        gl_FragColor = vec4(col, clamp(intensity, 0.0, 0.52));
      }
    `,
  });
}

export function createHoloPointsMaterial(
  primaryHex: string,
  coreHex = '#ffffff',
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uAudioLevel: { value: 0 },
      uColor: { value: new THREE.Color(primaryHex) },
      uCoreColor: { value: new THREE.Color(coreHex) },
      uPixelRatio: { value: 1 },
    },
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    vertexShader: `
      attribute float aScale;
      attribute float aPhase;
      attribute float aHeat;

      uniform float uAudioLevel;
      uniform float uPixelRatio;

      varying float vAlpha;
      varying float vHeat;

      void main() {
        float hNorm = clamp((position.y + 1.25) / 2.75, 0.02, 0.98);
        vHeat = clamp(aHeat, 0.0, 1.0);
        float baseAlpha = sin(hNorm * 3.14159) * (0.48 + uAudioLevel * 0.52);
        vAlpha = max(baseAlpha, vHeat * 0.96);

        vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
        float sizeBoost = 1.0 + vHeat * 1.45;
        gl_PointSize = aScale * sizeBoost * uPixelRatio * (155.0 / max(1.0, -mvPosition.z));
        gl_Position = projectionMatrix * mvPosition;
      }
    `,
    fragmentShader: `
      uniform vec3 uColor;
      uniform vec3 uCoreColor;
      varying float vAlpha;
      varying float vHeat;

      void main() {
        float dist = length(gl_PointCoord - vec2(0.5));
        if (dist > 0.5) discard;
        float halo = pow(1.0 - dist * 2.0, 2.0);
        float core = pow(1.0 - dist * 2.0, 4.5);
        vec3 baseCol = uColor * 1.35;
        vec3 hotCol = mix(uCoreColor * 1.55, vec3(1.0), 0.45);
        vec3 col = mix(baseCol, hotCol, vHeat * 0.85) + hotCol * core * vHeat * 0.65;
        gl_FragColor = vec4(col, halo * vAlpha);
      }
    `,
  });
}

export function createLightingFlareMaterial(
  primaryHex: string,
  coreHex: string,
  isGhost = false,
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uIntensity: { value: 0 },
      uSpeed: { value: 0 },
      uDragAngle: { value: 0 },
      uColor: { value: new THREE.Color(primaryHex) },
      uCoreColor: { value: new THREE.Color(coreHex) },
      uIsGhost: { value: isGhost ? 1 : 0 },
    },
    transparent: true,
    depthWrite: false,
    depthTest: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    vertexShader: `
      varying vec2 vUv;

      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform float uTime;
      uniform float uIntensity;
      uniform float uSpeed;
      uniform float uDragAngle;
      uniform vec3 uColor;
      uniform vec3 uCoreColor;
      uniform float uIsGhost;

      varying vec2 vUv;

      void main() {
        if (uIntensity <= 0.002) {
          discard;
        }

        vec2 p = vUv * 2.0 - 1.0;
        float r = length(p);
        float edgeMask = 1.0 - smoothstep(0.68, 1.0, r);
        if (edgeMask <= 0.001) {
          discard;
        }

        if (uIsGhost > 0.5) {
          // Secondary optical lens-flare iris ring + chromatic halo
          float ring = exp(-pow((r - 0.54) * 9.5, 2.0)) * 0.58;
          float innerGlow = exp(-r * r * 5.0) * 0.34;
          float rimSplit = exp(-pow((r - 0.62) * 14.0, 2.0)) * 0.32;
          vec3 col = uCoreColor * innerGlow + uColor * ring + mix(uColor, vec3(0.7, 0.92, 1.0), 0.5) * rimSplit;
          float alpha = (ring + innerGlow + rimSplit) * uIntensity * 0.72 * edgeMask;
          gl_FragColor = vec4(col, clamp(alpha, 0.0, 0.85));
          return;
        }

        // Primary optical drag flare: plasma core + rotating starburst + anamorphic streak
        float angle = atan(p.y, p.x);

        float core = exp(-r * 8.2) * 1.35;
        float corona = exp(-r * 2.8) * 0.42;

        // 6-ray primary diffraction starburst + 4-ray counter-rotating secondary spokes
        float rayA = pow(abs(cos(angle * 3.0 + uTime * 1.1 + uDragAngle * 0.35)), 16.0);
        float rayB = pow(abs(cos(angle * 2.0 - uTime * 0.85)), 12.0);
        float starburst = (rayA * 0.68 + rayB * 0.35) * exp(-r * 3.5);

        // Anamorphic optical flare streak aligned subtly with drag direction
        float streakTilt = uDragAngle * 0.28;
        float cs = cos(streakTilt);
        float sn = sin(streakTilt);
        vec2 rp = vec2(p.x * cs - p.y * sn, p.x * sn + p.y * cs);
        float streakFalloffX = max(1.15, 2.9 - uSpeed * 1.35);
        float anamorphicStreak = exp(-abs(rp.y) * 24.0) * exp(-abs(rp.x) * streakFalloffX) * (0.65 + uSpeed * 0.75);

        // Expanding holographic pulse halo
        float haloRing = exp(-pow((r - (0.36 + uSpeed * 0.08)) * 11.0, 2.0)) * 0.34;

        vec3 hotWhite = mix(uCoreColor, vec3(1.0), 0.72);
        vec3 col = hotWhite * (core + anamorphicStreak * 0.85)
          + uCoreColor * (starburst * 0.95 + haloRing)
          + uColor * (corona + anamorphicStreak * 0.45);

        float alpha = (core + corona + starburst + anamorphicStreak + haloRing) * uIntensity * edgeMask;
        gl_FragColor = vec4(col, clamp(alpha, 0.0, 1.0));
      }
    `,
  });
}

export function createPhotoHoloShaderMaterial(
  primaryHex: string,
  coreHex: string,
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uTexture: { value: null },
      uHasTexture: { value: 0 },
      uTime: { value: 0 },
      uAudioLevel: { value: 0 },
      uSpeaking: { value: 0 },
      uListening: { value: 0 },
      uMaterialize: { value: 1.2 },
      uHoloTint: { value: 0 }, // 0 = 3D Human Sculpture + Aura Rim, 1 = Full Aura Hologram Bust
      uColor: { value: new THREE.Color(primaryHex) },
      uCoreColor: { value: new THREE.Color(coreHex) },
      // Real-Time 3D Talking Human Sculpture Facial Rig Uniforms
      uFaceActive: { value: 0 },
      uLeftEye: { value: new THREE.Vector2(0.42, 0.58) },
      uRightEye: { value: new THREE.Vector2(0.58, 0.58) },
      uEyeRadius: { value: 0.036 },
      uMouthCenter: { value: new THREE.Vector2(0.5, 0.39) },
      uMouthSize: { value: new THREE.Vector2(0.145, 0.042) },
      uChinY: { value: 0.27 },
      uHeadCenter: { value: new THREE.Vector2(0.5, 0.52) },
      uMouthOpen: { value: 0 }, // 0..1 3D jaw/lip openness driven by live speech
      uMouthWide: { value: 0 }, // -0.5..0.5 vowel articulation
      uBlink: { value: 0 }, // 0..1 crisp natural eye blink
      uSmile: { value: 0 }, // 0..1 gentle conversational smile
      uBreath: { value: 0 }, // subtle living breathing
      uGazeOffset: { value: new THREE.Vector2(0, 0) },
    },
    transparent: true,
    depthWrite: true,
    side: THREE.FrontSide,
    vertexShader: `
      uniform float uFaceActive;
      uniform vec2 uLeftEye;
      uniform vec2 uRightEye;
      uniform float uEyeRadius;
      uniform vec2 uMouthCenter;
      uniform vec2 uMouthSize;
      uniform float uChinY;
      uniform vec2 uHeadCenter;
      uniform float uMouthOpen;
      uniform float uBreath;
      uniform float uAudioLevel;

      varying vec2 vUv;
      varying vec3 vViewPos;
      varying float vSculptMask;
      varying float vDepthRelief;

      void main() {
        vUv = uv;
        vec3 pos = position;

        // Compute normalized face-centered coordinates from AI-detected eyes & mouth
        vec2 eyeMid = 0.5 * (uLeftEye + uRightEye);
        float interEye = max(0.10, length(uRightEye - uLeftEye));
        float headW = clamp(interEye * 1.95, 0.24, 0.44);
        float headH = clamp(interEye * 2.55, 0.30, 0.49);

        // Center of the 3D oval cranium slightly below eye line
        vec2 faceOrigin = (uFaceActive > 0.5)
          ? vec2(eyeMid.x, mix(eyeMid.y, uMouthCenter.y, 0.32))
          : vec2(0.5, 0.52);

        vec2 fRel = uv - faceOrigin;
        // Auto-center the sculpted 3D human face onto the Aura neck & cranium even if the selfie is off-center
        if (uFaceActive > 0.5) {
          pos.x -= (faceOrigin.x - 0.5) * 1.16;
          pos.y -= (faceOrigin.y - 0.50) * 1.24;
        }
        // Slight jaw taper below cheekbones so the 3D sculpture has a realistic human oval/jaw silhouette
        float jawTaper = 1.0 - 0.17 * smoothstep(-0.02, -headH * 0.95, fRel.y);
        float nx = fRel.x / max(0.15, headW * jawTaper);
        float ny = fRel.y / max(0.18, headH);
        float rSq = nx * nx + ny * ny;

        // 1. Primary 3D Human Cranial Dome (deep wrap-around ellipsoid so side views look truly 3D!)
        float dome = sqrt(max(0.0, 1.0 - min(1.0, rSq * 0.92)));
        float sculptMask = smoothstep(1.18, 0.72, sqrt(rSq));
        float z = dome * 0.38 - (1.0 - dome) * 0.08;

        if (uFaceActive > 0.5) {
          // 2. Sculpted 3D Nose Bridge & Tip protruding naturally between eyes and upper lip
          vec2 noseBase = vec2(eyeMid.x, mix(uMouthCenter.y, eyeMid.y, 0.34));
          vec2 nRel = uv - noseBase;
          float noseSpanY = max(0.05, (eyeMid.y - uMouthCenter.y) * 0.62);
          float noseRidge = exp(-pow(nRel.x / (interEye * 0.16), 2.0))
            * smoothstep(-noseSpanY * 0.42, noseSpanY * 0.05, nRel.y)
            * smoothstep(noseSpanY * 1.15, noseSpanY * 0.15, nRel.y);
          float noseTip = exp(-pow(nRel.x / (interEye * 0.19), 2.0) - pow(nRel.y / (noseSpanY * 0.34), 2.0));
          z += noseRidge * 0.055 + noseTip * 0.068;

          // 3. Sculpted 3D Brow Ridge + Gently Recessed Eye Sockets
          float er = clamp(uEyeRadius, 0.02, 0.055);
          for (int ei = 0; ei < 2; ei++) {
            vec2 ep = (ei == 0) ? uLeftEye : uRightEye;
            vec2 eRel = uv - ep;
            float socket = exp(-pow(eRel.x / (er * 1.35), 2.0) - pow(eRel.y / (er * 0.95), 2.0));
            z -= socket * 0.036;
            // Raised brow arch just above each eye socket
            vec2 bRel = uv - (ep + vec2(0.0, er * 1.25));
            float brow = exp(-pow(bRel.x / (er * 1.55), 2.0) - pow(bRel.y / (er * 0.55), 2.0));
            z += brow * 0.024;
            // Sculpted cheekbones slightly below and outside each eye
            vec2 cRel = uv - (ep + vec2((ei == 0 ? -1.0 : 1.0) * er * 1.05, -er * 1.65));
            float cheek = exp(-pow(cRel.x / (er * 1.65), 2.0) - pow(cRel.y / (er * 1.25), 2.0));
            z += cheek * 0.026;
          }

          // 4. Sculpted 3D Lips & Chin Prominence
          vec2 mRel = uv - uMouthCenter;
          float mw = clamp(uMouthSize.x, 0.07, 0.24);
          float mh = clamp(uMouthSize.y, 0.02, 0.058);
          float lipPillow = exp(-pow(mRel.x / (mw * 0.58), 2.0) - pow(mRel.y / (mh * 1.05), 2.0));
          z += lipPillow * 0.028;

          vec2 chinPos = vec2(uMouthCenter.x, mix(uMouthCenter.y, uChinY, 0.72));
          vec2 chRel = uv - chinPos;
          float chinBump = exp(-pow(chRel.x / (mw * 0.65), 2.0) - pow(chRel.y / (mh * 1.45), 2.0));
          z += chinBump * 0.032;

          // 5. LIVE 3D HINGED JAW DROP when Veer speaks!
          if (uMouthOpen > 0.01 && mRel.y < 0.0) {
            float belowM = -mRel.y;
            float jawSpan = max(0.06, (uMouthCenter.y - uChinY) * 1.45);
            float jawWeight = smoothstep(0.0, mh * 0.45, belowM)
              * exp(-pow(belowM / jawSpan, 1.65))
              * exp(-pow(mRel.x / (mw * 0.92), 2.0));
            pos.y -= uMouthOpen * 0.052 * jawWeight;
            z -= uMouthOpen * 0.024 * jawWeight;
          }
        }

        // Subtle organic holographic breathing swell
        z += (uBreath * 0.008 + uAudioLevel * 0.012) * sculptMask;
        pos.z += z;

        vSculptMask = sculptMask;
        vDepthRelief = z;

        vec4 mvPosition = modelViewMatrix * vec4(pos, 1.0);
        vViewPos = -mvPosition.xyz;
        gl_Position = projectionMatrix * mvPosition;
      }
    `,
    fragmentShader: `
      uniform sampler2D uTexture;
      uniform float uHasTexture;
      uniform float uTime;
      uniform float uAudioLevel;
      uniform float uSpeaking;
      uniform float uListening;
      uniform float uMaterialize;
      uniform float uHoloTint;
      uniform vec3 uColor;
      uniform vec3 uCoreColor;

      uniform float uFaceActive;
      uniform vec2 uLeftEye;
      uniform vec2 uRightEye;
      uniform float uEyeRadius;
      uniform vec2 uMouthCenter;
      uniform vec2 uMouthSize;
      uniform float uChinY;
      uniform vec2 uHeadCenter;
      uniform float uMouthOpen;
      uniform float uMouthWide;
      uniform float uBlink;
      uniform float uSmile;
      uniform float uBreath;
      uniform vec2 uGazeOffset;

      varying vec2 vUv;
      varying vec3 vViewPos;
      varying float vSculptMask;
      varying float vDepthRelief;

      void main() {
        if (uHasTexture < 0.5) {
          discard;
        }

        // Bottom-to-top holographic materialization sweep
        if (vUv.y > uMaterialize) {
          discard;
        }
        float matEdge = smoothstep(uMaterialize - 0.08, uMaterialize, vUv.y);

        // Compute anatomical oval head silhouette mask so the face blends seamlessly onto the 3D Aura bust
        vec2 eyeMid = 0.5 * (uLeftEye + uRightEye);
        float interEye = max(0.10, length(uRightEye - uLeftEye));
        float headW = clamp(interEye * 1.98, 0.25, 0.45);
        float headH = clamp(interEye * 2.58, 0.31, 0.49);
        vec2 faceOrigin = (uFaceActive > 0.5)
          ? vec2(eyeMid.x, mix(eyeMid.y, uMouthCenter.y, 0.32))
          : vec2(0.5, 0.52);

        vec2 fRel = vUv - faceOrigin;
        float jawTaper = 1.0 - 0.16 * smoothstep(-0.02, -headH * 0.95, fRel.y);
        float ovalDist = length(vec2(fRel.x / max(0.15, headW * jawTaper), fRel.y / max(0.18, headH)));
        if (ovalDist > 1.05) {
          discard;
        }

        vec2 baseUv = vUv;
        vec2 sampleUv = baseUv;

        float cavityMask = 0.0;
        float teethMask = 0.0;
        float tongueMask = 0.0;
        float lidCoverMask = 0.0;
        vec2 lidSkinUv = baseUv;
        float lashLineMask = 0.0;

        if (uFaceActive > 0.5) {
          float eyeMidY = 0.5 * (uLeftEye.y + uRightEye.y);
          float eyeMouthGap = max(0.06, eyeMidY - uMouthCenter.y);

          // 1. Expressive, Zero-Overlap 3D Lip-Sync & Jaw Articulation
          vec2 mRel = baseUv - uMouthCenter;
          float mw = clamp(uMouthSize.x, 0.06, 0.24);
          float mh = clamp(uMouthSize.y, 0.018, 0.058);
          // Clearly visible mouth opening while staying safely inside anatomical jaw bounds
          float maxSafeDrop = min(mh * 1.42, eyeMouthGap * 0.27);
          float openDrop = clamp(uMouthOpen, 0.0, 1.0) * maxSafeDrop;

          float halfW = mw * 0.52;
          float xNorm = mRel.x / max(0.025, halfW);
          float xArch = sqrt(max(0.0, 1.0 - xNorm * xNorm));

          // Subtle warm smile corner lift
          float cornerBand = smoothstep(0.42, 0.95, abs(xNorm)) * smoothstep(1.32, 0.92, abs(xNorm));
          float cornerYMask = exp(-pow(mRel.y / (mh * 1.15), 2.0));
          sampleUv.y -= cornerBand * cornerYMask * uSmile * mh * 0.28;

          // Vowel horizontal articulation (oo vs ee)
          float vowelMask = exp(-pow(xNorm * 0.95, 2.0)) * exp(-pow(mRel.y / (mh * 1.65), 2.0));
          sampleUv.x -= mRel.x * uMouthWide * 0.14 * vowelMask;

          if (openDrop > 0.0008) {
            float openBoundary = openDrop * xArch;
            float belowDist = -mRel.y;

            if (mRel.y < 0.0) {
              if (belowDist < openBoundary && abs(xNorm) < 0.98) {
                float normY = belowDist / max(0.0004, openBoundary);
                float topEdge = smoothstep(0.0, 0.07, normY);
                float botEdge = smoothstep(1.0, 0.86, normY);
                float sideEdge = smoothstep(0.98, 0.74, abs(xNorm));
                cavityMask = clamp(topEdge * botEdge * sideEdge * smoothstep(0.03, 0.18, uMouthOpen), 0.0, 1.0);

                // Crisp upper teeth glint beneath upper lip shadow
                teethMask = smoothstep(0.08, 0.22, normY) * smoothstep(0.42, 0.24, normY)
                  * smoothstep(0.72, 0.20, abs(xNorm))
                  * smoothstep(0.22, 0.58, uMouthOpen);

                // Warm lower tongue depth
                tongueMask = smoothstep(0.56, 0.88, normY) * smoothstep(0.70, 0.20, abs(xNorm));

                sampleUv.y += openBoundary * (1.0 - cavityMask) * smoothstep(0.45, 0.95, normY);
              } else {
                // Continuous lower-lip & chin shift (zero double-lip seam!)
                float distBeyond = max(0.0, belowDist - openBoundary);
                float jawSpan = max(0.045, (uMouthCenter.y - uChinY) * 1.15);
                float chinFalloff = exp(-pow(distBeyond / jawSpan, 1.75));
                float wideXFalloff = exp(-pow(mRel.x / (mw * 0.76), 2.0));
                float shiftY = (openBoundary + openDrop * 0.12 * (1.0 - xArch)) * chinFalloff * wideXFalloff;
                float exactShift = mix(shiftY, openBoundary, smoothstep(0.012, 0.0, distBeyond) * step(abs(xNorm), 0.98));
                sampleUv.y += exactShift;
              }
            } else {
              float upperMask = exp(-pow(mRel.y / (mh * 0.85), 2.0)) * exp(-pow(xNorm * 0.9, 2.0));
              sampleUv.y -= openDrop * 0.12 * upperMask;
            }
          }

          // 2. Crisp, Natural 3D Almond Eye Blinking + Living Gaze (ZERO eyebrow overlap!)
          float er = clamp(uEyeRadius, 0.018, 0.054);
          float eyeHalfW = er * 1.10;
          float eyeHalfH = er * 0.46;
          float blinkAmt = clamp(uBlink, 0.0, 1.0);

          for (int ei = 0; ei < 2; ei++) {
            vec2 eyePos = (ei == 0) ? uLeftEye : uRightEye;
            vec2 eRel = baseUv - eyePos;
            float ex = eRel.x / eyeHalfW;
            float ey = eRel.y / eyeHalfH;

            if (abs(ex) < 1.25 && abs(ey) < 1.35) {
              float arch = sqrt(max(0.0, 1.0 - min(1.0, ex * ex)));
              float upperLidOpenY = eyeHalfH * arch;
              float lowerLidOpenY = -eyeHalfH * 0.82 * arch;

              float inEyeDist = (eRel.y - 0.1 * eyeHalfH) / max(0.003, upperLidOpenY);
              float apertureMask = smoothstep(1.05, 0.65, abs(ex)) * smoothstep(1.05, 0.55, abs(inEyeDist));
              if (apertureMask > 0.01 && blinkAmt < 0.85) {
                sampleUv -= uGazeOffset * er * 0.16 * apertureMask * (1.0 - blinkAmt);
              }

              if (blinkAmt > 0.01 && abs(ex) < 1.06) {
                float meetY = -eyeHalfH * 0.24 * arch;
                float curUpperY = mix(upperLidOpenY, meetY, blinkAmt);
                float curLowerY = mix(lowerLidOpenY, meetY, blinkAmt);

                float coveredUpper = smoothstep(curUpperY - 0.003, curUpperY + 0.002, eRel.y)
                  * smoothstep(upperLidOpenY + 0.006, upperLidOpenY - 0.001, eRel.y);
                float coveredLower = smoothstep(curLowerY + 0.003, curLowerY - 0.002, eRel.y)
                  * smoothstep(lowerLidOpenY - 0.006, lowerLidOpenY + 0.001, eRel.y);
                float cover = clamp(max(coveredUpper, coveredLower), 0.0, 1.0)
                  * smoothstep(1.06, 0.78, abs(ex));

                if (cover > lidCoverMask) {
                  lidCoverMask = cover;
                  float cleanSkinY = eyePos.y + eyeHalfH * (1.06 + 0.14 * (1.0 - abs(ex)));
                  lidSkinUv = vec2(baseUv.x, clamp(cleanSkinY - (upperLidOpenY - eRel.y) * 0.06, 0.0, 1.0));
                }

                float lashDist = abs(eRel.y - curUpperY);
                float lash = exp(-pow(lashDist / max(0.0022, eyeHalfH * 0.20), 2.0))
                  * smoothstep(1.02, 0.30, abs(ex))
                  * smoothstep(0.12, 0.52, blinkAmt);
                lashLineMask = max(lashLineMask, lash);
              }
            }
          }
        }

        vec4 tex = texture2D(uTexture, clamp(sampleUv, 0.0, 1.0));
        vec3 portraitRgb = tex.rgb;

        if (lidCoverMask > 0.001) {
          vec3 lidSkinA = texture2D(uTexture, clamp(lidSkinUv, 0.0, 1.0)).rgb;
          vec3 lidSkinB = texture2D(uTexture, clamp(lidSkinUv + vec2(0.0, 0.004), 0.0, 1.0)).rgb;
          vec3 lidSkin = mix(lidSkinA, lidSkinB, 0.5) * 0.96;
          portraitRgb = mix(portraitRgb, lidSkin, lidCoverMask);
        }

        if (lashLineMask > 0.001) {
          portraitRgb *= (1.0 - lashLineMask * 0.44);
        }

        if (cavityMask > 0.001) {
          vec3 cavityBase = vec3(0.07, 0.024, 0.030);
          vec3 tongueCol = vec3(0.30, 0.11, 0.12);
          vec3 teethCol = vec3(0.86, 0.84, 0.80);
          vec3 openMouthCol = mix(cavityBase, tongueCol, tongueMask * 0.42);
          openMouthCol = mix(openMouthCol, teethCol, teethMask * 0.52);
          portraitRgb = mix(portraitRgb, openMouthCol, cavityMask * 0.97);
        }

        // TRUE 3D SCULPTURE LIGHTING + AURA FRESNEL RIM GLOW via exact screen-space 3D surface normals!
        vec3 dpdx = dFdx(vViewPos);
        vec3 dpdy = dFdy(vViewPos);
        vec3 N = normalize(cross(dpdx, dpdy));
        vec3 V = normalize(vViewPos);
        float NdotV = max(0.0, dot(N, V));

        // 3D sculptural Fresnel rim catches nose bridge, cheekbones, jaw & oval head contour
        float fresnel = pow(1.0 - NdotV, 2.35);

        // Directional 3D studio sculpting light (makes the 3D nose, brow & cheeks pop physically!)
        vec3 keyLightDir = normalize(vec3(0.35, 0.48, 0.80));
        vec3 rimLightDir = normalize(vec3(-0.65, 0.25, 0.40));
        float keyDiff = max(0.0, dot(N, keyLightDir));
        float rimDiff = max(0.0, dot(N, rimLightDir));
        float sculptShade = 0.76 + 0.34 * keyDiff;

        // Aura Holographic Sculpture Tint Mode vs Lifelike 3D Human Sculpture + Aura Rim
        float lum = dot(portraitRgb, vec3(0.299, 0.587, 0.114));
        vec3 auraSculptCol = mix(uColor * 0.32, uCoreColor * 1.22, pow(clamp(lum, 0.0, 1.0), 0.78))
          * (0.72 + 0.45 * keyDiff);
        vec3 humanSculptCol = portraitRgb * sculptShade;

        // Blend gently: natural mode keeps realistic human skin + luminous Aura edge & 3D shading;
        // holo mode transforms the sculpted face into a glowing Aura holographic bust!
        vec3 baseCol = mix(humanSculptCol, auraSculptCol, uHoloTint * 0.84);

        // Delicate 3D Aura holographic topographic contour lines along the sculpted relief
        float contour = smoothstep(0.92, 1.0, abs(sin(vDepthRelief * 85.0 - uTime * 1.6)));
        float scanWave = sin(vUv.y * 165.0 - uTime * 4.5) * 0.5 + 0.5;
        float scanDepth = mix(0.04, 0.22, uHoloTint);
        baseCol *= (1.0 - scanDepth + scanDepth * scanWave);

        // Upward Aura optical light sweep
        float sweepY = fract(uTime * 0.22);
        float sweep = exp(-pow((vUv.y - sweepY) * 16.0, 2.0)) * mix(0.11, 0.34, uHoloTint);

        float energy = uAudioLevel * (0.95 + uSpeaking * 0.95) + uListening * 0.22;
        vec3 auraRimCol = mix(uColor, uCoreColor, clamp(0.35 + energy * 0.65, 0.0, 1.0));

        // Luminous Aura edge melt around oval head border so face merges seamlessly into the 3D Aura bust
        float borderGlow = smoothstep(0.74, 0.98, ovalDist) * (1.0 - smoothstep(0.98, 1.05, ovalDist));
        vec3 auraOverlay = auraRimCol * (
          fresnel * mix(0.68, 1.35, uHoloTint) * (0.85 + energy * 0.85)
          + rimDiff * mix(0.14, 0.35, uHoloTint)
          + borderGlow * (0.75 + energy * 0.7)
          + contour * mix(0.07, 0.24, uHoloTint)
          + sweep
          + matEdge * 0.9
        );

        vec3 finalCol = baseCol + auraOverlay;

        // Soft feathered anatomical oval mask melting cleanly into the 3D Aura holographic head & neck
        float ovalAlpha = 1.0 - smoothstep(0.84, 1.04, ovalDist);
        float alpha = clamp(ovalAlpha * mix(0.99, 0.90, uHoloTint) + borderGlow * 0.35, 0.0, 1.0);

        gl_FragColor = vec4(finalCol, alpha * tex.a);
        #include <colorspace_fragment>
      }
    `,
  });
}

