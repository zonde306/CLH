#!/usr/bin/env python3
"""Persistent JSON-lines Unity asset exporter for 華京夜探 (the_sin_phantom).

One JSON request per stdin line -> one JSON response per stdout line.
Stdout stays strictly binary-clean; library chatter is redirected to stderr.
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
    try:
        with open(path, 'rb') as f:
            return f.read()
    except OSError as exc:
        raise ValueError('cannot read file %s: %s' % (path, exc)) from exc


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
    try:
        os.makedirs(path, exist_ok=True)
    except OSError as exc:
        raise ValueError('cannot create directory %s: %s' % (path, exc)) from exc


def write_atomic(path, data):
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = path + '.tmp'
        if isinstance(data, (bytes, bytearray)):
            with open(tmp, 'wb') as f:
                f.write(data)
        else:
            with open(tmp, 'w', encoding='utf-8', newline='\n') as f:
                f.write(data)
        os.replace(tmp, path)
    except OSError as exc:
        raise ValueError('cannot write file %s: %s' % (path, exc)) from exc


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
        env = load_env(req['abPath'])
        out_dir = self.full_path(req['outDirRel'])
        make_dirs(out_dir)
        skel_data = None
        atlas_data = None
        for o in env.objects:
            if o.type.name != 'TextAsset':
                continue
            d = o.read()
            nm = str(d.m_Name)
            raw = text_bytes(d.m_Script)
            if nm.lower().endswith('.skel'):
                skel_data = raw
            elif '.atlas' in nm.lower() and atlas_data is None:
                atlas_data = raw
        if not skel_data or not atlas_data:
            raise ValueError('missing .skel or .atlas TextAsset in bundle')

        atlas_text = atlas_data.decode('utf-8', 'replace')
        page_names = atlas_page_names(atlas_text) or ['page0.png']

        tex_objs = [o.read() for o in env.objects if o.type.name == 'Texture2D']
        used = set()
        page_entries = []
        for i, pname in enumerate(page_names):
            stem = os.path.splitext(os.path.basename(pname))[0].lower()
            match = None
            for t in tex_objs:
                if id(t) in used:
                    continue
                tname = str(t.m_Name).lower()
                if tname == stem or tname + '.png' == pname.lower() or tname == pname.lower():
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
        write_atomic(os.path.join(out_dir, '_done.json'), json.dumps(done, ensure_ascii=False))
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
            candidates = by_name.get(key) or []
            target = candidates[0] if candidates else None
            if target is None and item.get('fallbackFirst') and all_tex:
                target = max(all_tex, key=lambda t: safe_int(t.m_Width) * safe_int(t.m_Height))
            if target is None:
                results.append({'texNameLower': key, 'found': False})
                continue
            out_rel = str(item['outRel'])
            out_full = self.full_path(out_rel)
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
            existing = None
            for ext in ('.wav', '.ogg', '.m4a'):
                cand = out_rel_base + ext
                if file_size(os.path.join(lib_root, cand)) > 100:
                    existing = cand
                    break
            if existing:
                return {'relFile': existing.replace(os.sep, '/'), 'cached': True}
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
            out_dir_rel = req.get('outDirRel', 'audio/char-vo')
            for c in clips:
                base = os.path.join(out_dir_rel, safe_filename(str(c.m_Name))).replace(os.sep, '/')
                written = write_clip(c, base)
                if written:
                    written['name'] = str(c.m_Name)
                    results.append(written)
            return {'results': results}

        for item in req.get('items', []):
            target = None
            clip_lower = item.get('clipLower')
            if clip_lower:
                cand = by_name.get(str(clip_lower).lower())
                if cand:
                    target = cand[0]
            idx_val = item.get('indexInSorted')
            if target is None and idx_val is not None:
                idx = safe_int(idx_val, -1)
                if 0 <= idx < len(clips):
                    target = clips[idx]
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


def handle(worker, cmd, req):
    if cmd == 'ping':
        return {'pong': True, 'unityPy': UnityPy.__version__}
    if cmd == 'export_spine':
        return worker.op_export_spine(req)
    if cmd == 'export_images':
        return worker.op_export_images(req)
    if cmd == 'export_audio':
        return worker.op_export_audio(req)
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
