#!/usr/bin/env python3
"""Persistent JSON-lines Unity asset exporter for Demon Inspector (demoinn).

One JSON request per stdin line -> one JSON response per stdout line.
Stdout stays binary-clean; library chatter goes to stderr.
"""
import contextlib
import io
import json
import os
import re
import sys
import traceback
import warnings

warnings.filterwarnings('ignore')

import UnityPy  # noqa: E402
from UnityPy import config as up_config  # noqa: E402

up_config.FALLBACK_UNITY_VERSION = '2022.3.45f2'

_real_stdout = sys.stdout.buffer
sys.stdout = sys.stderr


def safe_int(val, default=0):
    try:
        return int(val)
    except (TypeError, ValueError):
        return default


def send(obj):
    line = json.dumps(obj, ensure_ascii=False, separators=(',', ':')).encode('utf-8') + b'\n'
    _real_stdout.write(line)
    _real_stdout.flush()


def read_file_bytes(path):
    with open(path, 'rb') as f:
        return f.read()


def file_size(path):
    try:
        return os.path.getsize(path)
    except OSError:
        return 0


def load_env(ab_path):
    data = read_file_bytes(ab_path)
    idx = data.find(b'UnityFS')
    if idx < 0:
        raise ValueError('not a UnityFS bundle (no UnityFS header): ' + ab_path)
    with contextlib.redirect_stdout(sys.stderr):
        return UnityPy.load(io.BytesIO(data[idx:]))


def text_bytes(raw):
    if isinstance(raw, str):
        return raw.encode('utf-8', 'surrogateescape')
    return bytes(raw)


def atlas_page_names(atlas_text):
    norm = atlas_text.replace('\r\n', '\n').replace('\r', '\n')
    blocks = re.split(r'\n[ \t]*\n', norm.strip())
    names = []
    for b in blocks:
        for line in b.split('\n'):
            s = line.strip()
            if s:
                names.append(s)
                break
    return names


def safe_filename(name):
    return re.sub(r'[^a-zA-Z0-9_.-]', '_', name)


def audio_ext(payload):
    if payload[:4] == b'RIFF':
        return '.wav'
    if payload[:4] == b'OggS':
        return '.ogg'
    if len(payload) > 8 and payload[4:8] == b'ftyp':
        return '.m4a'
    return '.wav'


def make_dirs(path):
    os.makedirs(path, exist_ok=True)


