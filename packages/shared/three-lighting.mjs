// Browser-only helpers bundled into the pinned, offline Three.js module.
import {
  Color,
  DataTexture,
  FloatType,
  LinearFilter,
  MeshStandardMaterial,
  Raycaster,
  RepeatWrapping,
  RGBAFormat,
  Vector3,
} from 'three';
import { Water } from 'three/addons/objects/Water.js';

function texture(bytes, size) {
  const map = new DataTexture(bytes, size, size);
  map.wrapS = map.wrapT = RepeatWrapping;
  map.magFilter = map.minFilter = LinearFilter;
  map.needsUpdate = true;
  return map;
}

// Periodic normal field. No cross-origin images, random seeds or external clock.
export function createReflectiveWater(geometry, options = {}) {
  const n = 128,
    pixels = new Uint8Array(n * n * 4);
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++) {
      const u = (2 * Math.PI * x) / n,
        v = (2 * Math.PI * y) / n;
      const normal = new Vector3(
        0.25 * Math.sin(3 * u + 2 * v) + 0.1 * Math.cos(11 * u - v),
        0.21 * Math.cos(4 * v - u) + 0.12 * Math.sin(7 * v + u),
        1,
      ).normalize();
      pixels.set(
        [128 + 126 * normal.x, 128 + 126 * normal.y, 128 + 126 * normal.z, 255],
        (x + y * n) * 4,
      );
    }
  const water = new Water(geometry, {
    waterColor: 0x146568,
    distortionScale: 1.5,
    ...options,
    waterNormals: options.waterNormals ?? texture(pixels, n),
  });
  water.rotation.x = -Math.PI / 2;
  return water;
}

export function createTileMaterial({ color = 0x87bab5, repeat = 8, roughness = 0.42 } = {}) {
  const n = 64,
    normals = new Uint8Array(n * n * 4),
    surface = new Uint8Array(n * n * 4);
  const slope = (i) => (i < 4 ? i - 4 : i >= n - 4 ? i - n + 5 : 0);
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++) {
      const i = (x + n * y) * 4;
      const grout = x < 2 || y < 2 || x >= n - 2 || y >= n - 2;
      const grain = Math.sin(34 * x + 45 * y) * 5;
      const shade = (grout ? 95 : 245) + grain;
      normals.set([128 + slope(x) * 14, 128 + slope(y) * 14, 255, 255], i);
      surface.set([shade, shade, shade, 255], i);
    }
  const normalMap = texture(normals, n),
    map = texture(surface, n);
  const roughnessMap = texture(
    surface.map((value, i) =>
      i % 4 === 1 ? (value < 150 ? 255 : Math.round(255 * roughness)) : 255,
    ),
    n,
  );
  for (const t of [normalMap, map, roughnessMap]) t.repeat.set(repeat, repeat);
  return new MeshStandardMaterial({ color, map, roughness: 1, roughnessMap, normalMap });
}

// Integrate discrete, one-sided diffuse bounce patches over a static plane's UVs.
// Patch radiance is supplied by the author. RGB stores incident irradiance in
// linear space. Optional occluders should be simple, world-space proxy meshes.
export function bakeBounceLight(plane, patches, { size = 32, occluders = [] } = {}) {
  if (
    plane.geometry?.type !== 'PlaneGeometry' ||
    !Number.isInteger(size) ||
    size < 2 ||
    size > 128 ||
    !Array.isArray(patches) ||
    !patches.length ||
    patches.length > 32
  )
    throw Error('Expected PlaneGeometry, 1..32 bounce patches and size 2..128');
  const sources = patches.map(({ position, normal, color = 0xffffff, intensity = 1, area = 1 }) => {
    if (
      ![position, normal].every(
        (v) => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite),
      ) ||
      !Number.isFinite(area) ||
      area <= 0 ||
      !Number.isFinite(intensity) ||
      intensity < 0 ||
      !Math.hypot(...normal)
    )
      throw Error('Invalid bounce patch');
    return {
      position: new Vector3(...position),
      normal: new Vector3(...normal).normalize(),
      radiance: new Color(color).multiplyScalar(intensity),
      area,
    };
  });
  plane.updateWorldMatrix(true, false);
  for (const object of occluders) object.updateWorldMatrix(true, true);
  const { width, height } = plane.geometry.parameters;
  const normal = new Vector3(0, 0, 1).transformDirection(plane.matrixWorld);
  const point = new Vector3(),
    direction = new Vector3(),
    ray = new Raycaster();
  const data = new Float32Array(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const i = 4 * (x + y * size);
      data[i + 3] = 1;
      point
        .set(((x + 0.5) / size - 0.5) * width, ((y + 0.5) / size - 0.5) * height, 0)
        .applyMatrix4(plane.matrixWorld);
      for (const source of sources) {
        direction.subVectors(source.position, point);
        const distance = direction.length();
        if (distance < 0.002) continue;
        direction.divideScalar(distance);
        const cosine =
          Math.max(0, normal.dot(direction)) * Math.max(0, -source.normal.dot(direction));
        if (!cosine) continue;
        if (occluders.length) {
          ray.set(point, direction);
          ray.near = 0.001;
          ray.far = distance - 0.001;
          if (ray.intersectObjects(occluders, true).length) continue;
        }
        const scale = cosine * Math.min(Math.PI, source.area / (distance * distance));
        data[i] += source.radiance.r * scale;
        data[i + 1] += source.radiance.g * scale;
        data[i + 2] += source.radiance.b * scale;
      }
    }
  const map = new DataTexture(data, size, size, RGBAFormat, FloatType);
  map.channel = 0;
  map.needsUpdate = true;
  return map;
}
