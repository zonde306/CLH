"""ZoneNova asset/table worker (UnityPy + AES + LZ4 + MessagePack).

Usage:
  python unity_export.py serve            # persistent line-JSON worker on stdio
  python unity_export.py once '<json>'    # run one command and print JSON result

Bundle format: outer `UtS` header (variable length), inner standard `UnityFS`
starting at raw.find(b'UnityFS'). Spine assets are Spine 4.1 binary + .atlas;
AudioClips are AAC m4a directly accessible via AudioClip.samples.
"""
import hashlib
import io
import json
import os
import struct
import sys
import traceback
from collections import OrderedDict

import contextlib
import UnityPy
import UnityPy.config as unity_config
unity_config.FALLBACK_UNITY_VERSION = '2022.3.0f1'

from Crypto.Cipher import AES
import msgpack
try:
    import lz4.block as lz4_block
except Exception:  # pragma: no cover
    lz4_block = None

AES_SALT = bytes([0x93, 0x83, 0x33, 0x72])
MD_PASSWORD = 'zVGyaQ6h9tLzqiD5HJQF'

# ---------------------------------------------------------------------------
# Crypto & MasterMemory container
# ---------------------------------------------------------------------------

def pdb_bytes(password: str, salt: bytes = AES_SALT, n: int = 48) -> bytes:
    """.NET PasswordDeriveBytes(SHA1, 100 iterations): 99 rounds of base SHA1,
    then SHA1(ascii(index) + bv) blocks with empty prefix for index 0."""
    bv = hashlib.sha1(password.encode('utf-8') + salt).digest()
    for _ in range(98):
        bv = hashlib.sha1(bv).digest()
    stream = bytearray()
    i = 0
    while len(stream) < n:
        p = b'' if i == 0 else str(i).encode('ascii')
        stream += hashlib.sha1(p + bv).digest()
        i += 1
    return bytes(stream[:n])


def aes_decrypt_pkcs7(data: bytes, password: str) -> bytes:
    kb = pdb_bytes(password)
    pt = AES.new(kb[:32], AES.MODE_CBC, kb[32:48]).decrypt(data)
    pad = pt[-1]
    if 1 <= pad <= 16 and pt[-pad:] == bytes([pad]) * pad:
        return pt[:-pad]
    return pt


def lz4_decode_pure(src: bytes, max_out: int = 200 * 1024 * 1024) -> bytes:
    ip, n, out = 0, len(src), bytearray()
    while ip < n:
        token = src[ip]
        ip += 1
        lit_len = token >> 4
        if lit_len == 15:
            while ip < n:
                b = src[ip]
                ip += 1
                lit_len += b
                if b != 255:
                    break
        out += src[ip:ip + lit_len]
        ip += lit_len
        if ip >= n:
            return bytes(out)
        off = src[ip] | (src[ip + 1] << 8)
        ip += 2
        mlen = (token & 0xF) + 4
        if (token & 0xF) == 15:
            while ip < n:
                b = src[ip]
                ip += 1
                mlen += b
                if b != 255:
                    break
        start = len(out) - off
        if start < 0:
            raise ValueError('lz4 offset underflow')
        for i in range(mlen):
            out.append(out[start + i])
            if len(out) > max_out:
                raise ValueError('lz4 output limit exceeded')
    return bytes(out)


def lz4_decompress(payload: bytes, expected_size: int) -> bytes:
    if lz4_block is not None:
        try:
            return lz4_block.decompress(payload, uncompressed_size=max(expected_size, 1024))
        except Exception:
            pass
    return lz4_decode_pure(payload)


def _read_str(buf: bytes, p: int):
    b = buf[p]
    if 0xA0 <= b <= 0xBF:
        n = b & 0x1F
        p += 1
    elif b == 0xD9:
        n = buf[p + 1]
        p += 2
    elif b == 0xDA:
        n = struct.unpack('>H', buf[p + 1:p + 3])[0]
        p += 3
    elif b == 0xDB:
        n = struct.unpack('>I', buf[p + 1:p + 5])[0]
        p += 5
    else:
        raise ValueError('not str %#x at %d' % (b, p))
    s = buf[p:p + n].decode('utf-8')
    return s, p + n


