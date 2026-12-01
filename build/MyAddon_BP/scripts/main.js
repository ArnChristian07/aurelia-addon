import { world, system, GameMode } from "@minecraft/server";
import {
  COLORS,
  phaseColor,
  forward,
  local,
  burst,
  ring,
  column,
  mote,
  line,
  warnCircle,
  makeRays,
  drawRays,
  flashLight,
  followLight,
  clearFollowLight,
  tickLights,
  shake,
  screenFlash,
  title,
  actionBar,
} from "./vfx.js";
import { updateAtmosphere, syncSky } from "./atmosphere.js";
import { crater, sweep, tunnel, scorch } from "./destruction.js";

// Aurelia boss brain. The entity's `aurelia:state` property drives the client
// animation controller; this script decides which state to be in, for how long,
// applies the damage of each attack at the moment its VFX lands, and adds the
// world effects (particles, light, shake, flashes) that the model can't.

const TYPE = "aurelia:aurelia";
const DIMENSIONS = ["overworld", "nether", "the_end"];
const TICK_RATE = 2; // the loop runs every 2 game ticks

console.warn("[Aurelia] script loaded");

// ---------------------------------------------------------------- helpers ---

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const flatDist = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const rand = (a, b) => a + Math.random() * (b - a);

function healthOf(entity) {
  const h = entity.getComponent("minecraft:health");
  return h ? { cur: h.currentValue, max: h.effectiveMax } : { cur: 1, max: 1 };
}

function validPlayers(boss, radius) {
  return boss.dimension.getPlayers({
    location: boss.location,
    maxDistance: radius,
    excludeGameModes: [GameMode.creative, GameMode.spectator],
  });
}

function nearestPlayer(boss, radius) {
  let best;
  let bestD = Infinity;
  for (const p of validPlayers(boss, radius)) {
    const d = dist(p.location, boss.location);
    if (d < bestD) {
      best = p;
      bestD = d;
    }
  }
  return best ? { player: best, distance: bestD } : undefined;
}

function face(boss, target) {
  try {
    boss.teleport(boss.location, { facingLocation: target.location });
  } catch {}
}

// ----------------------------------------------------------------- damage ---
// Every hit has two parts:
//   damage - a normal attack (knockback, hurt flash, armor durability). Armor,
//            Protection, Resistance and absorption hearts reduce it as usual.
//   pierce - fraction of `damage` that is ALSO dealt as true damage straight to
//            health, ignoring armor, enchantments, Resistance and absorption
//            (enchanted golden apples). Totems of Undying still save players.
// Reference: full Netherite + Protection IV + enchanted golden apple takes only
// ~6% of the normal part, so the pierce part is what actually threatens them.
const DAMAGE = {
  landing: { damage: 7, pierce: 0.2 },
  slash: { damage: 16, pierce: 0.28 },
  star: { damage: 5, pierce: 0.22 }, // x5 impacts
  pillar: { damage: 19, pierce: 0.32 },
  transition: { damage: 9, pierce: 0.22 },
  hand_slam: { damage: 22, pierce: 0.32 },
  hand_sweep: { damage: 17, pierce: 0.28 },
  beam: { damage: 4, pierce: 0.15 }, // every 0.2s while standing in it
  spiral: { damage: 9, pierce: 0.28 }, // x2 waves
  ultimate: { damage: 35, pierce: 0.38 }, // ~6.5 hearts through full gear
};
const ENRAGED_DAMAGE_MULTIPLIER = 1.2;

function hurt(boss, player, hit, knockH = 0.6, knockV = 0.3) {
  const mult = boss.getProperty("aurelia:enraged") ? ENRAGED_DAMAGE_MULTIPLIER : 1;
  const damage = hit.damage * mult;
  const trueDamage = damage * hit.pierce;
  const health = player.getComponent("minecraft:health");

  if (health && trueDamage > 0) {
    if (health.currentValue - trueDamage <= 0) {
      // Lethal: one overwhelming hit so the kill (and death message) is hers.
      player.applyDamage(9999, { cause: "entityAttack", damagingEntity: boss });
      return;
    }
    // Bypasses armor, Resistance, absorption and invulnerability frames.
    health.setCurrentValue(health.currentValue - trueDamage);
  }
  player.applyDamage(damage, { cause: "entityAttack", damagingEntity: boss });

  const dx = player.location.x - boss.location.x;
  const dz = player.location.z - boss.location.z;
  const len = Math.hypot(dx, dz) || 1;
  try {
    player.applyKnockback(dx / len, dz / len, knockH, knockV);
  } catch {}
  burst(player.dimension, { x: player.location.x, y: player.location.y + 1, z: player.location.z }, phaseColor(boss), {
    count: 8,
    speed: 3,
    life: 0.4,
    size: 0.25,
  });
}

/** Damage players within `radius` of `center` (horizontal) and `height` vertically. */
function hitArea(boss, center, radius, hit, knockH, knockV, height = 4) {
  for (const p of validPlayers(boss, radius + 32)) {
    if (flatDist(p.location, center) <= radius && Math.abs(p.location.y - center.y) <= height) {
      hurt(boss, p, hit, knockH, knockV);
    }
  }
}

