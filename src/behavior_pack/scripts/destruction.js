import { world, system, BlockPermutation } from "@minecraft/server";
import { ash, burst, COLORS } from "./vfx.js";

// Terrain destruction for Aurelia's attacks. Blocks are removed (no drops)
// through a queue that works through a fixed budget each tick, so a big crater
// is carved over a few ticks instead of freezing the server.

export const DESTRUCTION = {
  enabled: true,
  respectMobGriefing: true, // /gamerule mobgriefing false turns it off
  blocksPerTick: 350,
};

const PROTECTED = new Set([
  "minecraft:bedrock",
  "minecraft:barrier",
  "minecraft:border_block",
  "minecraft:allow",
  "minecraft:deny",
  "minecraft:command_block",
  "minecraft:repeating_command_block",
  "minecraft:chain_command_block",
  "minecraft:structure_block",
  "minecraft:structure_void",
  "minecraft:jigsaw",
  "minecraft:end_portal",
  "minecraft:end_portal_frame",
  "minecraft:end_gateway",
  "minecraft:portal",
  "minecraft:reinforced_deepslate",
  "minecraft:obsidian",
  "minecraft:crying_obsidian",
  "minecraft:respawn_anchor",
  "minecraft:spawner",
  "minecraft:trial_spawner",
  "minecraft:vault",
]);
const PROTECTED_PATTERN = /bed$|sign|banner|skull|head$|_portal/;

function allowed() {
  if (!DESTRUCTION.enabled) return false;
  if (!DESTRUCTION.respectMobGriefing) return true;
  try {
    const rules = world.gameRules;
    if (rules && rules.mobGriefing === false) return false;
  } catch {}
  return true;
}

let airPerm;
const AIR = () => (airPerm ??= BlockPermutation.resolve("minecraft:air"));

function breakable(block) {
  if (!block || block.isAir || block.isLiquid) return false;
  const id = block.typeId;
  if (PROTECTED.has(id) || PROTECTED_PATTERN.test(id)) return false;
  if (id.startsWith("minecraft:light_block")) return false; // our lighting
  try {
    if (block.getComponent("minecraft:inventory")) return false; // chests, barrels, furnaces...
  } catch {}
  return true;
}

/** queue of { dimension, x, y, z, fx } */
const queue = [];

function enqueue(dimension, coords, fx = 6) {
  if (!allowed()) return;
  for (const c of coords) queue.push({ dimension, x: c.x, y: c.y, z: c.z, fx });
}

system.runInterval(() => {
  let budget = DESTRUCTION.blocksPerTick;
  let n = 0;
  while (queue.length && budget-- > 0) {
    const job = queue.shift();
    let block;
    try {
      block = job.dimension.getBlock({ x: job.x, y: job.y, z: job.z });
    } catch {
      continue;
    }
    if (!breakable(block)) continue;
    try {
      block.setPermutation(AIR());
    } catch {
      continue;
    }
    // Dust on a fraction of the broken blocks.
    if (++n % job.fx === 0) {
      ash(job.dimension, { x: job.x + 0.5, y: job.y + 0.5, z: job.z + 0.5 }, COLORS.ash, { speed: 2, life: 1.2, size: 0.35 });
    }
  }
}, 1);

// ------------------------------------------------------------------ shapes ---
// All shapes take `ground` = the y of the air block just above the surface.

const fl = Math.floor;

function byDistance(center, list) {
  return list.sort(
    (a, b) =>
      (a.x - center.x) ** 2 + (a.y - center.y) ** 2 + (a.z - center.z) ** 2 -
      ((b.x - center.x) ** 2 + (b.y - center.y) ** 2 + (b.z - center.z) ** 2)
  );
}

