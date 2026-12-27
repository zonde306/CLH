#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""AgentX (DMM) UnityFS / MasterMemory resource worker.

Line-delimited JSON protocol over stdin/stdout ('serve') or one-shot ('once').
Only stdout lines of the form {"id":..,"ok":..,"result"/"error":..} belong to the
protocol; stdout produced by UnityPy internals is suppressed.
"""
import contextlib
import io
import json
import os
import struct
import sys
import traceback
import zlib
from collections import OrderedDict

import UnityPy
import msgpack

try:
    import lz4.block as lz4_block
except Exception:
    lz4_block = None

_ENV_CACHE = OrderedDict()
MAX_ENV_CACHE = 8


# ---------------------------------------------------------------------------
# Pure-python LZ4 block fallback (in case lz4 package is missing)
# ---------------------------------------------------------------------------

def lz4_decode_pure(src: bytes, max_out: int = 256 * 1024 * 1024) -> bytes:
    out = bytearray()
    p = 0
    n = len(src)
    while p < n:
        token = src[p]
        p += 1
        lit_len = token >> 4
        if lit_len == 15:
            while True:
                b = src[p]
                p += 1
                lit_len += b
                if b != 255:
                    break
        out.extend(src[p:p + lit_len])
        p += lit_len
        if p >= n:
            break
        offset = src[p] | (src[p + 1] << 8)
        p += 2
        match_len = token & 0xF
        if match_len == 15:
            while True:
                b = src[p]
                p += 1
                match_len += b
                if b != 255:
                    break
        match_len += 4
        if offset == 0 or len(out) < offset:
            raise ValueError('bad lz4 offset')
        pos = len(out) - offset
        for i in range(match_len):
            out.append(out[pos + i])
        if len(out) > max_out:
            raise ValueError('lz4 output too large')
    return bytes(out)


def lz4_decompress(payload: bytes, expected_size: int) -> bytes:
    if lz4_block is not None:
        try:
            return lz4_block.decompress(payload, uncompressed_size=max(expected_size, 1024))
        except Exception:
            pass
    return lz4_decode_pure(payload)


# ---------------------------------------------------------------------------
# MasterMemory (msgpack stream: dirmap map + one msgpack/lz4-ext segment per table)
# ---------------------------------------------------------------------------

def _safe_int(v, default=0):
    try:
        return int(v)
    except (TypeError, ValueError, OverflowError):
        return default


def _lz4_block_pure_exact(src: bytes, max_out: int = 256 * 1024 * 1024):
    out = bytearray()
    p = 0
    n = len(src)
    while p < n:
        token = src[p]
        p += 1
        lit = token >> 4
        if lit == 15:
            while True:
                b = src[p]
                p += 1
                lit += b
                if b != 255:
                    break
        out.extend(src[p:p + lit])
        p += lit
        if p >= n:
            break
        if p + 2 > n:
            break
        offset = src[p] | (src[p + 1] << 8)
        p += 2
        match_len = token & 0xF
        if match_len == 15:
            while True:
                b = src[p]
                p += 1
                match_len += b
                if b != 255:
                    break
        match_len += 4
        if offset == 0 or len(out) < offset:
            raise ValueError('bad lz4 offset')
        pos = len(out) - offset
        for i in range(match_len):
            out.append(out[pos + i])
        if len(out) > max_out:
            raise ValueError('lz4 output too large')
    return bytes(out), p


def decode_ext_payload(d: bytes):
    if not d:
        return None
    ulen = struct.unpack('>I', d[1:5])[0] if (d[0] == 0xd2 and len(d) > 5) else 0
    start = 5 if (d[0] == 0xd2 and ulen > 0) else 0
    if lz4_block is not None:
        try:
            raw = lz4_block.decompress(d[start:], uncompressed_size=ulen or 64 * 1024 * 1024)
            return msgpack.unpackb(raw, raw=False, strict_map_key=False)
        except Exception:
            pass
    raw, _ = _lz4_block_pure_exact(d[start:], max(ulen, 64 * 1024 * 1024))
    return msgpack.unpackb(raw, raw=False, strict_map_key=False)


def parse_mm_database(raw: bytes, keep_names=None):
    unpacker = msgpack.Unpacker(raw=False, strict_map_key=False, max_buffer_size=256 * 1024 * 1024)
    unpacker.feed(raw)
    it = iter(unpacker)
    dirmap = next(it, None)
    if not isinstance(dirmap, dict):
        raise ValueError('MasterMemory stream missing dirmap map')
    names = list(dirmap.keys())
    tables = {}
    for name in names:
        obj = next(it, None)
        if obj is None:
            break
        if keep_names is not None and name not in keep_names:
            continue
        try:
            tables[name] = decode_ext_payload(obj.data) if isinstance(obj, msgpack.ext.ExtType) else obj
        except Exception:
            continue
    return tables, len(names)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def json_default(o):
    if hasattr(o, 'to_unix'):
        try:
            return int(o.to_unix())
        except Exception:
            pass
    if isinstance(o, (bytes, bytearray)):
        return bytes(o).hex()
    return str(o)


def mkdirs(d: str) -> None:
    try:
        os.makedirs(d, exist_ok=True)
    except OSError:
        pass


def read_bytes(p: str) -> bytes:
    try:
        with open(p, 'rb') as f:
            return f.read()
    except OSError as e:
        raise IOError('cannot read %s: %s' % (p, e))


def write_bytes(p: str, data: bytes) -> None:
    mkdirs(os.path.dirname(os.path.abspath(p)))
    try:
        with open(p, 'wb') as f:
            f.write(data)
    except OSError as e:
        raise IOError('cannot write %s: %s' % (p, e))


def write_text(p: str, text: str) -> None:
    mkdirs(os.path.dirname(os.path.abspath(p)))
    try:
        with open(p, 'w', encoding='utf-8', newline='\n') as f:
            f.write(text)
    except OSError as e:
        raise IOError('cannot write %s: %s' % (p, e))


def write_json_text(p: str, obj) -> None:
    try:
        text = json.dumps(obj, ensure_ascii=False, separators=(',', ':'), default=json_default)
    except (TypeError, ValueError) as e:
        raise ValueError('json serialize failed: %s' % e)
    write_text(p, text)


def load_env(path: str):
    key = os.path.abspath(path)
    mtime = os.path.getmtime(key)
    size = os.path.getsize(key)
    ck = (key, size, int(mtime))
    ent = _ENV_CACHE.get(ck)
    if ent is not None:
        _ENV_CACHE.move_to_end(ck)
        return ent
    raw = read_bytes(key)
    pos = raw.find(b'UnityFS')
    if pos < 0:
        raise ValueError('not a Unity bundle (missing UnityFS): ' + key)
    env = UnityPy.load(raw[pos:])
    _ENV_CACHE[ck] = env
    while len(_ENV_CACHE) > MAX_ENV_CACHE:
        _ENV_CACHE.popitem(last=False)
    return env


def text_asset_bytes(o) -> bytes:
    rd = o.get_raw_data()
    nlen = struct.unpack_from('<i', rd, 0)[0]
    p = (4 + nlen + 3) & ~3
    slen = struct.unpack_from('<i', rd, p)[0]
    if 0 <= slen <= len(rd) - p - 4:
        return rd[p + 4:p + 4 + slen]
    tt = o.read_typetree()
    s = tt.get('m_Script', '')
    if isinstance(s, bytes):
        return s
    return s.encode('utf-8', 'surrogatepass') if isinstance(s, str) else bytes(s)


def safe_name(s: str) -> str:
    out = ''.join(c if (c.isalnum() or c in '._-') else '_' for c in s)
    return out[:180] or 'unnamed'


# ---------------------------------------------------------------------------
# Commands
# ---------------------------------------------------------------------------

def cmd_ping(_req):
    return {'ok': True, 'unitypy': getattr(UnityPy, '__version__', '?')}


def cmd_version_info(req):
    raw = read_bytes(req['path'])
    dec = bytes(b ^ (i % 63) for i, b in enumerate(raw))
    try:
        data = json.loads(dec.decode('utf-8-sig'))
    except (UnicodeDecodeError, ValueError) as e:
        raise ValueError('version.json decode failed: %s' % e)
    metas = data.get('assetBundleMetadatas') or {}
    out = req.get('out')
    if out:
        write_json_text(out, data)
    sizes = {k: v.get('fileSizeInMB', 0) for k, v in metas.items() if isinstance(v, dict)}
    hashes = {k: v.get('hash', '') for k, v in metas.items() if isinstance(v, dict)}
    return {'version': data.get('version'), 'bundleCount': len(metas), 'keys': sorted(metas.keys()), 'sizes': sizes, 'hashes': hashes, 'out': out}


def cmd_parse_master(req):
    raw = read_bytes(req['path'])
    dec = zlib.decompress(raw)
    keep = {'character_info', 'only_sex_group_info', 'only_sex_info', 'memory_info', 'character_demo_info'}
    tables, total = parse_mm_database(dec, keep)
    if len(tables.get('character_info', [])) < 1:
        raise RuntimeError('character_info table missing or empty')
    out = req.get('out')
    if out:
        write_json_text(out, {'tables': tables, 'tableCount': total})
    return {'tableCount': total, 'kept': sorted(tables.keys()), 'characters': len(tables.get('character_info', [])), 'out': out}


def cmd_parse_script(req):
    env = load_env(req['ab'])
    avg = []
    lang_jpn = {}
    lang_chs = {}
    names_seen = []
    for o in env.objects:
        if o.type.name != 'TextAsset':
            continue
        nm = o.read().m_Name
        if nm != 'AVGInfo' and not nm.startswith('Lang'):
            continue
        try:
            b = text_asset_bytes(o)
            if not b.startswith(b'x\xda') and b[:1] not in (b'x\x9c', b'x\x01'):
                continue
            tables, _ = parse_mm_database(zlib.decompress(b))
            names_seen.append(nm)
            if 'avg_info' in tables and not avg:
                rows = tables['avg_info']
                if isinstance(rows, list):
                    avg = rows
            if 'translation_info' in tables:
                target = lang_jpn if nm == 'LangJPN' else (lang_chs if nm == 'LangCHS' else None)
                if target is not None:
                    for r in tables['translation_info']:
                        if isinstance(r, dict) and 'NameKey' in r:
                            k = str(r['NameKey'])
                            if k and k not in target:
                                target[k] = str(r.get('Val') or '')
        except Exception as e:
            names_seen.append(nm + ':err:' + str(e)[:40])
    out = req.get('out')
    payload = {'avg': avg, 'langJPN': lang_jpn, 'langCHS': lang_chs}
    if out:
        write_json_text(out, payload)
        return {'avgCount': len(avg), 'jpnCount': len(lang_jpn), 'chsCount': len(lang_chs), 'names': names_seen[:20], 'out': out}
    return payload


def cmd_asset_map(req):
    env = load_env(req['ab'])
    maps = {}
    for o in env.objects:
        if o.type.name != 'MonoBehaviour':
            continue
        try:
            tt = o.read_typetree()
        except Exception:
            continue
        d = tt.get('m_AssetBundleInfoDict') if isinstance(tt, dict) else None
        if not isinstance(d, dict) or 'm_Keys' not in d or 'm_Values' not in d:
            continue
        nm = str(tt.get('m_Name') or ('MB_%d' % o.path_id))
        entry = {}
        for k, v in zip(d.get('m_Keys') or [], d.get('m_Values') or []):
            if not isinstance(v, dict):
                continue
            key = str(k)
            entry[key] = {
                'b': str(v.get('m_BundleName') or '').lower(),
                'a': str(v.get('m_AssetName') or key),
                'p': str(v.get('m_AssetPath') or ''),
            }
        maps[nm] = entry
    out = req.get('out')
    if out:
        write_json_text(out, maps)
    return {'count': len(maps), 'names': sorted(maps.keys()), 'mapCounts': {k: len(v) for k, v in maps.items()}, 'out': out}


def cmd_spine(req):
    env = load_env(req['ab'])
    out_dir = req['outDir']
    mkdirs(out_dir)
    stem_req = str(req.get('stem') or '')

    skels = []
    atlases = []
    texs = {}
    for o in env.objects:
        if o.type.name == 'TextAsset':
            nm = o.read().m_Name
            if nm.endswith('.skel'):
                skels.append((nm, text_asset_bytes(o)))
            elif nm.endswith('.atlas'):
                atlases.append((nm, text_asset_bytes(o)))
        elif o.type.name == 'Texture2D':
            d = o.read()
            texs[d.m_Name] = d

    if not skels or not atlases:
        raise RuntimeError('missing skel/atlas in bundle')

    chosen_skel = None
    if stem_req:
        for nm, b in skels:
            if nm == stem_req + '.skel':
                chosen_skel = (nm, b)
                break
        if chosen_skel is None:
            raise RuntimeError('skel %s.skel not found in bundle (have %s)' % (stem_req, [s[0] for s in skels]))
    else:
        chosen_skel = sorted(skels, key=lambda x: len(x[1]), reverse=True)[0]

    skel_name, skel_bytes = chosen_skel
    stem = skel_name[:-5]
    atl = next((a for a in atlases if a[0][:-6] == stem), None)
    if atl is None:
        raise RuntimeError('atlas %s.atlas not found in bundle' % stem)
    atlas_name, atlas_bytes = atl

    norm_atlas = atlas_bytes.decode('utf-8').replace('\r\n', '\n').replace('\r', '\n')
    blocks = [b for b in norm_atlas.split('\n\n') if b.strip()]
    pages = []
    for b in blocks:
        first = b.strip().split('\n')[0].strip()
        if first and ':' not in first and first.lower().endswith(('.png', '.jpg', '.jpeg')):
            pages.append(first)
    if not pages:
        pages = [stem + '.png']

    skel_file = os.path.join(out_dir, skel_name)
    atlas_file = os.path.join(out_dir, atlas_name)
    write_bytes(skel_file, skel_bytes)
    write_text(atlas_file, norm_atlas)

    lower_tex = {k.lower(): v for k, v in texs.items()}
    used = set()
    page_infos = []
    nonparticle = [(k, d) for k, d in texs.items() if 'particle' not in k.lower()]
    nonparticle.sort(key=lambda kv: kv[1].m_Width * kv[1].m_Height, reverse=True)
    for page in pages:
        base = os.path.splitext(page)[0]
        t = texs.get(base) or lower_tex.get(base.lower())
        if t is None:
            for cand_k, cand_d in nonparticle:
                if cand_k not in used:
                    t = cand_d
                    break
        if t is None:
            raise RuntimeError('no Texture2D found for atlas page ' + page)
        used.add(t.m_Name)
        png_name = page if page.lower().endswith('.png') else (page + '.png')
        png_path = os.path.join(out_dir, png_name)
        t.image.save(png_path, 'PNG')
        page_infos.append({'name': page, 'file': png_name, 'texName': t.m_Name, 'width': t.m_Width, 'height': t.m_Height})

    return {'skel': skel_name, 'atlas': atlas_name, 'skelSize': len(skel_bytes), 'pages': page_infos}


def _audio_ext(data: bytes, sample_name: str) -> str:
    if len(data) >= 12 and data[4:8] == b'ftyp':
        return '.m4a'
    if data[:4] == b'RIFF':
        return '.wav'
    if data[:4] == b'OggS':
        return '.ogg'
    if data[:3] == b'ID3' or (len(data) >= 2 and data[0] == 0xFF and (data[1] & 0xE0) == 0xE0):
        return '.mp3'
    ext = os.path.splitext(sample_name)[1].lower()
    return ext if ext in ('.wav', '.ogg', '.mp3', '.m4a') else '.m4a'


def cmd_audio(req):
    env = load_env(req['ab'])
    out_dir = req['outDir']
    mkdirs(out_dir)
    wanted = list(req.get('names') or [])
    wanted_set = set(wanted)
    wanted_lower = {w.lower() for w in wanted}
    norm_key = lambda s: s.lower().replace('-', '_')
    wanted_norm = {norm_key(w) for w in wanted}
    prefix = (req.get('prefix') or '').lower()
    extract_all = req.get('extractAll', not wanted and not prefix)
    out = []
    for o in env.objects:
        if o.type.name != 'AudioClip':
            continue
        d = o.read()
        nm = d.m_Name or ''
        try:
            samples = d.samples
        except Exception:
            continue
        if not samples:
            continue
        sample_name, data = next(iter(samples.items()))
        clip_key = os.path.splitext(os.path.basename(sample_name))[0]
        ok = extract_all
        if nm in wanted_set or nm.lower() in wanted_lower or clip_key in wanted_set or clip_key.lower() in wanted_lower:
            ok = True
        if not ok and norm_key(nm) in wanted_norm or norm_key(clip_key) in wanted_norm:
            ok = True
        if not ok and prefix and (nm.lower().startswith(prefix) or clip_key.lower().startswith(prefix)):
            ok = True
        if not ok:
            continue
        ext = _audio_ext(data, sample_name)
        fname = safe_name(nm or clip_key) + ext
        fpath = os.path.join(out_dir, fname)
        if not os.path.exists(fpath) or os.path.getsize(fpath) != len(data):
            write_bytes(fpath, data)
        out.append({'name': nm, 'key': clip_key, 'file': fname, 'size': len(data), 'ext': ext})
    if wanted_set:
        rank = {w: i for i, w in enumerate(wanted)}
        out.sort(key=lambda x: rank.get(x['name'], 999999))
    return {'clips': out, 'count': len(out)}


def cmd_image(req):
    env = load_env(req['ab'])
    out_dir = req['outDir']
    mkdirs(out_dir)
    wanted = list(req.get('names') or [])
    wanted_set = set(wanted)
    wanted_lower = {w.lower() for w in wanted}
    prefix = (req.get('prefix') or '').lower()
    max_size = _safe_int(req.get('maxSize') or 0)
    out = []
    for o in env.objects:
        if o.type.name != 'Texture2D':
            continue
        d = o.read()
        nm = d.m_Name or ''
        match = False
        if wanted_set and nm in wanted_set:
            match = True
        elif wanted_lower and nm.lower() in wanted_lower:
            match = True
        elif prefix and nm.lower().startswith(prefix):
            match = True
        elif not wanted_set and not prefix:
            match = True
        if not match:
            continue
        try:
            img = d.image
        except Exception:
            continue
        if max_size and (img.width > max_size or img.height > max_size):
            img.thumbnail((max_size, max_size))
        fname = safe_name(nm) + '.png'
        fpath = os.path.join(out_dir, fname)
        img.save(fpath, 'PNG')
        out.append({'name': nm, 'file': fname, 'width': img.width, 'height': img.height})
    if wanted_set:
        rank = {w.lower(): i for i, w in enumerate(wanted)}
        out.sort(key=lambda x: rank.get(x['name'].lower(), 999999))
    return {'images': out, 'count': len(out)}


def cmd_video(req):
    env = load_env(req['ab'])
    out_dir = req['outDir']
    mkdirs(out_dir)
    wanted = list(req.get('names') or [])
    wanted_set = set(wanted)
    wanted_lower = {w.lower() for w in wanted}
    prefix = (req.get('prefix') or '').lower()
    out = []
    for o in env.objects:
        if o.type.name != 'TextAsset':
            continue
        nm = o.read().m_Name or ''
        ok = False
        if nm in wanted_set or nm.lower() in wanted_lower:
            ok = True
        elif prefix and nm.lower().startswith(prefix):
            ok = True
        if not ok:
            continue
        data = text_asset_bytes(o)
        if len(data) >= 4 and data[:4] == b'\x1a\x45\xdf\xa3':
            ext = '.webm'
        elif len(data) >= 12 and data[4:8] == b'ftyp':
            ext = '.mp4'
        else:
            # srt / vtt subtitle text or unknown binary
            base_ext = os.path.splitext(nm)[1].lower()
            ext = base_ext if base_ext in ('.srt', '.vtt') else '.bin'
        fname = safe_name(nm) + ext
        fpath = os.path.join(out_dir, fname)
        if not os.path.exists(fpath) or os.path.getsize(fpath) != len(data):
            write_bytes(fpath, data)
        out.append({'name': nm, 'file': fname, 'size': len(data), 'ext': ext})
    return {'videos': out, 'count': len(out)}


COMMANDS = {
    'ping': cmd_ping,
    'versionInfo': cmd_version_info,
    'parseMaster': cmd_parse_master,
    'parseScript': cmd_parse_script,
    'assetMap': cmd_asset_map,
    'spine': cmd_spine,
    'audio': cmd_audio,
    'image': cmd_image,
    'video': cmd_video,
}


def handle(req):
    cmd = req.get('cmd')
    fn = COMMANDS.get(cmd)
    if not fn:
        raise ValueError('unknown command: %s' % cmd)
    return fn(req)


def main():
    if hasattr(sys.stdout, 'reconfigure'):
        getattr(sys.stdout, 'reconfigure')(encoding='utf-8', errors='replace')
    if hasattr(sys.stderr, 'reconfigure'):
        getattr(sys.stderr, 'reconfigure')(encoding='utf-8', errors='replace')
    mode = sys.argv[1] if len(sys.argv) > 1 else 'serve'
    if mode == 'once':
        try:
            req = json.loads(sys.argv[2])
        except ValueError as e:
            raise SystemExit('bad argv json: %s' % e)
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                r = handle(req)
            res = {'ok': True, 'result': r}
        except Exception as e:
            traceback.print_exc(file=sys.stderr)
            res = {'ok': False, 'error': '%s: %s' % (type(e).__name__, e)}
        print(json.dumps(res, ensure_ascii=False, default=json_default))
        sys.exit(0 if res['ok'] else 1)
    real_stdout = sys.stdout
    inp = sys.stdin
    while True:
        line = inp.readline()
        if not line:
            break
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception as e:
            real_stdout.write(json.dumps({'id': None, 'ok': False, 'error': 'bad json: %s' % e}) + '\n')
            real_stdout.flush()
            continue
        rid = req.get('id')
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                result = handle(req)
            resp = {'id': rid, 'ok': True, 'result': result}
        except Exception as e:
            traceback.print_exc(file=sys.stderr)
            resp = {'id': rid, 'ok': False, 'error': '%s: %s' % (type(e).__name__, e)}
        out_line = json.dumps(resp, ensure_ascii=False, separators=(',', ':'), default=json_default) + '\n'
        real_stdout.write(out_line)
        real_stdout.flush()


if __name__ == '__main__':
    main()