/** Damage players in front of the boss inside a cone (half-angle in degrees). */
function hitCone(boss, range, halfAngle, hit, knockH, knockV) {
  const f = forward(boss);
  const cos = Math.cos((halfAngle * Math.PI) / 180);
  for (const p of validPlayers(boss, range)) {
    const dx = p.location.x - boss.location.x;
    const dz = p.location.z - boss.location.z;
    const len = Math.hypot(dx, dz);
    if (len <= range && (len < 1.5 || (dx * f.x + dz * f.z) / len >= cos)) {
      hurt(boss, p, hit, knockH, knockV);
    }
  }
}

/** Damage players along a straight line in front of the boss. */
function hitLine(boss, length, width, hit) {
  const f = forward(boss);
  for (const p of validPlayers(boss, length)) {
    const dx = p.location.x - boss.location.x;
    const dz = p.location.z - boss.location.z;
    const along = dx * f.x + dz * f.z;
    const side = Math.abs(dx * f.z - dz * f.x);
    if (along > 0 && along <= length && side <= width) hurt(boss, p, hit, 0.2, 0.1);
  }
}

function sound(boss, id, volume = 1.5, pitch = 1) {
  try {
    boss.dimension.playSound(id, boss.location, { volume, pitch });
  } catch {}
}

const SPAWN_HEIGHT = 24; // blocks above the ground she appears at
const HOVER_HEIGHT = 1.5; // she levitates this far above the ground, always
const FLY_SPEED = 0.18; // blocks per tick while chasing
const KEEP_DISTANCE = { 1: 3.5, 2: 5 }; // stops approaching this close (per phase)

function blockAt(dim, loc) {
  try {
    return dim.getBlock(loc);
  } catch {
    return undefined;
  }
}

/** Place the boss `h` blocks above her spawn ground, keeping her facing. */
function hover(boss, ctx, h) {
  try {
    boss.teleport({ x: ctx.ground.x, y: ctx.ground.y + h, z: ctx.ground.z }, { rotation: { x: 0, y: ctx.yaw } });
  } catch {}
}

/** Y of the top of the first solid surface under `loc` (water counts, light blocks don't). */
function groundY(dim, loc, maxDepth = 32) {
  const x = Math.floor(loc.x);
  const z = Math.floor(loc.z);
  let y = Math.floor(loc.y);
  for (let i = 0; i < maxDepth; i++, y--) {
    const b = blockAt(dim, { x, y, z });
    if (!b) return undefined; // unloaded / out of world
    if (!b.isAir && !b.typeId.startsWith("minecraft:light_block")) return y + 1;
  }
  return undefined;
}

/**
 * Levitation + chasing. Gravity is off for her permanently, so every loop we
 * set her velocity: hold HOVER_HEIGHT above the ground and, when idle, glide
 * toward the nearest player.
 */
function drive(boss, brain) {
  if (brain.state === "spawn") return; // the spawn descent positions her itself
  const loc = boss.location;
  const g = groundY(boss.dimension, { x: loc.x, y: loc.y + 1, z: loc.z });
  const targetY = g === undefined ? loc.y : g + HOVER_HEIGHT;
  const vy = Math.max(-0.35, Math.min(0.35, (targetY - loc.y) * 0.25));

  let vx = 0;
  let vz = 0;
  if (brain.state === "idle") {
    const t = nearestPlayer(boss, 48);
    if (t) {
      const dx = t.player.location.x - loc.x;
      const dz = t.player.location.z - loc.z;
      const flat = Math.hypot(dx, dz);
      const keep = KEEP_DISTANCE[boss.getProperty("aurelia:phase")] ?? 4;
      if (flat > keep) {
        const speed = FLY_SPEED * (boss.getProperty("aurelia:enraged") ? 1.3 : 1);
        vx = (dx / flat) * speed;
        vz = (dz / flat) * speed;
      }
      const yaw = (Math.atan2(-dx, dz) * 180) / Math.PI;
      try {
        boss.setRotation({ x: 0, y: yaw });
      } catch {
        try {
          boss.teleport(loc, { facingLocation: t.player.location, keepVelocity: true });
        } catch {}
      }
    }
  }
  try {
    boss.clearVelocity();
    boss.applyImpulse({ x: vx, y: vy, z: vz });
  } catch {}
}

const SPAWN_RIFT_CLOSE = 122; // rift scales to 0 at 6.1s in the spawn animation
const SPAWN_ANIM_END = 130; // spawn animation length (6.5s)
const SPAWN_LAND = 190; // after a 3s glide down from the sky

// Root offset (model pixels) keyed in the spawn animation: she starts inside
// the rift (90px up, 16px back) and drifts down/out of it between 3s and 6.1s.
const SPAWN_ROOT = [
  [0, 90, 16],
  [3, 90, 16],
  [3.9, 54, 6],
  [4.7, 34, -4],
  [5.7, 3, 0],
  [6.1, -2, 0],
  [6.5, 0, 0],
];