def _read_u32(buf: bytes, p: int):
    b = buf[p]
    if b <= 0x7F:
        return b, p + 1
    if b == 0xCC:
        return buf[p + 1], p + 2
    if b == 0xCD:
        return struct.unpack('>H', buf[p + 1:p + 3])[0], p + 3
    if b in (0xCE, 0xD2):
        return struct.unpack('>I', buf[p + 1:p + 5])[0], p + 5
    raise ValueError('not int %#x at %d' % (b, p))


def _read_pair(buf: bytes, p: int):
    s, p = _read_str(buf, p)
    b = buf[p]
    if 0x90 <= b <= 0x9F and (b & 0xF) == 2:
        p += 1
    elif b == 0xDC:
        p += 3
    else:
        raise ValueError('bad pair array header')
    off, p = _read_u32(buf, p)
    sz, p = _read_u32(buf, p)
    return s, (off, sz), p


def _decode_segment(seg: bytes):
    if not seg:
        return None
    b0 = seg[0]
    ps = 3 if b0 == 0xC7 else (4 if b0 == 0xC8 else (6 if b0 == 0xC9 else None))
    if ps is not None and len(seg) > ps + 5 and seg[ps] == 0xD2:
        ulen = struct.unpack('>I', seg[ps + 1:ps + 5])[0]
        try:
            raw = lz4_decompress(seg[ps + 5:], ulen)
            return msgpack.unpackb(raw, raw=False, strict_map_key=False)
        except Exception:
            pass
    try:
        return msgpack.unpackb(seg, raw=False, strict_map_key=False)
    except Exception:
        try:
            return msgpack.unpackb(seg, raw=False, strict_map_key=False, max_buffer_size=64 * 1024 * 1024)
        except Exception:
            return None


def parse_mm_database(raw: bytes, keep_names=None):
    """Parse MasterMemory binary: magic + contiguous [tableName, [off, size]] pairs
    followed by LZ4-ext / msgpack segments at data_start."""
    best = None
    for k in range(0, 256):
        pos = k
        pairs = []
        try:
            while pos < len(raw) and len(pairs) < 1000:
                s, v, npos = _read_pair(raw, pos)
                if not s.isprintable() or len(s) < 2 or not s.isascii():
                    break
                pairs.append((s, v))
                pos = npos
        except Exception:
            pass
        if len(pairs) < 2:
            continue
        contig = all(pairs[i][1][0] + pairs[i][1][1] == pairs[i + 1][1][0]
                     for i in range(len(pairs) - 1))
        if not contig:
            continue
        # data_start is idx_end (or within a small header pad window)
        cand_ds = None
        for ds_cand in range(pos, min(pos + 128, len(raw) - 8)):
            ok = 0
            for nm, (off, sz) in pairs[:8]:
                p = ds_cand + off
                if p < len(raw) and (raw[p] in (0xC7, 0xC8, 0xC9, 0xDC, 0xDD) or 0x90 <= raw[p] <= 0x9F):
                    ok += 1
            if ok >= min(len(pairs), 6):
                cand_ds = ds_cand
                break
        if cand_ds is None:
            cand_ds = pos
        best = (pairs, cand_ds)
        break
    if best is None:
        # AVG database variant: first pair's string header overlaps the 8-byte magic.
        marker = raw.find(b'avg_view_info')
        if marker >= 1:
            try:
                s1, v1, npos = _read_pair(raw, marker - 1)
                cand_pairs = [('translation_ds', (0, v1[0])), (s1, v1)]
                return _parse_pairs(raw, keep_names, cand_pairs, npos)
            except Exception:
                pass
        raise ValueError('no MasterMemory table index found')
    pairs, ds = best
    return _parse_pairs(raw, keep_names, pairs, ds)


def _parse_pairs(raw: bytes, keep_names, pairs, ds: int):
    tables = {}
    for name, (off, sz) in pairs:
        if keep_names is not None and name not in keep_names:
            continue
        obj = _decode_segment(raw[ds + off:ds + off + sz])
        if obj is not None:
            tables[name] = obj
    return tables, len(pairs)


def json_default(o):
    if hasattr(o, 'to_unix'):
        try:
            return int(o.to_unix())
        except Exception:
            pass
    if isinstance(o, (bytes, bytearray)):
        return bytes(o).hex()
    return str(o)


# ---------------------------------------------------------------------------
# Bundle loading helpers
# ---------------------------------------------------------------------------

