#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""UnityPy persistent worker / one-shot exporter for Alliance Sages R.

Protocol:
  python unity_export.py serve   -> JSON lines on stdin/stdout ({id, ...req} -> {id, ok, result|error})
  python unity_export.py         -> single JSON request on stdin, JSON response on stdout

All diagnostics must go to stderr; stdout is reserved for JSON protocol frames.
"""
import base64
import gzip
import io
import json
import os
import random
import sys
import time
import zipfile

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]

import UnityPy
from Crypto.Cipher import AES

KEY = b"59076247955067694624341737726362"
IV = b"6873179246473134"


def atomic_write(path, data):
    tmp = f"{path}.tmp.{os.getpid()}.{random.randint(1000, 999999)}"
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        if isinstance(data, (bytes, bytearray)):
            with open(tmp, "wb") as f:
                f.write(data)
        else:
            with open(tmp, "w", encoding="utf-8", newline="\n") as f:
                f.write(data)
        for attempt in range(8):
            try:
                os.replace(tmp, path)
                return
            except PermissionError:
                time.sleep(0.05 * (attempt + 1))
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            try:
                os.unlink(tmp)
            except OSError:
                pass


def ta_text(raw):
    s = raw.m_Script
    if isinstance(s, (bytes, bytearray)):
        return bytes(s).decode("utf-8-sig", "replace")
    s = str(s)
    return s.lstrip("\ufeff")


def decrypt_table(raw_bytes):
    b = base64.b64decode(raw_bytes)
    d = AES.new(KEY, AES.MODE_CBC, IV).decrypt(b)
    if d:
        pad = d[-1]
        if 1 <= pad <= 16 and d.endswith(bytes([pad]) * pad):
            d = d[:-pad]
    try:
        if d[:2] == b"\x1f\x8b":
            d = gzip.decompress(d)
        return json.loads(d.decode("utf-8-sig"))
    except Exception as e:
        raise ValueError(f"表数据解码失败: {e}") from e


def safe_part(s):
    import re
    raw = str(s or "").strip()
    clean = re.sub(r"[^A-Za-z0-9._-]+", "_", raw).strip("_")[:96]
    if clean:
        return clean
    h = 2166136261
    for ch in raw:
        h ^= ord(ch) & 0xFFFF
        h = (h * 16777619) & 0xFFFFFFFF
    return "x_" + format(h, "08x")


def op_extract_client_zip(req):
    zip_path = req["zipPath"]
    out_dir = req["outDir"]
    wanted = set(req.get("tables") or [])
    include_map = bool(req.get("includeMap", True))
    files = {}
    with zipfile.ZipFile(zip_path) as z:
        names = z.namelist()
        for name in names:
            if not name.endswith(".json"):
                continue
            base = name.split("/")[-1]
            take = (not wanted and include_map) or name in wanted or base in wanted or (include_map and name.startswith("Map/"))
            if not take:
                continue
            obj = decrypt_table(z.read(name))
            out_path = os.path.join(out_dir, name.replace("/", "__"))
            atomic_write(out_path, json.dumps(obj, ensure_ascii=False, separators=(",", ":")))
            files[name] = out_path
    return {"files": files, "count": len(files)}


def op_extract_scripts(req):
    bundle_paths = req["bundlePaths"]
    out_path = req["outPath"]
    scripts = {}
    for bp in bundle_paths:
        env = UnityPy.load(bp)
        for o in env.objects:
            if o.type.name != "TextAsset":
                continue
            r = o.read()
            name = r.m_Name
            if name.endswith(".atlas"):
                continue
            txt = ta_text(r)
            stripped = txt.lstrip()
            if not stripped.startswith("["):
                continue
            try:
                data = json.loads(txt)
            except Exception:
                continue
            if isinstance(data, list):
                scripts[name] = data
    atomic_write(out_path, json.dumps(scripts, ensure_ascii=False, separators=(",", ":")))
    return {"count": len(scripts), "names": sorted(scripts.keys())}


def collect_textures(env):
    return [(o, o.read()) for o in env.objects if o.type.name == "Texture2D"]


def find_texture(textures, asset):
    low = str(asset).lower()
    cands = [low]
    if low.endswith(".png"):
        cands.append(low[:-4])
    else:
        cands.append(low + ".png")
    for c in cands:
        for o, r in textures:
            if r.m_Name.lower() == c:
                return o, r
    return None, None


def op_texture(req):
    env = UnityPy.load(req["bundlePath"])
    textures = collect_textures(env)
    results = {}
    for it in req["items"]:
        asset, out_path = it["asset"], it["outPath"]
        try:
            _, r = find_texture(textures, asset)
            if r is None:
                results[asset] = {"ok": False, "error": f"Texture2D 未找到: {asset}"}
                continue
            img = r.image
            if img.mode not in ("RGB", "RGBA"):
                img = img.convert("RGBA")
            buf = io.BytesIO()
            img.save(buf, format="PNG")
            atomic_write(out_path, buf.getvalue())
            results[asset] = {"ok": True, "width": img.width, "height": img.height}
        except Exception as e:
            results[asset] = {"ok": False, "error": f"{type(e).__name__}: {e}"}
    return {"results": results}


def op_icons(req):
    env = UnityPy.load(req["bundlePath"])
    objects_by_path = {o.path_id: o for o in env.objects}
    textures = collect_textures(env)
    monos = [o for o in env.objects if o.type.name == "MonoBehaviour"]
    results = {}
    for it in req["items"]:
        atlas_name = str(it["atlasName"])
        sprite_name = str(it["spriteName"])
        out_path = it["outPath"]
        try:
            mono = None
            for o in monos:
                if o.read().m_Name.lower() == atlas_name.lower():
                    mono = o
                    break
            if mono is None:
                for o in monos:
                    if atlas_name.lower() in o.read().m_Name.lower():
                        mono = o
                        break
            cropped = None
            if mono is not None:
                tt = mono.read_typetree()
                tex_obj = None
                mt = tt.get("m_Texture") or {}
                if isinstance(mt, dict) and mt.get("m_PathID") in objects_by_path:
                    cand = objects_by_path[mt["m_PathID"]]
                    if cand.type.name == "Texture2D":
                        tex_obj = (cand, cand.read())
                if tex_obj is None:
                    for o, r in textures:
                        if r.m_Name.lower() in (atlas_name.lower() + "_t", atlas_name.lower()):
                            tex_obj = (o, r)
                            break
                if tex_obj is None:
                    for o, r in textures:
                        if r.m_Name.lower().startswith(atlas_name.lower()) or r.width >= 512:
                            tex_obj = (o, r)
                            break
                sprites = tt.get("mSprites") or []
                sp = None
                for s in sprites:
                    if str(s.get("name", "")).lower() == sprite_name.lower():
                        sp = s
                        break
                if sp is None:
                    for s in sprites:
                        n = str(s.get("name", "")).lower()
                        if n.startswith(sprite_name.lower()) and len(n) <= len(sprite_name) + 4:
                            sp = s
                            break
                if sp is not None and tex_obj is not None:
                    img = tex_obj[1].image
                    x, y = int(sp.get("x", 0)), int(sp.get("y", 0))
                    w, h = int(sp.get("width", 0)), int(sp.get("height", 0))
                    if w > 0 and h > 0:
                        x = max(0, min(x, img.width - 1))
                        y = max(0, min(y, img.height - 1))
                        box = (x, y, min(img.width, x + w), min(img.height, y + h))
                        cropped = img.crop(box)
            if cropped is None and req.get("fallbackBundlePath") and req.get("fallbackAsset"):
                fenv = UnityPy.load(req["fallbackBundlePath"])
                _, fr = find_texture(collect_textures(fenv), req["fallbackAsset"])
                if fr is not None:
                    fimg = fr.image
                    side = min(fimg.width, fimg.height)
                    cx = fimg.width // 2
                    x0 = max(0, cx - side // 2)
                    cropped = fimg.crop((x0, 0, min(fimg.width, x0 + side), side))
            if cropped is None:
                results[sprite_name] = {"ok": False, "error": f"图标未找到: {atlas_name}/{sprite_name}"}
                continue
            if cropped.mode != "RGBA":
                cropped = cropped.convert("RGBA")
            if max(cropped.size) > 256:
                cropped.thumbnail((256, 256))
            buf = io.BytesIO()
            cropped.save(buf, format="PNG")
            atomic_write(out_path, buf.getvalue())
            results[sprite_name] = {"ok": True, "width": cropped.width, "height": cropped.height}
        except Exception as e:
            results[sprite_name] = {"ok": False, "error": f"{type(e).__name__}: {e}"}
    return {"results": results}


def op_audio(req):
    env = UnityPy.load(req["bundlePath"])
    clips = {}
    for o in env.objects:
        if o.type.name == "AudioClip":
            r = o.read()
            clips.setdefault(r.m_Name.lower(), (r.m_Name, r))
    out_dir = req.get("outDir") or ""
    results = []
    explicit_out = {}
    if req.get("allClips"):
        targets = [(name, r) for (name, r) in clips.values()]
    else:
        targets = []
        for want in req.get("items") or [{"clip": c} for c in (req.get("clips") or [])]:
            w = str(want.get("clip"))
            hit = clips.get(w.lower())
            if hit:
                targets.append(hit)
                if want.get("outPath"):
                    explicit_out[w.lower()] = want["outPath"]
            else:
                results.append({"name": w, "ok": False, "error": "AudioClip 未找到"})
    for name, r in targets:
        try:
            samples = r.samples or {}
            if not samples:
                results.append({"name": name, "ok": False, "error": "AudioClip 无采样数据"})
                continue
            data = next(iter(samples.values()))
            out_path = explicit_out.get(name.lower()) or os.path.join(out_dir, safe_part(name) + ".m4a")
            atomic_write(out_path, data)
            results.append({"name": name, "ok": True, "path": out_path, "size": len(data)})
        except Exception as e:
            results.append({"name": name, "ok": False, "error": f"{type(e).__name__}: {e}"})
    return {"clips": results}


def parse_atlas_pages(atlas_text):
    norm = atlas_text.replace("\r\n", "\n").replace("\r", "\n")
    lines = norm.split("\n")
    headers = []
    for i, ln in enumerate(lines):
        s = ln.strip()
        if not s or ln.startswith(" ") or ln.startswith("\t"):
            continue
        prev_blank = (i == 0) or (lines[i - 1].strip() == "")
        has_size = any(nx.strip().startswith("size:") for nx in lines[i + 1:i + 4])
        if prev_blank and has_size:
            headers.append((i, s))
    return norm, lines, headers


def spine_meta(sk):
    anims = list((sk.get("animations") or {}).keys()) if isinstance(sk.get("animations"), dict) else []
    raw_skins = sk.get("skins") or []
    if isinstance(raw_skins, dict):
        skins = list(raw_skins.keys())
    else:
        skins = [s.get("name") if isinstance(s, dict) else str(s) for s in raw_skins]
    skins = [s for s in skins if s]
    return anims, skins


def order_animations(anims, default_idle=""):
    ordered = list(anims)
    chosen = None
    if default_idle:
        for a in ordered:
            if a.lower() == str(default_idle).lower():
                chosen = a
                break
    if not chosen:
        for pref in ("idle", "idle_0", "idle1", "wait1"):
            for a in ordered:
                if a.lower() == pref:
                    chosen = a
                    break
            if chosen:
                break
    if not chosen:
        for a in ordered:
            if "idle" in a.lower() and "end" not in a.lower():
                chosen = a
                break
    if not chosen and ordered:
        chosen = ordered[0]
    if chosen and ordered and ordered[0] != chosen:
        ordered.remove(chosen)
        ordered.insert(0, chosen)
    return ordered, chosen or ""


def page_texture_lookup(textures, pname, asset, page_count, used_tex):
    stem = os.path.splitext(os.path.basename(str(pname)))[0].lower()
    targets = [stem, stem + ".png"]
    if page_count == 1:
        targets.extend([asset.lower(), asset.lower() + ".png"])
    for target in targets:
        for tex_holder, tex_reader in textures:
            if tex_reader.m_Name.lower() == target and (tex_reader.m_Name, tex_holder.path_id) not in used_tex:
                return (tex_reader.m_Name, tex_holder.path_id), tex_reader
    return None


def op_spine(req):
    env = UnityPy.load(req["bundlePath"])
    tas = {}
    for o in env.objects:
        if o.type.name == "TextAsset":
            r = o.read()
            tas.setdefault(r.m_Name.lower(), ta_text(r))
    textures = collect_textures(env)
    results = {}
    for it in req["items"]:
        asset = str(it["asset"])
        out_dir = it["outDir"]
        json_file = it["jsonFile"]
        atlas_file = it["atlasFile"]
        info_file = it["infoFile"]
        try:
            sk_txt = tas.get(asset.lower())
            atlas_txt = tas.get((asset + ".atlas").lower())
            if sk_txt is None:
                for k, v in tas.items():
                    if k.endswith(".atlas") or k == asset.lower() + ".skel":
                        continue
                    if k.startswith(asset.lower()) and v.lstrip().startswith("{"):
                        sk_txt = v
                        if atlas_txt is None:
                            atlas_txt = tas.get(k + ".atlas")
                        break
            if sk_txt is None or atlas_txt is None:
                results[asset] = {"ok": False, "error": f"Spine JSON 或 atlas 未找到: {asset}"}
                continue
            sk = json.loads(sk_txt)
            anims, skins = spine_meta(sk)
            default_anim = order_animations(anims, it.get("defaultIdle") or "")[1]
            ordered_anims = order_animations(anims, it.get("defaultIdle") or "")[0]
            norm, lines, headers = parse_atlas_pages(atlas_txt)
            page_map = []
            used_tex = set()
            for idx, pname in headers:
                safe_page = safe_part(os.path.basename(pname))
                tex_hit = page_texture_lookup(textures, pname, asset, len(headers), used_tex)
                if tex_hit is not None:
                    used_key, tex_reader = tex_hit
                    used_tex.add(used_key)
                    img = tex_reader.image
                    if img.mode not in ("RGB", "RGBA"):
                        img = img.convert("RGBA")
                    buf = io.BytesIO()
                    img.save(buf, format="PNG")
                    atomic_write(os.path.join(out_dir, safe_page), buf.getvalue())
                    lines[idx] = safe_page
                    page_map.append({"page": safe_page, "ok": True})
                else:
                    page_map.append({"page": safe_page, "ok": False, "error": f"atlas 页纹理未找到: {pname}"})
            atlas_out = "\n".join(lines)
            atomic_write(os.path.join(out_dir, os.path.basename(json_file)), json.dumps(sk, ensure_ascii=False, separators=(",", ":")))
            atomic_write(os.path.join(out_dir, os.path.basename(atlas_file)), atlas_out)
            sk_meta = sk.get("skeleton") or {}
            info = {
                "version": str(sk_meta.get("spine") or ""),
                "animations": ordered_anims,
                "skins": skins,
                "defaultAnimation": default_anim,
                "width": sk_meta.get("width") or 0,
                "height": sk_meta.get("height") or 0,
                "pages": page_map,
            }
            atomic_write(os.path.join(out_dir, os.path.basename(info_file)), json.dumps(info, ensure_ascii=False, separators=(",", ":")))
            results[asset] = {"ok": True, **info}
        except Exception as e:
            results[asset] = {"ok": False, "error": f"{type(e).__name__}: {e}"}
    return {"results": results}


def handle(req):
    op = req.get("op")
    if op == "noop":
        return {"pong": True}
    if op == "extract_client_zip":
        return op_extract_client_zip(req)
    if op == "extract_scripts":
        return op_extract_scripts(req)
    if op == "texture":
        return op_texture(req)
    if op == "icons":
        return op_icons(req)
    if op == "audio":
        return op_audio(req)
    if op == "spine":
        return op_spine(req)
    raise ValueError(f"未知操作: {op}")


def serve():
    real_stdout = sys.stdout
    sys.stdout = sys.stderr  # keep stray library prints off the protocol channel
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception as e:
            real_stdout.write(json.dumps({"id": None, "ok": False, "error": f"JSON 解析失败: {e}"}) + "\n")
            real_stdout.flush()
            continue
        rid = req.get("id")
        try:
            result = handle(req)
            real_stdout.write(json.dumps({"id": rid, "ok": True, "result": result}, ensure_ascii=True) + "\n")
        except Exception as e:
            real_stdout.write(json.dumps({"id": rid, "ok": False, "error": f"{type(e).__name__}: {e}"}, ensure_ascii=True) + "\n")
        real_stdout.flush()


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "serve":
        serve()
    else:
        raw = sys.stdin.read()
        if raw.strip():
            try:
                req = json.loads(raw)
                print(json.dumps({"ok": True, "result": handle(req)}, ensure_ascii=True))
            except Exception as e:
                print(json.dumps({"ok": False, "error": f"{type(e).__name__}: {e}"}, ensure_ascii=True))