/** World position of her chest during the spawn animation at tick t. */
function spawnBody(boss, t) {
  const s = t / 20;
  let y = 0;
  let z = 0;
  for (let i = 0; i < SPAWN_ROOT.length - 1; i++) {
    const [t0, y0, z0] = SPAWN_ROOT[i];
    const [t1, y1, z1] = SPAWN_ROOT[i + 1];
    if (s >= t0 && s <= t1) {
      const k = (s - t0) / (t1 - t0);
      y = y0 + (y1 - y0) * k;
      z = z0 + (z1 - z0) * k;
      break;
    }
  }
  // +z in the model is behind her
  return local(boss, 0, 2.75 + y / 16, -z / 16);
}

/** Model-space anchor points (blocks, boss-relative: right, up, forward). */
const ANCHOR = {
  sword: (b) => local(b, 0.4, 1.5, 0.3),
  chest: (b) => local(b, 0, 2.75, 0.5),
  spire: (b) => local(b, 0, 4.4, 0),
  orb: (b) => local(b, 0, 5.75, 0.1),
  rift: (b) => local(b, 0, 6, -1.7),
  handR: (b) => local(b, 1.9, 2.4, -0.75),
  handL: (b) => local(b, -1.9, 2.4, -0.75),
  ground: (b) => {
    const l = b.location;
    const g = groundY(b.dimension, { x: l.x, y: l.y + 1, z: l.z });
    return { x: l.x, y: (g ?? l.y) + 0.1, z: l.z };
  },
};

// ---------------------------------------------------------------- ambient ---

function ambient(boss, brain) {
  if (brain.state === "dying" || (brain.state === "spawn" && brain.tick < SPAWN_ANIM_END)) return;
  const dim = boss.dimension;
  const color = phaseColor(boss);
  const phase = boss.getProperty("aurelia:phase");
  const enraged = boss.getProperty("aurelia:enraged");

  followLight(boss, phase === 2 ? 8 : 15);

  if (system.currentTick % 6 >= TICK_RATE) return;
  // Motes rising off the flame ring at her feet.
  for (let i = 0; i < (enraged ? 4 : 2); i++) {
    const a = Math.random() * Math.PI * 2;
    const p = { x: boss.location.x + Math.cos(a) * 1.2, y: boss.location.y + 0.2, z: boss.location.z + Math.sin(a) * 1.2 };
    mote(dim, p, color, { speed: rand(1, 2.5), life: rand(0.8, 1.4), size: rand(0.15, 0.3) });
  }
  // Sparkle on the crown spire.
  if (Math.random() < 0.5) mote(dim, ANCHOR.spire(boss), COLORS.white, { speed: 0.4, life: 0.6, size: 0.2, sparkle: 1 });
  if (phase === 2) {
    for (const hand of [ANCHOR.handR(boss), ANCHOR.handL(boss)]) {
      mote(dim, { x: hand.x + rand(-0.4, 0.4), y: hand.y + rand(-0.4, 0.4), z: hand.z + rand(-0.4, 0.4) }, COLORS.violet, {
        speed: 0.6,
        life: 0.9,
        size: 0.22,
      });
    }
  }
  if (enraged && system.currentTick % 60 < TICK_RATE) {
    ring(dim, ANCHOR.ground(boss), COLORS.ember, { count: 40, speed: 8, life: 0.5, size: 0.35 });
  }
}

// ---------------------------------------------------------------- actions ---
// `ticks` = animation length * 20. `events` maps a tick offset to a callback,
// `every` runs on every tick of the action.

