"""Convert blockbench/aurelia.bbmodel into Bedrock resource-pack assets.

Re-run after editing the model in Blockbench:

    python tools/convert_aurelia.py

Generates (overwrites):
  src/resource_pack/models/entity/aurelia.geo.json
  src/resource_pack/textures/entity/aurelia/aurelia_p1.png / aurelia_p2.png
  src/resource_pack/animations/aurelia.animation.json
  src/resource_pack/animation_controllers/aurelia.animation_controllers.json
"""

import base64
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "blockbench" / "aurelia.bbmodel"
RP = ROOT / "src" / "resource_pack"

GEO_ID = "geometry.aurelia"
STATE = "q.property('aurelia:state')"
PHASE = "q.property('aurelia:phase')"
ENRAGED = "q.property('aurelia:enraged')"
MOVING = "q.ground_speed > 0.4"

# Which idle animation each animation "belongs" to. Bones that the idle toggles
# via scale (flames, spirit hands, halo, eyes, vfx) but that the animation
# itself leaves untouched get the idle's scale keys copied in, so they don't pop
# to scale 1 when the animation replaces the idle.
PHASE_OF = {
    "walk": 1,
    "attack_slash": 1,
    "attack_star_barrage": 1,
    "attack_light_pillar": 1,
    "attack_hand_slam": 2,
    "attack_hand_sweep": 2,
    "attack_celestial_beam": 2,
    "attack_spiral_flames": 2,
    "attack_ultimate": 2,
    "attack_stagger": 2,
    "enrage_pulse": 2,
    "death": 2,
}
PHASE_IDLE = {1: "idle", 2: "idle_phase2"}

# Channels added to an animation when the bbmodel doesn't key them itself.
# walk: the Blockbench walk has no root bob, so she'd stop hovering while moving.
# q.life_time (not anim_time) keeps the bob continuous across the 1.5s loop and
# in sync with idle's 3s period, so idle<->walk blends don't jump.
EXTRA_CHANNELS = {
    "walk": {
        "root": {"position": [0, "math.sin(q.life_time * 120) * 2", 0]},
    },
}

# Controller state -> animation short name. The state names are the values of
# the aurelia:state enum property (see the behavior-pack entity).
CALM_STATES = {
    "idle": "idle",
    "walk": "walk",
    "idle_p2": "idle_phase2",
    "enraged": "enrage_pulse",
}
ACTION_STATES = {
    "spawn": "spawn",
    "slash": "attack_slash",
    "star_barrage": "attack_star_barrage",
    "light_pillar": "attack_light_pillar",
    "transition": "phase_transition",
    "hand_slam": "attack_hand_slam",
    "hand_sweep": "attack_hand_sweep",
    "beam": "attack_celestial_beam",
    "spiral": "attack_spiral_flames",
    "ultimate": "attack_ultimate",
    "stagger": "attack_stagger",
    "dying": "death",
}
CALM_CONDITIONS = {
    "idle": f"{PHASE} == 1 && !({MOVING})",
    "walk": f"{PHASE} == 1 && {MOVING}",
    "idle_p2": f"{PHASE} == 2 && !{ENRAGED}",
    "enraged": f"{PHASE} == 2 && {ENRAGED}",
}

NUM_RE = re.compile(r"^-?\d+(\.\d+)?$")


def num(v):
    """Blockbench stores keyframe values as strings; emit numbers when possible."""
    if isinstance(v, (int, float)):
        return round(v, 6)
    s = str(v).strip()
    if s == "":
        return 0
    if NUM_RE.match(s):
        f = float(s)
        return int(f) if f.is_integer() else f
    return s


def r(v):
    v = round(v, 6)
    return int(v) if float(v).is_integer() else v


# ---------------------------------------------------------------- geometry ---

def build_geometry(d):
    groups = {g["uuid"]: g for g in d["groups"]}
    elements = {e["uuid"]: e for e in d["elements"]}
    bones = []

    def cube_json(e):
        frm, to = e["from"], e["to"]
        size = [to[i] - frm[i] for i in range(3)]
        cube = {
            "origin": [r(-to[0]), r(frm[1]), r(frm[2])],
            "size": [r(s) for s in size],
        }
        if e.get("inflate"):
            cube["inflate"] = e["inflate"]
        rot = e.get("rotation") or [0, 0, 0]
        if any(rot):
            o = e["origin"]
            cube["pivot"] = [r(-o[0]), r(o[1]), r(o[2])]
            cube["rotation"] = [r(-rot[0]), r(-rot[1]), r(rot[2])]
        uv = {}
        for face, f in e["faces"].items():
            if f.get("texture") is None or f.get("texture") is False:
                continue
            u = f["uv"]
            if face in ("up", "down"):
                tag = {"uv": [r(u[2]), r(u[3])], "uv_size": [r(u[0] - u[2]), r(u[1] - u[3])]}
            else:
                tag = {"uv": [r(u[0]), r(u[1])], "uv_size": [r(u[2] - u[0]), r(u[3] - u[1])]}
            if f.get("rotation"):
                tag["uv_rotation"] = f["rotation"]
            uv[face] = tag
        cube["uv"] = uv
        return cube

    def walk(node, parent):
        g = groups[node["uuid"]]
        if g.get("export") is False:
            return
        bone = {"name": g["name"]}
        if parent:
            bone["parent"] = parent
        o = g.get("origin", [0, 0, 0])
        bone["pivot"] = [r(-o[0]), r(o[1]), r(o[2])]
        rot = g.get("rotation") or [0, 0, 0]
        if any(rot):
            bone["rotation"] = [r(-rot[0]), r(-rot[1]), r(rot[2])]
        cubes = [
            cube_json(elements[c])
            for c in node["children"]
            if isinstance(c, str) and elements[c].get("export", True)
        ]
        if cubes:
            bone["cubes"] = cubes
        bones.append(bone)
        for c in node["children"]:
            if not isinstance(c, str):
                walk(c, g["name"])

    for node in d["outliner"]:
        if isinstance(node, str):
            raise SystemExit(f"Cube '{elements[node]['name']}' is not inside a group; Bedrock needs bones.")
        walk(node, None)

    vb = d.get("visible_box") or [4, 4, 1]
    tex = d["textures"][0]
    return {
        "format_version": "1.12.0",
        "minecraft:geometry": [
            {
                "description": {
                    "identifier": GEO_ID,
                    "texture_width": tex.get("uv_width", tex["width"]),
                    "texture_height": tex.get("uv_height", tex["height"]),
                    "visible_bounds_width": vb[0],
                    "visible_bounds_height": vb[1],
                    "visible_bounds_offset": [0, vb[2], 0],
                },
                "bones": bones,
            }
        ],
    }