/** Bowl-shaped crater: radius r across, `depth` deep, and clears r above. */
export function crater(dimension, center, r, depth = Math.max(1, r * 0.6)) {
  const cx = center.x;
  const cy = center.y;
  const cz = center.z;
  const out = [];
  for (let x = fl(cx - r); x <= fl(cx + r); x++) {
    for (let z = fl(cz - r); z <= fl(cz + r); z++) {
      for (let y = fl(cy - depth); y <= fl(cy + r); y++) {
        const dy = y + 0.5 - cy;
        const vr = dy < 0 ? depth : r;
        const d = ((x + 0.5 - cx) / r) ** 2 + (dy / vr) ** 2 + ((z + 0.5 - cz) / r) ** 2;
        // ragged edge so craters don't look like perfect spheres
        if (d <= 1 - Math.random() * 0.25) out.push({ x, y, z });
      }
    }
  }
  enqueue(dimension, byDistance(center, out));
  burst(dimension, { x: cx, y: cy + 0.5, z: cz }, COLORS.ash, { count: Math.round(10 + r * 6), speed: 6, life: 1, size: 0.4, sparkle: 0 });
}

/**
 * Clear everything standing in a horizontal area (walls, trees, grass), from
 * `gouge` blocks below `center.y` up to `height` above it.
 * `inside(dx, dz)` decides which columns are hit, relative to center.
 */
export function sweep(dimension, center, reach, height, inside, gouge = 1) {
  const out = [];
  for (let x = fl(center.x - reach); x <= fl(center.x + reach); x++) {
    for (let z = fl(center.z - reach); z <= fl(center.z + reach); z++) {
      if (!inside(x + 0.5 - center.x, z + 0.5 - center.z)) continue;
      for (let y = fl(center.y) - gouge; y < fl(center.y) + height; y++) out.push({ x, y, z });
    }
  }
  enqueue(dimension, byDistance(center, out), 10);
}

/** A tunnel of radius r along a straight line. */
export function tunnel(dimension, from, to, r = 1) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dz = to.z - from.z;
  const len = Math.hypot(dx, dy, dz);
  const seen = new Set();
  const out = [];
  for (let d = 0; d <= len; d += 0.75) {
    const p = { x: from.x + (dx * d) / len, y: from.y + (dy * d) / len, z: from.z + (dz * d) / len };
    for (let x = fl(p.x - r); x <= fl(p.x + r); x++)
      for (let y = fl(p.y - r); y <= fl(p.y + r); y++)
        for (let z = fl(p.z - r); z <= fl(p.z + r); z++) {
          if ((x + 0.5 - p.x) ** 2 + (y + 0.5 - p.y) ** 2 + (z + 0.5 - p.z) ** 2 > r * r) continue;
          const k = `${x},${y},${z}`;
          if (seen.has(k)) continue;
          seen.add(k);
          out.push({ x, y, z });
        }
  }
  enqueue(dimension, out, 8);
}

/** Destroy random surface blocks (and set some on fire) within radius r. */
export function scorch(dimension, center, r, count, fireChance = 0.5) {
  if (!allowed()) return;
  for (let i = 0; i < count; i++) {
    const a = Math.random() * Math.PI * 2;
    const d = Math.sqrt(Math.random()) * r;
    const x = fl(center.x + Math.cos(a) * d);
    const z = fl(center.z + Math.sin(a) * d);
    // find the surface near center height
    for (let y = fl(center.y) + 3; y > fl(center.y) - 6; y--) {
      let block;
      try {
        block = dimension.getBlock({ x, y, z });
      } catch {
        break;
      }
      if (!block || block.isAir) continue;
      if (breakable(block)) {
        enqueue(dimension, [{ x, y, z }], 1);
        if (Math.random() < fireChance) {
          system.runTimeout(() => {
            try {
              const b = dimension.getBlock({ x, y, z });
              const below = dimension.getBlock({ x, y: y - 1, z });
              if (b?.isAir && below && !below.isAir && !below.isLiquid) b.setType("minecraft:fire");
            } catch {}
          }, 2);
        }
      }
      break;
    }
  }
}
