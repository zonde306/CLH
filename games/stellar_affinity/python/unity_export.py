#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Stellar Affinity (星欲コネクト) UnityFS bundle extractor.

Modes:
  python unity_export.py serve   JSON-lines persistent worker on stdin/stdout
  python unity_export.py         Single JSON request on stdin -> {"ok": true, "result": ...}
"""
from __future__ import annotations

import json
import os
import sys
import traceback
from pathlib import Path

import UnityPy

for _stream in (sys.stdout, sys.stderr):
    _reconf = getattr(_stream, "reconfigure", None)
    if callable(_reconf):
        _reconf(encoding="utf-8")


def safe_stem(name: str) -> str:
    s = "".join(c if (c.isalnum() or c in "._-") else "_" for c in str(name))
    if not s or s in (".", "..") or s.startswith("."):
        s = "_" + s
    return s[:160]


def write_atomic(dest: Path, data: bytes) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(dest.name + f".tmp.{os.getpid()}")
    tmp.write_bytes(data)
    os.replace(tmp, dest)


def save_png_atomic(image, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(dest.name + f".tmp.{os.getpid()}.png")
    image.save(tmp, format="PNG", compress_level=3)
    os.replace(tmp, dest)


def text_bytes(obj) -> bytes:
    raw = obj.m_Script
    if isinstance(raw, (bytes, bytearray, memoryview)):
        return bytes(raw)
    if isinstance(raw, str):
        return raw.encode("utf-8", "surrogateescape")
    return bytes(raw)


def op_spine(req: dict) -> dict:
    env = UnityPy.load(req["bundle"])
    skels = []
    atlases = {}
    textures = {}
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
    if not skels or not atlases:
        raise RuntimeError("Bundle 内未找到 Spine .skel / .atlas")

    skels.sort(key=lambda kv: kv[0])
    skel_name, skel_bytes = skels[0]
    skel_stem = skel_name[:-5]
    atlas_names = sorted(atlases.keys())
    chosen_atlas = next((an for an in atlas_names if an[:-6] == skel_stem), atlas_names[0])
    atlas_text = atlases[chosen_atlas]
    pages = [line.strip() for line in atlas_text.splitlines() if line.strip().lower().endswith(".png")]

    out_dir = Path(req["outDir"]) / safe_stem(req["key"])
    out_dir.mkdir(parents=True, exist_ok=True)
    rel_prefix = f"{req.get('relPrefix') or 'media/spine'}/{safe_stem(req['key'])}"
    skel_out = safe_stem(skel_name)
    atlas_out = safe_stem(chosen_atlas)
    write_atomic(out_dir / skel_out, skel_bytes)
    write_atomic(out_dir / atlas_out, atlas_text.encode("utf-8"))

    used = set()
    missing = []
    for pg in pages:
        stem = pg[:-4]
        tex = textures.get(stem) or next((t for k, t in textures.items() if k.lower() == stem.lower()), None)
        if tex is None:
            missing.append(pg)
            continue
        save_png_atomic(tex.image.convert("RGBA"), out_dir / safe_stem(pg))
        used.add(str(tex.m_Name))

    if missing:
        rest = sorted(
            [(k, t) for k, t in textures.items() if k not in used],
            key=lambda kv: -(getattr(kv[1], "m_Width", 0) * getattr(kv[1], "m_Height", 0)),
        )
        still = []
        for pg in missing:
            if rest:
                _, t = rest.pop(0)
                save_png_atomic(t.image.convert("RGBA"), out_dir / safe_stem(pg))
            else:
                still.append(pg)
        if still:
            raise RuntimeError(f"Spine 缺少贴图页 {still}")

    return {
        "found": True,
        "skel": f"{rel_prefix}/{skel_out}",
        "atlas": f"{rel_prefix}/{atlas_out}",
        "pages": pages,
    }


def op_image(req: dict) -> dict:
    """Extract named Texture2D (or Sprite) PNGs from a bundle into outDir/<name>.png."""
    env = UnityPy.load(req["bundle"])
    names = [str(n) for n in (req.get("names") or [])]
    fallback = bool(req.get("fallback", True))
    textures = {}
    sprites = {}
    for o in env.objects:
        if o.type.name == "Texture2D":
            d = o.read()
            textures[str(d.m_Name)] = d
        elif o.type.name == "Sprite":
            d = o.read()
            sprites[str(d.m_Name)] = d

    files = {}
    for name in names:
        obj = textures.get(name)
        if obj is None:
            obj = next((t for k, t in textures.items() if k.lower() == name.lower()), None)
        if obj is None and fallback:
            obj = sprites.get(name) or next((s for k, s in sprites.items() if k.lower() == name.lower()), None)
        if obj is None and fallback and req.get("largestFallback", True):
            candidates = [
                (k, t) for k, t in textures.items()
                if "$" not in k and not k.startswith("ingame_")
            ] or list(textures.items())
            if candidates:
                _, obj = max(candidates, key=lambda kv: int(getattr(kv[1], "m_Width", 0)) * int(getattr(kv[1], "m_Height", 0)))
        if obj is None:
            continue
        dest = Path(req["outDir"]) / (safe_stem(name) + ".png")
        img = obj.image
        save_png_atomic(img.convert("RGBA"), dest)
        files[name] = dest.name
    return {"files": files}


def op_audio(req: dict) -> dict:
    env = UnityPy.load(req["bundle"])
    wanted = {str(n).lower(): str(n) for n in (req.get("names") or [])}
    out_dir = Path(req["outDir"])
    files = {}
    for o in env.objects:
        if o.type.name != "AudioClip":
            continue
        clip = o.read()
        cname = str(clip.m_Name)
        if wanted and cname.lower() not in wanted:
            continue
        samples = clip.samples or {}
        payload = None
        for fn, data in samples.items():
            b = bytes(data)
            if fn.lower().endswith(".m4a") or (len(b) > 12 and b[4:8] == b"ftyp"):
                payload = b
                break
        if payload is None:
            # Some Unity versions return dict or list of bytes
            vals = list(samples.values()) if isinstance(samples, dict) else list(samples)
            for v in vals:
                b = bytes(v) if not isinstance(v, dict) else bytes(v.get("data") or b"")
                if len(b) > 12 and b[4:8] == b"ftyp":
                    payload = b
                    break
        if payload is None:
            continue
        key = wanted.get(cname.lower(), cname)
        stem = os.path.splitext(key)[0] if os.path.splitext(key)[1].lower() in (".wav", ".mp3", ".ogg", ".aif", ".aiff") else key
        dest = out_dir / (safe_stem(stem) + ".m4a")
        write_atomic(dest, payload)
        files[key] = dest.name
        files[stem] = dest.name
    return {"files": files}


def op_sprites(req: dict) -> dict:
    """Export Sprites (and/or Texture2D) matching a prefix from a bundle, e.g. for icons."""
    env = UnityPy.load(req["bundle"])
    prefix = str(req.get("prefix") or "")
    exact = set(str(n) for n in (req.get("names") or []))
    scale = float(req.get("scale") or 1.0)
    max_side = int(req.get("maxSide") or 0)
    out_dir = Path(req["outDir"])
    out_dir.mkdir(parents=True, exist_ok=True)
    seen = set()
    files = {}
    for o in env.objects:
        if o.type.name not in ("Sprite", "Texture2D"):
            continue
        d = o.read()
        nm = str(d.m_Name)
        if nm in seen:
            continue
        if exact and nm not in exact:
            continue
        if not exact and prefix and not nm.startswith(prefix):
            continue
        if not exact and not prefix:
            continue
        seen.add(nm)
        im = d.image.convert("RGBA")
        if max_side and max(im.size) > max_side:
            im.thumbnail((max_side, max_side))
        elif scale != 1.0:
            im = im.resize((max(1, int(im.width * scale)), max(1, int(im.height * scale))))
        fname = safe_stem(nm) + ".png"
        save_png_atomic(im, out_dir / fname)
        files[nm] = fname
    return {"files": files}


OPS = {
    "spine": op_spine,
    "image": op_image,
    "audio": op_audio,
    "sprites": op_sprites,
}


def handle(req: dict) -> dict:
    op = str(req.get("op") or "")
    fn = OPS.get(op)
    if fn is None:
        raise ValueError(f"未知操作: {op}")
    return fn(req)


def serve() -> None:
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
        req = json.loads(sys.stdin.read())
        print(json.dumps({"ok": True, "result": handle(req)}, ensure_ascii=True))