_ENV_CACHE = OrderedDict()
MAX_ENV_CACHE = 8


def read_bytes(p: str) -> bytes:
    try:
        with open(p, 'rb') as f:
            return f.read()
    except OSError as e:
        raise RuntimeError('read failed: %s (%s)' % (p, e))


def write_bytes(p: str, data: bytes) -> None:
    try:
        with open(p, 'wb') as f:
            f.write(data)
    except OSError as e:
        raise RuntimeError('write failed: %s (%s)' % (p, e))


def write_json_text(p: str, obj) -> None:
    try:
        with open(p, 'w', encoding='utf-8') as f:
            json.dump(obj, f, ensure_ascii=False, separators=(',', ':'), default=json_default)
    except OSError as e:
        raise RuntimeError('write json failed: %s (%s)' % (p, e))


def mkdirs(d: str) -> None:
    try:
        os.makedirs(d, exist_ok=True)
    except OSError as e:
        raise RuntimeError('makedirs failed: %s (%s)' % (d, e))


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
    if slen < 0 or p + 4 + slen > len(rd):
        # fallback to UnityPy m_Script utf8 roundtrip if layout differs
        tt = o.read_typetree()
        s = tt.get('m_Script', '')
        return s.encode('utf-8', 'surrogatepass') if isinstance(s, str) else bytes(s)
    return rd[p + 4:p + 4 + slen]


def safe_name(s: str) -> str:
    return ''.join(c if (c.isalnum() or c in '._-') else '_' for c in s)


def rel_out(out_dir: str, path: str) -> str:
    return os.path.relpath(path, out_dir).replace('\\', '/')


# ---------------------------------------------------------------------------
# Commands
# ---------------------------------------------------------------------------

def cmd_ping(_req):
    return {'ok': True, 'unitypy': getattr(UnityPy, '__version__', '?')}


def cmd_parse_md(req):
    raw = read_bytes(req['path'])
    keep = {
        'translation_ds', 'translation_ui', 'translation_uilabel',
        'character_data_info', 'character_story_info', 'character_dialogue_info',
        'character_nsfw_setting_info', 'codex_avg_chapter_info', 'global_variable_info',
    }
    errors = []
    for pw in [req.get('password') or MD_PASSWORD, 'Fikv88qzPb', MD_PASSWORD]:
        try:
            dec = aes_decrypt_pkcs7(raw, pw)
            tables, total = parse_mm_database(dec, keep)
            if len(tables.get('translation_ds', [])) > 1000:
                out = req['out']
                write_json_text(out, {'tables': tables, 'tableCount': total, 'password': pw})
                return {'tableCount': total, 'kept': sorted(tables.keys()), 'out': out}
        except Exception as e:
            errors.append('%s: %s' % (pw, str(e)))
    raise RuntimeError('failed to decrypt/parse master-data: ' + '; '.join(errors))


def cmd_parse_avg(req):
    env = load_env(req['ab'])
    enc = None
    for o in env.objects:
        if o.type.name == 'TextAsset':
            b = text_asset_bytes(o)
            if len(b) > 1000000:
                enc = b
                break
    if enc is None:
        raise RuntimeError('avg-master-data TextAsset not found in bundle')
    dec = aes_decrypt_pkcs7(enc, MD_PASSWORD)
    tables, total = parse_mm_database(dec)
    # Find AVG view table and AVG translation table by content shape.
    view = None
    trans = None
    for name, rows in tables.items():
        if not isinstance(rows, list) or not rows:
            continue
        r0 = rows[0]
        if isinstance(r0, list) and len(r0) >= 17 and isinstance(r0[0], int) and isinstance(r0[1], int):
            if view is None or len(rows) > len(view):
                view = rows
        if isinstance(r0, list) and len(r0) >= 5 and isinstance(r0[0], str) and str(r0[0]).startswith('AVG'):
            if trans is None or len(rows) > len(trans):
                trans = rows
    if view is None or trans is None:
        # known fallback positions if layout slightly differs
        for name, rows in tables.items():
            if isinstance(rows, list) and rows and isinstance(rows[0], list) and len(rows[0]) >= 17 and view is None:
                view = rows
            if isinstance(rows, list) and rows and isinstance(rows[0], list) and len(rows[0]) >= 5 and isinstance(rows[0][0], str) and 'AVGDES' in ''.join(str(x[0]) for x in rows[:20]) and trans is None:
                trans = rows
    if view is None or trans is None:
        raise RuntimeError('could not locate avg_view_info or AVG translation table in %s' % list(tables.keys()))
    out = req['out']
    write_json_text(out, {'viewInfo': view, 'translations': trans})
    return {'viewRows': len(view), 'transRows': len(trans), 'out': out}


