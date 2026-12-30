#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Kyonyu Fantasy Burst X (巨乳ファンタジー バーストX) UnityFS bundle extractor.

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
from PIL import Image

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

def _i(val, default=0) -> int:
    try:
        return int(val)
    except Exception:
        return default


def load_asset_bundle(path: str) -> UnityPy.environment.Environment:
    p = Path(path)
    try:
        with open(p, "rb") as f:
            head = f.read(16)
        is_container = head.startswith(b"UnityWebData1.0")
    except OSError:
        return UnityPy.load(str(p))
    if is_container:
        try:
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
        except OSError as e:
            raise RuntimeError(f"读取 UnityWebData 失败: {e}") from e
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

def _f(val, default=0.0) -> float:
    try:
        if val is None or val == "":
            return float(default)
        return float(val)
    except Exception:
        return float(default)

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
        img = full_sprite(s)
        if not item.get('logicalCanvas', False):
            # Crop to non-transparent content when a sprite is padded inside a larger logical rect,
            # unless nearly the full rect is opaque (CG / background).
            abox = img.getchannel('A').getbbox()
            if abox and (img.width - (abox[2] - abox[0]) > 24 or img.height - (abox[3] - abox[1]) > 24):
                area_box = (abox[2] - abox[0]) * (abox[3] - abox[1])
                if area_box < img.width * img.height * 0.85:
                    img = img.crop(abox)
        out = Path(item["out"])
        out.parent.mkdir(parents=True, exist_ok=True)
        if out.suffix.lower() in ('.webp', '.jpg', '.jpeg'):
            img.save(out, quality=92, method=4)
        else:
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
def full_sprite(img_obj) -> Image.Image:
    """Place the trimmed sprite image onto its logical m_Rect canvas using textureRectOffset."""
    im = img_obj.image.convert("RGBA")
    try:
        r = img_obj.m_Rect
        w, h = int(round(float(r.width))), int(round(float(r.height)))
        ox = int(round(float(img_obj.m_RD.textureRectOffset.x)))
        oy = int(round(h - float(img_obj.m_RD.textureRectOffset.y) - im.height))
    except Exception:
        return im
    if w <= 0 or h <= 0 or (ox == 0 and oy == 0 and im.width == w and im.height == h):
        return im
    canvas = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    canvas.alpha_composite(im, (max(0, ox), max(0, oy)))
    return canvas


def load_sprite_map(env) -> dict:
    sprites = {}
    for o in env.objects:
        if o.type.name == "Sprite":
            s = o.read()
            sprites[str(s.m_Name)] = s
    return sprites


def get_body_image(env, sprites: dict) -> Image.Image:
    body_s = sprites.get("body") or sprites.get("Body")
    if body_s is not None:
        return body_s.image.convert("RGBA")
    for o in env.objects:
        if o.type.name == "Texture2D":
            t = o.read()
            if str(t.m_Name).lower() in ("body", "texture"):
                return t.image.convert("RGBA")
    # fallback: largest texture
    texs = [o.read() for o in env.objects if o.type.name == "Texture2D"]
    if texs:
        t = max(texs, key=lambda x: int(x.m_Width) * int(x.m_Height))
        return t.image.convert("RGBA")
    raise ValueError("立绘包内未找到 body 立绘贴图")


