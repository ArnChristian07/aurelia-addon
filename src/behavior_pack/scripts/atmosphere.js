import { world } from "@minecraft/server";
import { COLORS, mote, ash, run } from "./vfx.js";

// Arena atmosphere around Aurelia:
//   phase 1 = light: golden haze fog, clear sky, drifting gold motes
//   phase 2 = dark:  violet-black fog closing in, darkened sky, rising ash
//   enraged = darker still, crimson-tinted
// Fogs live in resource_pack/fogs/. Sky darkening is the boss component, swapped
// via the aurelia:sky_light / aurelia:sky_dark entity events.

const RANGE = 64; // players within this many blocks are inside the arena
const FOG_TAG = "aurelia_atmo"; // our entry on each player's fog stack

const ASH_COLOR = { red: 0.08, green: 0.05, blue: 0.12 };

/** playerId -> fog id currently pushed ("" = none). Missing = unknown. */
const applied = new Map();

export function moodOf(boss) {
  if (boss.getProperty("aurelia:state") === "dying") return "light"; // her light returns
  if (boss.getProperty("aurelia:phase") !== 2) return "light";
  return boss.getProperty("aurelia:enraged") ? "enraged" : "dark";
}

const FOG = { light: "aurelia:light", dark: "aurelia:dark", enraged: "aurelia:enraged" };

/** Swap the sky darkening to match the boss's mood (call on phase changes). */
export function syncSky(boss) {
  try {
    boss.triggerEvent(moodOf(boss) === "light" ? "aurelia:sky_light" : "aurelia:sky_dark");
  } catch {}
}

function nearestBoss(player, bosses) {
  let best;
  let bestD = RANGE;
  for (const b of bosses) {
    if (b.dimension.id !== player.dimension.id) continue;
    const d = Math.hypot(b.location.x - player.location.x, b.location.y - player.location.y, b.location.z - player.location.z);
    if (d < bestD) {
      best = b;
      bestD = d;
    }
  }
  return best;
}

function setFog(player, fogId) {
  const current = applied.get(player.id);
  if (current === fogId) return;
  if (current !== "") run(player, `fog @s remove ${FOG_TAG}`); // also clears leftovers after a reload
  if (fogId) run(player, `fog @s push ${fogId} ${FOG_TAG}`);
  applied.set(player.id, fogId);
}

const rand = (a, b) => a + Math.random() * (b - a);
const around = (p, r, yMin, yMax) => ({
  x: p.location.x + rand(-r, r),
  y: p.location.y + rand(yMin, yMax),
  z: p.location.z + rand(-r, r),
});

function ambience(player, mood, tick) {
  const dim = player.dimension;
  if (mood === "light") {
    // Sunlit dust: gold motes drifting down.
    for (let i = 0; i < 3; i++) {
      mote(dim, around(player, 10, 2, 8), Math.random() < 0.3 ? COLORS.white : COLORS.gold, {
        speed: -0.25,
        life: 3,
        size: 0.18,
        sparkle: 1,
      });
    }
    return;
  }
  // Dark: ash rising from the ground plus a few dim embers.
  const ember = mood === "enraged" ? COLORS.ember : COLORS.violet;
  for (let i = 0; i < (mood === "enraged" ? 6 : 4); i++) ash(dim, around(player, 10, -1, 3), ASH_COLOR, { speed: rand(0.4, 1) });
  if (Math.random() < 0.6) mote(dim, around(player, 8, 0, 3), ember, { speed: 0.6, life: 2, size: 0.15 });
  if (tick % 20 === 0) {
    try {
      player.playSound("ambient.cave", { volume: 0.6, pitch: mood === "enraged" ? 0.6 : 0.8 });
    } catch {}
  }
}

/** Call about every 10 game ticks with all loaded Aurelia entities. */
let updates = 0;

export function updateAtmosphere(bosses) {
  const tick = updates++; // one step per update (~every 10 game ticks)
  const seen = new Set();
  for (const player of world.getAllPlayers()) {
    seen.add(player.id);
    const boss = nearestBoss(player, bosses);
    const mood = boss ? moodOf(boss) : undefined;
    setFog(player, mood ? FOG[mood] : "");
    if (mood) ambience(player, mood, tick);
  }
  for (const id of applied.keys()) if (!seen.has(id)) applied.delete(id);
}