def cmd_parse_icg(req):
    env = load_env(req['ab'])
    items = []
    for o in env.objects:
        if o.type.name != 'MonoBehaviour':
            continue
        tt = o.read_typetree()
        if 'm_InfoId' not in tt or 'States' not in tt:
            continue
        clean = {k: v for k, v in tt.items() if not k.startswith('m_') or k in ('m_Name', 'm_InfoId')}
        clean['infoId'] = tt['m_InfoId']
        items.append(clean)
    items.sort(key=lambda x: (x.get('m_InfoId', 0), x.get('CGIndex', 0)))
    out = req['out']
    write_json_text(out, items)
    return {'count': len(items), 'out': out}


def cmd_asset_map(req):
    env = load_env(req['ab'])
    mapping = {}
    for o in env.objects:
        if o.type.name != 'MonoBehaviour':
            continue
        tt = o.read_typetree()
        lst = tt.get('m_AssetBundleInfoList')
        if isinstance(lst, list):
            for it in lst:
                k = it.get('m_AssetName')
                v = it.get('m_BundleName')
                if k and v:
                    mapping[k] = v
    out = req.get('out')
    if out:
        write_json_text(out, mapping)
    return {'count': len(mapping), 'map': mapping, 'out': out}


def cmd_version_info(req):
    raw = read_bytes(req['path'])
    dec = bytes(b ^ (i % 63) for i, b in enumerate(raw))
    try:
        data = json.loads(dec.decode('utf-8-sig'))
    except (ValueError, UnicodeDecodeError) as e:
        raise RuntimeError('version.json decode failed: %s' % e)
    out = req.get('out')
    if out:
        write_json_text(out, data)
    metas = data.get('assetBundleMetadatas') or {}
    return {'version': data.get('version'), 'bundleCount': len(metas), 'keys': sorted(metas.keys()) if req.get('includeKeys', True) else [], 'out': out}


def cmd_spine(req):
    env = load_env(req['ab'])
    out_dir = req['outDir']
    mkdirs(out_dir)
    skels = []
    atlases = []
    texs = {}
    for o in env.objects:
        if o.type.name == 'TextAsset':
            tt = o.read_typetree()
            nm = tt.get('m_Name', '')
            if nm.endswith('.skel'):
                skels.append((nm, text_asset_bytes(o)))
            elif nm.endswith('.atlas'):
                atlases.append((nm, text_asset_bytes(o)))
        elif o.type.name == 'Texture2D':
            d = o.read()
            texs[d.m_Name] = d
    if not skels or not atlases:
        raise RuntimeError('missing skel/atlas in bundle')
    skel_name, skel_bytes = sorted(skels, key=lambda x: len(x[1]), reverse=True)[0]
    # Prefer atlas matching skel stem, else largest.
    stem = skel_name[:-5]
    atl = next((a for a in atlases if a[0][:-6] == stem), None) or sorted(atlases, key=lambda x: len(x[1]), reverse=True)[0]
    atlas_name, atlas_bytes = atl

    # Parse page names from atlas text (first non-indented line per block without ':').
    atlas_text = atlas_bytes.decode('utf-8')
    norm_atlas = atlas_text.replace('\r\n', '\n').replace('\r', '\n')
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
    try:
        with open(atlas_file, 'w', encoding='utf-8', newline='\n') as f:
            f.write(norm_atlas)
    except OSError as e:
        raise RuntimeError('write atlas failed: %s' % e)

    # Match atlas page name to Texture2D name (strip extension; case-insensitive fallback).
    lower_tex = {k.lower(): v for k, v in texs.items()}
    used = set()
    page_infos = []
    nonparticle = [(k, d) for k, d in texs.items() if 'particle' not in k.lower() and 'arcane' not in k.lower()]
    nonparticle.sort(key=lambda kv: kv[1].m_Width * kv[1].m_Height, reverse=True)
    for idx, page in enumerate(pages):
        base = os.path.splitext(page)[0]
        t = texs.get(base) or lower_tex.get(base.lower())
        if t is None:
            for cand_k, cand_d in nonparticle:
                if cand_k not in used:
                    t = cand_d
                    break
        if t is None and nonparticle:
            t = nonparticle[0][1]
        if t is None:
            raise RuntimeError('no Texture2D found for atlas page ' + page)
        used.add(t.m_Name)
        # Keep page filename exactly matching atlas page reference for TextureAtlas loader.
        png_name = page if page.lower().endswith('.png') else (page + '.png')
        png_path = os.path.join(out_dir, png_name)
        try:
            t.image.save(png_path, 'PNG')
        except OSError as e:
            raise RuntimeError('save png failed: %s' % e)
        page_infos.append({'name': page, 'file': png_name, 'texName': t.m_Name, 'width': t.m_Width, 'height': t.m_Height})

    return {
        'skel': skel_name,
        'atlas': atlas_name,
        'skelSize': len(skel_bytes),
        'atlasNameInFile': atlas_name[:-6],
        'pages': page_infos,
        'dirRel': req.get('relBase', ''),
    }


