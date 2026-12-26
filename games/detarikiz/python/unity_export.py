# -*- coding: utf-8 -*-
"""UnityFS bundle helpers for DETARIKI Z (detarikiz).
Modes:
  python unity_export.py          -> reads a single JSON job from stdin, prints one JSON result
  python unity_export.py serve    -> persistent JSON-lines loop on stdin/stdout
Operations:
  cset_text       { bundle }                         -> { text }
  export_textures { bundles: [...], outDir }         -> { textures: [{ name, pathId, file, w, h, bundle }] }
  audio           { bundle, outFile, name? }         -> { file, name, format }
"""
import sys
import os
import json
import traceback

import UnityPy


def _cset_text(req):
    try:
        path = req["bundle"]
        env = UnityPy.load(path)
    except Exception as e:
        raise RuntimeError("cset bundle 读取失败: " + str(e))
    for o in env.objects:
        if o.type.name == "TextAsset":
            try:
                ta = o.read()
                raw = bytes(ta.m_Script) if isinstance(ta.m_Script, (bytes, bytearray)) else str(ta.m_Script).encode("utf-8", "surrogateescape")
            except Exception:
                continue
            try:
                txt = raw.decode("utf-8-sig")
            except UnicodeDecodeError:
                txt = raw.decode("utf-8", errors="replace")
            return {"text": txt, "name": ta.m_Name}
    raise RuntimeError("bundle 中未找到 TextAsset: " + path)


def _export_textures(req):
    bundles = req.get("bundles") or []
    out_dir = req["outDir"]
    try:
        os.makedirs(out_dir, exist_ok=True)
    except OSError:
        pass
    try:
        existing = [b for b in bundles if os.path.isfile(b) and os.path.getsize(b) > 16]
    except OSError:
        existing = list(bundles)
    if not existing:
        return {"textures": []}
    env = UnityPy.load(*existing)
    out = []
    for o in env.objects:
        if o.type.name != "Texture2D":
            continue
        try:
            t = o.read()
            try:
                pid = str(o.path_id)
                png_path = os.path.join(out_dir, f"{pid}.png")
                if not (os.path.isfile(png_path) and os.path.getsize(png_path) > 64):
                    img = t.image
                    if img is None:
                        continue
                    if img.mode not in ("RGBA", "RGB"):
                        img = img.convert("RGBA")
                    tmp = png_path + f".{os.getpid()}.tmp"
                    img.save(tmp, format="PNG")
                    os.replace(tmp, png_path)
                src_file = os.path.basename(str(getattr(o.assets_file, "name", "") or ""))
                out.append({
                    "name": t.m_Name,
                    "pathId": pid,
                    "file": png_path,
                    "w": int(t.m_Width),
                    "h": int(t.m_Height),
                    "bundle": src_file,
                })
            except Exception:
                continue
        except Exception:
            continue
    return {"textures": out}


def _audio(req):
    try:
        path = req["bundle"]
        out_file = req["outFile"]
        env = UnityPy.load(path)
        clips = [o for o in env.objects if o.type.name == "AudioClip"]
        if not clips:
            raise RuntimeError("AudioClip 未找到: " + path)
        wanted = (req.get("name") or "").lower()
        chosen = None
        if wanted:
            for o in clips:
                try:
                    if o.read().m_Name.lower() == wanted:
                        chosen = o
                        break
                except Exception:
                    continue
        if chosen is None:
            chosen = clips[0]
        r = chosen.read()
        samples = r.samples or {}
        if not samples:
            raise RuntimeError("AudioClip 无采样数据: " + str(getattr(r, "m_Name", "")))
        vals = list(samples.values())
        if not vals:
            raise RuntimeError("AudioClip 采样为空")
        data = vals[0]
        if not data:
            raise RuntimeError("AudioClip 采样为空")
        fmt = "m4a"
        if data[:4] == b"RIFF":
            fmt = "wav"
            if not out_file.lower().endswith(".wav"):
                out_file = out_file + ".wav"
        os.makedirs(os.path.dirname(out_file), exist_ok=True)
        tmp = out_file + f".{os.getpid()}.tmp"
        with open(tmp, "wb") as f:
            f.write(data)
        try:
            os.replace(tmp, out_file)
        except OSError as exc:
            raise RuntimeError("写入音频失败: " + str(exc))
        return {"file": out_file, "name": r.m_Name, "format": fmt, "bytes": len(data)}
    except Exception as e:
        raise RuntimeError("音频提取失败: " + str(e))


def handle(req):
    op = req.get("op")
    if op == "cset_text":
        return _cset_text(req)
    if op == "export_textures":
        return _export_textures(req)
    if op == "audio":
        return _audio(req)
    if op == "ping":
        return {"pong": True}
    if op == "compile_stories":
        import story_compiler
        return story_compiler.run_job(req["jobFile"])
    raise RuntimeError("未知操作: " + str(op))


def serve():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            rid = req.get("id")
            try:
                result = handle(req)
                resp = {"id": rid, "ok": True, "result": result}
            except Exception as e:
                traceback.print_exc(file=sys.stderr)
                resp = {"id": rid, "ok": False, "error": str(e)}
        except Exception as e:
            resp = {"id": None, "ok": False, "error": str(e)}
        sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
        sys.stdout.flush()


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "serve":
        serve()
        return
    try:
        raw = sys.stdin.read()
        req = json.loads(raw or "{}")
        out = {"ok": True, "result": handle(req)}
    except Exception as e:
        out = {"ok": False, "error": str(e)}
    try:
        sys.stdout.write(json.dumps(out, ensure_ascii=False))
        sys.stdout.flush()
    except Exception:
        pass


if __name__ == "__main__":
    main()
