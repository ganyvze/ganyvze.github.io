// ============================================================================
// Environment.js —— 环境: 动态天空/云层/水面, 升级机场设施, 城市/桥梁/气球,
//                  无限多生态程序化地形与分块场景元素
//   · 地形按块 (chunk) 无限生成: 丘陵 / 农田 / 蜿蜒大河 / 湖泊 / 红岩台地 / 雪山山脊
//   · 所有高度/生态函数均为纯函数并带网格缓存 → 拼合无缝, 渲染与物理完全一致
//   · 跑道 09/27: 东西走向沿 X 轴 (x∈[-1200, 1200]), 东头 09 / 西头 27
// ============================================================================
import * as THREE from 'three';

const RWY_HALF = 1200;     // 主跑道半长 m
const RWY_HALF_W = 22.5;   // 主跑道半宽 m
const WATER_LEVEL = -18;   // 河湖水面高度 m (远低于主机场 -0.04m 及支线机场)
const FOG_COLOR = 0xc6d8e6;
const FOG_NEAR = 1500;
const FOG_FAR = 9000;

/* ================= 确定性哈希 / 噪声 (纯函数) ================= */
const CHUNK = 1024;        // 地形块边长 m
const CHUNK_SEGS = 24;     // 每块分段 (24×24 → 山脊/河岸更清晰)
const CHUNK_RADIUS = 9;    // 地形装载半径 (块数) → 视距约 9.2km
const PROP_RADIUS = 5;     // 树木/农舍/风机/发射塔装载半径 (约 5.5km)
const MTN_CELL = 2048;     // 山峰网格 m
const AP_CELL = 4096;      // 机场网格 m

function hash2i(x, z, s) {
  let h = (x * 374761393 + z * 668265263 + s * 1442695041) | 0;
  h = (h ^ (h >>> 13)) | 0;
  h = Math.imul(h, 1274126177);
  h = (h ^ (h >>> 16)) >>> 0;
  return h / 4294967296;
}
function mulberry32(a) {
  let t = a | 0;
  return () => {
    t = (t + 0x6D2B79F5) | 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

const smooth = (t) => t * t * (3 - 2 * t);
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

function vnoise(x, z, s) {
  const xi = Math.floor(x), zi = Math.floor(z);
  const fx = x - xi, fz = z - zi;
  const a = hash2i(xi, zi, s), b = hash2i(xi + 1, zi, s);
  const c = hash2i(xi, zi + 1, s), d = hash2i(xi + 1, zi + 1, s);
  const u = smooth(fx), v = smooth(fz);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}
function fbm(x, z, s, oct) {
  let v = 0, a = 0.5, f = 1;
  for (let i = 0; i < oct; i++) { v += a * vnoise(x * f, z * f, s + i * 777); a *= 0.5; f *= 2.05; }
  return v;
}
/* 归一化 FBM (输出严格落在 [0,1], 均值 ≈ 0.5) */
function fbmN(x, z, s, oct) {
  let v = 0, a = 0.5, f = 1, sum = 0;
  for (let i = 0; i < oct; i++) {
    v += a * vnoise(x * f, z * f, s + i * 777);
    sum += a; a *= 0.5; f *= 2.05;
  }
  return v / sum;
}
/* 山脊分形噪声 (锋利脊线) */
function ridgedN(x, z, s, oct) {
  let v = 0, a = 0.5, f = 1, sum = 0;
  for (let i = 0; i < oct; i++) {
    const r = 1 - Math.abs(vnoise(x * f, z * f, s + i * 613) * 2 - 1);
    v += a * r * r;
    sum += a; a *= 0.5; f *= 2.1;
  }
  return v / sum;
}

/* 丘陵基面 */
function hillsAt(x, z) {
  return (fbmN(x * 0.0011, z * 0.0011, 101, 3) - 0.5) * 68
    + (fbmN(x * 0.0065, z * 0.0065, 201, 2) - 0.5) * 14;
}

/* 干旱/红岩台地生态权重 [0..1] —— 主机场半径 3.2km 内恒为温带绿地 */
function biomeAridAt(x, z) {
  const r2 = x * x + z * z;
  if (r2 < 3200 * 3200) return 0;
  const fade = smooth(clamp01((Math.sqrt(r2) - 3200) / 2600));
  const n = fbmN(x * 0.00016, z * 0.00016, 809, 2);
  return smooth(clamp01((n - 0.50) / 0.16)) * fade;
}

/* 机场 / 山峰网格缓存 (显著加速地形生成) */
const _apCache = new Map();
const _mtnCache = new Map();

/* 程序化机场: 每个 4km 网格 5.5% 概率 (平均间距约 17km), 主机场 3.6km 内不生成 */
function airportOfCell(cx, cz) {
  const key = cx + ',' + cz;
  if (_apCache.has(key)) return _apCache.get(key);
  let res = null;
  if (hash2i(cx, cz, 901) <= 0.055) {
    const mx = (cx + 0.5 + (hash2i(cx, cz, 902) - 0.5) * 0.8) * AP_CELL;
    const mz = (cz + 0.5 + (hash2i(cx, cz, 903) - 0.5) * 0.8) * AP_CELL;
    if (mx * mx + mz * mz >= 3600 * 3600) {
      res = {
        mx, mz,
        hdg: ((hash2i(cx, cz, 904) * 8) | 0) * 45 * Math.PI / 180,
        run: 1150, halfW: 16,
        h0: Math.max(WATER_LEVEL + 10, hillsAt(mx, mz)),   // 确保支线机场永远高于水面
        cell: key,
      };
    }
  }
  _apCache.set(key, res);
  return res;
}

/* 机场净空区: 主机场(原点)6.5km / 程序化机场 5.5km 半径内保证无高山 */
function airportClearAt(px, pz) {
  if (px * px + pz * pz < 6500 * 6500) return true;
  const cx0 = Math.floor(px / AP_CELL), cz0 = Math.floor(pz / AP_CELL);
  for (let dz = -2; dz <= 2; dz++) for (let dx = -2; dx <= 2; dx++) {
    const ap = airportOfCell(cx0 + dx, cz0 + dz);
    if (!ap) continue;
    const dxa = px - ap.mx, dza = pz - ap.mz;
    if (dxa * dxa + dza * dza < 5500 * 5500) return true;
  }
  return false;
}

/* 单个山峰网格元数据 (缓存) */
function mountainOfCell(cx, cz) {
  const key = cx + ',' + cz;
  if (_mtnCache.has(key)) return _mtnCache.get(key);
  let res = null;
  if (hash2i(cx, cz, 501) <= 0.24) {
    const mx = (cx + 0.5 + (hash2i(cx, cz, 502) - 0.5) * 0.85) * MTN_CELL;
    const mz = (cz + 0.5 + (hash2i(cx, cz, 503) - 0.5) * 0.85) * MTN_CELL;
    if (!airportClearAt(mx, mz)) {
      const H = 300 + hash2i(cx, cz, 504) * 580;      // 300~880m
      const sig = 430 + hash2i(cx, cz, 505) * 430;    // 430~860m
      res = { mx, mz, H, sig, r2max: (3 * sig) * (3 * sig), inv2s2: 1 / (2 * sig * sig) };
    }
  }
  _mtnCache.set(key, res);
  return res;
}

/* 山峰贡献 (高斯峰 × 山脊分形细节) */
function mountainContrib(x, z) {
  let h = 0;
  const cx0 = Math.floor(x / MTN_CELL), cz0 = Math.floor(z / MTN_CELL);
  let hasAny = false;
  for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
    const m = mountainOfCell(cx0 + dx, cz0 + dz);
    if (!m) continue;
    const d2 = (x - m.mx) * (x - m.mx) + (z - m.mz) * (z - m.mz);
    if (d2 > m.r2max) continue;
    hasAny = true;
    h += m.H * Math.exp(-d2 * m.inv2s2);
  }
  if (!hasAny) return 0;
  const ridge = ridgedN(x * 0.0014, z * 0.0014, 701, 3);
  return h * (0.72 + 0.52 * ridge);
}

/* 干旱地区红岩台地 / 峡谷 (Mesa) */
function mesaContrib(x, z, arid) {
  if (arid <= 0.01) return 0;
  const n = fbmN(x * 0.00062, z * 0.00062, 613, 3);
  const raw = smooth(clamp01((n - 0.55) / 0.11));
  const terrace = raw * 0.68 + smooth(clamp01((raw - 0.45) / 0.30)) * 0.32;
  return terrace * (110 + fbmN(x * 0.00025, z * 0.00025, 631, 2) * 85) * arid;
}

/* 主机场北侧蜿蜒大河中心线 Z 坐标 (起飞后向右上方即可俯瞰) */
function homeRiverZAt(x) {
  return -1550 + 480 * Math.sin(x * 0.00075) + 220 * Math.cos(x * 0.0014);
}

/* 河流/湖泊开挖系数 [0..1] (1 = 河床/湖心, 0 = 岸外) */
function waterCarveAt(x, z) {
  // 1) 主机场北侧必现大河
  const dHomeR = Math.abs(z - homeRiverZAt(x));
  const homeRiver = 1 - smooth(clamp01((dHomeR - 105) / 115));

  // 2) 主机场西南侧必现风景湖 (-2600, 1450)
  const wobble = (vnoise(x * 0.0012, z * 0.0012, 419) - 0.5) * 320;
  const dHomeL = Math.hypot((x + 2600) * 0.78, z - 1450) + wobble;
  const homeLake = 1 - smooth(clamp01((dHomeL - 520) / 420));

  // 3) 无限世界域扭曲噪声河流
  const wx = x + (fbmN(x * 0.00034, z * 0.00034, 311, 2) - 0.5) * 950;
  const wz = z + (fbmN(x * 0.00034, z * 0.00034, 317, 2) - 0.5) * 950;
  const r = Math.abs(fbmN(wx * 0.00018, wz * 0.00018, 331, 2) - 0.5);
  const procRiver = 1 - smooth(clamp01((r - 0.022) / 0.036));

  // 4) 无限世界分布湖泊
  const ln = fbmN(x * 0.00028, z * 0.00028, 431, 2);
  const procLake = 1 - smooth(clamp01((ln - 0.30) / 0.075));

  return Math.max(homeRiver, homeLake, procRiver, procLake);
}

/* 主机场净空掩码 (0 = 机场附近禁止河湖下切, 1 = 正常开挖) */
function homeWaterMask(x, z) {
  const d = Math.max(Math.abs(x) - 1420, z - 360, -(z + 360));
  return smooth(clamp01(d / 360));
}

/* 程序化机场展平 (边缘 140m 渐变带) */
function airportPlatBlend(x, z, h) {
  const cx0 = Math.floor(x / AP_CELL), cz0 = Math.floor(z / AP_CELL);
  for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
    const ap = airportOfCell(cx0 + dx, cz0 + dz);
    if (!ap) continue;
    const ox = x - ap.mx, oz = z - ap.mz;
    const c = Math.cos(-ap.hdg), s = Math.sin(-ap.hdg);
    const lx = ox * c - oz * s, lz = ox * s + oz * c;
    const d = Math.max(Math.abs(lx) - (ap.run / 2 + 100), Math.abs(lz) - (ap.halfW + 90));
    if (d > 140) continue;
    return ap.h0 + (h - ap.h0) * smooth(clamp01(d / 140));
  }
  return h;
}

