import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { MeshBVH } from 'three-mesh-bvh';
import { SuitAudio } from './audio.js';

// ============================================================ constants
const MODEL_URL = 'assets/pool.glb';
const EYE = 1.7;                 // eye height above the feet, m
const RADIUS = 0.3;              // body capsule radius
const SEG = 1.1;                 // capsule segment length (top sphere centre -> bottom sphere centre)
const FEET = SEG + RADIUS;       // from capsule top centre down to the feet
const WALK = 1.45;               // heavy suit: slow walk, m/s
const ACCEL = 3.2;               // velocity damping rate (inertia)
const GRAVITY = 9.81;
const H_FOV = 108;               // ultra-wide "0.7x" lens, before barrel distortion
const DISTORT = 0.13;            // barrel distortion strength (soft)
const BOUNDS = { x: 12.45, z: 21.45 };          // the hangar interior (player never leaves it)
const POOL = { x: 5.0, z: 12.5 };
// ladders (x of the wall, z range) – climbable from inside the pool
const LADDERS = [{ x: 5.0, z0: -9.55, z1: -9.0 }, { x: -5.0, z0: -9.55, z1: -9.0 }, { x: 5.0, z0: 11.25, z1: 11.8 }];
// start: shallow-end corner, looking down the pool towards the light
const START = { pos: new THREE.Vector3(-6.3, 0, 15.2), yaw: -0.333, pitch: -0.12 };

const isTouch = matchMedia('(pointer: coarse)').matches || 'ontouchstart' in window;

// ============================================================ renderer / scene
const canvas = document.getElementById('view');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance' });
const DPR = Math.min(window.devicePixelRatio || 1, isTouch ? 1.5 : 2);
renderer.setPixelRatio(DPR);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
renderer.toneMapping = THREE.NoToneMapping;           // tone mapping happens in the helmet pass

const scene = new THREE.Scene();
const HAZE = new THREE.Color(0.44, 0.45, 0.47);
scene.background = new THREE.Color(0.34, 0.4, 0.5);
scene.fog = new THREE.FogExp2(HAZE, 0.018);

const camera = new THREE.PerspectiveCamera(70, 1, 0.05, 400);
camera.rotation.order = 'YXZ';

const pmrem = new THREE.PMREMGenerator(renderer);
scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
scene.environmentIntensity = 0.22;

// sunlight through the broken roof (same direction as the Blender sun)
const SUN_DIR = new THREE.Vector3(-0.45, -0.7, 0.55).normalize();
const sun = new THREE.DirectionalLight(0xffe9cc, 3.4);
sun.position.copy(SUN_DIR).multiplyScalar(-70);
sun.target.position.set(0, 0, 0);
sun.castShadow = true;
sun.shadow.mapSize.set(isTouch ? 2048 : 4096, isTouch ? 2048 : 4096);
Object.assign(sun.shadow.camera, { left: -34, right: 34, top: 34, bottom: -34, near: 30, far: 120 });
sun.shadow.bias = -0.0004;
sun.shadow.normalBias = 0.035;
scene.add(sun, sun.target);
const hemi = new THREE.HemisphereLight(0xb8c4d4, 0x4a4238, 0.42);
scene.add(hemi);

