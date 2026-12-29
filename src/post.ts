import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';

// High quality only: scene -> ambient occlusion (shade in corners, under cars and trees) -> speed blur
// and colour grade (linear light) -> tone mapping and sRGB.

const LOOK_SHADER = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uBlur: { value: 0 },
    uAspect: { value: 1 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }`,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uBlur;
    uniform float uAspect;
    varying vec2 vUv;

    void main() {
      vec2 toCentre = vec2(0.5) - vUv;
      // Radial speed blur: strongest at the edges, none at the centre where the car sits.
      float edge = smoothstep(0.3, 0.8, length(toCentre * vec2(uAspect, 1.0)));
      float reach = uBlur * edge * 0.05;
      vec3 c = texture2D(tDiffuse, vUv).rgb;
      if (reach > 0.0005) {
        vec3 sum = c;
        for (int i = 1; i < 8; i++) sum += texture2D(tDiffuse, vUv + toCentre * reach * float(i) / 7.0).rgb;
        c = sum / 8.0;
      }

      // Grade: a touch more contrast around middle grey, teal in the shadows and warm in the highlights,
      // a little extra colour, and a soft vignette.
      float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
      c = mix(vec3(l), c, 1.14);
      c = pow(max(c, vec3(0.0)) / 0.18, vec3(1.1)) * 0.18;
      float hi = smoothstep(0.05, 0.9, l);
      c *= mix(vec3(0.93, 1.0, 1.07), vec3(1.07, 1.0, 0.92), hi);
      float v = length(toCentre * vec2(uAspect, 1.0) * 1.15);
      c *= 1.0 - 0.38 * smoothstep(0.45, 1.0, v);

      gl_FragColor = vec4(c, 1.0);
    }`,
};

export class PostFx {
  private readonly composer: EffectComposer;
  private readonly look: ShaderPass;
  private readonly gtao: GTAOPass;

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.Camera,
  ) {
    const size = renderer.getSize(new THREE.Vector2());
    const pr = renderer.getPixelRatio();
    // Multisampled so edges stay clean without a separate anti-aliasing pass.
    const target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 });
    this.composer = new EffectComposer(renderer, target);
    this.composer.setPixelRatio(pr);
    this.composer.addPass(new RenderPass(scene, camera));

    this.gtao = new GTAOPass(scene, camera, size.x * pr, size.y * pr);
    this.gtao.blendIntensity = 0.9;
    this.gtao.updateGtaoMaterial({
      radius: 0.9,
      distanceExponent: 1.4,
      thickness: 1.5,
      scale: 1.1,
      samples: 12,
      distanceFallOff: 1,
      screenSpaceRadius: false,
    });
    this.gtao.updatePdMaterial({
      lumaPhi: 10,
      depthPhi: 2,
      normalPhi: 3,
      radius: 6,
      radiusExponent: 1,
      rings: 2,
      samples: 12,
    });
    this.composer.addPass(this.gtao);

    this.look = new ShaderPass(LOOK_SHADER);
    this.composer.addPass(this.look);
    this.composer.addPass(new OutputPass());
    this.setSize(size.x, size.y);
  }

  setSize(w: number, h: number): void {
    this.composer.setPixelRatio(this.renderer.getPixelRatio());
    this.composer.setSize(w, h);
    this.look.uniforms.uAspect.value = h > 0 ? w / h : 1;
  }

  /** Speed blur strength 0..1. */
  set blur(v: number) {
    this.look.uniforms.uBlur.value = v;
  }

  render(dt: number): void {
    this.composer.render(dt);
  }

  dispose(): void {
    this.composer.dispose();
    this.gtao.dispose();
  }
}