/* 主机场 (09/27) 展平到 -0.04m: 防止与 0m 铺装面共面闪烁 */
function homePlatBlend(x, z, h) {
  const d = Math.max(Math.abs(x) - 1240, z - 190, -(z + 100));
  if (d > 130) return h;
  return -0.04 + (h + 0.04) * smooth(clamp01(d / 130));
}

/* 世界地形固体高度 (不含水面抬高) */
function worldHeight(x, z) {
  const hills = hillsAt(x, z);
  const arid = biomeAridAt(x, z);
  const mtns = mountainContrib(x, z);
  const mesa = mesaContrib(x, z, arid);
  let h = hills + mtns + mesa;

  // 河湖仅在谷地开挖 (绕开高山与台地)
  const wRaw = waterCarveAt(x, z);
  if (wRaw > 0.001) {
    const valleyMask = 1 - smooth(clamp01((mtns + mesa - 14) / 55));
    const wDepth = wRaw * valleyMask * homeWaterMask(x, z);
    const bed = WATER_LEVEL - 13;
    h = h * (1 - wDepth) + bed * wDepth;
  }

  h = airportPlatBlend(x, z, h);
  h = homePlatBlend(x, z, h);
  return h;
}

/* 机场铺装区判定 */
function airportSurfaceAt(x, z) {
  if (Math.abs(x) < 1260 && z > -105 && z < 195) return true;
  const cx0 = Math.floor(x / AP_CELL), cz0 = Math.floor(z / AP_CELL);
  for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
    const ap = airportOfCell(cx0 + dx, cz0 + dz);
    if (!ap) continue;
    const ox = x - ap.mx, oz = z - ap.mz;
    const c = Math.cos(-ap.hdg), s = Math.sin(-ap.hdg);
    const lx = ox * c - oz * s, lz = ox * s + oz * c;
    if (Math.abs(lx) < ap.run / 2 + 80 && Math.abs(lz) < ap.halfW + 70) return true;
  }
  return false;
}

/* 是否处于主机场起降净空走廊或城市/大桥占用区 (避免树屋侵入) */
function inNoPropZone(x, z) {
  if (Math.abs(z) < 250 && Math.abs(x) < 3400) return true;                // 跑道延长线净空
  if (x > -720 && x < 1020 && z > -3120 && z < -2020) return true;          // 北岸城市区
  if (x > -640 && x < 580 && z > 520 && z < 1280) return true;              // 南侧小镇区
  if (Math.abs(x - 180) < 58 && z > -1650 && z < -900) return true;         // 斜拉桥引桥区
  return false;
}

