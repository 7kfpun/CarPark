import * as THREE from 'three';
import { dustRate } from './fxMath';
import type { VehicleDef } from './vehicles';

// Tyre dust/smoke (a pooled point sprite system) and volumetric headlight beams (two additive cones
// with a soft falloff), plus one real spot light so the beams actually light the ground. All of it is
// generated in code; the cones and sprites are the only geometry and nothing is downloaded.

const MAX_PARTICLES = 96;
const BEAM_LENGTH = 9;
const BEAM_RADIUS = 1.7;
/** Spot light strength at full darkness (candela; three.js uses physical units). */
const SPOT_INTENSITY = 40;

const PARTICLE_VERT = /* glsl */ `
attribute float aSize;
attribute float aAlpha;
uniform float uScale;
varying float vAlpha;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = aSize * uScale / max(0.1, -mv.z);
  vAlpha = aAlpha;
}`;

const PARTICLE_FRAG = /* glsl */ `
uniform vec3 uColor;
varying float vAlpha;
void main() {
  vec2 d = gl_PointCoord - 0.5;
  float r2 = dot(d, d) * 4.0;
  if (r2 > 1.0) discard;
  float a = vAlpha * (1.0 - r2) * (1.0 - r2);
  gl_FragColor = vec4(uColor, a);
}`;

const BEAM_VERT = /* glsl */ `
varying vec2 vUv;
varying vec3 vNormal;
varying vec3 vView;
void main() {
  vUv = uv;
  vNormal = normalize(normalMatrix * normal);
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vView = -mv.xyz;
  gl_Position = projectionMatrix * mv;
}`;

const BEAM_FRAG = /* glsl */ `
uniform vec3 uColor;
uniform float uIntensity;
varying vec2 vUv;
varying vec3 vNormal;
varying vec3 vView;
void main() {
  // Soft edges (the silhouette fades out) but never fully dark when seen down the axis from behind;
  // fading along the length and in from the lamp.
  float facing = abs(dot(normalize(vNormal), normalize(vView)));
  float along = pow(1.0 - vUv.y, 1.5) * smoothstep(0.0, 0.05, vUv.y);
  gl_FragColor = vec4(uColor, uIntensity * 0.42 * along * (0.3 + 0.7 * facing * facing));
}`;

/** The car's state the effects read each frame. */
export interface CarState {
  x: number;
  y: number;
  z: number;
  heading: number;
  pitch: number;
  v: number;
  steer: number;
  braking: boolean;
}

export interface EffectsFrame {
  dt: number;
  car: CarState;
  vehicle: VehicleDef;
  handbrake: boolean;
  /** True while the car is being driven (not paused, in a menu or finished). */
  driving: boolean;
  /** Scene brightness 0..1 (the sky level): dims the dust so it does not glow in the dark. */
  light: number;
  /** Headlight beam level 0..1 (see headlightLevel). */
  beams: number;
  reducedMotion: boolean;
  /** Drawing-buffer height in px and the camera's vertical field of view in degrees, to size the sprites. */
  viewHeight: number;
  fov: number;
}

export class Effects {
  readonly group = new THREE.Group();
  private readonly pose = new THREE.Group();
  private readonly points: THREE.Points;
  private readonly geo = new THREE.BufferGeometry();
  private readonly pos = new Float32Array(MAX_PARTICLES * 3);
  private readonly size = new Float32Array(MAX_PARTICLES);
  private readonly alpha = new Float32Array(MAX_PARTICLES);
  private readonly vel = new Float32Array(MAX_PARTICLES * 3);
  private readonly age = new Float32Array(MAX_PARTICLES).fill(1);
  private readonly life = new Float32Array(MAX_PARTICLES).fill(1);
  private readonly size0 = new Float32Array(MAX_PARTICLES);
  private readonly peak = new Float32Array(MAX_PARTICLES);
  private next = 0;
  private owed = 0;
  private lastV = 0;
  private accel = 0;
  private readonly pmat: THREE.ShaderMaterial;
  private readonly beams: THREE.Mesh[] = [];
  private readonly beamMat: THREE.ShaderMaterial;
  private readonly spot = new THREE.SpotLight(0xfff0d4, 0, 22, 0.6, 0.75, 1.1);
  private spotOn = false;
  private enabled = true;
  private readonly scene: THREE.Scene;
  private readonly rand: () => number;

