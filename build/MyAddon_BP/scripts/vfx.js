import { system, BlockPermutation, MolangVariableMap } from "@minecraft/server";

// World-space effects that Blockbench animations can't provide: custom
// particles, real block lighting, camera shake and screen flashes.

export const COLORS = {
  gold: { red: 1.0, green: 0.82, blue: 0.38 },
  white: { red: 1.0, green: 0.96, blue: 0.85 },
  violet: { red: 0.62, green: 0.45, blue: 1.0 },
  cyan: { red: 0.45, green: 0.9, blue: 1.0 },
  ember: { red: 1.0, green: 0.45, blue: 0.25 },
  ash: { red: 0.55, green: 0.55, blue: 0.6 },
};

/** Main tint for the boss's current phase. */
export function phaseColor(boss) {
  if (boss.getProperty("aurelia:enraged")) return COLORS.ember;
  return boss.getProperty("aurelia:phase") === 2 ? COLORS.violet : COLORS.gold;
}

// ------------------------------------------------------------- geometry ---

export function forward(boss) {
  const yaw = (boss.getRotation().y * Math.PI) / 180;
  return { x: -Math.sin(yaw), z: Math.cos(yaw) };
}

/** Boss-relative offset (blocks): +right, +up, +forward. */
export function local(boss, right, up, fwd) {
  const f = forward(boss);
  const l = boss.location;
  return {
    x: l.x + f.x * fwd - f.z * right,
    y: l.y + up,
    z: l.z + f.z * fwd + f.x * right,
  };
}

// ------------------------------------------------------------ particles ---

function vars(color, opts) {
  const m = new MolangVariableMap();
  m.setColorRGB("variable.color", color);
  for (const [k, v] of Object.entries(opts)) m.setFloat(`variable.${k}`, v);
  return m;
}

function emit(dimension, id, loc, map) {
  try {
    dimension.spawnParticle(id, loc, map);
  } catch {}
}

export function burst(dim, loc, color, { count = 24, radius = 0.3, speed = 6, life = 0.8, size = 0.35, sparkle = 1 } = {}) {
  emit(dim, "aurelia:burst", loc, vars(color, { count, radius, speed, life, size, sparkle }));
}

export function ring(dim, loc, color, { count = 60, radius = 0.5, speed = 12, life = 0.7, size = 0.5, sparkle = 0 } = {}) {
  emit(dim, "aurelia:ring", loc, vars(color, { count, radius, speed, life, size, sparkle }));
}

export function column(dim, loc, color, { count = 120, radius = 1, speed = 14, life = 0.6, height = 24, size = 0.45, sparkle = 1 } = {}) {
  emit(dim, "aurelia:column", loc, vars(color, { count, radius, speed, life, height, size, sparkle }));
}

export function mote(dim, loc, color, { speed = 1.5, life = 1.2, size = 0.25, sparkle = 0 } = {}) {
  emit(dim, "aurelia:mote", loc, vars(color, { speed, life, size, sparkle }));
}

/** Motes along a straight line (used for the beam). */
export function line(dim, from, to, color, step = 1, opts = {}) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dz = to.z - from.z;
  const len = Math.hypot(dx, dy, dz);
  const n = Math.max(1, Math.floor(len / step));
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    mote(dim, { x: from.x + dx * t, y: from.y + dy * t, z: from.z + dz * t }, color, opts);
  }
}

/**
 * Ender-dragon-death style light rays: beams radiating from `center` in
 * random directions that slowly rotate. `rays` comes from makeRays().
 */
export function makeRays(count) {
  return Array.from({ length: count }, () => {
    const yaw = Math.random() * Math.PI * 2;
    const pitch = Math.asin(Math.random() * 2 - 1);
    return {
      yaw,
      pitch,
      spin: (Math.random() - 0.5) * 0.12,
      length: 4 + Math.random() * 6,
      color: Math.random() < 0.35 ? COLORS.violet : Math.random() < 0.5 ? COLORS.gold : COLORS.white,
    };
  });
}

export function drawRays(dim, center, rays, active, growth = 1) {
  for (let i = 0; i < Math.min(active, rays.length); i++) {
    const r = rays[i];
    r.yaw += r.spin;
    const len = r.length * growth;
    const dx = Math.cos(r.pitch) * Math.cos(r.yaw);
    const dy = Math.sin(r.pitch);
    const dz = Math.cos(r.pitch) * Math.sin(r.yaw);
    for (let d = 0.6; d <= len; d += 0.55) {
      const fade = 1 - d / (len + 0.5);
      mote(dim, { x: center.x + dx * d, y: center.y + dy * d, z: center.z + dz * d }, r.color, {
        speed: 0,
        life: 0.12,
        size: 0.15 + 0.5 * fade,
      });
    }
  }
}

/** Ground warning circle that stays in place (spawn repeatedly while telegraphing). */
export function warnCircle(dim, loc, radius, color) {
  ring(dim, loc, color, { count: Math.max(16, Math.round(radius * 10)), radius, speed: 0, life: 0.35, size: 0.35 });
}