// ============================================================ helmet post pass (0.7x barrel lens, vignette, visor glints)
const rtOpts = { type: THREE.HalfFloatType, samples: renderer.capabilities.isWebGL2 ? 4 : 0, depthBuffer: true };
const rt = new THREE.WebGLRenderTarget(4, 4, rtOpts);
const post = new THREE.ShaderMaterial({
  uniforms: {
    tScene: { value: rt.texture },
    res: { value: new THREE.Vector2(1, 1) },
    k: { value: DISTORT },
    exposure: { value: 1.0 },
    glint: { value: new THREE.Vector2() },
    time: { value: 0 },
  },
  vertexShader: /* glsl */`
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
  fragmentShader: /* glsl */`
    precision highp float;
    uniform sampler2D tScene; uniform vec2 res; uniform float k, exposure, time; uniform vec2 glint;
    varying vec2 vUv;
    vec3 aces(vec3 x) { return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }
    vec3 toSRGB(vec3 c) { return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c)); }
    float band(float d, float r, float w) { float x = (d - r) / w; return exp(-x * x); }
    void main() {
      float aspect = res.x / res.y;
      vec2 p = (vUv - 0.5) * vec2(aspect, 1.0);
      float rmax2 = 0.25 * (aspect * aspect + 1.0);
      float r2 = dot(p, p) / rmax2;                         // 0 centre .. 1 corner
      vec2 suv = 0.5 + (vUv - 0.5) * (1.0 + k * r2) / (1.0 + k);   // soft barrel
      vec3 col = texture2D(tScene, suv).rgb * exposure;
      col = aces(col);
      // vignette of the visor rim, no hard frame
      float r = sqrt(r2);
      col *= mix(0.42, 1.0, smoothstep(1.08, 0.38, r));
      // faint curved reflections on the visor glass, drifting a little with head motion
      vec2 q = p + glint;
      float a1 = band(length(q - vec2(-0.62 * aspect, 1.02)), 1.12, 0.010) * smoothstep(0.25, -0.35, q.x) * smoothstep(-0.05, 0.35, q.y);
      float a2 = band(length(q - vec2(0.85 * aspect, -1.15)), 1.32, 0.022) * smoothstep(-0.05, 0.45, q.x);
      float a3 = band(length(q - vec2(-0.62 * aspect, 1.02)), 1.17, 0.004) * smoothstep(0.1, -0.3, q.x) * smoothstep(0.05, 0.4, q.y);
      col += vec3(0.78, 0.86, 1.0) * (a1 * 0.045 + a2 * 0.022 + a3 * 0.03);
      col += vec3(0.55, 0.62, 0.7) * 0.025 * smoothstep(0.55, 1.05, r);   // glass haze at the edges
      col = toSRGB(col);
      col += (fract(sin(dot(gl_FragCoord.xy + time, vec2(12.9898, 78.233))) * 43758.5453) - 0.5) / 255.0;
      gl_FragColor = vec4(col, 1.0);
    }`,
  depthTest: false, depthWrite: false,
});
const postScene = new THREE.Scene();
const postCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
postScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), post));

function resize() {
  const w = window.innerWidth, h = window.innerHeight;
  renderer.setSize(w, h, false);
  const bw = Math.floor(w * DPR), bh = Math.floor(h * DPR);
  rt.setSize(bw, bh);
  post.uniforms.res.value.set(bw, bh);
  camera.aspect = w / h;
  // horizontal FOV on landscape, the same angle vertically on portrait phones
  const half = THREE.MathUtils.degToRad(H_FOV / 2);
  const v = camera.aspect >= 1 ? 2 * Math.atan(Math.tan(half) / camera.aspect) : 2 * half;
  camera.fov = THREE.MathUtils.radToDeg(v);
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', resize);
resize();

// ============================================================ smoothing helpers (frame-rate independent)
const damp = (a, b, lambda, dt) => a + (b - a) * (1 - Math.exp(-lambda * dt));
function smoothDamp(cur, target, st, time, dt) {          // critically damped spring
  const omega = 2 / time, x = omega * dt;
  const e = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
  const change = cur - target, temp = (st.v + omega * change) * dt;
  st.v = (st.v - omega * temp) * e;
  return target + (change + temp) * e;
}

// ============================================================ player state
const player = {
  pos: new THREE.Vector3(),            // capsule top-sphere centre
  vel: new THREE.Vector3(),            // horizontal velocity in xz, y = vertical
  onGround: false,
};
const look = { yaw: START.yaw, pitch: START.pitch, tYaw: START.yaw, tPitch: START.pitch, sy: { v: 0 }, sp: { v: 0 } };
const head = { y: 0, sy: { v: 0 }, bob: 0, phase: 0, step: 0, breath: 0, speedK: 0 };
let collider = null;

function resetPlayer() {
  player.pos.set(START.pos.x, START.pos.y + FEET + 0.02, START.pos.z);
  player.vel.set(0, 0, 0);
  look.yaw = look.tYaw = START.yaw; look.pitch = look.tPitch = START.pitch;
  head.y = player.pos.y - FEET + EYE;
}

// ============================================================ input
const keys = new Set();
const move = new THREE.Vector2();      // x = strafe, y = forward  (-1..1)
const touchMove = new THREE.Vector2();
let playing = false;

addEventListener('keydown', (e) => { keys.add(e.code); if (playing && e.code.startsWith('Arrow')) e.preventDefault(); });
addEventListener('keyup', (e) => keys.delete(e.code));
addEventListener('blur', () => keys.clear());

const MOUSE_SENS = 0.0021;
document.addEventListener('mousemove', (e) => {
  if (!playing || document.pointerLockElement !== canvas) return;
  look.tYaw -= e.movementX * MOUSE_SENS;
  look.tPitch -= e.movementY * MOUSE_SENS;
  look.tPitch = THREE.MathUtils.clamp(look.tPitch, -1.35, 1.35);
});

// touch: left half = invisible joystick, right half = swipe to look
const touches = new Map();
const JOY = 70;
canvas.addEventListener('touchstart', (e) => {
  if (!playing) return;
  e.preventDefault();
  for (const t of e.changedTouches) {
    const left = t.clientX < window.innerWidth / 2;
    touches.set(t.identifier, { left, x0: t.clientX, y0: t.clientY, x: t.clientX, y: t.clientY });
  }
}, { passive: false });
canvas.addEventListener('touchmove', (e) => {
  if (!playing) return;
  e.preventDefault();
  for (const t of e.changedTouches) {
    const s = touches.get(t.identifier); if (!s) continue;
    if (s.left) {
      let dx = (t.clientX - s.x0) / JOY, dy = (t.clientY - s.y0) / JOY;
      const l = Math.hypot(dx, dy); if (l > 1) { dx /= l; dy /= l; }
      touchMove.set(dx, -dy);
    } else {
      look.tYaw -= (t.clientX - s.x) * 0.0052;
      look.tPitch = THREE.MathUtils.clamp(look.tPitch - (t.clientY - s.y) * 0.0052, -1.35, 1.35);
    }
    s.x = t.clientX; s.y = t.clientY;
  }
}, { passive: false });
const endTouch = (e) => {
  for (const t of e.changedTouches) {
    const s = touches.get(t.identifier);
    if (s && s.left) touchMove.set(0, 0);
    touches.delete(t.identifier);
  }
};
canvas.addEventListener('touchend', endTouch);
canvas.addEventListener('touchcancel', endTouch);
addEventListener('contextmenu', (e) => e.preventDefault());

function readMove() {
  let x = 0, y = 0;
  if (keys.has('KeyW') || keys.has('ArrowUp')) y += 1;
  if (keys.has('KeyS') || keys.has('ArrowDown')) y -= 1;
  if (keys.has('KeyD') || keys.has('ArrowRight')) x += 1;
  if (keys.has('KeyA') || keys.has('ArrowLeft')) x -= 1;
  move.set(x, y);
  if (move.lengthSq() > 1) move.normalize();
  if (touchMove.lengthSq() > 0.0004) move.copy(touchMove);
  return move;
}

// ============================================================ start screen / pointer lock
const menu = document.getElementById('menu');
const playBtn = document.getElementById('play');
const loading = document.getElementById('loading');
const fill = document.getElementById('fill');
const audio = new SuitAudio();

function showMenu() {
  playing = false; keys.clear(); touchMove.set(0, 0); touches.clear();
  document.body.classList.add('in-menu');
  menu.classList.remove('hidden');
  audio.pause();
}
function startPlaying() {
  playing = true;
  document.body.classList.remove('in-menu');
  menu.classList.add('hidden');
}
playBtn.addEventListener('click', () => {
  audio.start();
  if (isTouch) { startPlaying(); return; }
  const r = canvas.requestPointerLock();
  if (r && r.catch) r.catch(() => {});
});
document.addEventListener('pointerlockchange', () => {
  if (document.pointerLockElement === canvas) startPlaying();
  else if (!isTouch) showMenu();
});
document.addEventListener('pointerlockerror', () => {});

// ============================================================ load the model
const loader = new GLTFLoader();
loader.load(MODEL_URL, (gltf) => {
  const root = gltf.scene;
  scene.add(root);
  root.updateMatrixWorld(true);
  const colGeoms = [];
  root.traverse((o) => {
    if (!o.isMesh) return;
    const name = o.name || '';
    const ud = o.userData || {};
    const m = o.material;
    o.castShadow = !/Dry_Leaves|Weeds|Paper|Gravel|Ground_Outside|Window_Glass|Spray|Paint|Sign_Text|Deck_|Graffiti|Block_Num/.test(name);
    o.receiveShadow = true;
    if (ud.ds) m.side = THREE.DoubleSide;
    const mn = m.name || '';
    if (/Window_Glass/.test(mn)) { m.transparent = true; m.opacity = 0.32; m.depthWrite = false; m.roughness = 0.15; }
    if (/Bottle_/.test(mn)) { m.transparent = true; m.opacity = 0.78; m.roughness = 0.08; }
    if (/Stagnant_Water/.test(mn)) { m.roughness = 0.04; m.metalness = 0; m.envMapIntensity = 0.45; }
    if (/Spray_|Paint_|Sign_Red/.test(mn)) {
      m.transparent = true; m.opacity = 0.86;
      m.polygonOffset = true; m.polygonOffsetFactor = -2; m.polygonOffsetUnits = -2;
    }
    if (ud.col) colGeoms.push(o);
  });
  collider = buildCollider(colGeoms);
  resetPlayer();
  updateCamera(0, 0);
  // compile shaders, render the first frame, then fade the loading screen
  renderer.compile(scene, camera);
  renderFrame(0);
  document.body.classList.add('in-menu');
  menu.classList.remove('hidden');
  requestAnimationFrame(() => loading.classList.add('done'));
  setTimeout(() => loading.remove(), 1500);
}, (e) => {
  if (e.lengthComputable && e.total) fill.style.width = `${(100 * e.loaded / e.total).toFixed(1)}%`;
}, (err) => {
  console.warn('Model failed to load', err);
});

// merge every collision mesh (only the part a person can touch) into one BVH
function buildCollider(meshes) {
  const out = [];
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  for (const mesh of meshes) {
    const g = mesh.geometry, pos = g.attributes.position, idx = g.index;
    const n = idx ? idx.count : pos.count;
    const mw = mesh.matrixWorld;
    for (let i = 0; i < n; i += 3) {
      const i0 = idx ? idx.getX(i) : i, i1 = idx ? idx.getX(i + 1) : i + 1, i2 = idx ? idx.getX(i + 2) : i + 2;
      a.fromBufferAttribute(pos, i0).applyMatrix4(mw);
      b.fromBufferAttribute(pos, i1).applyMatrix4(mw);
      c.fromBufferAttribute(pos, i2).applyMatrix4(mw);
      if (Math.min(a.y, b.y, c.y) > 2.6) continue;            // roof and high beams are out of reach
      out.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(out, 3));
  geo.boundsTree = new MeshBVH(geo);
  const mesh = new THREE.Mesh(geo);
  mesh.visible = false;
  return mesh;
}

// ============================================================ physics: capsule vs BVH
const tmpBox = new THREE.Box3(), tmpSeg = new THREE.Line3();
const triPt = new THREE.Vector3(), capPt = new THREE.Vector3(), delta = new THREE.Vector3(), newPos = new THREE.Vector3();
const wish = new THREE.Vector3();

function physicsStep(dt, input) {
  // desired horizontal velocity in world space from the input and the (smoothed) look direction
  const sin = Math.sin(look.yaw), cos = Math.cos(look.yaw);
  wish.set(input.x * cos - input.y * sin, 0, -input.x * sin - input.y * cos).multiplyScalar(WALK);

  // ladders: pushing towards the pool wall next to one lifts you up out of the pool
  let climbing = false;
  const feetY = player.pos.y - FEET;
  if (Math.abs(player.pos.x) < POOL.x && Math.abs(player.pos.z) < POOL.z && feetY < 0.12) {
    for (const L of LADDERS) {
      const toward = Math.sign(L.x);
      if (Math.abs(L.x - player.pos.x) < 0.75 && player.pos.z > L.z0 - 0.35 && player.pos.z < L.z1 + 0.35 &&
          wish.x * toward > 0.35) { climbing = true; break; }
    }
  }

  player.vel.x = damp(player.vel.x, wish.x, ACCEL, dt);
  player.vel.z = damp(player.vel.z, wish.z, ACCEL, dt);
  if (climbing) player.vel.y = damp(player.vel.y, 1.05, 6, dt);
  else if (player.onGround) player.vel.y = -0.5;          // keeps us glued to slopes and steps down
  else player.vel.y -= GRAVITY * dt;
  if (climbing && feetY > -0.05) player.vel.y = Math.max(player.vel.y, 1.2);

  player.pos.addScaledVector(player.vel, dt);

  // resolve against the world
  tmpSeg.start.copy(player.pos);
  tmpSeg.end.copy(player.pos).y -= SEG;
  tmpBox.makeEmpty(); tmpBox.expandByPoint(tmpSeg.start); tmpBox.expandByPoint(tmpSeg.end);
  tmpBox.min.addScalar(-RADIUS); tmpBox.max.addScalar(RADIUS);
  collider.geometry.boundsTree.shapecast({
    intersectsBounds: (box) => box.intersectsBox(tmpBox),
    intersectsTriangle: (tri) => {
      const d = tri.closestPointToSegment(tmpSeg, triPt, capPt);
      if (d < RADIUS) {
        const depth = RADIUS - d;
        const dir = capPt.sub(triPt).normalize();
        tmpSeg.start.addScaledVector(dir, depth);
        tmpSeg.end.addScaledVector(dir, depth);
      }
    },
  });
  newPos.copy(tmpSeg.start);
  delta.subVectors(newPos, player.pos);
  player.onGround = delta.y > Math.abs(dt * player.vel.y * 0.25) || (climbing && delta.y > 0);
  const off = Math.max(0, delta.length() - 1e-5);
  delta.normalize().multiplyScalar(off);
  player.pos.add(delta);
  if (!player.onGround) {
    delta.normalize();
    player.vel.addScaledVector(delta, -delta.dot(player.vel));
  } else if (!climbing) {
    player.vel.y = 0;
  }

  // never leave the hangar
  player.pos.x = THREE.MathUtils.clamp(player.pos.x, -BOUNDS.x, BOUNDS.x);
  player.pos.z = THREE.MathUtils.clamp(player.pos.z, -BOUNDS.z, BOUNDS.z);
  if (player.pos.y < -10) resetPlayer();
}

// ============================================================ camera: suit, breathing, inertia
let time = 0;
const prevLook = { yaw: look.yaw, pitch: look.pitch };
function updateCamera(dt, speed01) {
  // view lags behind the input like a head inside a helmet
  look.yaw = smoothDamp(look.yaw, look.tYaw, look.sy, 0.14, Math.max(dt, 1e-4));
  look.pitch = smoothDamp(look.pitch, look.tPitch, look.sp, 0.16, Math.max(dt, 1e-4));

  head.speedK = damp(head.speedK, speed01, 4, dt);
  // heavy steps: phase speed follows walking speed, each half cycle is one footstep
  head.phase += dt * Math.PI * 1.55 * head.speedK;
  const stepIdx = Math.floor(head.phase / Math.PI);
  if (stepIdx !== head.step) { head.step = stepIdx; if (head.speedK > 0.25 && player.onGround) audio.step(0.6 + 0.4 * head.speedK); }
  const k = head.speedK;
  const bobY = -Math.abs(Math.sin(head.phase)) * 0.045 * k + 0.022 * k;
  const bobX = Math.sin(head.phase) * 0.028 * k;
  const roll = Math.sin(head.phase) * 0.011 * k;
  const bobPitch = Math.sin(head.phase * 2) * 0.006 * k;

  // breathing: slow rise and fall, mostly felt when standing still
  head.breath += dt;
  const idle = 1 - k;
  const br = Math.sin(head.breath * 2 * Math.PI / 4.4);
  const breathY = br * 0.009 * (0.4 + 0.6 * idle);
  const breathPitch = Math.sin(head.breath * 2 * Math.PI / 4.4 - 0.6) * 0.0035 * (0.4 + 0.6 * idle);

  // eye height follows the body through a spring: soft landings and smooth steps
  const eye = player.pos.y - FEET + EYE;
  head.y = smoothDamp(head.y, eye, head.sy, 0.09, Math.max(dt, 1e-4));

  const sin = Math.sin(look.yaw), cos = Math.cos(look.yaw);
  camera.position.set(player.pos.x + cos * bobX, head.y + bobY + breathY, player.pos.z - sin * bobX);
  camera.rotation.set(look.pitch + bobPitch + breathPitch, look.yaw, roll);

  // visor glints drift slightly against head rotation
  const g = post.uniforms.glint.value;
  g.x = damp(g.x, THREE.MathUtils.clamp((look.yaw - prevLook.yaw) * 2.5, -0.06, 0.06), 3, dt);
  g.y = damp(g.y, THREE.MathUtils.clamp((prevLook.pitch - look.pitch) * 2.5, -0.06, 0.06), 3, dt);
  prevLook.yaw = look.yaw; prevLook.pitch = look.pitch;
}

function renderFrame(dt) {
  post.uniforms.time.value = time;
  renderer.setRenderTarget(rt);
  renderer.render(scene, camera);
  renderer.setRenderTarget(null);
  renderer.render(postScene, postCam);
}

// ============================================================ main loop
let last = performance.now();
function frame(now) {
  requestAnimationFrame(frame);
  const dt = Math.min((now - last) / 1000, 0.1);
  last = now;
  time += dt;
  if (!collider) return;
  const input = playing ? readMove() : move.set(0, 0);
  const sub = Math.max(1, Math.ceil(dt / (1 / 120)));
  for (let i = 0; i < sub; i++) physicsStep(dt / sub, input);
  const hs = Math.hypot(player.vel.x, player.vel.z);
  updateCamera(dt, Math.min(1, hs / WALK));
  audio.breath(dt, Math.min(1, hs / WALK));
  renderFrame(dt);
}
requestAnimationFrame(frame);