const ACTIONS = {
  // Timeline (ticks):
  //   0-47    cracks spread across the sky (animation), light rays build
  //   48      the rift tears open
  //   60-122  she emerges from the rift and drifts out of it (animation root)
  //   122     the rift closes
  //   130     spawn animation ends -> she switches to her idle float
  //   130-190 only now does the whole entity glide down out of the sky
  //   190     lands at hover height: blast, crater, title
  // The rift is part of her model, so the entity must stay put in the sky
  // until it has closed, or the rift would come down with her.
  spawn: {
    ticks: 200,
    setup: (b, ctx) => {
      // Find the ground under her and how much open sky is above it, then lift
      // her up there. Also works when resuming a spawn after a reload.
      b.triggerEvent("aurelia:levitate");
      const dim = b.dimension;
      const { x, z } = b.location;
      let gy = Math.floor(b.location.y);
      for (let i = 0; i < 96; i++) {
        const below = blockAt(dim, { x, y: gy - 1, z });
        if (!below || !below.isAir) break;
        gy--;
      }
      let clear = 0;
      while (clear < SPAWN_HEIGHT + 12) {
        const blk = blockAt(dim, { x, y: gy + clear, z });
        if (!blk || !blk.isAir) break;
        clear++;
      }
      ctx.ground = { x, y: gy, z };
      // keep room for her body plus the rift 6 blocks above her
      ctx.height = Math.max(HOVER_HEIGHT, clear - 12);
      ctx.yaw = b.getRotation().y;
      ctx.rays = makeRays(24);
      hover(b, ctx, ctx.height);
    },
    every: (b, ctx, t) => {
      const dim = b.dimension;
      // Stay in the sky while the rift is open; glide down only after it closes.
      if (t % 2 === 0 && t <= SPAWN_LAND) {
        let h = ctx.height;
        if (t >= SPAWN_ANIM_END) {
          const p = (t - SPAWN_ANIM_END) / (SPAWN_LAND - SPAWN_ANIM_END);
          const ease = p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
          h = HOVER_HEIGHT + (ctx.height - HOVER_HEIGHT) * (1 - ease);
        }
        hover(b, ctx, h);
      }
      // Ender-dragon style light rays from wherever her body is right now.
      if (t < SPAWN_LAND && t % 2 === 0) {
        const k = Math.min(1, t / SPAWN_RIFT_CLOSE);
        const center = spawnBody(b, t);
        drawRays(dim, center, ctx.rays, 4 + Math.floor(k * 20), 0.5 + k);
        if (t % 6 === 0) flashLight(dim, center, 6);
      }
      if (t < SPAWN_LAND && t % 20 === 0) sound(b, "beacon.ambient", 4, 0.6 + Math.min(t, 150) / 150);
      // Cracks spreading across the sky (0.3s - 2.35s).
      if (t >= 6 && t < 48 && t % 3 === 0) {
        const r = ANCHOR.rift(b);
        mote(dim, { x: r.x + rand(-1.5, 1.5), y: r.y + rand(-1.5, 1.5), z: r.z }, COLORS.cyan, {
          speed: -0.5,
          life: 0.8,
          size: 0.3,
          sparkle: 1,
        });
      }
      // Light spilling out of the open rift.
      if (t >= 48 && t < SPAWN_RIFT_CLOSE && t % 3 === 0) {
        const r = ANCHOR.rift(b);
        mote(dim, { x: r.x + rand(-2, 2), y: r.y + rand(-2, 2), z: r.z }, COLORS.white, { speed: -1, life: 1, size: 0.3, sparkle: 1 });
      }
      // Golden motes trailing her body.
      if (t >= 60 && t < SPAWN_LAND && t % 4 === 0) {
        const c = spawnBody(b, t);
        mote(dim, { x: c.x + rand(-1, 1), y: c.y + rand(-2, 1.5), z: c.z + rand(-1, 1) }, COLORS.gold, { speed: 2, life: 1, size: 0.3 });
      }
    },
    events: {
      0: (b) => {
        actionBar(b, "§bThe sky begins to crack...", 64);
        sound(b, "ambient.weather.thunder", 4, 0.7);
      },
      48: (b) => {
        sound(b, "random.explode", 2, 0.6);
        burst(b.dimension, ANCHOR.rift(b), COLORS.cyan, { count: 80, radius: 1, speed: 10, life: 1.2, size: 0.5 });
        flashLight(b.dimension, ANCHOR.rift(b), 30);
        screenFlash(b, COLORS.white, 48, 0.1, 0.8);
        shake(b, 0.6, 1.0, 48);
      },
      [SPAWN_RIFT_CLOSE]: (b) => {
        sound(b, "beacon.deactivate", 4, 0.7);
        sound(b, "random.explode", 2, 1.4);
        burst(b.dimension, ANCHOR.rift(b), COLORS.cyan, { count: 60, radius: 2, speed: -4, life: 0.6, size: 0.45 });
        flashLight(b.dimension, ANCHOR.rift(b), 10);
      },
      [SPAWN_ANIM_END]: (b) => {
        // Spawn animation is over: float in her idle pose while gliding down.
        b.setProperty("aurelia:state", "idle");
      },
      [SPAWN_LAND]: (b) => {
        sound(b, "mob.wither.spawn", 2, 1.3);
        sound(b, "random.explode", 3, 0.7);
        try {
          b.dimension.spawnParticle("minecraft:dragon_death_explosion_emitter", ANCHOR.chest(b));
        } catch {}
        column(b.dimension, ANCHOR.ground(b), COLORS.gold, { count: 200, radius: 1.2, speed: 16, life: 1, height: 30 });
        ring(b.dimension, ANCHOR.ground(b), COLORS.gold, { count: 120, speed: 16, life: 0.8, size: 0.6 });
        burst(b.dimension, ANCHOR.chest(b), COLORS.white, { count: 100, radius: 1, speed: 14, life: 1, size: 0.55 });
        flashLight(b.dimension, b.location, 40);
        screenFlash(b, COLORS.white, 48, 0.1, 0.9);
        shake(b, 0.9, 1.0, 48);
        hitArea(b, b.location, 6, DAMAGE.landing, 1.4, 0.5);
        crater(b.dimension, ANCHOR.ground(b), 4.5, 2.5);
        title(b, "§6§lAURELIA", "§eThe Celestial Sovereign");
      },
    },
  },

  slash: {
    ticks: 32,
    every: (b, ctx, t) => {
      if (t >= 3 && t < 15) mote(b.dimension, ANCHOR.sword(b), COLORS.white, { speed: 0.2, life: 0.4, size: 0.3, sparkle: 1 });
    },
    events: {
      15: (b) => sound(b, "item.trident.riptide_1", 2, 1.4),
      16: (b) => {
        hitCone(b, 6.5, 70, DAMAGE.slash, 1.0, 0.35);
        {
          const f = forward(b);
          const cos = Math.cos((70 * Math.PI) / 180);
          sweep(b.dimension, ANCHOR.ground(b), 6.5, 4, (dx, dz) => {
            const len = Math.hypot(dx, dz);
            return len > 1.5 && len <= 6.5 && (dx * f.x + dz * f.z) / len >= cos;
          });
        }
        // Crescent of light in front of her.
        for (let a = -60; a <= 60; a += 10) {
          const rad = (a * Math.PI) / 180;
          const p = local(b, Math.sin(rad) * 3.5, 1.6, Math.cos(rad) * 3.5);
          burst(b.dimension, p, COLORS.gold, { count: 5, speed: 2, life: 0.4, size: 0.35 });
        }
        flashLight(b.dimension, local(b, 0, 1, 3), 8);
        shake(b, 0.25, 0.3, 12);
      },
    },
  },

  star_barrage: {
    ticks: 48,
    setup: (b, ctx) => {
      ctx.targets = validPlayers(b, 28).map((p) => p.id);
    },
    every: (b, ctx, t) => {
      // Stars gather above her (0.85s - 1.35s).
      if (t >= 16 && t < 27) {
        const o = ANCHOR.orb(b);
        mote(b.dimension, { x: o.x + rand(-2, 2), y: o.y + rand(-1, 1), z: o.z + rand(-2, 2) }, COLORS.white, {
          speed: 0,
          life: 0.5,
          size: 0.4,
          sparkle: 1,
        });
      }
    },
    events: Object.fromEntries(
      [27, 28, 30, 31, 33].map((t) => [
        t,
        (b, ctx) => {
          for (const p of validPlayers(b, 28)) {
            if (!ctx.targets.includes(p.id)) continue;
            const from = ANCHOR.orb(b);
            line(b.dimension, from, p.location, COLORS.white, 1.5, { speed: 0, life: 0.25, size: 0.3, sparkle: 1 });
            burst(b.dimension, p.location, COLORS.gold, { count: 20, speed: 6, life: 0.6 });
            flashLight(b.dimension, p.location, 6);
            hitArea(b, p.location, 1.8, DAMAGE.star, 0.3, 0.2);
            crater(b.dimension, p.location, 1.6, 1);
          }
          sound(b, "firework.blast", 2, 1.2);
        },
      ])
    ),
  },

  light_pillar: {
    ticks: 60,
    setup: (b, ctx) => {
      ctx.spots = validPlayers(b, 30).map((p) => ({ ...p.location }));
    },
    every: (b, ctx, t) => {
      if (t < 28 && t % 4 === 0) {
        for (const s of ctx.spots) warnCircle(b.dimension, s, 2.5, t > 18 ? COLORS.ember : COLORS.gold);
      }
    },
    events: {
      28: (b, ctx) => {
        sound(b, "random.explode", 2, 1.6);
        for (const s of ctx.spots) {
          column(b.dimension, s, COLORS.white, { count: 160, radius: 1.2, speed: 22, life: 0.6, height: 28 });
          ring(b.dimension, s, COLORS.gold, { count: 40, speed: 8, life: 0.5 });
          flashLight(b.dimension, s, 25);
          hitArea(b, s, 2.5, DAMAGE.pillar, 0.2, 0.9, 12);
          crater(b.dimension, s, 2.5, 4);
        }
        shake(b, 0.35, 0.5, 30);
      },
    },
  },

  transition: {
    ticks: 76,
    every: (b, ctx, t) => {
      // Light drains into her before the phase break.
      if (t < 38 && t % 2 === 0) {
        const a = Math.random() * Math.PI * 2;
        const r = rand(3, 6);
        mote(b.dimension, local(b, Math.cos(a) * r, rand(0.5, 4), Math.sin(a) * r), COLORS.gold, {
          speed: 1,
          life: 0.7,
          size: 0.3,
        });
      }
      if (t > 20 && t < 38 && t % 6 === 0) shake(b, 0.1 + t / 200, 0.3, 24);
    },
    events: {
      0: (b) => actionBar(b, "§dAurelia's light begins to change..."),
      38: (b) => {
        b.setProperty("aurelia:phase", 2);
        syncSky(b);
        updateAtmosphere(lastBosses);
        for (const p of b.dimension.getPlayers({ location: b.location, maxDistance: 48 })) {
          try {
            p.addEffect("darkness", 60, { amplifier: 0, showParticles: false });
          } catch {}
        }
        sound(b, "mob.enderdragon.growl", 3, 1.2);
        sound(b, "ambient.weather.thunder", 4, 0.5);
        screenFlash(b, COLORS.violet, 48, 0.2, 1.0);
        burst(b.dimension, ANCHOR.chest(b), COLORS.violet, { count: 120, radius: 1, speed: 14, life: 1.2, size: 0.55 });
        flashLight(b.dimension, b.location, 40);
      },
      40: (b) => {
        hitArea(b, b.location, 9, DAMAGE.transition, 1.6, 0.6);
        sweep(b.dimension, ANCHOR.ground(b), 9, 5, (dx, dz) => Math.hypot(dx, dz) <= 9, 0);
        crater(b.dimension, ANCHOR.ground(b), 3, 1.5);
        ring(b.dimension, ANCHOR.ground(b), COLORS.violet, { count: 120, speed: 16, life: 0.7, size: 0.6 });
        shake(b, 0.8, 0.8, 32);
        title(b, "§5§lAURELIA", "§dUnbound Sovereign");
      },
    },
  },

  hand_slam: {
    ticks: 52,
    every: (b, ctx, t) => {
      if (t >= 12 && t < 29 && t % 2 === 0) {
        for (const h of [ANCHOR.handR(b), ANCHOR.handL(b)]) burst(b.dimension, h, COLORS.violet, { count: 3, speed: 1, life: 0.4 });
      }
    },
    events: {
      29: (b) => {
        sound(b, "random.explode", 2, 0.8);
        hitArea(b, b.location, 7, DAMAGE.hand_slam, 0.8, 0.9);
        for (const side of [-2, 2]) {
          const p = local(b, side, 0.1, 1.5);
          ring(b.dimension, p, COLORS.violet, { count: 70, speed: 11, life: 0.6, size: 0.5 });
          burst(b.dimension, p, COLORS.white, { count: 30, speed: 7, life: 0.7 });
          flashLight(b.dimension, p, 12);
          const l = local(b, side, 0, 1.5);
          crater(b.dimension, { x: l.x, y: ANCHOR.ground(b).y, z: l.z }, 3.5, 2);
        }
        shake(b, 0.7, 0.6, 24);
      },
    },
  },

  hand_sweep: {
    ticks: 48,
    every: (b, ctx, t) => {
      if (t >= 14 && t < 30 && t % 2 === 0) {
        const a = ((t - 14) / 16) * Math.PI * 2;
        mote(b.dimension, local(b, Math.cos(a) * 6, 1.2, Math.sin(a) * 6), COLORS.violet, { speed: 0.3, life: 0.5, size: 0.45 });
      }
    },
    events: {
      24: (b) => {
        sound(b, "mob.ravager.roar", 2, 1.5);
        hitArea(b, b.location, 9, DAMAGE.hand_sweep, 2.0, 0.4);
        sweep(b.dimension, ANCHOR.ground(b), 9, 4, (dx, dz) => {
          const d = Math.hypot(dx, dz);
          return d >= 3 && d <= 9;
        });
        ring(b.dimension, local(b, 0, 1, 0), COLORS.violet, { count: 100, radius: 2, speed: 14, life: 0.55, size: 0.55 });
        shake(b, 0.4, 0.4, 20);
      },
    },
  },

  beam: {
    ticks: 120,
    every: (b, ctx, t) => {
      const dim = b.dimension;
      if (t < 40 && t % 2 === 0) {
        // Charge-up: light spirals into the spire.
        const s = ANCHOR.spire(b);
        const a = t * 0.6;
        mote(dim, { x: s.x + Math.cos(a) * 1.5, y: s.y, z: s.z + Math.sin(a) * 1.5 }, COLORS.cyan, { speed: 0, life: 0.4, size: 0.3, sparkle: 1 });
      }
      if (t >= 40 && t <= 110) {
        const from = ANCHOR.chest(b);
        const f = forward(b);
        const to = { x: from.x + f.x * 32, y: from.y - 1.5, z: from.z + f.z * 32 };
        if (t % 2 === 0) line(dim, from, to, COLORS.cyan, 1, { speed: 0, life: 0.15, size: 0.6 });
        if (t % 20 === 0) {
          tunnel(dim, local(b, 0, 2.75, 2), to, 1.3);
          crater(dim, { x: to.x, y: ANCHOR.ground(b).y, z: to.z }, 2, 1.5);
        }
        if (t % 4 === 0) {
          hitLine(b, 32, 1.6, DAMAGE.beam);
          for (let d = 4; d <= 32; d += 8) flashLight(dim, { x: from.x + f.x * d, y: b.location.y, z: from.z + f.z * d }, 6);
        }
        if (t % 12 === 0) {
          sound(b, "beacon.ambient", 3, 1.6);
          shake(b, 0.15, 0.6, 20);
        }
      }
    },
    events: {
      38: (b) => {
        sound(b, "beacon.activate", 3, 1.2);
        screenFlash(b, COLORS.cyan, 32, 0.05, 0.4);
      },
    },
  },

  spiral: {
    ticks: 64,
    every: (b, ctx, t) => {
      if (t >= 10 && t < 60) {
        // Eight arms of flame spiral outward.
        const grow = (t - 10) / 50;
        for (let k = 0; k < 8; k++) {
          const a = t * 0.25 + (k * Math.PI) / 4;
          const r = 1 + grow * 9;
          mote(b.dimension, local(b, Math.cos(a) * r, 0.3 + grow * 1.5, Math.sin(a) * r), COLORS.ember, {
            speed: 1,
            life: 0.4,
            size: 0.4,
          });
        }
      }
    },
    events: {
      26: (b) => {
        hitArea(b, b.location, 10, DAMAGE.spiral, 0.8, 0.3);
        scorch(b.dimension, ANCHOR.ground(b), 10, 25, 0.6);
        flashLight(b.dimension, b.location, 10);
        sound(b, "mob.blaze.shoot", 2, 0.8);
      },
      36: (b) => {
        hitArea(b, b.location, 10, DAMAGE.spiral, 0.8, 0.3);
        scorch(b.dimension, ANCHOR.ground(b), 10, 25, 0.6);
        ring(b.dimension, ANCHOR.ground(b), COLORS.ember, { count: 80, speed: 12, life: 0.7 });
        shake(b, 0.3, 0.4, 20);
        sound(b, "mob.blaze.shoot", 2, 0.6);
      },
    },
  },

  ultimate: {
    ticks: 220,
    next: "stagger",
    every: (b, ctx, t) => {
      const dim = b.dimension;
      if (t < 180 && t % 10 === 0) {
        warnCircle(dim, ANCHOR.ground(b), 22, t > 140 ? COLORS.ember : COLORS.gold);
        actionBar(b, "§eAurelia gathers starlight... §6get away!", 40);
      }
      if (t < 180 && t % 2 === 0) {
        // Light from all around is pulled into the orb above her.
        const o = ANCHOR.orb(b);
        const a = Math.random() * Math.PI * 2;
        const r = rand(6, 14);
        mote(dim, { x: o.x + Math.cos(a) * r, y: o.y + rand(-3, 3), z: o.z + Math.sin(a) * r }, COLORS.white, {
          speed: 0,
          life: 0.5,
          size: 0.35,
          sparkle: 1,
        });
        burst(dim, o, COLORS.gold, { count: 2, radius: 0.5 + t / 90, speed: 0.5, life: 0.3, size: 0.5 });
      }
      if (t >= 100 && t < 180 && t % 10 === 0) shake(b, 0.05 + (t - 100) / 400, 0.6, 32);
    },
    events: {
      0: (b) => sound(b, "mob.wither.spawn", 3, 0.8),
      180: (b) => screenFlash(b, COLORS.white, 48, 0.3, 1.2),
      186: (b) => {
        sound(b, "random.explode", 4, 0.5);
        hitArea(b, b.location, 22, DAMAGE.ultimate, 2.5, 1.0, 20);
        crater(b.dimension, ANCHOR.ground(b), 7, 4);
        scorch(b.dimension, ANCHOR.ground(b), 22, 90, 0.35);
        const dim = b.dimension;
        burst(dim, ANCHOR.orb(b), COLORS.white, { count: 200, radius: 2, speed: 25, life: 1.5, size: 0.7 });
        ring(dim, ANCHOR.ground(b), COLORS.gold, { count: 200, speed: 30, life: 0.8, size: 0.8 });
        for (let a = 0; a < 8; a++) {
          const rad = (a * Math.PI) / 4;
          flashLight(dim, { x: b.location.x + Math.cos(rad) * 8, y: b.location.y, z: b.location.z + Math.sin(rad) * 8 }, 30);
        }
        shake(b, 1.5, 1.5, 48);
      },
    },
  },

  stagger: {
    ticks: 80,
    every: (b, ctx, t) => {
      if (t % 4 === 0) mote(b.dimension, local(b, rand(-1, 1), rand(1, 3.5), rand(-1, 1)), COLORS.ash, { speed: -1.5, life: 0.8, size: 0.25 });
    },
    events: {
      0: (b) => actionBar(b, "§aAurelia is staggered — §lstrike now!"),
    },
  },

  dying: {
    ticks: 120,
    every: (b, ctx, t) => {
      if (t < 86 && t % 2 === 0) {
        mote(b.dimension, local(b, rand(-1.5, 1.5), rand(0, 4), rand(-1.5, 1.5)), phaseColor(b), {
          speed: 3,
          life: 1.2,
          size: 0.3,
          sparkle: 1,
        });
      }
      if (t % 20 === 0 && t < 86) shake(b, 0.2, 0.5, 24);
    },
    events: {
      0: (b) => sound(b, "mob.wither.death", 3, 1.3),
      86: (b) => {
        column(b.dimension, ANCHOR.ground(b), COLORS.white, { count: 250, radius: 1.5, speed: 20, life: 1.5, height: 40 });
        flashLight(b.dimension, b.location, 40);
        sound(b, "beacon.deactivate", 3, 0.8);
      },
      119: (b) => {
        const loc = b.location;
        screenFlash(b, COLORS.white, 48, 0.2, 1.5);
        burst(b.dimension, ANCHOR.chest(b), COLORS.gold, { count: 150, radius: 1, speed: 12, life: 1.5, size: 0.6 });
        title(b, "§6Aurelia has fallen", "§7Her light returns to the stars");
        for (let i = 0; i < 25; i++) {
          try {
            b.dimension.spawnEntity("minecraft:xp_orb", loc);
          } catch {}
        }
        clearFollowLight(b.id);
        b.remove();
      },
    },
  },
};