export class Environment {
  constructor(scene, renderer) {
    this.scene = scene;
    this.groundLevel = 0;
    this.waterLevel = WATER_LEVEL;
    this._maxAniso = Math.min(renderer.capabilities.getMaxAnisotropy(), 16);

    /* ---------- 大气与雾 (边缘与地平线完全一致, 隐去区块边界) ---------- */
    scene.fog = new THREE.Fog(FOG_COLOR, FOG_NEAR, FOG_FAR);
    scene.background = new THREE.Color(FOG_COLOR);

    /* ---------- 天空穹顶 (含高空卷云, 跟随相机) ---------- */
    const sunDir = new THREE.Vector3(0.42, 0.55, -0.5).normalize();
    this.sunDir = sunDir;
    const skyMat = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      uniforms: {
        sunDir: { value: sunDir },
        uTime: { value: 0 },
        top: { value: new THREE.Color(0x2d68c4) },
        horizon: { value: new THREE.Color(0xcfe2f1) },
        glow: { value: new THREE.Color(0xffe9b8) },
      },
      vertexShader: `
        varying vec3 vDir;
        void main(){ vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: `
        varying vec3 vDir;
        uniform vec3 sunDir; uniform float uTime; uniform vec3 top; uniform vec3 horizon; uniform vec3 glow;
        float hash21(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        float noise2(vec2 p){
          vec2 i = floor(p), f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          return mix(mix(hash21(i), hash21(i + vec2(1,0)), f.x),
                     mix(hash21(i + vec2(0,1)), hash21(i + vec2(1,1)), f.x), f.y);
        }
        float fbmCirrus(vec2 p){
          float v = 0.0, a = 0.5;
          for (int i = 0; i < 3; i++){ v += a * noise2(p); p *= 2.08; a *= 0.5; }
          return v;
        }
        void main(){
          vec3 d = normalize(vDir);
          float h = clamp(d.y, -1.0, 1.0);
          vec3 col = mix(horizon, top, pow(max(h, 0.0), 0.55));
          // 高空纤细卷云
          if (h > 0.04) {
            vec2 uv = d.xz / (h + 0.14) * 1.15 + vec2(uTime * 0.0025, uTime * 0.0012);
            uv.x *= 0.55;
            float c = smoothstep(0.56, 0.85, fbmCirrus(uv));
            float fade = smoothstep(0.04, 0.24, h) * (1.0 - smoothstep(0.75, 1.0, h));
            col = mix(col, vec3(0.95, 0.97, 1.0), c * fade * 0.34);
          }
          col = mix(col * 0.30, col, smoothstep(-0.06, 0.02, h));
          float s = max(dot(d, normalize(sunDir)), 0.0);
          col += glow * pow(s, 1200.0) * 2.4;
          col += glow * pow(s, 90.0) * 0.18;
          gl_FragColor = vec4(col, 1.0);
        }`,
    });
    this.skyMat = skyMat;
    this.sky = new THREE.Mesh(new THREE.SphereGeometry(16000, 32, 16), skyMat);
    this.sky.frustumCulled = false;
    scene.add(this.sky);

    /* ---------- 灯光 ---------- */
    const hemi = new THREE.HemisphereLight(0xc2dcff, 0x5c6647, 0.88);
    scene.add(hemi);
    const sun = new THREE.DirectionalLight(0xfff2dc, 2.35);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.left = -170; sun.shadow.camera.right = 170;
    sun.shadow.camera.top = 170; sun.shadow.camera.bottom = -170;
    sun.shadow.camera.near = 60; sun.shadow.camera.far = 2600;
    sun.shadow.bias = -0.0008;
    sun.shadow.normalBias = 0.06;
    scene.add(sun);
    scene.add(sun.target);
    this.sun = sun;

    /* ---------- 地形材质 (顶点生态着色 + 中性细节纹理) ---------- */
    const detailTex = this._makeTerrainDetailTexture();
    detailTex.anisotropy = this._maxAniso;
    detailTex.wrapS = detailTex.wrapT = THREE.RepeatWrapping;
    detailTex.colorSpace = THREE.SRGBColorSpace;
    this._chunkMat = new THREE.MeshStandardMaterial({
      map: detailTex,
      vertexColors: true,
      roughness: 0.98,
      metalness: 0.0,
      flatShading: true,
    });

    this.chunkGroup = new THREE.Group();
    scene.add(this.chunkGroup);
    this._chunks = new Map();
    this._queue = [];
    this._need = new Set();

    /* ---------- 无限分块场景元素 ---------- */
    this.propGroup = new THREE.Group();
    scene.add(this.propGroup);
    this._chunkProps = new Map();
    this._propQueue = [];
    this._propNeed = new Set();
    this._initPropAssets();

    this._ccx = null; this._ccz = null;

    this.airportGroup = new THREE.Group();
    scene.add(this.airportGroup);
    this._apObjs = new Map();
    this._apNeed = new Set();
    this._apQueue = [];
    this._apSharedGeos = new Set();

    /* ---------- 动画对象容器 ---------- */
    this._obs = [];
    this._approachStrobes = [];
    this._cityBeacons = [];
    this._bridgeBeacons = [];
    this._balloons = [];
    this._clouds = [];

    /* ---------- 动态水面 ---------- */
    this._buildWater();

    /* ---------- 立体积云 ---------- */
    this._buildClouds();

    /* ---------- 主机场与地标 ---------- */
    this.runwayGroup = new THREE.Group();
    scene.add(this.runwayGroup);
    this._buildRunway();
    this._buildAirport();
    this._buildBridge();
    this._buildCity();
    this._buildTown();
    this._buildBalloons();
    this._buildObstacles();

    /* ---------- 初始地形/支线机场/近场物件同步构建 ---------- */
    this._syncChunks(0, 0);
    this._syncAirports(0, 0);
    this._syncProps(0, 0);
    this._drain(9999);
    this._drainAirports(9999);
    this._drainProps(9999);
  }

  /* ================= 地形/水面/机场判定 API (物理与渲染共用) ================= */
  terrainHeight(x, z) { return worldHeight(x, z); }
  surfaceHeight(x, z) { return Math.max(worldHeight(x, z), WATER_LEVEL); }
  isWater(x, z) { return worldHeight(x, z) < WATER_LEVEL; }
  airportSurface(x, z) { return airportSurfaceAt(x, z); }

  airportInfoAt(x, z) {
    const cx0 = Math.floor(x / AP_CELL), cz0 = Math.floor(z / AP_CELL);
    for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
      const ap = airportOfCell(cx0 + dx, cz0 + dz);
      if (ap) return ap;
    }
    return null;
  }

  /* ================= 动态世界空间水面 (支持 logarithmicDepthBuffer) ================= */
  _buildWater() {
    const geo = new THREE.PlaneGeometry(24000, 24000, 1, 1);
    geo.rotateX(-Math.PI / 2);
    this.waterMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uSunDir: { value: this.sunDir },
        uFogColor: { value: new THREE.Color(FOG_COLOR) },
        uFogNear: { value: FOG_NEAR },
        uFogFar: { value: FOG_FAR },
        uDeepColor: { value: new THREE.Color(0x164a6c) },
        uShallowColor: { value: new THREE.Color(0x28788a) },
        uSkyHorizon: { value: new THREE.Color(0xb8d4e8) },
        uSkyZenith: { value: new THREE.Color(0x3a70ba) },
        uSunColor: { value: new THREE.Color(0xfff0c8) },
      },
      vertexShader: `
        #include <common>
        #include <logdepthbuf_pars_vertex>
        varying vec3 vWorldPos;
        void main() {
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vWorldPos = wp.xyz;
          gl_Position = projectionMatrix * viewMatrix * wp;
          #include <logdepthbuf_vertex>
        }`,
      fragmentShader: `
        #include <common>
        #include <logdepthbuf_pars_fragment>
        varying vec3 vWorldPos;
        uniform float uTime;
        uniform vec3 uSunDir;
        uniform vec3 uFogColor;
        uniform float uFogNear;
        uniform float uFogFar;
        uniform vec3 uDeepColor;
        uniform vec3 uShallowColor;
        uniform vec3 uSkyHorizon;
        uniform vec3 uSkyZenith;
        uniform vec3 uSunColor;
        void main() {
          #include <logdepthbuf_fragment>
          vec2 p = vWorldPos.xz;
          float t = uTime;
          // 多层低频/高频行波叠加构造水波法线
          float dx =
            cos(p.x * 0.041 + p.y * 0.023 + t * 1.15) * 0.045 +
            cos(p.x * 0.089 - p.y * 0.071 - t * 1.65) * 0.032 +
            cos(p.x * 0.21  + p.y * 0.14  + t * 2.40) * 0.018;
          float dz =
            cos(p.y * 0.038 - p.x * 0.029 + t * 0.95) * 0.045 +
            cos(p.y * 0.093 + p.x * 0.067 + t * 1.50) * 0.032 +
            cos(p.y * 0.19  - p.x * 0.17  - t * 2.10) * 0.018;
          float dist = length(cameraPosition - vWorldPos);
          float detailFade = 1.0 - smoothstep(1200.0, 6500.0, dist);
          vec3 N = normalize(vec3(-dx * detailFade, 1.0, -dz * detailFade));
          vec3 V = normalize(cameraPosition - vWorldPos);

          float ndotv = max(dot(N, V), 0.0);
          float fres = 0.08 + 0.88 * pow(1.0 - ndotv, 3.6);
          float patchMix = 0.5 + 0.5 * sin(p.x * 0.0045 + sin(p.y * 0.0032));
          vec3 waterCol = mix(uDeepColor, uShallowColor, patchMix * 0.6);

          vec3 R = reflect(-V, N);
          vec3 skyRefl = mix(uSkyHorizon, uSkyZenith, pow(clamp(R.y, 0.0, 1.0), 0.65));
          vec3 col = mix(waterCol, skyRefl, fres);

          vec3 H = normalize(normalize(uSunDir) + V);
          float spec = pow(max(dot(N, H), 0.0), 220.0) * 2.0 + pow(max(dot(N, H), 0.0), 28.0) * 0.16;
          col += uSunColor * spec;

          float fogF = smoothstep(uFogNear, uFogFar, dist);
          col = mix(col, uFogColor, fogF);
          gl_FragColor = vec4(col, 1.0);
          #include <colorspace_fragment>
        }`,
    });
    this.water = new THREE.Mesh(geo, this.waterMat);
    this.water.position.y = WATER_LEVEL;
    this.water.frustumCulled = false;
    this.water.receiveShadow = false;
    this.scene.add(this.water);
  }

  /* ================= 无限循环漂移立体积云 ================= */
  _buildClouds() {
    const cloudMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.96,
      metalness: 0.0,
      flatShading: true,
    });
    const puffGeo = new THREE.IcosahedronGeometry(1, 1);
    const rng = mulberry32(88421);
    const N = 46;
    const SPAN = 14000;

    for (let i = 0; i < N; i++) {
      const grp = new THREE.Group();
      const puffs = 3 + ((rng() * 4) | 0);
      for (let p = 0; p < puffs; p++) {
        const m = new THREE.Mesh(puffGeo, cloudMat);
        const rx = (rng() - 0.5) * 240;
        const rz = (rng() - 0.5) * 160;
        const ry = (rng() - 0.35) * 40;
        const sx = 85 + rng() * 140;
        const sy = 36 + rng() * 44;
        const sz = 75 + rng() * 115;
        m.position.set(rx, ry, rz);
        m.scale.set(sx, sy, sz);
        grp.add(m);
      }
      const bx = (rng() - 0.5) * SPAN;
      const bz = (rng() - 0.5) * SPAN;
      const by = 600 + rng() * 460;
      const drift = 3 + rng() * 5;
      grp.position.set(bx, by, bz);
      this.scene.add(grp);
      this._clouds.push({ grp, bx, by, bz, drift, span: SPAN });
    }
  }

  /* ================= 地形块构建 (含生态顶点着色) ================= */
  _buildChunkMesh(cx, cz) {
    const g = new THREE.PlaneGeometry(CHUNK, CHUNK, CHUNK_SEGS, CHUNK_SEGS);
    g.rotateX(-Math.PI / 2);
    const pos = g.attributes.position, uv = g.attributes.uv;
    const ox = cx * CHUNK, oz = cz * CHUNK;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i) + ox, z = pos.getZ(i) + oz;
      pos.setY(i, worldHeight(x, z));
      uv.setXY(i, x / 240, z / 240);
    }
    g.computeVertexNormals();

    // 生态 + 坡度 + 海拔 + 农田拼块 + 红岩地层 + 雪线顶点着色
    const norm = g.attributes.normal;
    const colors = new Float32Array(pos.count * 3);
    const c = new THREE.Color();
    const cGrass = new THREE.Color(0x56783d);
    const cGrassAlt = new THREE.Color(0x6b8848);
    const cFarmA = new THREE.Color(0x7c8a47);
    const cFarmB = new THREE.Color(0x9a8f50);
    const cSand = new THREE.Color(0xc8b587);
    const cWetSand = new THREE.Color(0x887f5d);
    const cSeabed = new THREE.Color(0x284b4d);
    const cDesert = new THREE.Color(0xc49c66);
    const cDesertRed = new THREE.Color(0xaa6c45);
    const cRock = new THREE.Color(0x73797f);
    const cRedRock = new THREE.Color(0x915239);
    const cSnow = new THREE.Color(0xeff4f9);
    const cTmp = new THREE.Color();

    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i) + ox;
      const h = pos.getY(i);
      const z = pos.getZ(i) + oz;
      const ny = norm.getY(i);
      const arid = biomeAridAt(x, z);
      const nVar = vnoise(x * 0.0022, z * 0.0022, 919);

      // 温带基色 (草地 + 丘陵微变 + 平原农田拼块)
      c.copy(cGrass).lerp(cGrassAlt, nVar);
      if (ny > 0.96 && h > WATER_LEVEL + 8 && h < 42 && arid < 0.25 && !airportSurfaceAt(x, z)) {
        const dHome = Math.hypot(x, z);
        if (dHome > 1350 && dHome < 8500) {
          const patch = hash2i(Math.floor(x / 320), Math.floor(z / 320), 1201);
          if (patch > 0.58) c.lerp(patch > 0.8 ? cFarmB : cFarmA, 0.45);
        }
      }

      // 干旱红岩戈壁基色 + 水平岩层纹
      if (arid > 0.01) {
        const strata = 0.5 + 0.5 * Math.sin(h * 0.22 + nVar * 2.5);
        cTmp.copy(cDesert).lerp(cDesertRed, strata * 0.72);
        c.lerp(cTmp, arid);
      }

      // 高海拔裸岩
      const elevRock = smooth(clamp01((h - 95) / 115));
      if (elevRock > 0.01) {
        cTmp.copy(cRock).lerp(cRedRock, arid);
        c.lerp(cTmp, elevRock * 0.88);
      }

      // 陡坡裸岩 (悬崖露石)
      const cliff = smooth(clamp01((0.90 - ny) / 0.16));
      if (cliff > 0.01) {
        cTmp.copy(cRock).lerp(cRedRock, arid * 0.9);
        c.lerp(cTmp, cliff * 0.92);
      }

      // 雪线 (峭壁不积雪)
      const snowLine = 265 + nVar * 55 + arid * 120;
      const snowAmt = smooth(clamp01((h - snowLine) / 60)) * smooth(clamp01((ny - 0.62) / 0.22));
      if (snowAmt > 0.01) c.lerp(cSnow, snowAmt);

      // 河岸/沙滩与水底淤泥
      if (h < WATER_LEVEL + 6.5) {
        const beach = 1 - smooth(clamp01((h - (WATER_LEVEL + 1.0)) / 5.5));
        c.lerp(cSand, beach * 0.85);
        if (h < WATER_LEVEL + 0.5) {
          const wet = 1 - smooth(clamp01((h - (WATER_LEVEL - 2.0)) / 2.5));
          c.lerp(cWetSand, wet * 0.7);
        }
        if (h < WATER_LEVEL - 1.5) {
          const deep = smooth(clamp01((WATER_LEVEL - 1.5 - h) / 10));
          c.lerp(cSeabed, deep * 0.85);
        }
      }

      colors[i * 3] = c.r;
      colors[i * 3 + 1] = c.g;
      colors[i * 3 + 2] = c.b;
    }
    g.setAttribute('color', new THREE.BufferAttribute(colors, 3));

    const mesh = new THREE.Mesh(g, this._chunkMat);
    mesh.position.set(ox, 0, oz);
    mesh.receiveShadow = true;
    this.chunkGroup.add(mesh);
    return mesh;
  }

  _syncChunks(ccx, ccz) {
    this._need.clear();
    for (let dz = -CHUNK_RADIUS; dz <= CHUNK_RADIUS; dz++) {
      for (let dx = -CHUNK_RADIUS; dx <= CHUNK_RADIUS; dx++) {
        this._need.add((ccx + dx) + ',' + (ccz + dz));
      }
    }
    for (const k of Array.from(this._chunks.keys())) {
      if (!this._need.has(k)) {
        const m = this._chunks.get(k);
        this.chunkGroup.remove(m);
        m.geometry.dispose();
        this._chunks.delete(k);
      }
    }
    for (const k of this._need) if (!this._chunks.has(k)) this._queue.push(k);
  }

  _drain(budget) {
    let n = 0;
    while (this._queue.length && n < budget) {
      const k = this._queue.shift();
      if (this._chunks.has(k) || !this._need.has(k)) continue;
      const p = k.split(',');
      this._chunks.set(k, this._buildChunkMesh(+p[0], +p[1]));
      n++;
    }
  }

  /* ================= 无限分块场景元素 (森林/戈壁/巨石/农舍/风机/发射塔) ================= */
  _initPropAssets() {
    // 共享几何 (销毁区块时仅释放 InstancedMesh 矩阵缓冲, 不销毁共享资源)
    this._geoTrunk = new THREE.CylinderGeometry(0.16, 0.28, 3.2, 5);
    this._geoTrunk.translate(0, 1.2, 0);
    this._geoPineLow = new THREE.ConeGeometry(2.1, 4.4, 7);
    this._geoPineLow.translate(0, 3.4, 0);
    this._geoPineHi = new THREE.ConeGeometry(1.5, 3.4, 7);
    this._geoPineHi.translate(0, 5.4, 0);

    this._geoBroad = new THREE.DodecahedronGeometry(2.3, 0);
    this._geoBroad.translate(0, 4.0, 0);

    this._geoRock = new THREE.DodecahedronGeometry(1.0, 0);
    this._geoRock.translate(0, 0.35, 0);

    this._geoCactus = new THREE.CylinderGeometry(0.28, 0.32, 4.4, 6);
    this._geoCactus.translate(0, 1.9, 0);

    this._geoHouse = new THREE.BoxGeometry(10, 4.6, 8);
    this._geoHouse.translate(0, 1.8, 0);
    this._geoRoof = new THREE.ConeGeometry(7.6, 3.4, 4);
    this._geoRoof.rotateY(Math.PI / 4);
    this._geoRoof.translate(0, 5.7, 0);

    // 共享材质
    this._matTrunk = new THREE.MeshStandardMaterial({ color: 0x5c4430, roughness: 0.92 });
    this._matFoliage = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.95 });
    this._matRock = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.95, flatShading: true });
    this._matCactus = new THREE.MeshStandardMaterial({ color: 0x51763d, roughness: 0.9 });
    this._matHouse = new THREE.MeshStandardMaterial({ color: 0xe6e0d4, roughness: 0.85 });
    this._matRoof = new THREE.MeshStandardMaterial({ color: 0x8e4736, roughness: 0.82 });

    // 风机共享资源
    this._geoTurbPole = new THREE.CylinderGeometry(0.55, 1.45, 56, 8);
    this._geoTurbPole.translate(0, 27.5, 0);
    this._geoTurbNac = new THREE.BoxGeometry(2.6, 2.8, 6.2);
    this._geoTurbBlade = new THREE.BoxGeometry(0.65, 22, 0.22);
    this._geoTurbBlade.translate(0, 11, 0);
    this._matTurb = new THREE.MeshStandardMaterial({ color: 0xf1f5f8, roughness: 0.4, metalness: 0.1 });

    // 发射塔共享资源
    this._geoMastPole = new THREE.CylinderGeometry(0.32, 0.95, 68, 6);
    this._geoMastPole.translate(0, 33.5, 0);
    this._geoMastBand = new THREE.CylinderGeometry(0.75, 0.88, 12, 6);
    this._geoMastBulb = new THREE.SphereGeometry(0.85, 8, 8);
    this._matMastWhite = new THREE.MeshStandardMaterial({ color: 0xf0f2f4, roughness: 0.5 });
    this._matMastRed = new THREE.MeshStandardMaterial({ color: 0xd93628, roughness: 0.55 });
    this._matMastLight = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xff2820, emissiveIntensity: 3.0 });
  }

  _buildChunkProps(cx, cz) {
    const ox = cx * CHUNK, oz = cz * CHUNK;
    const rng = mulberry32((cx * 73856093) ^ (cz * 19349663) ^ 424242);
    const grp = new THREE.Group();
    grp.position.set(ox, 0, oz);

    const pines = [], broads = [], rocks = [], cacti = [], houses = [];
    const turbines = [], masts = [], mastBeacons = [];

    const q = new THREE.Quaternion(), v = new THREE.Vector3(), s = new THREE.Vector3(), m = new THREE.Matrix4();
    const yAxis = new THREE.Vector3(0, 1, 0);
    const cTmp = new THREE.Color();

    const pinePalette = [0x2d5430, 0x355e34, 0x264829, 0x3d663a];
    const broadPalette = [0x4c7336, 0x5d823b, 0x6f873a, 0x9b7e34, 0xb56d32];

    // 1) 植被 / 巨石 / 仙人掌 (每块 36 次采样)
    for (let i = 0; i < 36; i++) {
      const lx = (rng() - 0.5) * CHUNK;
      const lz = (rng() - 0.5) * CHUNK;
      const wx = ox + lx, wz = oz + lz;
      if (airportSurfaceAt(wx, wz) || inNoPropZone(wx, wz)) continue;
      const h = worldHeight(wx, wz);
      if (h < WATER_LEVEL + 2.2) continue;

      const arid = biomeAridAt(wx, wz);
      const roll = rng();

      if (h > 250) {
        // 高山裸岩巨石
        if (roll < 0.35) rocks.push({ lx, lz, h, sc: 2.2 + rng() * 4.5, ry: rng() * Math.PI * 2, col: 0x767c82 });
      } else if (arid > 0.52) {
        if (roll < 0.45) rocks.push({ lx, lz, h, sc: 1.8 + rng() * 4.2, ry: rng() * Math.PI * 2, col: 0xa26646 });
        else if (roll < 0.72) cacti.push({ lx, lz, h, sc: 0.7 + rng() * 0.9, ry: rng() * Math.PI * 2 });
      } else if (h > 110) {
        if (roll < 0.72) pines.push({ lx, lz, h, sc: 0.8 + rng() * 1.15, ry: rng() * Math.PI * 2, col: pinePalette[(rng() * pinePalette.length) | 0] });
        else rocks.push({ lx, lz, h, sc: 1.5 + rng() * 3.0, ry: rng() * Math.PI * 2, col: 0x6f757a });
      } else {
        // 温带平原与丘陵: 混交林
        const forestNoise = vnoise(wx * 0.0025, wz * 0.0025, 555);
        if (forestNoise > 0.30 || roll < 0.5) {
          if (roll < 0.54) pines.push({ lx, lz, h, sc: 0.85 + rng() * 1.25, ry: rng() * Math.PI * 2, col: pinePalette[(rng() * pinePalette.length) | 0] });
          else broads.push({ lx, lz, h, sc: 0.75 + rng() * 1.15, ry: rng() * Math.PI * 2, col: broadPalette[(rng() * broadPalette.length) | 0] });
        }
      }
    }

    // 2) 乡村农舍/谷仓 (平缓草地, 每块 0~2 座)
    for (let i = 0; i < 2; i++) {
      if (rng() > 0.58) continue;
      const lx = (rng() - 0.5) * (CHUNK - 120);
      const lz = (rng() - 0.5) * (CHUNK - 120);
      const wx = ox + lx, wz = oz + lz;
      if (airportSurfaceAt(wx, wz) || inNoPropZone(wx, wz) || biomeAridAt(wx, wz) > 0.4) continue;
      const h = worldHeight(wx, wz);
      if (h < WATER_LEVEL + 5 || h > 55) continue;
      // 坡度粗测 (平坦处才盖房)
      const slope = Math.abs(worldHeight(wx + 12, wz) - h) + Math.abs(worldHeight(wx, wz + 12) - h);
      if (slope > 3.5) continue;
      houses.push({ lx, lz, h, sc: 0.9 + rng() * 0.75, ry: rng() * Math.PI * 2 });
    }

    // 3) 山脊/高地风力发电机 (带旋转叶片)
    if (rng() < 0.32) {
      const lx = (rng() - 0.5) * (CHUNK - 180);
      const lz = (rng() - 0.5) * (CHUNK - 180);
      const wx = ox + lx, wz = oz + lz;
      const h = worldHeight(wx, wz);
      if (h > 22 && h < 190 && !airportSurfaceAt(wx, wz) && !inNoPropZone(wx, wz) && Math.hypot(wx, wz) > 1700) {
        const tg = new THREE.Group();
        tg.position.set(lx, h - 1.5, lz);
        tg.rotation.y = rng() * Math.PI * 2;
        const pole = new THREE.Mesh(this._geoTurbPole, this._matTurb);
        const nac = new THREE.Mesh(this._geoTurbNac, this._matTurb);
        nac.position.set(0, 56, 0);
        const rotor = new THREE.Group();
        rotor.position.set(0, 56, 3.2);
        for (let b = 0; b < 3; b++) {
          const blade = new THREE.Mesh(this._geoTurbBlade, this._matTurb);
          const hub = new THREE.Group();
          hub.rotation.z = (b / 3) * Math.PI * 2;
          hub.add(blade);
          rotor.add(hub);
        }
        tg.add(pole, nac, rotor);
        grp.add(tg);
        turbines.push({ rotor, phase: rng() * Math.PI * 2, speed: 0.7 + rng() * 0.55 });
      }
    }

    // 4) 山峰/丘陵顶红白无线电发射塔 (带闪光灯与碰撞盒)
    if (rng() < 0.16 && Math.hypot(ox, oz) > 2200) {
      let bestH = -999, blx = 0, blz = 0;
      for (let t = 0; t < 8; t++) {
        const lx = (rng() - 0.5) * (CHUNK - 200);
        const lz = (rng() - 0.5) * (CHUNK - 200);
        const h = worldHeight(ox + lx, oz + lz);
        if (h > bestH) { bestH = h; blx = lx; blz = lz; }
      }
      const wx = ox + blx, wz = oz + blz;
      if (bestH > 95 && !airportSurfaceAt(wx, wz) && !inNoPropZone(wx, wz)) {
        const mg = new THREE.Group();
        mg.position.set(blx, bestH - 2, blz);
        mg.add(new THREE.Mesh(this._geoMastPole, this._matMastWhite));
        for (const by of [16, 40, 62]) {
          const band = new THREE.Mesh(this._geoMastBand, this._matMastRed);
          band.position.y = by;
          mg.add(band);
        }
        const bulb = new THREE.Mesh(this._geoMastBulb, this._matMastLight);
        bulb.position.y = 69;
        mg.add(bulb);
        grp.add(mg);
        mastBeacons.push(bulb);
        const M = 8;
        masts.push({ x0: wx - M, x1: wx + M, y0: bestH - 2, y1: bestH + 72, z0: wz - M, z1: wz + M });
      }
    }

    // 打包 InstancedMesh 辅助函数
    const pack = (geo, mat, list, useColor, yOff = 0, sxMul = 1, syMul = 1, szMul = 1) => {
      if (!list.length) return;
      const inst = new THREE.InstancedMesh(geo, mat, list.length);
      for (let i = 0; i < list.length; i++) {
        const it = list[i];
        v.set(it.lx, it.h + yOff, it.lz);
        q.setFromAxisAngle(yAxis, it.ry);
        s.set(it.sc * sxMul, it.sc * syMul, it.sc * szMul);
        m.compose(v, q, s);
        inst.setMatrixAt(i, m);
        if (useColor) inst.setColorAt(i, cTmp.setHex(it.col));
      }
      inst.instanceMatrix.needsUpdate = true;
      if (useColor && inst.instanceColor) inst.instanceColor.needsUpdate = true;
      inst.computeBoundingSphere();
      grp.add(inst);
    };

    if (pines.length) {
      pack(this._geoTrunk, this._matTrunk, pines, false, -0.2);
      pack(this._geoPineLow, this._matFoliage, pines, true, -0.2);
      pack(this._geoPineHi, this._matFoliage, pines, true, -0.2);
    }
    if (broads.length) {
      pack(this._geoTrunk, this._matTrunk, broads, false, -0.2, 1.0, 1.0, 1.0);
      pack(this._geoBroad, this._matFoliage, broads, true, -0.2, 1.15, 0.92, 1.1);
    }
    pack(this._geoRock, this._matRock, rocks, true, -0.6, 1.25, 0.85, 1.05);
    pack(this._geoCactus, this._matCactus, cacti, false, -0.2);
    if (houses.length) {
      pack(this._geoHouse, this._matHouse, houses, false, -0.4);
      pack(this._geoRoof, this._matRoof, houses, false, -0.4);
    }

    this.propGroup.add(grp);
    return { group: grp, turbines, masts, mastBeacons };
  }

  _syncProps(ccx, ccz) {
    this._propNeed.clear();
    for (let dz = -PROP_RADIUS; dz <= PROP_RADIUS; dz++) {
      for (let dx = -PROP_RADIUS; dx <= PROP_RADIUS; dx++) {
        this._propNeed.add((ccx + dx) + ',' + (ccz + dz));
      }
    }
    for (const k of Array.from(this._chunkProps.keys())) {
      if (!this._propNeed.has(k)) {
        const entry = this._chunkProps.get(k);
        this.propGroup.remove(entry.group);
        entry.group.traverse((o) => { if (o.isInstancedMesh) o.dispose(); });
        this._chunkProps.delete(k);
      }
    }
    for (const k of this._propNeed) if (!this._chunkProps.has(k)) this._propQueue.push(k);
  }

  _drainProps(budget) {
    let n = 0;
    while (this._propQueue.length && n < budget) {
      const k = this._propQueue.shift();
      if (this._chunkProps.has(k) || !this._propNeed.has(k)) continue;
      const p = k.split(',');
      this._chunkProps.set(k, this._buildChunkProps(+p[0], +p[1]));
      n++;
    }
  }

  /* ================= 程序化支线机场视觉 (升级版: 机库/控制室/信标/风向袋) ================= */
  _buildAirportVisual(ap) {
    if (!this._apTex) {
      this._apTex = this._makeProcRunwayTexture();
      this._apTex.colorSpace = THREE.SRGBColorSpace;
      this._apTex.anisotropy = 4;
      this._apMat = new THREE.MeshStandardMaterial({ map: this._apTex, roughness: 0.95 });
      this._apPlaneGeo = new THREE.PlaneGeometry(ap.run, ap.halfW * 2);
      const mk = (c, e) => {
        const m = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: c, emissiveIntensity: e });
        m.depthTest = false; m.depthWrite = false;
        return m;
      };
      this._apLWhite = mk(0xfff4d8, 1.2);
      this._apLGreen = mk(0x18ff7a, 2.0);
      this._apLRed = mk(0xff2e2e, 2.0);
      this._apLGeo = new THREE.BoxGeometry(1.1, 0.05, 1.1);

      this._apHangarGeo = new THREE.BoxGeometry(34, 9, 24);
      this._apRoofGeo = new THREE.BoxGeometry(36, 1.8, 26);
      this._apShackGeo = new THREE.BoxGeometry(9, 7, 9);
      this._apBeaconPoleGeo = new THREE.CylinderGeometry(0.25, 0.45, 16, 6);
      this._apBeaconBarGeo = new THREE.BoxGeometry(3.2, 0.8, 0.9);
      this._apHangarMat = new THREE.MeshStandardMaterial({ color: 0xc2c7cc, roughness: 0.65, metalness: 0.25 });
      this._apRoofMat = new THREE.MeshStandardMaterial({ color: 0x45627a, roughness: 0.78 });
      this._apBeaconMat = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0x6dffb0, emissiveIntensity: 2.6 });

      for (const g of [this._apPlaneGeo, this._apLGeo, this._apHangarGeo, this._apRoofGeo, this._apShackGeo, this._apBeaconPoleGeo, this._apBeaconBarGeo]) {
        this._apSharedGeos.add(g);
      }
    }
    const grp = new THREE.Group();
    grp.position.set(ap.mx, ap.h0, ap.mz);
    grp.rotation.y = ap.hdg;

    const asphalt = new THREE.Mesh(this._apPlaneGeo, this._apMat);
    asphalt.rotation.x = -Math.PI / 2;
    asphalt.position.y = 0.04;
    asphalt.receiveShadow = true;
    grp.add(asphalt);

    // 边灯 / 入口灯
    for (let lx = -ap.run / 2 + 40; lx < ap.run / 2; lx += 90) {
      for (const lz of [-ap.halfW - 1.5, ap.halfW + 1.5]) {
        const m = new THREE.Mesh(this._apLGeo, this._apLWhite);
        m.position.set(lx, 0.05, lz); m.renderOrder = 3; grp.add(m);
      }
    }
    for (const lz of [-13, 0, 13]) {
      const a = new THREE.Mesh(this._apLGeo, this._apLGreen);
      a.position.set(-ap.run / 2 + 8, 0.05, lz); a.renderOrder = 3; grp.add(a);
      const b = new THREE.Mesh(this._apLGeo, this._apLRed);
      b.position.set(ap.run / 2 - 8, 0.05, lz); b.renderOrder = 3; grp.add(b);
    }

    // 支线机场设施: 机库 + 小型控制站 + 旋转信标
    const hang = new THREE.Mesh(this._apHangarGeo, this._apHangarMat);
    hang.position.set(160, 4.3, ap.halfW + 34);
    const roof = new THREE.Mesh(this._apRoofGeo, this._apRoofMat);
    roof.position.set(160, 9.6, ap.halfW + 34);
    const shack = new THREE.Mesh(this._apShackGeo, this._apHangarMat);
    shack.position.set(115, 3.3, ap.halfW + 28);
    const pole = new THREE.Mesh(this._apBeaconPoleGeo, this._apHangarMat);
    pole.position.set(205, 7.8, ap.halfW + 24);
    const beacon = new THREE.Mesh(this._apBeaconBarGeo, this._apBeaconMat);
    beacon.position.set(205, 16.2, ap.halfW + 24);
    grp.add(hang, roof, shack, pole, beacon);
    grp.userData.beacon = beacon;

    this.airportGroup.add(grp);
    return grp;
  }

  _makeProcRunwayTexture() {
    const W = 1024, H = 48;
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#25272a';
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = 'rgba(245,248,250,0.95)';
    ctx.fillRect(0, H / 2 - 15, W, 1.6);
    ctx.fillRect(0, H / 2 + 15, W, 1.6);
    for (let x = 0; x < W; x += 46) ctx.fillRect(x, H / 2 - 0.8, 26, 1.6);
    for (const e of [8, W - 36]) {
      for (let i = 0; i < 8; i++) {
        const z = -9.5 + i * 2.5;
        ctx.fillRect(e, H / 2 + z * (H / 32), 28, 1.5);
        ctx.fillRect(e, H / 2 + (2.4 + i * 2.5) * (H / 32), 28, 1.5);
      }
    }
    return new THREE.CanvasTexture(cv);
  }

  _syncAirports(ccx, ccz) {
    this._apNeed.clear();
    const acx = Math.floor((ccx * CHUNK) / AP_CELL);
    const acz = Math.floor((ccz * CHUNK) / AP_CELL);
    const R = Math.ceil((CHUNK_RADIUS * CHUNK) / AP_CELL) + 1;
    for (let dz = -R; dz <= R; dz++) {
      for (let dx = -R; dx <= R; dx++) {
        const ap = airportOfCell(acx + dx, acz + dz);
        if (ap) this._apNeed.add(ap.cell);
      }
    }
    for (const k of Array.from(this._apObjs.keys())) {
      if (!this._apNeed.has(k)) {
        const g = this._apObjs.get(k);
        this.airportGroup.remove(g);
        g.traverse((o) => { if (o.geometry && !this._apSharedGeos.has(o.geometry)) o.geometry.dispose(); });
        this._apObjs.delete(k);
      }
    }
    for (const k of this._apNeed) if (!this._apObjs.has(k)) this._apQueue.push(k);
  }

  _drainAirports(budget) {
    let n = 0;
    while (this._apQueue.length && n < budget) {
      const k = this._apQueue.shift();
      if (this._apObjs.has(k) || !this._apNeed.has(k)) continue;
      const p = k.split(',');
      const ap = airportOfCell(+p[0], +p[1]);
      if (!ap) continue;
      this._apObjs.set(k, this._buildAirportVisual(ap));
      n++;
    }
  }

  /* ================= 主跑道 + 进近灯跑马灯 ================= */
  _buildRunway() {
    const g = this.runwayGroup;
    const surfTex = this._makeRunwaySurface();
    surfTex.colorSpace = THREE.SRGBColorSpace;
    const surfMat = new THREE.MeshStandardMaterial({ map: surfTex, roughness: 0.95 });
    const asphalt = new THREE.Mesh(new THREE.PlaneGeometry(RWY_HALF * 2, RWY_HALF_W * 2), surfMat);
    asphalt.rotation.x = -Math.PI / 2;
    asphalt.position.y = 0.0;
    asphalt.receiveShadow = true;
    g.add(asphalt);

    // 跑道中线灯
    const cLight = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xfffbe8, emissiveIntensity: 1.5 });
    cLight.depthTest = false; cLight.depthWrite = false;
    const clGeo = new THREE.BoxGeometry(0.5, 0.03, 0.35);
    for (let x = -RWY_HALF + 50; x < RWY_HALF - 30; x += 60) {
      const m = new THREE.Mesh(clGeo, cLight);
      m.position.set(x, 0.03, 0); m.renderOrder = 3; g.add(m);
    }
    // 跑道边灯 / 入口灯
    const edgeMat = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xfff4d8, emissiveIntensity: 1.2 });
    edgeMat.depthTest = false; edgeMat.depthWrite = false;
    const eg = new THREE.BoxGeometry(0.6, 0.03, 0.4);
    for (let x = -RWY_HALF + 30; x < RWY_HALF - 20; x += 60) {
      for (const z of [-RWY_HALF_W - 1.5, RWY_HALF_W + 1.5]) {
        const m = new THREE.Mesh(eg, edgeMat);
        m.position.set(x, 0.03, z); m.renderOrder = 3; g.add(m);
      }
    }
    const thrGreen = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0x18ff7a, emissiveIntensity: 2.0 });
    const thrRed = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xff2e2e, emissiveIntensity: 2.0 });
    thrGreen.depthTest = false; thrGreen.depthWrite = false;
    thrRed.depthTest = false; thrRed.depthWrite = false;
    const tg = new THREE.BoxGeometry(1.1, 0.05, 1.1);
    for (const z of [-20, -12, -4, 4, 12, 20]) {
      const a = new THREE.Mesh(tg, thrGreen); a.position.set(-1195, 0.04, z); a.renderOrder = 3; g.add(a);
      const b = new THREE.Mesh(tg, thrRed); b.position.set(1195, 0.04, z); b.renderOrder = 3; g.add(b);
    }

    // 两端低矮进近引导灯排 + 顺序闪烁跑马灯 (贴地安装, 不影响起降)
    const barGeo = new THREE.BoxGeometry(0.8, 0.16, 6.2);
    const barMat = new THREE.MeshStandardMaterial({ color: 0x222528, emissive: 0xffe4ad, emissiveIntensity: 1.5 });
    const strobeGeo = new THREE.SphereGeometry(0.42, 8, 8);
    for (let i = 0; i < 8; i++) {
      const dist = 1245 + i * 52;
      for (const side of [1, -1]) {
        const bar = new THREE.Mesh(barGeo, barMat);
        bar.position.set(side * dist, 0.12, 0);
        g.add(bar);
      }
      // 东端 (27 号进近方向) 跑马灯
      const sMat = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xffffff, emissiveIntensity: 0.2 });
      const sMesh = new THREE.Mesh(strobeGeo, sMat);
      sMesh.position.set(dist, 0.45, 0);
      g.add(sMesh);
      this._approachStrobes.push(sMat);
    }

    /* ---------- PAPI (跑道 27, 西头) ---------- */
    this.papiLamps = [];
    const house = new THREE.MeshStandardMaterial({ color: 0x777777, roughness: 0.7 });
    for (let i = 0; i < 4; i++) {
      const lamp = new THREE.Group();
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.12, 1.4, 6), house);
      pole.position.y = 0.69; lamp.add(pole);
      const box = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.42, 0.62), house);
      box.position.set(0, 1.55, 0); box.rotation.x = -0.12; lamp.add(box);
      const lens = new THREE.Mesh(
        new THREE.BoxGeometry(0.55, 0.3, 0.08),
        new THREE.MeshStandardMaterial({ color: 0x050505, emissive: 0xff4040, emissiveIntensity: 2.4 })
      );
      lens.position.set(0, 1.55, 0.327); lens.rotation.x = -0.12; lamp.add(lens);
      lamp.position.set(-890 - i * 9.5, 0, RWY_HALF_W + 9.5);
      g.add(lamp);
      this.papiLamps.push(lens.material);
    }
  }

  _makeRunwaySurface() {
    const W = 2048, H = 128;
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#25272a';
    ctx.fillRect(0, 0, W, H);
    const sx = W / (RWY_HALF * 2), sz = H / (RWY_HALF_W * 2), Z0 = H / 2;
    ctx.fillStyle = 'rgba(245,248,250,0.96)';
    for (const z of [-17, 17]) ctx.fillRect(0, Z0 + z * sz - 1, W, 2.4);
    for (let x = -RWY_HALF + 8; x < RWY_HALF - 30; x += 50) ctx.fillRect((x + RWY_HALF) * sx, Z0 - 1.6, 30 * sx, 3.2);
    for (const end of [-1, 1]) {
      for (let i = 0; i < 8; i++) {
        const x0 = end === -1 ? -RWY_HALF + 8 : RWY_HALF - 38;
        ctx.fillRect((x0 + RWY_HALF) * sx, Z0 + (-9.5 + i * 2.4) * sz, 30 * sx, 1.8 * sz);
        ctx.fillRect((x0 + RWY_HALF) * sx, Z0 + (2.3 + i * 2.4) * sz, 30 * sx, 1.8 * sz);
      }
      for (let k = 0; k < 6; k++) {
        const x0 = end === -1 ? -RWY_HALF + 158 + k * 180 : RWY_HALF - 190 - k * 180;
        for (const side of [-1, 1]) for (let b = 0; b < 3; b++) {
          ctx.fillRect((x0 + RWY_HALF) * sx, Z0 + side * (6.5 + b * 3.6) * sz - 1.5, 26 * sx, 3.0 * sz * 0.55);
        }
      }
      const xAim = end === -1 ? -RWY_HALF + 285 : RWY_HALF - 315;
      for (const side of [-1, 1]) ctx.fillRect((xAim + RWY_HALF) * sx, Z0 + side * 8.5 * sz - 2, 30 * sx, 4 * sz);
    }
    ctx.font = 'bold 52px Arial';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText('27', (-RWY_HALF + 156 + RWY_HALF) * sx, Z0);
    ctx.fillText('09', (RWY_HALF - 156 + RWY_HALF) * sx, Z0);
    const tex = new THREE.CanvasTexture(cv);
    tex.anisotropy = 4;
    return tex;
  }

  /* 中性浅灰高频细节贴图 (配合 vertexColors 保留纯正生态色彩) */
  _makeTerrainDetailTexture() {
    const cv = document.createElement('canvas');
    cv.width = cv.height = 256;
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#ececec';
    ctx.fillRect(0, 0, 256, 256);
    const cols = ['#e0e0e0', '#e6e6e6', '#f2f2f2', '#dadada', '#f7f7f7'];
    for (let i = 0; i < 1600; i++) {
      ctx.fillStyle = cols[(Math.random() * cols.length) | 0];
      ctx.fillRect(Math.random() * 256, Math.random() * 256, 3.5, 3.5);
    }
    return new THREE.CanvasTexture(cv);
  }

  /* 停机坪纹理 (水泥板接缝 + 黄色滑行道中线 + 停机位标线) */
  _makeApronTexture() {
    const W = 1024, H = 256;
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#8b9198';
    ctx.fillRect(0, 0, W, H);
    // 混凝土板格
    ctx.strokeStyle = 'rgba(65,70,76,0.28)';
    ctx.lineWidth = 1.5;
    for (let x = 0; x < W; x += 32) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke(); }
    for (let y = 0; y < H; y += 32) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke(); }
    // 滑行道黄色主引导线
    ctx.strokeStyle = '#f2c335';
    ctx.lineWidth = 5;
    ctx.beginPath(); ctx.moveTo(0, 62); ctx.lineTo(W, 62); ctx.stroke();
    // 停机位引线 + 机位框
    for (let i = 0; i < 5; i++) {
      const px = 140 + i * 110;
      ctx.strokeStyle = '#f2c335';
      ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(px, 62); ctx.lineTo(px, 145); ctx.stroke();
      ctx.strokeRect(px - 28, 128, 56, 50);
    }
    // 机库前警戒红线
    ctx.fillStyle = '#c84238';
    ctx.fillRect(680, 145, 310, 6);
    const tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    return tex;
  }

  /* 玻璃幕墙/城市大楼立面贴图 */
  _makeFacadeTexture(bg, winOn, winOff, rows, cols) {
    const cv = document.createElement('canvas');
    cv.width = 128; cv.height = 256;
    const ctx = cv.getContext('2d');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, 128, 256);
    const cw = 128 / cols, ch = 256 / rows;
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      const lit = Math.random() < 0.22;
      ctx.fillStyle = lit ? winOn : winOff;
      ctx.fillRect(c * cw + cw * 0.16, r * ch + ch * 0.22, cw * 0.68, ch * 0.56);
    }
    const tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.anisotropy = 4;
    return tex;
  }

  /* ================= 机场建筑群 (升级: 停机坪标线/航站楼/油库/雷达塔台) ================= */
  _buildAirport() {
    const g = this.runwayGroup;

    // 停机坪 (x∈[-140, 900], z∈[33.5, 160])
    const apronMat = new THREE.MeshStandardMaterial({ map: this._makeApronTexture(), roughness: 0.9 });
    const apron = new THREE.Mesh(new THREE.PlaneGeometry(1040, 126.5), apronMat);
    apron.rotation.x = -Math.PI / 2;
    apron.position.set(380, 0, 96.75);
    apron.receiveShadow = true;
    g.add(apron);

    // 跑道与停机坪之间的两段联络道 (留 5cm 间隙避免共面闪烁)
    const connMat = new THREE.MeshStandardMaterial({ color: 0x454a50, roughness: 0.92 });
    const connGeo = new THREE.PlaneGeometry(24, 10.9);
    for (const cx of [-80, 760]) {
      const conn = new THREE.Mesh(connGeo, connMat);
      conn.rotation.x = -Math.PI / 2;
      conn.position.set(cx, 0, 28);
      conn.receiveShadow = true;
      g.add(conn);
    }

    // 航站楼 (玻璃幕墙 + 挑檐雨棚)
    const termTex = this._makeFacadeTexture('#d8dde2', '#ffd98a', '#35526b', 4, 10);
    const term = new THREE.Mesh(
      new THREE.BoxGeometry(140, 11, 34),
      new THREE.MeshStandardMaterial({ map: termTex, roughness: 0.45, metalness: 0.25 })
    );
    term.position.set(310, 5.35, 128);
    g.add(term);
    const canopy = new THREE.Mesh(
      new THREE.BoxGeometry(148, 1.4, 42),
      new THREE.MeshStandardMaterial({ color: 0x3a4a5a, roughness: 0.6, metalness: 0.3 })
    );
    canopy.position.set(310, 11.4, 124);
    g.add(canopy);

    // 航空油库 (3 座白色储罐 + 管线底座)
    const pad = new THREE.Mesh(new THREE.BoxGeometry(56, 0.5, 28), new THREE.MeshStandardMaterial({ color: 0x626870, roughness: 0.9 }));
    pad.position.set(465, 0.1, 128);
    g.add(pad);
    const tankMat = new THREE.MeshStandardMaterial({ color: 0xeaf0f5, roughness: 0.35, metalness: 0.35 });
    const tankGeo = new THREE.CylinderGeometry(5.6, 5.6, 7.5, 16);
    for (const dx of [-16, 0, 16]) {
      const tank = new THREE.Mesh(tankGeo, tankMat);
      tank.position.set(465 + dx, 3.8, 128);
      g.add(tank);
    }

    // 机库 ×2 (带深色大门与屋顶彩带)
    const hangarMat = new THREE.MeshStandardMaterial({ color: 0xc2c8ce, roughness: 0.6, metalness: 0.3 });
    const roofMat = new THREE.MeshStandardMaterial({ color: 0x7a3f32, roughness: 0.78 });
    const doorMat = new THREE.MeshStandardMaterial({ color: 0x262d36, roughness: 0.85 });
    for (const hx of [620, 830]) {
      const hang = new THREE.Mesh(new THREE.BoxGeometry(64, 15, 44), hangarMat);
      hang.position.set(hx, 7.35, 120); hang.receiveShadow = true; g.add(hang);
      const roof = new THREE.Mesh(new THREE.BoxGeometry(66, 3, 46), roofMat);
      roof.position.set(hx, 16.25, 120); g.add(roof);
      const door = new THREE.Mesh(new THREE.BoxGeometry(46, 11.2, 0.4), doorMat);
      door.position.set(hx, 5.4, 97.9); g.add(door);
    }

    // 塔台 (渐变塔身 + 观察走廊 + 指挥室 + 旋转雷达)
    const towerMat = new THREE.MeshStandardMaterial({ color: 0xd9dee3, roughness: 0.5 });
    const shaft = new THREE.Mesh(new THREE.CylinderGeometry(3.2, 4.4, 22, 12), towerMat);
    shaft.position.set(980, 10.85, 40); g.add(shaft);
    const deck = new THREE.Mesh(new THREE.CylinderGeometry(7.2, 5.0, 1.8, 12), towerMat);
    deck.position.set(980, 21.8, 40); g.add(deck);
    const cab = new THREE.Mesh(
      new THREE.CylinderGeometry(6.8, 5.6, 6.2, 8),
      new THREE.MeshStandardMaterial({ color: 0x132234, roughness: 0.18, metalness: 0.65 })
    );
    cab.position.set(980, 25.4, 40); g.add(cab);
    const tRoof = new THREE.Mesh(new THREE.CylinderGeometry(7.4, 7.2, 1.2, 8), towerMat);
    tRoof.position.set(980, 29.0, 40); g.add(tRoof);

    // 旋转雷达天线
    const radarGrp = new THREE.Group();
    radarGrp.position.set(980, 31.2, 40);
    radarGrp.add(new THREE.Mesh(new THREE.BoxGeometry(5.6, 1.3, 0.5), new THREE.MeshStandardMaterial({ color: 0xf4f6f8, roughness: 0.4 })));
    g.add(radarGrp);
    this.towerRadar = radarGrp;

    this.towerBeacon = new THREE.Mesh(
      new THREE.SphereGeometry(0.45, 8, 8),
      new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xff4030, emissiveIntensity: 3 })
    );
    this.towerBeacon.position.set(980, 33.0, 40);
    g.add(this.towerBeacon);

    // 动态风向袋
    const sockPole = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.1, 7, 6), towerMat);
    sockPole.position.set(560, 3.45, 120); g.add(sockPole);
    const sockPivot = new THREE.Group();
    sockPivot.position.set(560, 6.7, 120);
    const sock = new THREE.Mesh(
      new THREE.ConeGeometry(0.75, 2.8, 10),
      new THREE.MeshStandardMaterial({ color: 0xff9224, roughness: 0.8 })
    );
    sock.geometry.rotateZ(Math.PI / 2);
    sock.position.set(1.4, 0, 0);
    sockPivot.add(sock);
    g.add(sockPivot);
    this.windsock = sockPivot;
  }

  /* ================= 北侧大河双塔斜拉桥 (桥下可通航穿飞) ================= */
  _buildBridge() {
    const bx = 180;
    const rz = homeRiverZAt(bx);
    const hN = worldHeight(bx, rz - 260);
    const hS = worldHeight(bx, rz + 260);
    const deckY = Math.max(WATER_LEVEL + 18, hN + 2, hS + 2);
    const span = 520;
    const bg = new THREE.Group();

    const matConc = new THREE.MeshStandardMaterial({ color: 0xccd2d8, roughness: 0.72 });
    const matRoad = new THREE.MeshStandardMaterial({ color: 0x2f343a, roughness: 0.92 });
    const matCable = new THREE.MeshBasicMaterial({ color: 0xeaf0f5 });

    // 桥面
    const deck = new THREE.Mesh(new THREE.BoxGeometry(22, 2.8, span), matRoad);
    deck.position.set(bx, deckY, rz);
    bg.add(deck);

    // 两侧引桥斜坡
    for (const dir of [-1, 1]) {
      const endZ = rz + dir * span * 0.5;
      const groundH = worldHeight(bx, endZ + dir * 95);
      const dy = deckY - groundH;
      const rampLen = Math.hypot(95, dy);
      const ramp = new THREE.Mesh(new THREE.BoxGeometry(22, 2.4, rampLen), matRoad);
      ramp.position.set(bx, (deckY + groundH) * 0.5, endZ + dir * 47.5);
      ramp.rotation.x = dir * Math.atan2(dy, 95);
      bg.add(ramp);
    }

    // 桥墩 (深入河床)
    const pierH = deckY - (WATER_LEVEL - 16);
    for (const pzOff of [-220, -110, 110, 220]) {
      const pier = new THREE.Mesh(new THREE.BoxGeometry(16, pierH, 5.5), matConc);
      pier.position.set(bx, (deckY + (WATER_LEVEL - 16)) * 0.5 - 1, rz + pzOff);
      bg.add(pier);
    }

    // 双 H 型主塔 + 斜拉索 + 塔顶红灯
    const pylonH = 68;
    for (const pzOff of [-110, 110]) {
      const pz = rz + pzOff;
      for (const pxOff of [-9.5, 9.5]) {
        const leg = new THREE.Mesh(new THREE.BoxGeometry(3.2, pylonH, 4.2), matConc);
        leg.position.set(bx + pxOff, deckY + pylonH * 0.5 - 2, pz);
        bg.add(leg);
        // 拉索 (前后 4 对)
        for (let k = 1; k <= 4; k++) {
          const anchorTop = new THREE.Vector3(bx + pxOff, deckY + pylonH - 8 - k * 5, pz);
          for (const d of [-1, 1]) {
            const anchorDeck = new THREE.Vector3(bx + pxOff, deckY + 1, pz + d * (24 + k * 21));
            const geo = new THREE.BufferGeometry().setFromPoints([anchorTop, anchorDeck]);
            bg.add(new THREE.Line(geo, matCable));
          }
        }
      }
      const cross = new THREE.Mesh(new THREE.BoxGeometry(22, 3.6, 4.6), matConc);
      cross.position.set(bx, deckY + pylonH - 14, pz);
      bg.add(cross);

      // 航空障碍灯
      const bMat = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xff3020, emissiveIntensity: 3 });
      const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.9, 8, 8), bMat);
      bulb.position.set(bx, deckY + pylonH, pz);
      bg.add(bulb);
      this._bridgeBeacons.push(bMat);

      // 塔柱碰撞盒 (保留桥下大空间可穿飞)
      this._obs.push({ x0: bx - 14, x1: bx + 14, y0: deckY - 1, y1: deckY + pylonH + 2, z0: pz - 5, z1: pz + 5 });
    }
    // 桥面碰撞盒 (仅占据桥面厚薄区域, 上方下空均安全)
    this._obs.push({ x0: bx - 14, x1: bx + 14, y0: deckY - 3, y1: deckY + 3.5, z0: rz - span * 0.5, z1: rz + span * 0.5 });

    this.scene.add(bg);
  }

  /* ================= 北岸滨水城市天际线 ================= */
  _buildCity() {
    const cityGroup = new THREE.Group();
    const rng = mulberry32(202607);
    const mats = [
      new THREE.MeshStandardMaterial({ map: this._makeFacadeTexture('#738291', '#ffe29c', '#233647', 16, 6), roughness: 0.42, metalness: 0.32 }),
      new THREE.MeshStandardMaterial({ map: this._makeFacadeTexture('#b6bec6', '#ffde99', '#324e66', 14, 5), roughness: 0.48, metalness: 0.28 }),
      new THREE.MeshStandardMaterial({ map: this._makeFacadeTexture('#68747f', '#c8ecff', '#1e3042', 18, 7), roughness: 0.35, metalness: 0.42 }),
      new THREE.MeshStandardMaterial({ map: this._makeFacadeTexture('#9e9285', '#ffd890', '#3d3c3b', 10, 5), roughness: 0.70, metalness: 0.08 }),
    ];
    const spireMat = new THREE.MeshStandardMaterial({ color: 0xd0d6dc, roughness: 0.5 });

    for (let i = 0; i < 64; i++) {
      const bx = -640 + rng() * 1580;
      const bz = -3020 + rng() * 880;
      const gh = worldHeight(bx, bz);
      if (gh < WATER_LEVEL + 5) continue;

      // 中心区高层集中, 外围逐渐变矮形成天际线轮廓
      const centerDist = Math.hypot((bx - 160) * 0.7, bz + 2580);
      const tallBias = clamp01(1 - centerDist / 720);
      const w = 26 + rng() * 44;
      const d = 26 + rng() * 44;
      const h = 28 + rng() * 58 + tallBias * rng() * 135;

      const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mats[(rng() * mats.length) | 0]);
      mesh.position.set(bx, gh - 8 + h * 0.5, bz);
      cityGroup.add(mesh);

      let topY = gh - 8 + h;
      if (h > 95) {
        const spH = 18 + rng() * 26;
        const spire = new THREE.Mesh(new THREE.CylinderGeometry(0.4, 1.3, spH, 6), spireMat);
        spire.position.set(bx, topY + spH * 0.5, bz);
        cityGroup.add(spire);
        topY += spH;

        const bMat = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xff2c22, emissiveIntensity: 3 });
        const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.95, 8, 8), bMat);
        bulb.position.set(bx, topY, bz);
        cityGroup.add(bulb);
        this._cityBeacons.push(bMat);
      }

      const M = 4;
      this._obs.push({
        x0: bx - w * 0.5 - M, x1: bx + w * 0.5 + M,
        y0: gh - 8, y1: topY + 2,
        z0: bz - d * 0.5 - M, z1: bz + d * 0.5 + M,
      });
    }
    this.scene.add(cityGroup);
  }

  /* ================= 南侧卫星小镇 + 水塔 ================= */
  _buildTown() {
    const townGroup = new THREE.Group();
    const rng = mulberry32(77312);
    const wallCols = [0xe8e2d8, 0xd9cbb8, 0xcfd6dc, 0xe5d3be];
    const roofCols = [0x8c4434, 0x52616e, 0x6f4a3c, 0x45604e];
    const walls = wallCols.map((c) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.85 }));
    const roofs = roofCols.map((c) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.82 }));

    for (let i = 0; i < 55; i++) {
      const bx = -580 + rng() * 1100;
      const bz = 580 + rng() * 640;
      const gh = worldHeight(bx, bz);
      if (gh < WATER_LEVEL + 5) continue;

      const w = 14 + rng() * 20;
      const d = 12 + rng() * 18;
      const h = 6 + rng() * 10;
      const g = new THREE.Group();
      g.position.set(bx, gh - 3, bz);
      g.rotation.y = rng() * Math.PI * 2;
      const box = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), walls[(rng() * walls.length) | 0]);
      box.position.y = h * 0.5;
      const rf = new THREE.Mesh(new THREE.ConeGeometry(Math.max(w, d) * 0.72, 4.5, 4), roofs[(rng() * roofs.length) | 0]);
      rf.rotation.y = Math.PI / 4;
      rf.position.y = h + 2.1;
      g.add(box, rf);
      townGroup.add(g);
    }

    // 小镇标志性高架水塔
    const wx = -120, wz = 910, wh = worldHeight(wx, wz);
    if (wh > WATER_LEVEL + 4) {
      const wtMat = new THREE.MeshStandardMaterial({ color: 0xc2d5e2, roughness: 0.45, metalness: 0.25 });
      const legMat = new THREE.MeshStandardMaterial({ color: 0x707880, roughness: 0.7 });
      const legs = new THREE.Mesh(new THREE.CylinderGeometry(3.5, 6.2, 26, 6), legMat);
      legs.position.set(wx, wh + 11, wz);
      const tank = new THREE.Mesh(new THREE.SphereGeometry(6.8, 12, 10), wtMat);
      tank.scale.set(1, 0.8, 1);
      tank.position.set(wx, wh + 26, wz);
      townGroup.add(legs, tank);
      this._obs.push({ x0: wx - 11, x1: wx + 11, y0: wh - 2, y1: wh + 34, z0: wz - 11, z1: wz + 11 });
    }
    this.scene.add(townGroup);
  }

  /* ================= 彩色热气球群 (远离起降走廊) ================= */
  _buildBalloons() {
    const spots = [
      { x: -1650, z: -980, y: 160, col: 0xff5533, stripe: 0xffd23f },
      { x: -2350, z: 1050, y: 210, col: 0x2d8cff, stripe: 0xffffff },
      { x: 1180,  z: -1020, y: 185, col: 0x35c988, stripe: 0xfff08a },
      { x: -750,  z: 1480, y: 175, col: 0xe64d9f, stripe: 0xffc7e4 },
      { x: -3150, z: -550, y: 240, col: 0xff942e, stripe: 0x244673 },
      { x: 2050,  z: 1120, y: 195, col: 0x8b4dff, stripe: 0xe8e0ff },
    ];
    const basketMat = new THREE.MeshStandardMaterial({ color: 0x7c5432, roughness: 0.9 });
    const ropeMat = new THREE.MeshBasicMaterial({ color: 0x333333 });

    for (let i = 0; i < spots.length; i++) {
      const sp = spots[i];
      const grp = new THREE.Group();
      const env = new THREE.Mesh(
        new THREE.SphereGeometry(12, 16, 12),
        new THREE.MeshStandardMaterial({ color: sp.col, roughness: 0.72 })
      );
      env.scale.set(1, 1.18, 1);
      const band = new THREE.Mesh(
        new THREE.TorusGeometry(11.8, 1.6, 8, 24),
        new THREE.MeshStandardMaterial({ color: sp.stripe, roughness: 0.7 })
      );
      band.rotation.x = Math.PI / 2;
      const throat = new THREE.Mesh(
        new THREE.CylinderGeometry(4.2, 2.8, 5, 10),
        new THREE.MeshStandardMaterial({ color: sp.col, roughness: 0.78 })
      );
      throat.position.y = -13.5;
      const basket = new THREE.Mesh(new THREE.BoxGeometry(4.4, 3.2, 4.4), basketMat);
      basket.position.y = -21;
      grp.add(env, band, throat, basket);

      for (const rx of [-1.8, 1.8]) for (const rz of [-1.8, 1.8]) {
        const rope = new THREE.Line(
          new THREE.BufferGeometry().setFromPoints([
            new THREE.Vector3(rx, -19.5, rz),
            new THREE.Vector3(rx * 1.4, -14.5, rz * 1.4),
          ]),
          ropeMat
        );
        grp.add(rope);
      }

      grp.position.set(sp.x, sp.y, sp.z);
      this.scene.add(grp);
      this._balloons.push({ grp, base: sp, phase: i * 1.17 });
    }
  }

  /* ================= 碰撞障碍物 (主机场建筑 AABB) ================= */
  _buildObstacles() {
    const M = 8, YM = 2;
    const add = (x0, x1, y0, y1, z0, z1) =>
      this._obs.push({ x0: x0 - M, x1: x1 + M, y0: y0 - YM, y1: y1 + YM, z0: z0 - M, z1: z1 + M });
    for (const hx of [620, 830]) add(hx - 33, hx + 33, -0.2, 17.8, 98, 142);  // 机库 ×2
    add(240, 380, -0.2, 12.2, 107, 145);                                      // 航站楼
    add(437, 493, -0.2, 8.0, 114, 142);                                       // 油库储罐
    add(973, 987, -0.2, 32.0, 33, 47);                                        // 塔台 + 雷达
    add(558, 566, -0.2, 8, 118.5, 121.5);                                     // 风向袋杆
  }

  /* 机体中心与主机场/大桥/城市/水塔/当前加载的无线电塔碰撞检测 */
  obstacleHit(x, y, z) {
    for (const b of this._obs) {
      if (x > b.x0 && x < b.x1 && y > b.y0 && y < b.y1 && z > b.z0 && z < b.z1) return true;
    }
    for (const entry of this._chunkProps.values()) {
      for (const b of entry.masts) {
        if (x > b.x0 && x < b.x1 && y > b.y0 && y < b.y1 && z > b.z0 && z < b.z1) return true;
      }
    }
    return false;
  }

  /* ================= 每帧更新 ================= */
  update(t, state, camPos) {
    // 天空 / 太阳灯 / 水面跟随相机
    this.sky.position.copy(camPos);
    this.skyMat.uniforms.uTime.value = t;
    this.sun.position.copy(camPos).addScaledVector(this.sunDir, 800);
    this.sun.target.position.copy(camPos);
    this.water.position.set(camPos.x, WATER_LEVEL, camPos.z);
    this.waterMat.uniforms.uTime.value = t;

    // 塔台雷达旋转 & 塔台信标
    if (this.towerRadar) this.towerRadar.rotation.y = t * 1.4;
    this.towerBeacon.material.emissiveIntensity = (Math.sin(t * 3.2) > 0.6) ? 3.5 : 0.1;

    // 风向袋飘摆
    if (this.windsock) {
      this.windsock.rotation.y = Math.sin(t * 0.85) * 0.16;
      this.windsock.rotation.z = -0.06 + Math.sin(t * 3.4) * 0.05;
    }

    // 跑道 27 进近跑马闪光灯 (由远向近依次飞驰)
    const nStrobe = this._approachStrobes.length;
    if (nStrobe) {
      const head = (t * 14) % (nStrobe * 1.5);
      for (let i = 0; i < nStrobe; i++) {
        const rev = nStrobe - 1 - i;
        const d = Math.abs(head - rev);
        this._approachStrobes[i].emissiveIntensity = d < 0.8 ? 4.8 : 0.18;
      }
    }

    // 大桥 / 城市 / 发射塔障碍灯同步闪烁
    const cityFlash = Math.sin(t * 2.8) > 0.55 ? 3.6 : 0.12;
    for (const m of this._cityBeacons) m.emissiveIntensity = cityFlash;
    for (const m of this._bridgeBeacons) m.emissiveIntensity = Math.sin(t * 3.6 + 1.0) > 0.5 ? 3.6 : 0.15;
    this._matMastLight.emissiveIntensity = Math.sin(t * 4.2 + 2.0) > 0.5 ? 3.4 : 0.12;

    // 支线机场旋转信标
    for (const g of this._apObjs.values()) {
      if (g.userData.beacon) g.userData.beacon.rotation.y = t * 2.4;
    }

    // 风力发电机叶片旋转
    for (const entry of this._chunkProps.values()) {
      for (const tb of entry.turbines) {
        tb.rotor.rotation.z = tb.phase + t * tb.speed;
      }
    }

    // 热气球轻盈起伏
    for (const bl of this._balloons) {
      bl.grp.position.y = bl.base.y + Math.sin(t * 0.4 + bl.phase) * 9;
      bl.grp.position.x = bl.base.x + Math.sin(t * 0.12 + bl.phase) * 18;
    }

    // 立体积云无缝环绕相机漂移
    for (const cl of this._clouds) {
      const half = cl.span * 0.5;
      let dx = (cl.bx + t * cl.drift - camPos.x) % cl.span;
      let dz = (cl.bz - camPos.z) % cl.span;
      if (dx > half) dx -= cl.span; else if (dx < -half) dx += cl.span;
      if (dz > half) dz -= cl.span; else if (dz < -half) dz += cl.span;
      cl.grp.position.set(camPos.x + dx, cl.by, camPos.z + dz);
    }

    // PAPI (跑道 27, 向西进近)
    const aimX = -RWY_HALF - 300;
    const adv = state.pos.x - aimX;
    const headingOk = state.headingDeg > 200 && state.headingDeg < 340;
    const active = headingOk && adv > 60 && adv < 9000 && state.pos.y < 700;
    for (let i = 0; i < 4; i++) {
      const m = this.papiLamps[i];
      if (!active) { m.emissive.setHex(0x665544); m.emissiveIntensity = 0.12; continue; }
      const glide = Math.atan2(Math.max(state.pos.y, 1), adv) * 180 / Math.PI;
      const white = glide > 2.7 + i * 0.2;
      m.emissive.setHex(white ? 0xffffff : 0xff2020);
      m.emissiveIntensity = 2.6;
    }

    // 无限地形 + 支线机场 + 分块场景元素动态装卸
    const ccx = Math.floor(state.pos.x / CHUNK), ccz = Math.floor(state.pos.z / CHUNK);
    if (ccx !== this._ccx || ccz !== this._ccz) {
      this._ccx = ccx; this._ccz = ccz;
      this._syncChunks(ccx, ccz);
      this._syncAirports(ccx, ccz);
      this._syncProps(ccx, ccz);
    }
    this._drain(4);
    this._drainAirports(1);
    this._drainProps(3);
  }
}