# -------------------------------------------------------------- animations ---

def fmt_time(t):
    return f"{round(t, 4):.4f}".rstrip("0").rstrip(".") if t else "0.0"


def channel_json(kfs):
    kfs = sorted(kfs, key=lambda k: k["time"])
    if len(kfs) == 1 and kfs[0]["time"] == 0 and kfs[0]["interpolation"] == "linear":
        dp = kfs[0]["data_points"][0]
        return [num(dp["x"]), num(dp["y"]), num(dp["z"])]
    out = {}
    for k in kfs:
        pts = [[num(p["x"]), num(p["y"]), num(p["z"])] for p in k["data_points"]]
        t = fmt_time(k["time"])
        if k["interpolation"] == "catmullrom":
            out[t] = {"post": pts[-1], "lerp_mode": "catmullrom"}
        elif len(pts) > 1:
            out[t] = {"pre": pts[0], "post": pts[1]}
        else:
            out[t] = pts[0]
    return out


def bone_channels(anim):
    """{bone_name: {channel: [keyframes]}} for one bbmodel animation."""
    res = {}
    for an in anim["animators"].values():
        if an.get("type", "bone") != "bone":
            continue
        for k in an.get("keyframes", []):
            res.setdefault(an["name"], {}).setdefault(k["channel"], []).append(k)
    return res


def build_animations(d):
    by_short = {a["name"].split(".")[-1]: a for a in d["animations"]}
    channels = {short: bone_channels(a) for short, a in by_short.items()}
    out = {}
    for short, anim in by_short.items():
        bones = {name: dict(ch) for name, ch in channels[short].items()}

        phase = PHASE_OF.get(short)
        if phase:
            idle = channels[PHASE_IDLE[phase]]
            for name, ch in idle.items():
                if "scale" in ch and "scale" not in bones.get(name, {}):
                    bones.setdefault(name, {})["scale"] = ch["scale"]

        entry = {}
        loop = anim.get("loop")
        if loop == "loop":
            entry["loop"] = True
        elif loop == "hold":
            entry["loop"] = "hold_on_last_frame"
        entry["animation_length"] = anim["length"]
        entry["bones"] = {
            name: {c: channel_json(k) for c, k in ch.items()} for name, ch in bones.items()
        }
        for name, extra in EXTRA_CHANNELS.get(short, {}).items():
            bone = entry["bones"].setdefault(name, {})
            for c, value in extra.items():
                bone.setdefault(c, value)
        out[anim["name"]] = entry
    return {"format_version": "1.8.0", "animations": out}


# ------------------------------------------------------------- controller ---

def build_controller():
    # Animation names here are the short names mapped in the client entity.
    calm_back = [{s: f"{STATE} == 'idle' && {cond}"} for s, cond in CALM_CONDITIONS.items()]
    to_action = [{s: f"{STATE} == '{s}'"} for s in ACTION_STATES]

    states = {}
    for s, short in CALM_STATES.items():
        trans = [t for t in calm_back if s not in t] + to_action
        states[s] = {
            "animations": [short],
            "transitions": trans,
            "blend_transition": 0.25,
        }
    for s, short in ACTION_STATES.items():
        trans = [t for t in to_action if s not in t] + calm_back
        states[s] = {
            "animations": [short],
            "transitions": trans,
            "blend_transition": 0.2,
        }
    return {
        "format_version": "1.10.0",
        "animation_controllers": {
            "controller.animation.aurelia.main": {"initial_state": "spawn", "states": states}
        },
    }


# ------------------------------------------------------------------- main ---

def write_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    print("wrote", path.relative_to(ROOT))


def main():
    d = json.loads(SRC.read_text(encoding="utf-8"))

    write_json(RP / "models/entity/aurelia.geo.json", build_geometry(d))
    write_json(RP / "animations/aurelia.animation.json", build_animations(d))
    write_json(RP / "animation_controllers/aurelia.animation_controllers.json", build_controller())

    tex_dir = RP / "textures/entity/aurelia"
    tex_dir.mkdir(parents=True, exist_ok=True)
    for t in d["textures"]:
        data = base64.b64decode(t["source"].split(",", 1)[1])
        p = tex_dir / t["name"]
        p.write_bytes(data)
        print("wrote", p.relative_to(ROOT))


if __name__ == "__main__":
    main()