// --------------------------------------------------------------- the brain ---

/** @type {Map<string, {state:string, tick:number, ctx:any, cooldown:number, count:number}>} */
const brains = new Map();

function getBrain(boss) {
  let brain = brains.get(boss.id);
  if (!brain) {
    brain = { state: "idle", tick: 0, ctx: {}, cooldown: 40, count: 0 };
    brains.set(boss.id, brain);
    // Fresh spawn, entity loaded from disk, or the script reloaded: resume sensibly.
    const s = boss.getProperty("aurelia:state");
    if (s === "spawn") start(boss, brain, "spawn");
    else if (s === "dying") start(boss, brain, "dying");
    else setIdle(boss, brain);
    // Make sure the no-gravity physics group is on (also repairs bosses saved
    // by older versions of the add-on).
    boss.triggerEvent("aurelia:levitate");
    syncSky(boss);
  }
  return brain;
}

function start(boss, brain, state) {
  brain.state = state;
  brain.tick = 0;
  brain.ctx = {};
  boss.setProperty("aurelia:state", state);
  boss.triggerEvent("aurelia:busy");
  if (state === "dying") syncSky(boss);
  ACTIONS[state].setup?.(boss, brain.ctx);
}

function setIdle(boss, brain) {
  brain.state = "idle";
  brain.tick = 0;
  boss.setProperty("aurelia:state", "idle");
  boss.triggerEvent("aurelia:free");
}

