#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""LLP (ラスト・ロストパラダイス / dxblClient) Unity asset extractor.

Usage:
  python unity_export.py            # one-shot JSON request on stdin -> JSON on stdout
  python unity_export.py serve      # JSON-lines worker on stdin/stdout

Bundles are unencrypted UnityFS (images/audio/tables) or raw MP4 (videos). AudioClip
samples are already AAC `.m4a` payloads. ShipVideo mp4 is TopBottom RGB+alpha (1000x1500).
"""
import collections
import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import zlib

import UnityPy

# Bound Texture2D memory cache per worker so we don't hold dozens of 25MB bundles forever.
_ENV_CACHE = collections.OrderedDict()
_ENV_CACHE_MAX = 8


def safe_stat(path_key):
    try:
        return os.stat(path_key)
    except OSError as e:
        raise RuntimeError(f'Bundle file not found: {path_key}') from e


def inflate_utf8(data):
    try:
        return zlib.decompress(data).decode('utf-8')
    except Exception as e:
        raise RuntimeError(f'Failed to decompress table/json payload: {e}') from e


def env_for(bundle):
    key = os.path.abspath(bundle)
    ent = _ENV_CACHE.get(key)
    if ent is not None:
        st = safe_stat(key)
        if ent[1] == st.st_mtime_ns and ent[2] == st.st_size:
            _ENV_CACHE.move_to_end(key)
            return ent[0]
        _ENV_CACHE.pop(key, None)
    env = UnityPy.load(key)
    st = safe_stat(key)
    _ENV_CACHE[key] = (env, st.st_mtime_ns, st.st_size)
    if len(_ENV_CACHE) > _ENV_CACHE_MAX:
        _ENV_CACHE.popitem(last=False)
    return env


def ensure_dir(d):
    try:
        os.makedirs(d, exist_ok=True)
    except OSError as e:
        raise RuntimeError(f'Cannot create directory {d}: {e}') from e


def safe_json_loads(text):
    try:
        return json.loads(text)
    except ValueError as e:
        raise RuntimeError(f'Invalid JSON payload: {e}') from e


def text_asset_bytes(obj_data):
    s = obj_data.m_Script
    return s.encode('utf-8', 'surrogateescape') if isinstance(s, str) else bytes(s)


def write_atomic(path, data):
    ensure_dir(os.path.dirname(os.path.abspath(path)))
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(os.path.abspath(path)), prefix='.tmp-', suffix='.bin')
    try:
        with os.fdopen(fd, 'wb') as f:
            f.write(data)
        os.replace(tmp, path)
    except Exception:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise


def find_text_asset(bundle, expected_name):
    env = env_for(bundle)
    fallback = None
    for obj in env.objects:
        if obj.type.name != 'TextAsset':
            continue
        data = obj.read()
        raw = text_asset_bytes(data)
        if data.m_Name == expected_name:
            return raw
        if fallback is None:
            fallback = raw
    if fallback is not None:
        return fallback
    raise RuntimeError(f'TextAsset not found in {os.path.basename(bundle)}')


def cmd_tables(req):
    data_bundle = req['dataBundle']
    lan_bundle = req['lanBundle']
    out_dir = req['outDir']
    tables_dir = os.path.join(out_dir, 'tables')
    ensure_dir(tables_dir)

    raw = find_text_asset(data_bundle, 'data')
    if len(raw) < 3:
        raise RuntimeError('data.bytes is too small')
    compress = raw[0]
    count = struct.unpack_from('<H', raw, 1)[0]
    pos = 3
    entries = []
    for _ in range(count):
        nlen = struct.unpack_from('<H', raw, pos)[0]
        pos += 2
        key = raw[pos:pos + nlen].decode('utf-8')
        pos += nlen
        size, index = struct.unpack_from('<ii', raw, pos)
        pos += 8
        entries.append((key, size, index))
    st = pos
    wanted = req.get('tables')  # optional list of table names like 'sys_ship'
    wanted_set = set(wanted) if wanted else None
    written = []
    for key, size, index in entries:
        name = key[:-4] if key.endswith('.txt') else key
        if wanted_set is not None and name not in wanted_set:
            continue
        chunk = raw[st + index:st + index + size]
        text = inflate_utf8(chunk) if compress else chunk.decode('utf-8')
        parsed = safe_json_loads(text)
        write_atomic(os.path.join(tables_dir, name + '.json'), json.dumps(parsed, ensure_ascii=False).encode('utf-8'))
        written.append(name)

    lan_raw = find_text_asset(lan_bundle, 'lan_Jp')
    lan_text = inflate_utf8(lan_raw)
    lan_parsed = safe_json_loads(lan_text)
    lan_path = os.path.join(out_dir, 'lan_Jp.json')
    write_atomic(lan_path, json.dumps(lan_parsed, ensure_ascii=False).encode('utf-8'))

    return {'tablesDir': tables_dir, 'lanPath': lan_path, 'tableCount': len(written), 'tables': written, 'lanKeys': len(lan_parsed)}


def container_stems(env):
    by_pid = {}
    try:
        for path_key, obj in (env.container or {}).items():
            base = str(path_key).replace('\\', '/').rsplit('/', 1)[-1]
            stem = base.rsplit('.', 1)[0] if '.' in base else base
            by_pid[obj.path_id] = stem
    except Exception:
        pass
    return by_pid


def cmd_texture(req):
    bundle = req['bundle']
    name = req.get('name') or ''
    stem = os.path.splitext(os.path.basename(name))[0].lower()
    out = req['out']
    env = env_for(bundle)
    by_pid = container_stems(env)
    candidates = []
    for obj in env.objects:
        if obj.type.name == 'Texture2D':
            candidates.append((obj, obj.read()))
    if not candidates:
        raise RuntimeError(f'No Texture2D in {os.path.basename(bundle)}')
    chosen = next((t for obj, t in candidates if str(by_pid.get(obj.path_id, '')).lower() == stem), None)
    if chosen is None:
        chosen = next((t for _, t in candidates if str(t.m_Name).lower() == stem), None)
    if chosen is None and (req.get('allowFallback', True) or len(candidates) == 1):
        chosen = max((t for _, t in candidates), key=lambda t: t.m_Width * t.m_Height)
    if chosen is None:
        raise RuntimeError(f'Texture2D {name} not found in {os.path.basename(bundle)}')
    img = chosen.image
    ensure_dir(os.path.dirname(os.path.abspath(out)))
    if out.lower().endswith(('.jpg', '.jpeg')):
        img.convert('RGB').save(out, 'JPEG', quality=92)
    else:
        img.save(out, 'PNG')
    return {'out': out, 'width': img.width, 'height': img.height, 'name': chosen.m_Name}


def cmd_audio_batch(req):
    bundle = req['bundle']
    out_dir = req['outDir']
    ensure_dir(out_dir)
    env = env_for(bundle)
    by_pid = container_stems(env)
    found = {}
    for obj in env.objects:
        if obj.type.name != 'AudioClip':
            continue
        clip = obj.read()
        samples = clip.samples or {}
        payload = None
        for fn, data in samples.items():
            if fn.lower().endswith('.m4a') or (len(data) > 12 and data[4:8] == b'ftyp'):
                payload = data
                break
        if payload is None:
            continue
        raw_name = str(by_pid.get(obj.path_id) or clip.m_Name)
        safe_stem = ''.join(c if (c.isalnum() or c in '._-') else '_' for c in raw_name)
        target = os.path.join(out_dir, safe_stem + '.m4a')
        write_atomic(target, bytes(payload))
        found[safe_stem.lower()] = os.path.basename(target)
    return {'count': len(found), 'clips': found}


def ffmpeg_bin():
    w = shutil.which('ffmpeg')
    if w:
        return w
    try:
        import importlib
        mod = importlib.import_module('imageio_ffmpeg')
        return mod.get_ffmpeg_exe()
    except Exception as e:
        raise RuntimeError('ffmpeg not found on PATH and imageio-ffmpeg unavailable: ' + str(e))


def run_ffmpeg(args, timeout=180):
    ff = ffmpeg_bin()
    proc = subprocess.run([ff, '-y', '-v', 'error', *args], capture_output=True, timeout=timeout)
    if proc.returncode != 0:
        raise RuntimeError('ffmpeg failed: ' + proc.stderr.decode('utf-8', 'replace')[-500:])


ALPHA_FILTER = 'split[a][b];[a]crop=iw:ih/2:0:0[top];[b]crop=iw:ih/2:0:ih/2[bot];[top][bot]alphamerge,format=yuva420p'
POSTER_FILTER = 'split[a][b];[a]crop=iw:ih/2:0:0[top];[b]crop=iw:ih/2:0:ih/2[bot];[top][bot]alphamerge'


def cmd_ship_video(req):
    mp4 = req['mp4']
    out_webm = req['outWebm']
    out_poster = req['outPoster']
    ensure_dir(os.path.dirname(os.path.abspath(out_webm)))
    ensure_dir(os.path.dirname(os.path.abspath(out_poster)))
    tmp_webm = out_webm + '.tmp.webm'
    run_ffmpeg([
        '-i', mp4, '-vf', ALPHA_FILTER,
        '-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '32', '-pix_fmt', 'yuva420p',
        '-an', '-row-mt', '1', '-threads', '4', '-deadline', 'good', '-cpu-used', '2',
        tmp_webm,
    ], timeout=240)
    os.replace(tmp_webm, out_webm)
    try:
        run_ffmpeg(['-ss', '2.5', '-i', mp4, '-vf', POSTER_FILTER, '-frames:v', '1', out_poster], timeout=60)
        if not os.path.exists(out_poster) or os.path.getsize(out_poster) == 0:
            raise RuntimeError('empty poster at 2.5s')
    except Exception:
        run_ffmpeg(['-i', mp4, '-vf', POSTER_FILTER, '-frames:v', '1', out_poster], timeout=60)
    return {'webm': out_webm, 'poster': out_poster}


def handle(req):
    command = req.get('command')
    op = req.get('op')
    if command == 'tables':
        return cmd_tables(req)
    if command == 'media' or op:
        if op == 'texture':
            return cmd_texture(req)
        if op == 'audio_batch':
            return cmd_audio_batch(req)
        if op == 'ship_video':
            return cmd_ship_video(req)
    raise RuntimeError(f'Unsupported command/op: {command} / {op}')


def serve():
    out = sys.stdout
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get('id')
            result = handle(req)
            out.write(json.dumps({'id': req_id, 'ok': True, 'result': result}, ensure_ascii=False) + '\n')
        except Exception as e:
            out.write(json.dumps({'id': req_id, 'ok': False, 'error': str(e)}, ensure_ascii=False) + '\n')
        out.flush()


def main():
    try:
        if len(sys.argv) > 1 and sys.argv[1] == 'serve':
            serve()
            return
        raw = sys.stdin.buffer.read().decode('utf-8')
        req = safe_json_loads(raw) if raw.strip() else {}
        result = handle(req)
        sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode('utf-8'))
    except Exception as e:
        sys.stderr.write(f'llp unity_export failed: {e}\n')
        sys.exit(1)


if __name__ == '__main__':
    main()