def write_atomic(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + '.tmp'
    if isinstance(data, (bytes, bytearray)):
        with open(tmp, 'wb') as f:
            f.write(data)
    else:
        with open(tmp, 'w', encoding='utf-8', newline='\n') as f:
            f.write(data)
    os.replace(tmp, path)


def png_bytes(img):
    buf = io.BytesIO()
    img.save(buf, format='PNG')
    return buf.getvalue()


class Worker:
    def __init__(self, lib_root):
        self.lib_root = os.path.abspath(lib_root)

    def full_path(self, rel):
        full = os.path.abspath(os.path.join(self.lib_root, rel))
        if not full.startswith(self.lib_root + os.sep) and full != self.lib_root:
            raise ValueError('path escapes library root: ' + rel)
        return full

    def op_export_spine(self, req):
        skel_name = str(req.get('skelName', '')).lower()
        out_dir = self.full_path(req['outDirRel'])
        cache_meta = os.path.join(out_dir, '_done.json')
        if file_size(os.path.join(out_dir, 'model.skel')) > 64 and file_size(os.path.join(out_dir, 'model.atlas')) > 32:
            if os.path.isfile(cache_meta):
                with open(cache_meta, 'r', encoding='utf-8') as f:
                    cached = json.load(f)
                if all(file_size(os.path.join(out_dir, pg['file'])) > 0 for pg in cached.get('pages', [])):
                    return cached

        env = load_env(req['abPath'])
        skels = {}
        atlases = {}
        for o in env.objects:
            if o.type.name != 'TextAsset':
                continue
            d = o.read()
            nm = str(d.m_Name).lower()
            if nm.endswith('.skel'):
                skels[nm] = text_bytes(d.m_Script)
            elif nm.endswith('.atlas'):
                atlases[nm] = text_bytes(d.m_Script)
        if skel_name not in skels:
            raise ValueError('skel %s not found in %s (have %s)' % (skel_name, req['abPath'], list(skels.keys())))
        skel_data = skels[skel_name]
        stem = skel_name[:-5]

        preferred = [str(a).lower() for a in (req.get('atlasNames') or [])]
        atlas_key = None
        for p in preferred:
            if p in atlases:
                atlas_key = p
                break
            if (p + '.atlas') in atlases:
                atlas_key = p + '.atlas'
                break
        if atlas_key is None and (stem + '.atlas') in atlases:
            atlas_key = stem + '.atlas'
        if atlas_key is None:
            for k in atlases:
                if os.path.splitext(k)[0] == stem or os.path.splitext(k)[0].replace(' ', '_') == stem:
                    atlas_key = k
                    break
        if atlas_key is None and atlases:
            atlas_key = sorted(atlases.keys())[0]
        if atlas_key is None:
            raise ValueError('missing .atlas TextAsset in bundle for ' + skel_name)

        atlas_text = atlases[atlas_key].decode('utf-8', 'replace')
        page_names = atlas_page_names(atlas_text) or [stem + '.png']
        atlas_stem = os.path.splitext(os.path.basename(atlas_key))[0]

        tex_objs = [o.read() for o in env.objects if o.type.name == 'Texture2D']
        used = set()
        page_entries = []
        for i, pname in enumerate(page_names):
            pstem = os.path.splitext(os.path.basename(pname))[0].lower()
            match = None
            for t in tex_objs:
                if id(t) in used:
                    continue
                if str(t.m_Name).lower() == pstem:
                    match = t
                    break
            if match is None:
                for t in tex_objs:
                    if id(t) in used:
                        continue
                    tname = str(t.m_Name).lower()
                    if tname.startswith(pstem + '_') or tname == stem or tname == atlas_stem.lower():
                        match = t
                        break
            if match is None:
                remaining = [t for t in tex_objs if id(t) not in used]
                if remaining:
                    match = max(remaining, key=lambda t: safe_int(t.m_Width) * safe_int(t.m_Height))
            if match is None:
                raise ValueError('no Texture2D for atlas page ' + pname)
            used.add(id(match))
            fname = 'page_%d.png' % i
            img = match.image
            if img.mode != 'RGBA':
                img = img.convert('RGBA')
            write_atomic(os.path.join(out_dir, fname), png_bytes(img))
            page_entries.append({'name': pname, 'file': fname, 'pma': False})

        write_atomic(os.path.join(out_dir, 'model.skel'), skel_data)
        write_atomic(os.path.join(out_dir, 'model.atlas'), atlas_text.encode('utf-8'))
        done = {'kind': 'spine', 'skel': 'model.skel', 'atlas': 'model.atlas', 'pages': page_entries}
        write_atomic(cache_meta, json.dumps(done, ensure_ascii=False))
        return done

    def op_export_images(self, req):
        env = load_env(req['abPath'])
        by_name = {}
        all_tex = []
        for o in env.objects:
            if o.type.name == 'Texture2D':
                t = o.read()
                by_name.setdefault(str(t.m_Name).lower(), []).append(t)
                all_tex.append(t)
        results = []
        for item in req.get('items', []):
            key = str(item.get('texNameLower', '')).lower()
            out_rel = str(item['outRel'])
            out_full = self.full_path(out_rel)
            if file_size(out_full) > 100 and not req.get('force'):
                results.append({'texNameLower': key, 'found': True, 'relFile': out_rel, 'cached': True})
                continue
            candidates = by_name.get(key) or []
            target = candidates[0] if candidates else None
            if target is None and item.get('fallbackFirst') and all_tex:
                target = max(all_tex, key=lambda t: safe_int(t.m_Width) * safe_int(t.m_Height))
            if target is None:
                results.append({'texNameLower': key, 'found': False})
                continue
            img = target.image
            if img.mode not in ('RGBA', 'RGB'):
                img = img.convert('RGBA')
            write_atomic(out_full, png_bytes(img))
            results.append({'texNameLower': key, 'found': True, 'relFile': out_rel, 'width': safe_int(target.m_Width), 'height': safe_int(target.m_Height)})
        return {'results': results}

    def op_export_audio(self, req):
        env = load_env(req['abPath'])
        clips = [o.read() for o in env.objects if o.type.name == 'AudioClip']
        clips.sort(key=lambda c: str(c.m_Name).lower())
        by_name = {}
        for c in clips:
            by_name.setdefault(str(c.m_Name).lower(), []).append(c)
        lib_root = self.lib_root
        results = []

        def write_clip(clip, out_rel_base):
            for ext in ('.wav', '.ogg', '.m4a'):
                cand = out_rel_base + ext
                if file_size(os.path.join(lib_root, cand)) > 100:
                    return {'relFile': cand.replace(os.sep, '/'), 'cached': True}
            samples = clip.samples
            payload = None
            if isinstance(samples, dict) and samples:
                payload = next(iter(samples.values()))
            elif isinstance(samples, (bytes, bytearray)):
                payload = bytes(samples)
            if not payload:
                return None
            out_rel = (out_rel_base + audio_ext(payload)).replace(os.sep, '/')
            write_atomic(os.path.join(lib_root, out_rel), payload)
            return {'relFile': out_rel, 'cached': False}

        if req.get('allClips'):
            out_dir_rel = req.get('outDirRel', 'audio/vo')
            seen = set()
            for c in clips:
                base_name = safe_filename(str(c.m_Name))
                base = os.path.join(out_dir_rel, base_name).replace(os.sep, '/')
                written = write_clip(c, base)
                if written:
                    written['name'] = str(c.m_Name)
                    written['keyLower'] = str(c.m_Name).lower()
                    if base not in seen:
                        seen.add(base)
                        results.append(written)
            return {'results': results}

        for item in req.get('items', []):
            target = None
            clip_lower = item.get('clipLower')
            if clip_lower:
                cand = by_name.get(str(clip_lower).lower())
                if cand:
                    target = cand[0]
            if target is None:
                results.append({'outRel': item['outRel'], 'ok': False})
                continue
            base = os.path.splitext(str(item['outRel']))[0]
            written = write_clip(target, base)
            if written:
                written['ok'] = True
                written['outRel'] = item['outRel']
                results.append(written)
            else:
                results.append({'outRel': item['outRel'], 'ok': False})
        return {'results': results}

    def op_export_video(self, req):
        out_rel = str(req['outRel'])
        out_full = self.full_path(out_rel)
        if file_size(out_full) > 4096 and not req.get('force'):
            return {'ok': True, 'relFile': out_rel, 'size': file_size(out_full), 'cached': True}
        asset_name = str(req.get('assetName', '')).lower()
        env = load_env(req['abPath'])
        tas = []
        for o in env.objects:
            if o.type.name == 'TextAsset':
                d = o.read()
                raw = text_bytes(d.m_Script)
                tas.append((str(d.m_Name), raw))
        chosen = None
        for nm, raw in tas:
            if nm.lower() == asset_name:
                chosen = raw
                break
        if chosen is None or chosen[4:8] != b'ftyp':
            mp4s = [raw for _, raw in tas if len(raw) > 64 and raw[4:8] == b'ftyp']
            if mp4s:
                if chosen is None:
                    chosen = mp4s[0]
                elif chosen not in mp4s:
                    chosen = max(mp4s, key=len)
        if chosen is None or len(chosen) < 64:
            raise ValueError('no MP4 TextAsset found in ' + req['abPath'])
        write_atomic(out_full, chosen)
        return {'ok': True, 'relFile': out_rel, 'size': len(chosen), 'cached': False}


def handle(worker, cmd, req):
    if cmd == 'ping':
        return {'pong': True, 'unityPy': UnityPy.__version__}
    if cmd == 'export_spine':
        return worker.op_export_spine(req)
    if cmd == 'export_images':
        return worker.op_export_images(req)
    if cmd == 'export_audio':
        return worker.op_export_audio(req)
    if cmd == 'export_video':
        return worker.op_export_video(req)
    raise ValueError('unknown cmd: ' + str(cmd))


def main():
    lib_root = sys.argv[1] if len(sys.argv) > 1 else '.'
    worker = Worker(lib_root)
    for raw_line in sys.stdin.buffer:
        line = raw_line.strip()
        if not line:
            continue
        req_id = None
        try:
            try:
                req = json.loads(line.decode('utf-8'))
            except (UnicodeDecodeError, ValueError) as exc:
                raise ValueError('invalid JSON request: %s' % exc) from exc
            req_id = req.get('id')
            with contextlib.redirect_stdout(sys.stderr):
                res = handle(worker, req.get('cmd'), req)
            send({'id': req_id, 'ok': True, 'result': res})
        except Exception as exc:  # noqa: BLE001
            send({'id': req_id, 'ok': False, 'error': str(exc), 'trace': traceback.format_exc(limit=3)})


if __name__ == '__main__':
    main()