def op_stand(req: dict) -> dict:
    """Export standing portrait body + expression face patches + composite default + square icon (webp)."""
    env = load_asset_bundle(req["bundle"])
    sprites = load_sprite_map(env)
    body_s = sprites.get("body") or sprites.get("Body")
    body = full_sprite(body_s) if body_s is not None else get_body_image(env, sprites)
    W, H = body.size
    fx = _f(req.get("fx"), 0.0)
    fy = _f(req.get("fy"), 0.0)
    bpx = _f(req.get("body_ppu"), 100.0) or 100.0
    if body_s is not None:
        try:
            bpx = float(body_s.m_PixelsToUnits) or 100.0
        except Exception:
            pass

    keys = sorted({k for k in sprites.keys() if re.fullmatch(r"\d{1,2}", k)}, key=lambda k: _i(k))
    patches = []
    cx = float(W) / 2
    cy = float(H) / 2
    for k in keys:
        s = sprites[k]
        try:
            fp2u = float(s.m_PixelsToUnits)
        except Exception:
            fp2u = 100.0
        if fp2u <= 0:
            fp2u = 100.0
        s_scale = bpx / fp2u
        try:
            fi = full_sprite(s)
        except Exception:
            continue
        nw = max(1, int(round(fi.width * s_scale)))
        nh = max(1, int(round(fi.height * s_scale)))
        scaled = fi.resize((nw, nh), Image.Resampling.LANCZOS)
        cx_p = float(W) / 2 + fx * s_scale
        cy_p = float(H) / 2 - fy * s_scale
        cx, cy = cx_p, cy_p
        dx = int(round(cx_p - nw / 2))
        dy = int(round(cy_p - nh / 2))
        key = f"{_i(k):02d}"
        patches.append((key, scaled, dx, dy, nw, nh))

    x0, y0, x1, y1 = 0, 0, W, H
    alpha_box = body.getchannel("A").getbbox()
    if alpha_box:
        x0, y0, x1, y1 = alpha_box
    for _, _, dx, dy, nw, nh in patches:
        x0 = min(x0, dx)
        y0 = min(y0, dy)
        x1 = max(x1, dx + nw)
        y1 = max(y1, dy + nh)
    x0 = max(0, x0 - 6)
    y0 = max(0, y0 - 6)
    x1 = min(W, x1 + 6)
    y1 = min(H, y1 + 6)
    if x1 <= x0 or y1 <= y0:
        x0, y0, x1, y1 = 0, 0, W, H

    out_dir = Path(req["outDir"])
    (out_dir / "faces").mkdir(parents=True, exist_ok=True)
    rel_prefix = str(req["relPrefix"]).replace("\\", "/").strip("/")

    body_crop = body.crop((x0, y0, x1, y1))
    body_rel = f"{rel_prefix}/body.webp"
    body_crop.save(out_dir / "body.webp", format="WEBP", quality=90, method=4)

    face_map = {}
    for key, scaled, dx, dy, nw, nh in patches:
        fname = f"{key}.webp"
        scaled.save(out_dir / "faces" / fname, format="WEBP", lossless=True, quality=100, method=4)
        face_map[key] = {
            "file": f"{rel_prefix}/faces/{fname}",
            "x": dx - x0, "y": dy - y0, "w": nw, "h": nh,
        }

    default_face = str(req.get("defaultFace") or "")
    face_list = list(face_map.keys())
    if default_face not in face_map:
        default_face = default_face if default_face in face_map else ("01" if "01" in face_map else (face_list[0] if face_list else ""))

    composite = body.copy()
    if default_face and default_face in face_map:
        key, scaled, dx, dy, nw, nh = next(p for p in patches if p[0] == default_face)
        composite.alpha_composite(scaled, (dx, dy))
    default_rel = f"{rel_prefix}/default.webp"
    composite.crop((x0, y0, x1, y1)).save(out_dir / "default.webp", format="WEBP", quality=90, method=4)

    # Square face icon from the composite canvas (body coords: x0..y0 offset)
    min_nw = min((p[4] for p in patches), default=280)
    side = _i(max(420, min(860, min_nw * 2.4)))
    icx, icy = cx, cy + side * 0.04
    ix0, iy0 = _i(round(icx - side / 2)), _i(round(icy - side / 2))
    icon_canvas = Image.new("RGBA", (side, side), (0, 0, 0, 0))
    lx = max(0, ix0)
    ty = max(0, iy0)
    rx = min(W, ix0 + side)
    by = min(H, iy0 + side)
    if rx > lx and by > ty:
        icon_canvas.alpha_composite(composite.crop((lx, ty, rx, by)), (lx - ix0, ty - iy0))
    icon = icon_canvas.resize((256, 256), Image.Resampling.LANCZOS)
    icon_rel = f"{rel_prefix}/icon.webp"
    icon.save(out_dir / "icon.webp", format="WEBP", quality=92, method=4)

    result = {
        "ok": True, "width": x1 - x0, "height": y1 - y0,
        "bodyFile": body_rel, "defaultFile": default_rel, "iconFile": icon_rel,
        "defaultFace": default_face, "faces": face_map, "faceList": face_list,
    }
    (out_dir / "meta.json").write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
    return result


def op_dialog_xmls(req: dict) -> dict:
    env = load_asset_bundle(req["bundle"])
    xmls = {}
    for o in env.objects:
        if o.type.name != "TextAsset":
            continue
        d = o.read()
        raw = text_bytes(d)
        if b"<dialog_text" not in raw[:400]:
            continue
        name = str(d.m_Name) or str(uuid.uuid4().hex)
        # Avoid overwriting duplicate m_Name in same bundle
        base_name = name
        n = 1
        while name in xmls:
            n += 1
            name = f"{base_name}_{n}"
        xmls[name] = raw.decode("utf-8-sig", errors="replace")
    return {"xmls": xmls}


def op_spine_meta(req: dict) -> dict:
    env = load_asset_bundle(req["bundle"])
    out_dir = Path(req["outDir"])
    out_dir.mkdir(parents=True, exist_ok=True)
    skel_path, atlas_path = None, None
    for o in env.objects:
        if o.type.name != "TextAsset":
            continue
        d = o.read()
        nm = str(d.m_Name).lower()
        raw = text_bytes(d)
        if nm.endswith(".skel"):
            p = out_dir / str(d.m_Name)
            p.write_bytes(raw)
            skel_path = p
        elif nm.endswith(".atlas"):
            p = out_dir / str(d.m_Name)
            p.write_bytes(raw)
            atlas_path = p
    if not skel_path or not atlas_path:
        # some exports drop extensions on m_Name
        for o in env.objects:
            if o.type.name != "TextAsset":
                continue
            d = o.read()
            nm = str(d.m_Name)
            raw = text_bytes(d)
            try:
                txt = raw.decode("utf-8")
                if "\n" in txt and ":" in txt and atlas_path is None:
                    p = out_dir / (nm + ".atlas")
                    p.write_bytes(raw)
                    atlas_path = p
                    continue
            except Exception:
                pass
            if skel_path is None and len(raw) > 200:
                p = out_dir / (nm + ".skel")
                p.write_bytes(raw)
                skel_path = p
    if not skel_path or not atlas_path:
        return {"found": False}
    return {"found": True, "skel": str(skel_path), "atlas": str(atlas_path)}


OPS = {
    "manifest": op_manifest,
    "extract_xml": op_extract_xml,
    "dialog_xmls": op_dialog_xmls,
    "sprites": op_sprites,
    "stand": op_stand,
    "spine_meta": op_spine_meta,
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
        try:
            raw = sys.stdin.read()
            req = json.loads(raw)
            print(json.dumps({"ok": True, "result": handle(req)}, ensure_ascii=True))
        except Exception as e:
            print(json.dumps({"ok": False, "error": f"{type(e).__name__}: {e}"}, ensure_ascii=True))
            sys.exit(1)
