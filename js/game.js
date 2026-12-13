import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { MeshBVH } from 'three-mesh-bvh';
import { SuitAudio } from './audio.js';

// ============================================================ constants
const MODEL_URL = 'assets/pool.glb';
const RADIUS = 0.3;              // body capsule radius
const SEG_STAND = 1.1;           // capsule segment (top sphere centre -> bottom sphere centre)
const SEG_CROUCH = 0.48;
const EYE_STAND = 1.7;           // eye height above the feet
const EYE_CROUCH = 1.05;
const WALK = 1.45;               // heavy suit: slow walk, m/s
const RUN = 3.1;                 // Shift
const CROUCH_SPEED = 0.8;        // Ctrl
const ACCEL = 3.2;               // velocity damping rate (inertia)
const GRAVITY = 9.81;
const H_FOV = 108;               // ultra-wide "0.7x" lens, before barrel distortion
const DISTORT = 0.13;            // barrel distortion strength (soft)
const BOUNDS = { x: 12.45, z: 21.45 };          // the hangar interior (player never leaves it)
const POOL = { x: 5.0, z: 12.5 };
// ladders (x of the wall, z range) – climbable from inside the pool
const LADDERS = [{ x: 5.0, z0: -9.55, z1: -9.0 }, { x: -5.0, z0: -9.55, z1: -9.0 }, { x: 5.0, z0: 11.25, z1: 11.8 }];
// start: shallow-end corner, looking down the pool towards the lights
const START = { pos: new THREE.Vector3(-6.3, 0, 15.2), yaw: -0.333, pitch: -0.1 };
// blender (x, y, z) -> three (x, z, -y)
const b2t = (x, y, z) => new THREE.Vector3(x, z, -y);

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
scene.fog = new THREE.FogExp2(new THREE.Color(0.028, 0.032, 0.048), 0.03);
scene.background = new THREE.Color(0.01, 0.012, 0.02);

const camera = new THREE.PerspectiveCamera(70, 1, 0.05, 500);
camera.rotation.order = 'YXZ';

const pmrem = new THREE.PMREMGenerator(renderer);
scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
scene.environmentIntensity = 0.05;

// low evening sun behind the back wall: long orange streaks through the door and the holes
const SUN_DIR = b2t(-0.28, -0.94, -0.2).normalize();          // direction the light travels
const sun = new THREE.DirectionalLight(0xff8a4c, 1.4);
sun.position.copy(SUN_DIR).multiplyScalar(-80);
sun.target.position.set(0, 0, 0);
sun.castShadow = true;
sun.shadow.mapSize.set(isTouch ? 2048 : 4096, isTouch ? 2048 : 4096);
Object.assign(sun.shadow.camera, { left: -30, right: 30, top: 18, bottom: -18, near: 40, far: 130 });
sun.shadow.bias = -0.0005;
sun.shadow.normalBias = 0.04;
scene.add(sun, sun.target);
scene.add(new THREE.HemisphereLight(0x33405e, 0x1a1410, 0.14));

