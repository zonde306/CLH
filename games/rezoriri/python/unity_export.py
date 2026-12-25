#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Rezoriri (レゾナンスリリウム) UnityFS bundle extractor.

Modes:
  python unity_export.py serve        JSON-lines persistent worker on stdin/stdout
  python unity_export.py              Single JSON request on stdin -> single JSON on stdout
"""
from __future__ import annotations

import json
import os
import re
import struct
import sys
import uuid
import traceback
from pathlib import Path

import UnityPy
from PIL import Image, ImageChops

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]


def text_bytes(obj) -> bytes:
    raw = obj.m_Script
    if isinstance(raw, (bytes, bytearray, memoryview)):
        return bytes(raw)
    if isinstance(raw, str):
        return raw.encode("utf-8", "surrogateescape")
    return bytes(raw)


def load_asset_bundle(path: str) -> UnityPy.environment.Environment:
    p = Path(path)
    with open(p, "rb") as f:
        head = f.read(16)
    if head.startswith(b"UnityWebData1.0"):
        with open(p, "rb") as f:
            hdr0 = f.read(256)
            base = hdr0.index(b"\x00") + 1
            first_off = struct.unpack("<I", hdr0[base:base + 4])[0]
            f.seek(0)
            hdr = f.read(first_off)
            cur = base + 4
            while cur < first_off:
                off, sz, nl = struct.unpack("<III", hdr[cur:cur + 12])
                cur += 12
                name = hdr[cur:cur + nl].decode("utf-8", "replace")
                cur += nl
                if name == "data.unity3d":
                    f.seek(off)
                    return UnityPy.load(f.read(sz))
        raise RuntimeError("UnityWebData 中未找到 data.unity3d")
    return UnityPy.load(str(p))


def hex_hash(h) -> str:
    if isinstance(h, dict):
        try:
            b = bytes(h[f"bytes[{i}]"] for i in range(16))
            return b.hex()
        except Exception:
            return ""
    return ""


def op_manifest(req: dict) -> dict:
    env = UnityPy.load(req["bundle"])
    for o in env.objects:
        if o.type.name == "AssetBundleManifest":
            tt = o.read_typetree()
            names_raw = tt.get("AssetBundleNames", [])
            infos_raw = tt.get("AssetBundleInfos", [])
            names_by_idx = {}
            names = []
            for item in names_raw:
                idx, nm = item[0], str(item[1]).strip()
                names_by_idx[idx] = nm
                if nm:
                    names.append(nm)
            hashes = {}
            dependencies = {}
            for item in infos_raw:
                idx, info = item[0], item[1]
                nm = names_by_idx.get(idx)
                if not nm:
                    continue
                h = hex_hash(info.get("AssetBundleHash", {}))
                if h:
                    hashes[nm] = h
                deps = []
                for d in info.get("AssetBundleDependencies", []) or []:
                    if isinstance(d, int):
                        if d in names_by_idx:
                            deps.append(names_by_idx[d])
                    elif d:
                        deps.append(str(d))
                dependencies[nm] = deps
            return {"names": sorted(set(names)), "hashes": hashes, "dependencies": dependencies}
    raise RuntimeError("未在 bundle 中找到 AssetBundleManifest")


def op_extract_xml(req: dict) -> dict:
    wanted = set(req.get("names") or [])
    env = load_asset_bundle(req["bundle"])
    out = {}
    for o in env.objects:
        if o.type.name == "TextAsset":
            d = o.read()
            nm = str(d.m_Name)
            if not wanted or nm in wanted:
                try:
                    out[nm] = text_bytes(d).decode("utf-8-sig")
                except UnicodeDecodeError:
                    out[nm] = text_bytes(d).decode("utf-8", "replace")
    return {"xmls": out}


def op_dialog_xml(req: dict) -> dict:
    env = UnityPy.load(req["bundle"])
    found = {}
    for o in env.objects:
        if o.type.name == "TextAsset":
            d = o.read()
            nm = str(d.m_Name)
            if nm in ("dialog_show", "dialog_text"):
                found[nm] = text_bytes(d).decode("utf-8-sig")
    if "dialog_show" not in found:
        raise RuntimeError("bundle 中未找到 dialog_show TextAsset")
    return {"show": found["dialog_show"], "text": found.get("dialog_text", "<root/>")}


PART_LETTER = {"P": "part", "B": "body", "E": "elf", "W": "weapon", "O": "other", "F": "face"}


def _f(val, default=0.0) -> float:
    try:
        if val is None or val == "":
            return float(default)
        return float(val)
    except Exception:
        return float(default)


def op_portrait(req: dict) -> dict:
    env = UnityPy.load(req["bundle"])
    sprites = {}
    for o in env.objects:
        if o.type.name == "Sprite":
            s = o.read()
            sprites[str(s.m_Name)] = s
    offsets = req.get("offsets") or {}
    off_map = {
        "body": (_f(offsets.get("body_x")), _f(offsets.get("body_y"))),
        "face": (_f(offsets.get("face_x")), _f(offsets.get("face_y"))),
        "weapon": (_f(offsets.get("weapon_x")), _f(offsets.get("weapon_y"))),
        "elf": (_f(offsets.get("elf_x")), _f(offsets.get("elf_y"))),
        "other": (_f(offsets.get("other_x")), _f(offsets.get("other_y"))),
        "part": (_f(offsets.get("part_x")), _f(offsets.get("part_y"))),
    }

    # Determine back-to-front draw order of part kinds (face always above body).
    pic_order = str(req.get("picOrder") or "").strip()
    back_order = ["other", "elf", "weapon", "body", "face"]
    if pic_order:
        front = [PART_LETTER[ch] for ch in pic_order.upper() if ch in PART_LETTER]
        if front:
            back_order = list(dict.fromkeys(reversed(front)))
            for extra in ["other", "elf", "weapon", "part"]:
                if extra not in back_order and extra in sprites:
                    back_order.insert(0, extra)
            if "face" not in back_order and "body" in back_order:
                back_order.insert(back_order.index("body") + 1, "face")

    # Load sprite RGBA images once per unique part name needed.
    face_names = sorted([n for n in sprites if n.startswith("face") and re.match(r"^face\d+", n)])
    if not face_names:
        face_names = sorted([n for n in sprites if n.startswith("face")])
    if not face_names and "body" in sprites:
        face_names = ["face01"]

    images = {}
    for k, s in sprites.items():
        if k in off_map or k == 'part' or k in face_names:
            try:
                images[k] = s.image.convert("RGBA")
            except Exception:
                pass

    W, H = 1600, 1600
    anchor_x, anchor_y = 800, 900
    composites = {}
    union_mask = Image.new("L", (W, H), 0)

    def draw_part(canvas, kind, img, ox_px=0.0, oy_px=0.0):
        cx, cy = off_map[kind]
        px = anchor_x + cx + ox_px
        py = anchor_y + cy + oy_px
        x = int(round(px - img.width / 2))
        y = int(round(py - img.height / 2))
        canvas.alpha_composite(img, (x, y))

    for face in face_names:
        canvas = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        for kind in back_order:
            if kind == "face":
                img = images.get(face) or images.get("face01")
                if img is not None:
                    draw_part(canvas, "face", img)
            else:
                img = images.get(kind)
                if img is not None:
                    draw_part(canvas, kind, img)
        # Default subtle overlays 'other'/'elf'/'weapon' that were not in back_order
        if not pic_order:
            pass
        composites[face] = canvas
        union_mask = ImageChops.lighter(union_mask, canvas.getchannel("A"))

    bbox = union_mask.getbbox() or (500, 200, 1100, 1500)
    pad = 10
    x0 = max(0, bbox[0] - pad)
    y0 = max(0, bbox[1] - pad)
    x1 = min(W, bbox[2] + pad)
    y1 = min(H, bbox[3] + pad)

    out_dir = Path(req["outDir"])
    out_dir.mkdir(parents=True, exist_ok=True)
    rel_prefix = req.get("relPrefix") or ""
    faces_out = {}
    for face, canvas in composites.items():
        cropped = canvas.crop((x0, y0, x1, y1))
        fname = f"{face}.png"
        cropped.save(out_dir / fname, compress_level=3)
        faces_out[face] = {
            "file": f"{rel_prefix}/{fname}" if rel_prefix else fname,
            "width": cropped.width,
            "height": cropped.height,
            "ox": x0,
            "oy": y0,
        }

    if not faces_out:
        # Partial bundles (e.g. companion/pet bundles containing only an 'elf' sprite):
        # compose all available part sprites centered so they still render in dialogue & icons.
        canvas = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        drew = False
        for kind in ["other", "elf", "weapon", "part"]:
            if kind in images:
                draw_part(canvas, kind, images[kind])
                drew = True
        if drew:
            b2 = canvas.getbbox() or (500, 200, 1100, 1500)
            x0 = max(0, b2[0] - pad)
            y0 = max(0, b2[1] - pad)
            x1 = min(W, b2[2] + pad)
            y1 = min(H, b2[3] + pad)
            cropped = canvas.crop((x0, y0, x1, y1))
            cropped.save(out_dir / "face01.png", compress_level=3)
            faces_out["face01"] = {"file": f"{rel_prefix}/face01.png", "width": cropped.width, "height": cropped.height, "ox": x0, "oy": y0}

    return {
        "faces": faces_out,
        "faceList": list(faces_out.keys()),
        "crop": {"x": x0, "y": y0, "w": x1 - x0, "h": y1 - y0},
    }


def find_sprite(sprites: dict, name: str):
    if not name:
        return None
    if name in sprites:
        return sprites[name]
    last = name.replace("\\", "/").split("/")[-1]
    if last in sprites:
        return sprites[last]
    low = name.lower()
    low_last = last.lower()
    for k, s in sprites.items():
        if k.lower() == low or k.lower() == low_last:
            return s
    for suffix in ("_a", "_1", "_n"):
        if name + suffix in sprites:
            return sprites[name + suffix]
    return None


def op_sprites(req: dict) -> dict:
    env = UnityPy.load(req["bundle"])
    sprites = {}
    largest_sprite = None
    largest_area = -1
    for o in env.objects:
        if o.type.name == "Sprite":
            s = o.read()
            sprites[str(s.m_Name)] = s
            try:
                r = s.m_Rect
                area = float(r.width) * float(r.height)
            except Exception:
                area = 0
            if area > largest_area:
                largest_area = area
                largest_sprite = s
    results = []
    for item in req.get("items") or []:
        name = item["name"]
        s = find_sprite(sprites, name)
        fallback = False
        if s is None and item.get("fallbackLargest") and largest_sprite is not None:
            s = largest_sprite
            fallback = True
        if s is None:
            results.append({"requested": name, "ok": False})
            continue
        img = s.image.convert("RGBA")
        out = Path(item["out"])
        out.parent.mkdir(parents=True, exist_ok=True)
        img.save(out, compress_level=3)
        results.append({
            "requested": name,
            "ok": True,
            "file": item["relFile"],
            "sprite": str(s.m_Name),
            "width": img.width,
            "height": img.height,
            "fallback": fallback,
        })
    return {"results": results}


def op_icon(req: dict) -> dict:
    return op_sprites({
        "bundle": req["bundle"],
        "items": [{"name": req["name"], "out": req["out"], "relFile": req["relFile"], "fallbackLargest": bool(req.get("fallbackLargest", False))}],
    })["results"][0]


def op_audio_extract_all(req: dict) -> dict:
    """Extract all AudioClips of a bundle to cacheDir (skips if marker already present)."""
    cache_dir = Path(req["cacheDir"])
    marker = cache_dir / "_clips.json"
    sig = req.get("sig") or ""
    if marker.exists():
        try:
            data = json.loads(marker.read_text("utf-8"))
            if not sig or data.get("sig") == sig:
                return data
        except Exception:
            pass
    env = UnityPy.load(req["bundle"])
    cache_dir.mkdir(parents=True, exist_ok=True)
    clips = {}
    for o in env.objects:
        if o.type.name != "AudioClip":
            continue
        clip = o.read()
        name = str(clip.m_Name)
        samples = clip.samples or {}
        if not samples:
            continue
        skey = next(iter(samples.keys()))
        raw = bytes(samples[skey])
        ext = "m4a"
        if raw[4:8] == b"ftyp":
            ext = "m4a"
        elif raw[:4] == b"OggS":
            ext = "ogg"
        elif raw[:4] == b"RIFF":
            ext = "wav"
        stem_key = skey.rsplit(".", 1)[0].lower()
        fname = re.sub(r"[^a-zA-Z0-9._-]", "_", stem_key) + "." + ext
        target = cache_dir / fname
        if not target.exists() or target.stat().st_size != len(raw):
            tmp = cache_dir / (fname + f".tmp.{os.getpid()}.{uuid.uuid4().hex[:8]}")
            try:
                tmp.write_bytes(raw)
                os.replace(tmp, target)
            except OSError:
                # Another process may have produced the identical file concurrently.
                if tmp.exists():
                    try:
                        tmp.unlink()
                    except OSError:
                        pass
        clips[name.lower()] = {"file": fname, "stem": stem_key}
        if stem_key not in clips:
            clips[stem_key] = {"file": fname, "stem": stem_key}
    out = {"clips": clips, "count": len(clips), "sig": sig}
    tmp_m = cache_dir / ("_clips.json.tmp." + str(os.getpid()) + "." + uuid.uuid4().hex[:8])
    tmp_m.write_text(json.dumps(out), "utf-8")
    os.replace(tmp_m, marker)
    return out


def op_spine(req: dict) -> dict:
    env = UnityPy.load(req["bundle"])
    skels = []   # (name, bytes)
    atlases = {} # name -> text
    textures = {} # m_Name -> Texture2D obj
    deps = []
    for o in env.objects:
        t = o.type.name
        if t == "TextAsset":
            d = o.read()
            nm = str(d.m_Name)
            b = text_bytes(d)
            low = nm.lower()
            if low.endswith(".skel"):
                skels.append((nm, b))
            elif low.endswith(".atlas"):
                atlases[nm] = b.decode("utf-8-sig", "replace")
        elif t == "Texture2D":
            d = o.read()
            textures[str(d.m_Name)] = d
        elif t == "AssetBundle":
            deps = [str(x) for x in (o.read().m_Dependencies or [])]

    if not skels or not atlases:
        return {"found": False, "dependencies": deps}

    skels.sort(key=lambda kv: kv[0])
    skel_name, skel_bytes = skels[0]
    skel_stem = skel_name[:-5]  # strip '.skel'
    atlas_names = sorted(atlases.keys())
    chosen_atlas: str | None = None
    for an in atlas_names:
        if an[:-6] == skel_stem:
            chosen_atlas = an
            break
    if chosen_atlas is None:
        base_prefix = skel_stem.split("_")[0]
        for an in atlas_names:
            if an[:-6].split("_")[0] == base_prefix:
                chosen_atlas = an
                break
    if chosen_atlas is None:
        chosen_atlas = atlas_names[0]

    atlas_text = atlases[chosen_atlas]
    # Find page names in atlas: lines ending in .png (libgdx atlas format).
    pages = []
    for line in atlas_text.splitlines():
        s = line.strip()
        if s.lower().endswith(".png"):
            pages.append(s)

    out_dir = Path(req["outDir"]) / req["key"]
    out_dir.mkdir(parents=True, exist_ok=True)
    rel_prefix = f"{req.get('relPrefix') or 'media/spine'}/{req['key']}"

    skel_out = skel_name
    atlas_out = chosen_atlas
    (out_dir / skel_out).write_bytes(skel_bytes)
    (out_dir / atlas_out).write_text(atlas_text, encoding="utf-8")

    used_tex = set()
    missing_pages = []
    for pg in pages:
        stem = pg[:-4]  # strip '.png'
        tex = textures.get(stem)
        if tex is None:
            # Case-insensitive match
            for tn, tobj in textures.items():
                if tn.lower() == stem.lower():
                    tex = tobj
                    break
        dest = out_dir / pg
        if tex is not None:
            try:
                tex.image.convert("RGBA").save(dest, compress_level=3)
                used_tex.add(str(tex.m_Name))
            except Exception:
                missing_pages.append(pg)
        else:
            missing_pages.append(pg)

    # Fallback: assign unused large textures to any missing pages in size order.
    if missing_pages:
        remaining = sorted(
            [(k, t) for k, t in textures.items() if k not in used_tex],
            key=lambda kv: -(getattr(kv[1], "m_Width", 0) * getattr(kv[1], "m_Height", 0)),
        )
        still_missing = []
        for pg in missing_pages:
            if remaining:
                k, t = remaining.pop(0)
                t.image.convert("RGBA").save(out_dir / pg, compress_level=3)
            else:
                still_missing.append(pg)
        if still_missing:
            return {"found": False, "dependencies": deps, "error": f"缺少贴图页 {still_missing}"}

    return {
        "found": True,
        "skel": f"{rel_prefix}/{skel_out}",
        "atlas": f"{rel_prefix}/{atlas_out}",
        "skelName": skel_name,
        "atlasName": atlas_out,
        "pages": pages,
        "dependencies": deps,
    }


def op_icon_crop(req: dict) -> dict:
    im = Image.open(req["src"]).convert("RGBA")
    cx = _f(req.get("cx")) or im.width / 2
    cy = _f(req.get("cy")) or im.height * 0.15
    cx = max(im.width * 0.2, min(im.width * 0.8, cx))
    cy = max(im.height * 0.15, min(im.height * 0.7, cy))
    side = int(max(60, min(460, im.height * 0.36)))
    x0 = int(round(cx - side / 2))
    y0 = int(round(cy - side / 2 + side * 0.04))
    canvas = Image.new("RGBA", (side, side), (0, 0, 0, 0))
    # composite onto canvas clipped to source bounds so partially-outside boxes stay centered
    lx = max(0, min(im.width - 1, x0))
    ty = max(0, min(im.height - 1, y0))
    rx = max(lx + 1, min(im.width, x0 + side))
    by = max(ty + 1, min(im.height, y0 + side))
    crop = im.crop((lx, ty, rx, by))
    canvas.alpha_composite(crop, (max(0, x0) - x0, max(0, y0) - y0))
    out = Path(req["out"])
    out.parent.mkdir(parents=True, exist_ok=True)
    canvas = canvas.resize((256, 256), Image.Resampling.LANCZOS)
    canvas.save(out, compress_level=3)
    return {"file": req["relFile"], "width": 256, "height": 256}


OPS = {
    "manifest": op_manifest,
    "extract_xml": op_extract_xml,
    "dialog_xml": op_dialog_xml,
    "portrait": op_portrait,
    "sprites": op_sprites,
    "icon": op_icon,
    "icon-crop": op_icon_crop,
    "audio_extract_all": op_audio_extract_all,
    "spine": op_spine,
}


def handle(req: dict) -> dict:
    op = str(req.get("op") or "")
    fn = OPS.get(op)
    if fn is None:
        raise ValueError(f"未知操作: {op}")
    return fn(req)


def serve():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception as e:
            sys.stdout.write(json.dumps({"id": None, "ok": False, "error": f"JSON 解析失败: {e}"}) + "\n")
            sys.stdout.flush()
            continue
        rid = req.get("id")
        try:
            result = handle(req)
            sys.stdout.write(json.dumps({"id": rid, "ok": True, "result": result}, ensure_ascii=True) + "\n")
        except Exception as e:
            traceback.print_exc(file=sys.stderr)
            sys.stdout.write(json.dumps({"id": rid, "ok": False, "error": f"{type(e).__name__}: {e}"}, ensure_ascii=True) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "serve":
        serve()
    else:
        raw = sys.stdin.read()
        req = json.loads(raw)
        print(json.dumps({"ok": True, "result": handle(req)}, ensure_ascii=True))