  constructor(scene: THREE.Scene, rand: () => number = Math.random) {
    this.scene = scene;
    this.rand = rand;
    for (let i = 0; i < MAX_PARTICLES; i++) this.pos[i * 3 + 1] = -100;
    this.geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3));
    this.geo.setAttribute('aSize', new THREE.BufferAttribute(this.size, 1));
    this.geo.setAttribute('aAlpha', new THREE.BufferAttribute(this.alpha, 1));
    this.pmat = new THREE.ShaderMaterial({
      vertexShader: PARTICLE_VERT,
      fragmentShader: PARTICLE_FRAG,
      uniforms: { uScale: { value: 400 }, uColor: { value: new THREE.Color(0xc4bcae) } },
      transparent: true,
      depthWrite: false,
    });
    this.points = new THREE.Points(this.geo, this.pmat);
    this.points.frustumCulled = false; // positions move every frame and the bounds are never refreshed
    this.points.renderOrder = 2;
    this.group.add(this.points);

    // Beams live in the car's own frame: +z is forward. The cone is built apex-first along +y, then laid along +z.
    this.beamMat = new THREE.ShaderMaterial({
      vertexShader: BEAM_VERT,
      fragmentShader: BEAM_FRAG,
      uniforms: { uColor: { value: new THREE.Color(0xfff1d0) }, uIntensity: { value: 0 } },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    const cone = new THREE.CylinderGeometry(BEAM_RADIUS, 0.06, BEAM_LENGTH, 28, 1, true);
    cone.translate(0, BEAM_LENGTH / 2, 0);
    cone.rotateX(Math.PI / 2);
    for (let i = 0; i < 2; i++) {
      const m = new THREE.Mesh(cone, this.beamMat);
      m.rotation.x = 0.07; // dip towards the road
      m.renderOrder = 3;
      m.frustumCulled = false;
      m.visible = false;
      this.beams.push(m);
      this.pose.add(m);
    }
    this.pose.rotation.order = 'YXZ';
    this.spot.castShadow = false;
    this.pose.add(this.spot, this.spot.target);
    this.group.add(this.pose);
    scene.add(this.group);
  }

  /** Master switch (Settings > Cinematic effects). Off hides everything and drops the spot light. */
  setEnabled(on: boolean): void {
    this.enabled = on;
    if (!on) {
      this.group.visible = false;
      this.clear();
    }
  }

  /** A restart, level change or replay jump: no puffs hanging in the air. */
  clear(): void {
    this.age.fill(1);
    this.life.fill(1);
    this.alpha.fill(0);
    this.size.fill(0);
    this.geo.attributes.aAlpha.needsUpdate = true;
    this.geo.attributes.aSize.needsUpdate = true;
    this.owed = 0;
    this.accel = 0;
  }

  /** Adds or removes the real light: it is part of every material's shader, so it is only worth it on High. */
  setSpotLight(on: boolean): void {
    this.spotOn = on;
    if (!on) this.spot.intensity = 0;
    this.spot.visible = on;
  }

  update(f: EffectsFrame): void {
    if (!this.enabled) return;
    this.group.visible = true;
    const { car, vehicle: veh } = f;

    // Beams and light follow the car's pose.
    this.pose.position.set(car.x, car.y, car.z);
    this.pose.rotation.y = car.heading;
    this.pose.rotation.x = -car.pitch;
    const lampX = veh.width * 0.3;
    const lampZ = veh.length / 2 - 0.2;
    for (let i = 0; i < 2; i++) {
      this.beams[i].position.set(i === 0 ? -lampX : lampX, 0.62, lampZ);
      this.beams[i].visible = f.beams > 0.01;
    }
    this.beamMat.uniforms.uIntensity.value = f.beams;
    this.spot.position.set(0, 0.7, lampZ);
    this.spot.target.position.set(0, 0, lampZ + 8);
    this.spot.intensity = this.spotOn ? SPOT_INTENSITY * f.beams : 0;

    this.pmat.uniforms.uScale.value = f.viewHeight / (2 * Math.tan((f.fov * Math.PI) / 360));
    const tint = 0.3 + 0.7 * f.light;
    (this.pmat.uniforms.uColor.value as THREE.Color).setRGB(0.77 * tint, 0.74 * tint, 0.68 * tint);

    // Acceleration, smoothed (the physics step is fixed, but the frame loop is not).
    if (f.dt > 0) this.accel += ((car.v - this.lastV) / f.dt - this.accel) * Math.min(1, f.dt * 8);
    this.lastV = car.v;

    if (f.driving && !f.reducedMotion) {
      const rate = dustRate({
        v: car.v,
        accel: this.accel,
        steer: veh.maxSteer > 0 ? car.steer / veh.maxSteer : 0,
        braking: car.braking,
        handbrake: f.handbrake,
        maxSpeed: veh.maxFwd,
      });
      this.owed += rate * f.dt;
      while (this.owed >= 1) {
        this.owed -= 1;
        this.spawn(car, veh);
      }
    } else this.owed = 0;

    this.advance(f.dt);
  }

  private spawn(car: CarState, veh: VehicleDef): void {
    const i = this.next;
    this.next = (this.next + 1) % MAX_PARTICLES;
    const side = this.rand() < 0.5 ? -1 : 1;
    // Rear wheel position in world space.
    const lx = side * (veh.width / 2 - 0.15);
    const lz = -veh.wheelbase / 2;
    const sin = Math.sin(car.heading);
    const cos = Math.cos(car.heading);
    const wx = car.x + lx * cos + lz * sin;
    const wz = car.z - lx * sin + lz * cos;
    this.pos[i * 3] = wx + (this.rand() - 0.5) * 0.2;
    this.pos[i * 3 + 1] = car.y + 0.12;
    this.pos[i * 3 + 2] = wz + (this.rand() - 0.5) * 0.2;
    // Drift away from the car's travel direction with a little sideways spread and lift.
    const back = car.v >= 0 ? -1 : 1;
    const spread = (this.rand() - 0.5) * 0.9;
    this.vel[i * 3] = (sin * back + cos * spread) * (0.25 + this.rand() * 0.3);
    this.vel[i * 3 + 1] = 0.25 + this.rand() * 0.35;
    this.vel[i * 3 + 2] = (cos * back - sin * spread) * (0.25 + this.rand() * 0.3);
    this.age[i] = 0;
    this.life[i] = 0.9 + this.rand() * 0.7;
    this.size0[i] = 0.2 + this.rand() * 0.15;
    this.peak[i] = 0.14 + this.rand() * 0.1;
  }

  private advance(dt: number): void {
    for (let i = 0; i < MAX_PARTICLES; i++) {
      if (this.age[i] >= this.life[i]) {
        this.alpha[i] = 0;
        continue;
      }
      this.age[i] += dt;
      const t = Math.min(1, this.age[i] / this.life[i]);
      const drag = Math.exp(-dt * 1.6);
      this.vel[i * 3] *= drag;
      this.vel[i * 3 + 2] *= drag;
      this.vel[i * 3 + 1] *= Math.exp(-dt * 0.8);
      this.pos[i * 3] += this.vel[i * 3] * dt;
      this.pos[i * 3 + 1] += this.vel[i * 3 + 1] * dt;
      this.pos[i * 3 + 2] += this.vel[i * 3 + 2] * dt;
      this.size[i] = this.size0[i] * (1 + t * 2.2);
      this.alpha[i] = this.peak[i] * Math.min(1, t * 10) * (1 - t) ** 1.5;
    }
    this.geo.attributes.position.needsUpdate = true;
    this.geo.attributes.aSize.needsUpdate = true;
    this.geo.attributes.aAlpha.needsUpdate = true;
  }

  dispose(): void {
    this.scene.remove(this.group);
    this.geo.dispose();
    this.pmat.dispose();
    this.beamMat.dispose();
    for (const b of this.beams) b.geometry.dispose();
  }
}