def cmd_audio(req):
    env = load_env(req['ab'])
    out_dir = req['outDir']
    mkdirs(out_dir)
    wanted = set(req.get('names') or [])
    wanted_lower = {w.lower() for w in wanted}
    prefix = (req.get('prefix') or '').lower()
    extract_all = req.get('extractAll', not wanted)
    out = []
    for o in env.objects:
        if o.type.name != 'AudioClip':
            continue
        d = o.read()
        nm = d.m_Name or ''
        if not extract_all:
            if nm not in wanted and nm.lower() not in wanted_lower:
                # also match by stem of sample filename below if needed
                pass
        try:
            samples = d.samples
        except Exception:
            continue
        if not samples:
            continue
        sample_name, data = next(iter(samples.items()))
        clip_key = os.path.splitext(os.path.basename(sample_name))[0]
        ok = extract_all or nm in wanted or nm.lower() in wanted_lower or clip_key in wanted or clip_key.lower() in wanted_lower
        if not ok and prefix and (nm.lower().startswith(prefix) or clip_key.lower().startswith(prefix)):
            ok = True
        if not ok:
            continue
        fname = safe_name(nm or clip_key) + '.m4a'
        fpath = os.path.join(out_dir, fname)
        if not os.path.exists(fpath) or os.path.getsize(fpath) != len(data):
            write_bytes(fpath, data)
        out.append({'name': nm, 'key': clip_key, 'file': fname, 'size': len(data)})
    return {'clips': out, 'count': len(out)}


def cmd_image(req):
    env = load_env(req['ab'])
    out_dir = req['outDir']
    mkdirs(out_dir)
    wanted = list(req.get('names') or [])
    wanted_set = set(wanted)
    wanted_lower = {w.lower() for w in wanted}
    prefix = (req.get('prefix') or '').lower()
    max_size = int(req.get('maxSize') or 0)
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
        try:
            img.save(fpath, 'PNG')
        except OSError as e:
            raise RuntimeError('save png failed: %s' % e)
        out.append({'name': nm, 'file': fname, 'width': img.width, 'height': img.height})
    # Order by wanted priority if names given
    if wanted_set:
        rank = {w: i for i, w in enumerate(wanted)}
        out.sort(key=lambda x: rank.get(x['name'], 999999))
    return {'images': out, 'count': len(out)}


COMMANDS = {
    'ping': cmd_ping,
    'parseMd': cmd_parse_md,
    'parseAvg': cmd_parse_avg,
    'parseIcg': cmd_parse_icg,
    'assetMap': cmd_asset_map,
    'versionInfo': cmd_version_info,
    'spine': cmd_spine,
    'audio': cmd_audio,
    'image': cmd_image,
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
            print(json.dumps({'ok': False, 'error': 'bad json: %s' % e}))
            sys.exit(1)
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                r = handle(req)
            res = {'ok': True, 'result': r}
        except Exception as e:
            traceback.print_exc(file=sys.stderr)
            res = {'ok': False, 'error': '%s: %s' % (type(e).__name__, e)}
        print(json.dumps(res, ensure_ascii=False, default=json_default))
        sys.exit(0 if res['ok'] else 1)
    # serve loop: silence stdout during UnityPy reads so protocol stays clean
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