function chooseAttack(boss, brain, target) {
  const phase = boss.getProperty("aurelia:phase");
  const { cur, max } = healthOf(boss);
  const d = target.distance;
  if (phase === 1) {
    if (d < 6) return pick(["slash", "slash", "star_barrage"]);
    return pick(["star_barrage", "light_pillar"]);
  }
  if (cur / max < 0.6 && brain.count > 0 && brain.count % 6 === 0) return "ultimate";
  if (d < 8) return pick(["hand_slam", "hand_sweep", "spiral"]);
  return pick(["beam", "spiral", "hand_slam"]);
}

function think(boss) {
  const brain = getBrain(boss);
  const { cur, max } = healthOf(boss);
  const ratio = cur / max;
  const phase = boss.getProperty("aurelia:phase");

  if (cur <= 1 && brain.state !== "dying") {
    start(boss, brain, "dying");
    return;
  }

  ambient(boss, brain);
  drive(boss, brain);

  if (brain.state !== "idle") {
    const action = ACTIONS[brain.state];
    for (let t = brain.tick; t < brain.tick + TICK_RATE; t++) {
      action.events[t]?.(boss, brain.ctx);
      if (!boss.isValid()) return;
      action.every?.(boss, brain.ctx, t);
    }
    brain.tick += TICK_RATE;
    if (brain.tick >= action.ticks) {
      if (action.next) start(boss, brain, action.next);
      else setIdle(boss, brain);
    }
    return;
  }

  if (phase === 1 && ratio <= 0.5) {
    start(boss, brain, "transition");
    return;
  }
  if (phase === 2 && ratio <= 0.25 && !boss.getProperty("aurelia:enraged")) {
    boss.setProperty("aurelia:enraged", true);
    sound(boss, "mob.enderdragon.growl", 3, 0.7);
    screenFlash(boss, COLORS.ember, 40, 0.1, 0.6);
    ring(boss.dimension, ANCHOR.ground(boss), COLORS.ember, { count: 120, speed: 18, life: 0.7, size: 0.6 });
    shake(boss, 0.6, 0.8, 32);
    actionBar(boss, "§cAurelia is enraged!");
  }

  brain.cooldown -= TICK_RATE;
  if (brain.cooldown > 0) return;

  const target = nearestPlayer(boss, 32);
  if (!target) return;

  const next = chooseAttack(boss, brain, target);
  face(boss, target.player);
  start(boss, brain, next);
  brain.count++;
  const enraged = boss.getProperty("aurelia:enraged");
  brain.cooldown = enraged ? 20 : phase === 2 ? 36 : 50;
}

/** Every Aurelia found on the last loop (used by the atmosphere). */
let lastBosses = [];

system.runInterval(() => {
  const seen = new Set();
  const all = [];
  for (const id of DIMENSIONS) {
    let bosses;
    try {
      bosses = world.getDimension(id).getEntities({ type: TYPE });
    } catch {
      continue;
    }
    for (const boss of bosses) {
      seen.add(boss.id);
      all.push(boss);
      try {
        think(boss);
      } catch (e) {
        console.error(`[Aurelia] ${e}`);
      }
    }
  }
  for (const id of brains.keys()) {
    if (!seen.has(id)) {
      brains.delete(id);
      clearFollowLight(id);
    }
  }
  tickLights();
  lastBosses = all.filter((b) => b.isValid());
  if (system.currentTick % 10 < TICK_RATE) updateAtmosphere(lastBosses);
}, TICK_RATE);