// ------------------------------------------------------------- lighting ---
// Bedrock entities can't emit light, so we place invisible light blocks in air
// and clean them up afterwards.

const permCache = new Map();
function lightPerm(level) {
  if (permCache.has(level)) return permCache.get(level);
  let perm;
  try {
    perm = BlockPermutation.resolve(`minecraft:light_block_${level}`);
  } catch {
    try {
      perm = BlockPermutation.resolve("minecraft:light_block", { block_light_level: level });
    } catch {}
  }
  permCache.set(level, perm);
  return perm;
}

const AIR = () => BlockPermutation.resolve("minecraft:air");
const isLight = (block) => block?.typeId?.startsWith("minecraft:light_block");

/** key -> { dimension, location, expires } ; expires = Infinity for follow lights */
const lights = new Map();
const keyOf = (dim, p) => `${dim.id}|${p.x}|${p.y}|${p.z}`;
const floorLoc = (l) => ({ x: Math.floor(l.x), y: Math.floor(l.y), z: Math.floor(l.z) });

function placeLight(dim, loc, level, expires) {
  const p = floorLoc(loc);
  const key = keyOf(dim, p);
  const existing = lights.get(key);
  if (existing) {
    existing.expires = Math.max(existing.expires, expires);
    return key;
  }
  const perm = lightPerm(level);
  if (!perm) return undefined;
  try {
    const block = dim.getBlock(p);
    if (!block || !block.isAir) return undefined;
    block.setPermutation(perm);
    lights.set(key, { dimension: dim, location: p, expires });
    return key;
  } catch {
    return undefined;
  }
}

function removeLight(key) {
  const l = lights.get(key);
  if (!l) return;
  lights.delete(key);
  try {
    const block = l.dimension.getBlock(l.location);
    if (isLight(block)) block.setPermutation(AIR());
  } catch {}
}

/** Short light burst at a spot (impacts, pillars, explosions). */
export function flashLight(dim, loc, ticks = 10, level = 15) {
  placeLight(dim, { x: loc.x, y: loc.y + 1, z: loc.z }, level, system.currentTick + ticks);
}

const followLights = new Map(); // bossId -> light key

/** Keep a light block hovering at the boss's chest. */
export function followLight(boss, level) {
  const target = floorLoc({ x: boss.location.x, y: boss.location.y + 2.5, z: boss.location.z });
  const wanted = keyOf(boss.dimension, target);
  const current = followLights.get(boss.id);
  if (current === wanted) return;
  if (current) removeLight(current);
  const key = placeLight(boss.dimension, target, level, Infinity);
  if (key) followLights.set(boss.id, key);
  else followLights.delete(boss.id);
}

export function clearFollowLight(bossId) {
  const key = followLights.get(bossId);
  if (key) removeLight(key);
  followLights.delete(bossId);
}

export function tickLights() {
  const now = system.currentTick;
  for (const [key, l] of lights) if (l.expires <= now) removeLight(key);
}

// ------------------------------------------------------- camera & screen ---

export function ash(dim, loc, color, { speed = 0.8, life = 2.5, size = 0.18 } = {}) {
  emit(dim, "aurelia:ash", loc, vars(color, { speed, life, size }));
}

export function run(target, cmd) {
  try {
    if (target.runCommand) target.runCommand(cmd);
    else target.runCommandAsync(cmd);
  } catch {
    try {
      target.runCommandAsync(cmd);
    } catch {}
  }
}

/** Positional camera shake for everyone within `radius` blocks. */
export function shake(boss, intensity = 0.4, seconds = 0.5, radius = 32) {
  const { x, y, z } = boss.location;
  run(
    boss.dimension,
    `camerashake add @a[x=${x.toFixed(1)},y=${y.toFixed(1)},z=${z.toFixed(1)},r=${radius}] ${intensity} ${seconds} positional`
  );
}

/** Full-screen colour flash (camera fade) for nearby players. */
export function screenFlash(boss, color = COLORS.white, radius = 32, hold = 0.1, out = 0.5) {
  const r = Math.round(color.red * 255);
  const g = Math.round(color.green * 255);
  const b = Math.round(color.blue * 255);
  for (const p of boss.dimension.getPlayers({ location: boss.location, maxDistance: radius })) {
    run(p, `camera @s fade time 0.05 ${hold} ${out} color ${r} ${g} ${b}`);
  }
}

export function title(boss, text, subtitle, radius = 48) {
  for (const p of boss.dimension.getPlayers({ location: boss.location, maxDistance: radius })) {
    try {
      p.onScreenDisplay.setTitle(text, { subtitle, fadeInDuration: 10, stayDuration: 50, fadeOutDuration: 20 });
    } catch {}
  }
}

export function actionBar(boss, text, radius = 40) {
  for (const p of boss.dimension.getPlayers({ location: boss.location, maxDistance: radius })) {
    try {
      p.onScreenDisplay.setActionBar(text);
    } catch {}
  }
}