// dusk sky dome: deep blue above, orange glow low where the sun has just gone
const sky = new THREE.Mesh(
  new THREE.SphereGeometry(400, 32, 16),
  new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, fog: false,
    uniforms: { sunDir: { value: SUN_DIR.clone().negate() } },
    vertexShader: `varying vec3 vDir; void main(){ vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: `
      varying vec3 vDir; uniform vec3 sunDir;
      void main(){
        float h = clamp(vDir.y, -0.1, 1.0);
        vec3 zen = vec3(0.006, 0.01, 0.03), mid = vec3(0.03, 0.04, 0.09), hor = vec3(0.32, 0.12, 0.05);
        vec3 c = mix(hor, mid, smoothstep(0.0, 0.18, h));
        c = mix(c, zen, smoothstep(0.18, 0.7, h));
        float s = max(dot(normalize(vec3(vDir.x, 0.0, vDir.z)), normalize(vec3(sunDir.x, 0.0, sunDir.z))), 0.0);
        c += vec3(0.6, 0.22, 0.06) * pow(s, 6.0) * smoothstep(0.35, 0.0, h);
        gl_FragColor = vec4(c, 1.0);
      }`,
  }),
);
sky.renderOrder = -1;
scene.add(sky);

// ============================================================ helmet post pass (0.7x lens, vignette, breath vapour)
const rt = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, samples: renderer.capabilities.isWebGL2 ? 4 : 0, depthBuffer: true });
const post = new THREE.ShaderMaterial({
  uniforms: {
    tScene: { value: rt.texture },
    res: { value: new THREE.Vector2(1, 1) },
    k: { value: DISTORT },
    exposure: { value: 1.1 },
    vapor: { value: 0 },
    time: { value: 0 },
  },
  vertexShader: /* glsl */`
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
  fragmentShader: /* glsl */`
    precision highp float;
    uniform sampler2D tScene; uniform vec2 res; uniform float k, exposure, time, vapor;
    varying vec2 vUv;
    vec3 aces(vec3 x) { return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }
    vec3 toSRGB(vec3 c) { return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c)); }
    float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
    float vnoise(vec2 p) {
      vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
      return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
    }
    float fbm(vec2 p) { float v = 0.0, a = 0.5; for (int i = 0; i < 4; i++) { v += a * vnoise(p); p *= 2.03; a *= 0.5; } return v; }
    void main() {
      float aspect = res.x / res.y;
      vec2 p = (vUv - 0.5) * vec2(aspect, 1.0);
      float rmax2 = 0.25 * (aspect * aspect + 1.0);
      float r2 = dot(p, p) / rmax2;                                   // 0 centre .. 1 corner
      vec2 suv = 0.5 + (vUv - 0.5) * (1.0 + k * r2) / (1.0 + k);      // soft barrel
      vec3 col = texture2D(tScene, suv).rgb;

      // breath: a light vapour condenses on the visor from below with every exhale and slowly clears
      if (vapor > 0.003) {
        vec2 c = vec2(0.5, -0.06 + 0.16 * vapor);
        vec2 vp = (vUv - c) * vec2(aspect * 0.75, 1.35);
        float shape = smoothstep(1.0, 0.05, length(vp));
        float n = fbm(vUv * vec2(aspect, 1.0) * 3.2 + vec2(time * 0.03, -time * 0.05));
        float m = clamp(vapor * shape * (0.45 + 1.1 * n), 0.0, 1.0);
        vec3 blur = vec3(0.0);
        for (int i = 0; i < 8; i++) {
          float a = float(i) * 0.785398;
          blur += texture2D(tScene, suv + vec2(cos(a), sin(a)) * (0.006 + 0.02 * m) / vec2(aspect, 1.0)).rgb;
        }
        blur /= 8.0;
        vec3 mist = blur * 0.9 + vec3(0.05, 0.056, 0.064) * (0.6 + n);
        col = mix(col, mist, m * 0.9);
      }

      col = aces(col * exposure);
      col *= mix(0.4, 1.0, smoothstep(1.08, 0.36, sqrt(r2)));          // visor vignette, no frame
      col = toSRGB(col);
      col += (hash(gl_FragCoord.xy + fract(time) * 91.0) - 0.5) / 255.0;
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
  vel: new THREE.Vector3(),
  onGround: false,
  seg: SEG_STAND,
  crouch: 0,                           // 0 standing .. 1 crouched (smoothed)
  crouchWanted: false,
};
const look = { yaw: START.yaw, pitch: START.pitch, tYaw: START.yaw, tPitch: START.pitch, sy: { v: 0 }, sp: { v: 0 } };
const head = { y: 0, sy: { v: 0 }, phase: 0, step: 0, move: 0 };
const breath = { phase: 0.5, period: 4.6, effort: 0, fog: 0 };
let collider = null;

const feetY = () => player.pos.y - player.seg - RADIUS;
function resetPlayer() {
  player.seg = SEG_STAND; player.crouch = 0; player.crouchWanted = false;
  player.pos.set(START.pos.x, START.pos.y + SEG_STAND + RADIUS + 0.02, START.pos.z);
  player.vel.set(0, 0, 0);
  look.yaw = look.tYaw = START.yaw; look.pitch = look.tPitch = START.pitch;
  head.y = feetY() + EYE_STAND;
}

// ============================================================ input
const keys = new Set();
const move = new THREE.Vector2();      // x = strafe, y = forward  (-1..1)
const touchMove = new THREE.Vector2();
let playing = false;
const GAME_KEYS = /^(Key[WASD]|Arrow|Shift|Control|Space)/;

addEventListener('keydown', (e) => {
  keys.add(e.code);
  // in game the browser must not react: Ctrl+W, Ctrl+S, arrows scrolling, etc.
  if (playing && (e.ctrlKey || e.metaKey || GAME_KEYS.test(e.code))) e.preventDefault();
});
addEventListener('keyup', (e) => { keys.delete(e.code); if (playing) e.preventDefault(); });
addEventListener('blur', () => keys.clear());

const MOUSE_SENS = 0.0021;
document.addEventListener('mousemove', (e) => {
  if (!playing || document.pointerLockElement !== canvas) return;
  look.tYaw -= e.movementX * MOUSE_SENS;
  look.tPitch = THREE.MathUtils.clamp(look.tPitch - e.movementY * MOUSE_SENS, -1.35, 1.35);
});

// touch: left half = invisible joystick, right half = swipe to look
const touches = new Map();
const JOY = 70;
canvas.addEventListener('touchstart', (e) => {
  if (!playing) return;
  e.preventDefault();
  for (const t of e.changedTouches) {
    touches.set(t.identifier, { left: t.clientX < window.innerWidth / 2, x0: t.clientX, y0: t.clientY, x: t.clientX, y: t.clientY });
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
const running = () => playing && (keys.has('ShiftLeft') || keys.has('ShiftRight'));
const crouchKey = () => playing && (keys.has('ControlLeft') || keys.has('ControlRight'));

// ============================================================ start screen, fullscreen + keyboard lock + pointer lock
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
  audio.resume();
}
function lockPointer() {
  try { const r = canvas.requestPointerLock(); if (r && r.catch) r.catch(() => {}); } catch (e) { /* not available */ }
}
playBtn.addEventListener('click', () => {
  audio.start();
  if (isTouch) { startPlaying(); return; }
  lockPointer();
  // fullscreen + keyboard lock so Ctrl (crouch) + W can't close the tab; hold Esc to leave
  const el = document.documentElement;
  if (!document.fullscreenElement && el.requestFullscreen) {
    el.requestFullscreen({ navigationUI: 'hide' }).then(() => {
      if (navigator.keyboard && navigator.keyboard.lock) navigator.keyboard.lock().catch(() => {});
      if (document.pointerLockElement !== canvas) lockPointer();
    }).catch(() => {});
  }
});
document.addEventListener('pointerlockchange', () => {
  if (document.pointerLockElement === canvas) startPlaying();
  else if (!isTouch) showMenu();
});
document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement) {
    if (navigator.keyboard && navigator.keyboard.unlock) navigator.keyboard.unlock();
    if (document.pointerLockElement) document.exitPointerLock();
  }
});
document.addEventListener('pointerlockerror', () => {});

// ============================================================ load the model
const lights = [];        // { light, base, flicker, seed, value }
const linked = [];        // emissive meshes that follow a light's flicker
const loader = new GLTFLoader();
loader.load(MODEL_URL, (gltf) => {
  const root = gltf.scene;
  scene.add(root);
  root.updateMatrixWorld(true);
  const colMeshes = [];
  const lightByName = {};
  const lightNodes = [];
  root.traverse((o) => {
    const ud = o.userData || {};
    if (ud.light) { lightNodes.push(o); return; }
    if (!o.isMesh) return;
    const name = o.name || '';
    const m = o.material;
    const emit = Array.isArray(ud.emit) ? ud.emit : null;
    o.castShadow = !emit && !/Dry_Leaves|Weeds|Paper|Gravel|Ground_Outside|Window_Glass|Spray|Paint|Sign_Text|Deck_|Graffiti|Block_Num|Exit_Text|String_|Candle/.test(name);
    o.receiveShadow = !emit;
    if (ud.ds) m.side = THREE.DoubleSide;
    const mn = m.name || '';
    if (/Window_Glass/.test(mn)) { m.transparent = true; m.opacity = 0.32; m.depthWrite = false; m.roughness = 0.15; }
    if (/Bottle_/.test(mn)) { m.transparent = true; m.opacity = 0.78; m.roughness = 0.08; }
    if (/Stagnant_Water/.test(mn)) { m.roughness = 0.03; m.metalness = 0; m.envMapIntensity = 0.6; }
    if (/Spray_|Paint_|Sign_Red/.test(mn)) {
      m.transparent = true; m.opacity = 0.88;
      m.polygonOffset = true; m.polygonOffsetFactor = -2; m.polygonOffsetUnits = -2;
    }
    if (emit) {
      const mat = new THREE.MeshStandardMaterial({ color: 0x000000, roughness: 1, metalness: 0, side: THREE.DoubleSide });
      mat.emissive.setRGB(emit[0], emit[1], emit[2]);
      mat.emissiveIntensity = emit[3];
      o.material = mat;
      const item = { mesh: o, base: emit[3], link: ud.link || null, flame: !!ud.flame, sy: o.scale.y };
      if (item.flame) {               // flames grow from their base: move the pivot to the bottom of the mesh
        o.geometry.computeBoundingBox();
        const minY = o.geometry.boundingBox.min.y;
        o.geometry.translate(0, -minY, 0);
        o.position.y += minY * o.scale.y;
      }
      linked.push(item);
    }
    if (ud.col) colMeshes.push(o);
  });
  for (const n of lightNodes) lightByName[n.name.replace(/^GL_/, '')] = makeLight(n, n.userData);
  for (const it of linked) it.light = it.link ? lightByName[it.link] || null : null;
  root.updateMatrixWorld(true);
  collider = buildCollider(colMeshes);
  resetPlayer();
  updateCamera(0, 0);
  renderer.compile(scene, camera);
  renderFrame();
  document.body.classList.add('in-menu');
  menu.classList.remove('hidden');
  requestAnimationFrame(() => loading.classList.add('done'));
  setTimeout(() => loading.remove(), 1500);
}, (e) => {
  if (e.lengthComputable && e.total) fill.style.width = `${(100 * e.loaded / e.total).toFixed(1)}%`;
}, (err) => {
  console.warn('Model failed to load', err);
});

function makeLight(node, ud) {
  const c = new THREE.Color().fromArray(ud.color || [1, 1, 1]);
  const pos = new THREE.Vector3(); node.getWorldPosition(pos);
  let light;
  if (ud.light === 'spot') {
    light = new THREE.SpotLight(c, ud.intensity, ud.distance, ud.angle, ud.penumbra, 2);
    light.target.position.copy(b2t(ud.tx, ud.ty, ud.tz));
    scene.add(light.target);
    if (ud.shadow) {
      light.castShadow = true;
      light.shadow.mapSize.set(1024, 1024);
      light.shadow.bias = -0.0006; light.shadow.normalBias = 0.03;
      light.shadow.camera.near = 0.1; light.shadow.camera.far = ud.distance;
    }
  } else {
    light = new THREE.PointLight(c, ud.intensity, ud.distance, 2);
    if (ud.shadow && !isTouch) {
      light.castShadow = true;
      light.shadow.mapSize.set(512, 512);
      light.shadow.bias = -0.002; light.shadow.normalBias = 0.04;
      light.shadow.camera.near = 0.1; light.shadow.camera.far = ud.distance;
    }
  }
  light.position.copy(pos);
  scene.add(light);
  const L = { light, base: ud.intensity, flicker: ud.flicker || 0, seed: Math.random() * 100, value: 1, off: 0, next: 0 };
  lights.push(L);
  return L;
}

// candle/fire flicker and a faulty buzzing lamp
function updateLights(dt, t) {
  for (const L of lights) {
    if (L.flicker === 1) {
      const s = L.seed;
      L.value = 0.8 + 0.1 * Math.sin(t * 11.3 + s) + 0.07 * Math.sin(t * 23.7 + s * 2.1) + 0.05 * Math.sin(t * 5.1 + s * 0.7);
    } else if (L.flicker === 2) {
      if (t > L.next) {                                     // pick a new state every few frames
        L.next = t + 0.05 + Math.random() * 0.12;
        if (L.off > 0) L.off--;
        else if (Math.random() < 0.07) L.off = 1 + Math.floor(Math.random() * 4);
      }
      const target = L.off > 0 ? 0.04 : 0.92 + 0.08 * Math.sin(t * 50);
      L.value = damp(L.value, target, 35, dt);
    } else L.value = 1;
    L.light.intensity = L.base * L.value;
  }
  for (const it of linked) {
    const v = it.light ? it.light.value : 1;
    it.mesh.material.emissiveIntensity = it.base * v;
    if (it.flame) it.mesh.scale.y = it.sy * (0.85 + 0.25 * v + 0.06 * Math.sin(t * 17 + it.base));
  }
}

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

// is there room to stand up?
function canStand() {
  const f = feetY();
  tmpSeg.start.set(player.pos.x, f + RADIUS + SEG_STAND, player.pos.z);
  tmpSeg.end.set(player.pos.x, f + RADIUS + 0.05, player.pos.z);
  tmpBox.makeEmpty(); tmpBox.expandByPoint(tmpSeg.start); tmpBox.expandByPoint(tmpSeg.end);
  tmpBox.min.addScalar(-RADIUS); tmpBox.max.addScalar(RADIUS);
  let blocked = false;
  collider.geometry.boundsTree.shapecast({
    intersectsBounds: (box) => box.intersectsBox(tmpBox),
    intersectsTriangle: (tri) => {
      if (tri.closestPointToSegment(tmpSeg, triPt, capPt) < RADIUS - 0.04 && triPt.y > f + 0.35) { blocked = true; return true; }
      return false;
    },
  });
  return !blocked;
}

function physicsStep(dt, input) {
  // crouch: shrink the capsule from the top, the feet stay where they are
  if (crouchKey()) player.crouchWanted = true;
  else if (player.crouchWanted && canStand()) player.crouchWanted = false;
  player.crouch = damp(player.crouch, player.crouchWanted ? 1 : 0, 8, dt);
  const f0 = feetY();
  player.seg = SEG_STAND + (SEG_CROUCH - SEG_STAND) * player.crouch;
  player.pos.y = f0 + player.seg + RADIUS;

  const speed = player.crouch > 0.5 ? CROUCH_SPEED : (running() && input.y > -0.2 ? RUN : WALK);
  const sin = Math.sin(look.yaw), cos = Math.cos(look.yaw);
  wish.set(input.x * cos - input.y * sin, 0, -input.x * sin - input.y * cos).multiplyScalar(speed);

  // ladders: pushing towards the pool wall next to one lifts you up out of the pool
  let climbing = false;
  const fy = feetY();
  if (Math.abs(player.pos.x) < POOL.x && Math.abs(player.pos.z) < POOL.z && fy < 0.12) {
    for (const L of LADDERS) {
      if (Math.abs(L.x - player.pos.x) < 0.75 && player.pos.z > L.z0 - 0.35 && player.pos.z < L.z1 + 0.35 &&
          wish.x * Math.sign(L.x) > 0.35) { climbing = true; break; }
    }
  }

  player.vel.x = damp(player.vel.x, wish.x, ACCEL, dt);
  player.vel.z = damp(player.vel.z, wish.z, ACCEL, dt);
  if (climbing) player.vel.y = damp(player.vel.y, 1.05, 6, dt);
  else if (player.onGround) player.vel.y = -0.5;          // keeps us glued to slopes and steps down
  else player.vel.y -= GRAVITY * dt;
  if (climbing && fy > -0.05) player.vel.y = Math.max(player.vel.y, 1.2);

  player.pos.addScaledVector(player.vel, dt);

  tmpSeg.start.copy(player.pos);
  tmpSeg.end.copy(player.pos); tmpSeg.end.y -= player.seg;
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

  player.pos.x = THREE.MathUtils.clamp(player.pos.x, -BOUNDS.x, BOUNDS.x);
  player.pos.z = THREE.MathUtils.clamp(player.pos.z, -BOUNDS.z, BOUNDS.z);
  if (player.pos.y < -10) resetPlayer();
}

// ============================================================ camera: suit, breathing, inertia
let time = 0;
function updateCamera(dt, hs) {
  const sdt = Math.max(dt, 1e-4);
  look.yaw = smoothDamp(look.yaw, look.tYaw, look.sy, 0.14, sdt);
  look.pitch = smoothDamp(look.pitch, look.tPitch, look.sp, 0.16, sdt);

  // heavy steps: cadence and amplitude grow with speed, each half cycle is one footstep
  head.move = damp(head.move, Math.min(1, hs / 1.1), 4, dt);
  const k = head.move;
  head.phase += dt * Math.PI * (0.9 + 0.5 * hs) * (k > 0.02 ? 1 : 0);
  const stepIdx = Math.floor(head.phase / Math.PI);
  if (stepIdx !== head.step) {
    head.step = stepIdx;
    if (k > 0.25 && player.onGround) audio.step(Math.min(1.2, 0.45 + 0.22 * hs) * (1 - 0.35 * player.crouch));
  }
  const amp = Math.min(hs, 3.2);
  const bobY = (-Math.abs(Math.sin(head.phase)) + 0.5) * (0.03 + 0.016 * amp) * k;
  const bobX = Math.sin(head.phase) * (0.02 + 0.007 * amp) * k;
  const roll = Math.sin(head.phase) * (0.008 + 0.004 * amp) * k;
  const bobPitch = Math.sin(head.phase * 2) * (0.004 + 0.003 * amp) * k;

  // breathing: rhythm follows effort; inhale lifts the head a little, exhale fogs the visor
  breath.effort = damp(breath.effort, THREE.MathUtils.clamp((hs - 0.4) / 2.6, 0, 1), 0.6, dt);
  breath.period = 4.6 - 2.4 * breath.effort;
  breath.phase += dt / breath.period;
  if (breath.phase >= 1) { breath.phase -= 1; audio.breathCycle(breath.period, breath.effort); }
  const ph = breath.phase;
  const exhale = ph > 0.42 && ph < 0.84 ? Math.sin(Math.PI * (ph - 0.42) / 0.42) : 0;
  const fogT = exhale * (0.55 + 0.45 * breath.effort);
  breath.fog = fogT > breath.fog ? damp(breath.fog, fogT, 5, dt) : damp(breath.fog, fogT, 0.9, dt);
  post.uniforms.vapor.value = breath.fog;
  const idle = 1 - k;
  const breathY = Math.sin(2 * Math.PI * ph + 0.4) * 0.013 * (0.45 + 0.55 * idle);
  const breathPitch = Math.sin(2 * Math.PI * ph - 0.2) * 0.004 * (0.45 + 0.55 * idle);

  // eye height follows the body through a spring: soft landings, steps and crouching
  const eye = feetY() + EYE_STAND + (EYE_CROUCH - EYE_STAND) * player.crouch;
  head.y = smoothDamp(head.y, eye, head.sy, 0.09, sdt);

  const sin = Math.sin(look.yaw), cos = Math.cos(look.yaw);
  camera.position.set(player.pos.x + cos * bobX, head.y + bobY + breathY, player.pos.z - sin * bobX);
  camera.rotation.set(look.pitch + bobPitch + breathPitch, look.yaw, roll);
}

function renderFrame() {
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
  updateCamera(dt, hs);
  updateLights(dt, time);
  sky.position.copy(camera.position);
  renderFrame();
}
requestAnimationFrame(frame);
