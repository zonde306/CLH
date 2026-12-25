# -*- coding: utf-8 -*-
"""STELLAR IDOL PROJECT (siprj) UnityFS / Live2D / audio / texture exporter.

Bundle files on CDN are standard uncompressed UnityFS archives with a random
number of padding bytes prepended (and a dummy `0.0.0` version string). Each
embedded archive stores its byte length as a big-endian u64 at header offset 24.
We locate the offset `i` where `read_u64be(raw[i+24:i+32]) == len(raw) - i` and
hand `raw[i:i+len]` straight to UnityPy (with FALLBACK_UNITY_VERSION set).
"""
import io
import json
import os
import re
import struct
import sys
import warnings
from collections import OrderedDict
from pathlib import Path

warnings.filterwarnings('ignore')
import UnityPy
import UnityPy.config

UnityPy.config.FALLBACK_UNITY_VERSION = '2022.3.44f1'

MAGIC = b'UnityFS\x00'
ZERO_WIDTH = dict.fromkeys(map(ord, '​‌‍﻿'), None)


def clean_rel(p: str) -> str:
    p = str(p or '').translate(ZERO_WIDTH).replace('\\', '/')
    parts = [seg for seg in p.split('/') if seg and seg not in ('.', '..') and not re.match(r'^[A-Za-z]:$', seg)]
    return '/'.join(parts)


def save_png(img, path: Path):
    buf = io.BytesIO()
    img.save(buf, format='PNG')
    write_bytes(path, buf.getvalue())


def write_bytes(path: Path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + f'.tmp{os.getpid()}')
    with open(tmp, 'wb') as f:
        f.write(bytes(data))
    os.replace(tmp, path)


def strip_unityfs(raw: bytes) -> bytes:
    pos = 0
    first = -1
    while True:
        i = raw.find(MAGIC, pos)
        if i < 0:
            break
        if first < 0:
            first = i
        if i + 32 <= len(raw):
            msz = struct.unpack_from('>Q', raw, i + 24)[0]
            if msz >= 32 and i + msz == len(raw):
                return raw[i:i + msz]
        pos = i + 7
    if first >= 0 and first + 32 <= len(raw):
        msz = struct.unpack_from('>Q', raw, first + 24)[0]
        if 32 <= msz <= len(raw) - first:
            return raw[first:first + msz]
    raise ValueError('no valid UnityFS header found in bundle')


_ENV_CACHE = OrderedDict()
_CACHE_MAX = 24


def load_env(paths):
    key = tuple(sorted(str(Path(p).resolve()) for p in paths if p and Path(p).exists()))
    if not key:
        raise ValueError('bundle file list is empty')
    if len(key) == 1:
        p = Path(key[0])
        st = p.stat()
        ck = ('one', str(p), st.st_mtime_ns, st.st_size)
        hit = _ENV_CACHE.get(ck)
        if hit is not None:
            _ENV_CACHE.move_to_end(ck)
            return hit
        env = UnityPy.load(strip_unityfs(p.read_bytes()))
        _ENV_CACHE[ck] = env
        while len(_ENV_CACHE) > _CACHE_MAX:
            _ENV_CACHE.popitem(last=False)
        return env
    bodies = [strip_unityfs(Path(p).read_bytes()) for p in key]
    return UnityPy.load(*bodies)


def text_bytes(ta_obj):
    ta = ta_obj.read()
    s = ta.m_Script
    if isinstance(s, bytes):
        return ta.m_Name, s
    try:
        b = s.encode('latin1')
    except UnicodeEncodeError:
        b = s.encode('utf-8', errors='surrogateescape')
    return ta.m_Name, b


def read_typetree(obj):
    try:
        return obj.read_typetree()
    except Exception:
        return obj.parse_as_dict()


def stem_of(key: str) -> str:
    base = key.replace('\\', '/').rsplit('/', 1)[-1]
    if base.endswith('.prefab'):
        return base[:-7]
    dot = base.rfind('.')
    return base[:dot] if dot > 0 else base


def export_image(item, env):
    target = item.get('stem') or stem_of(item['key'])
    t_low = target.lower()
    sprite_fallback = None
    for obj in env.objects:
        if obj.type.name != 'Texture2D':
            continue
        tex = obj.read()
        name = str(tex.m_Name or '')
        if name == target:
            out = Path(item['outPath'])
            save_png(tex.image, out)
            return {'key': item['key'], 'ok': True, 'file': item['relBase'] + out.name}
        if name.lower() == t_low and sprite_fallback is None:
            sprite_fallback = tex
    if sprite_fallback is not None:
        out = Path(item['outPath'])
        save_png(sprite_fallback.image, out)
        return {'key': item['key'], 'ok': True, 'file': item['relBase'] + out.name}
    raise ValueError(f'Texture2D not found: {target}')


def export_audio(item, env):
    target = item.get('stem') or stem_of(item['key'])
    t_low = target.lower()
    chosen = None
    for obj in env.objects:
        if obj.type.name != 'AudioClip':
            continue
        clip = obj.read()
        name = str(clip.m_Name or '')
        if name == target:
            chosen = clip
            break
        if name.lower() == t_low and chosen is None:
            chosen = clip
    if chosen is None:
        raise ValueError(f'AudioClip not found: {target}')
    samples = chosen.samples or {}
    blob = None
    for data in samples.values():
        b = data if isinstance(data, (bytes, bytearray)) else bytes(data)
        if len(b) > (len(blob) if blob else 0):
            blob = b
    if not blob:
        raise ValueError(f'AudioClip has no samples: {target}')
    if blob[:4] == b'OggS':
        ext = '.ogg'
    elif blob[4:8] == b'ftyp':
        ext = '.m4a'
    elif blob[:4] == b'RIFF':
        ext = '.wav'
    else:
        ext = '.m4a'
    out = Path(item['outBase'] + ext)
    write_bytes(out, blob)
    return {'key': item['key'], 'ok': True, 'file': item['relBase'] + out.name, 'bytes': len(blob)}


def export_l2d(item, env):
    out_dir = Path(item['outDir'])
    rel_base = item['relBase']  # e.g. 'live2d/<hash>/'
    complete = out_dir / '.complete.json'
    if complete.exists():
        complete.unlink()

    texts = {}
    exp_mbs = {}
    textures = {}
    moc_bytes = None
    for obj in env.objects:
        tname = obj.type.name
        try:
            if tname == 'TextAsset':
                nm, b = text_bytes(obj)
                # Strip zero-width spaces that Unity content sometimes contains.
                nm_clean = nm.translate(ZERO_WIDTH).strip()
                texts[nm_clean] = b
            elif tname == 'Texture2D':
                tex = obj.read()
                textures[str(tex.m_Name or '').strip()] = tex
            elif tname == 'MonoBehaviour':
                d = read_typetree(obj)
                if isinstance(d, dict):
                    bval = d.get('_bytes')
                    if moc_bytes is None and isinstance(bval, (list, bytes, bytearray)):
                        bb = bytes(bval)
                        if bb[:4] == b'MOC3' and len(bb) > 64:
                            moc_bytes = bb
                    if d.get('Type') == 'Live2D Expression' and 'Parameters' in d:
                        nm = str(d.get('Name') or '').strip()
                        # Also derive the asset name from any name keys Unity uses.
                        exp_mbs[nm] = d
        except Exception:
            continue

    model3_names = [nm for nm in texts if nm.endswith('.model3') or nm.endswith('.model3.json')]
    if not model3_names:
        raise ValueError('model3 TextAsset not found in bundles')
    # Prefer the model3 matching the prefab stem, otherwise shortest name.
    want_stem = (item.get('stem') or '').strip()
    model3_names.sort(key=lambda n: (0 if n.startswith(want_stem) else 1, len(n)))
    m3_name = model3_names[0]
    m3 = json.loads(texts[m3_name].decode('utf-8-sig'))
    fr = m3.setdefault('FileReferences', {})
    if isinstance(fr, list):
        # Some versions serialize FileReferences oddly; normalize if dict expected.
        raise ValueError('unexpected FileReferences layout')

    referenced = set()
    expressions_out = []

    def write_ref(rel_path: str, kind: str = ''):
        clean = clean_rel(rel_path)
        if not clean:
            return
        base = clean.rsplit('/', 1)[-1]
        asset_name = base[:-5] if base.endswith('.json') else base
        if asset_name in texts:
            b = texts[asset_name]
            if base.endswith('.json'):
                # Re-encode cleanly as UTF-8 JSON so browsers always parse it.
                b = json.dumps(json.loads(b.decode('utf-8-sig')), ensure_ascii=False).encode('utf-8')
            write_bytes(out_dir / clean, b)
            referenced.add(asset_name)
            return True
        # Expression fallback from serialized MonoBehaviour.
        exp_stem = asset_name[:-5] if asset_name.endswith('.exp3') else asset_name
        if exp_stem in exp_mbs:
            write_bytes(out_dir / clean, json.dumps(exp_mbs[exp_stem], ensure_ascii=False).encode('utf-8'))
            return True
        return False

    # Moc
    moc_rel = clean_rel(fr.get('Moc') or f'{stem_of(item["key"])}.moc3')
    if not moc_bytes:
        raise ValueError('MOC3 binary not found in bundles')
    write_bytes(out_dir / moc_rel, moc_bytes)
    referenced.add(moc_rel.rsplit('/', 1)[-1])
    fr['Moc'] = moc_rel

    # Textures
    new_textures = []
    for t_rel in fr.get('Textures') or []:
        clean = clean_rel(t_rel)
        tbase = clean.rsplit('/', 1)[-1]
        tstem = tbase[:-4] if tbase.lower().endswith('.png') else tbase
        tex = textures.get(tstem) or textures.get(tstem.lower())
        if tex is None:
            # case-insensitive scan
            for k, v in textures.items():
                if k.lower() == tstem.lower():
                    tex = v
                    break
        if tex is not None:
            save_png(tex.image, out_dir / clean)
        new_textures.append(clean)
    fr['Textures'] = new_textures

    # Generic recursive walker for all other FileReferences entries
    # (Expressions, Motions, Physics, Pose, DisplayInfo, Userdata, etc.)
    def walk(obj):
        if isinstance(obj, str):
            if obj.lower().endswith(('.json', '.physics3', '.pose3', '.cdi3')):
                write_ref(obj)
        elif isinstance(obj, dict):
            if isinstance(obj.get('File'), str):
                write_ref(obj['File'])
            for v in obj.values():
                walk(v)
        elif isinstance(obj, list):
            for v in obj:
                walk(v)

    for k, v in fr.items():
        if k not in ('Moc', 'Textures'):
            walk(v)

    # Additional motion3 TextAssets not referenced by model3 (rich motion set).
    mot_refs = fr.setdefault('Motions', {})
    if not isinstance(mot_refs, dict):
        mot_refs = {}
        fr['Motions'] = mot_refs
    already_motion_files = set()

    def collect_files(o):
        if isinstance(o, dict):
            if isinstance(o.get('File'), str):
                already_motion_files.add(o['File'].replace('\\', '/'))
            for v in o.values():
                collect_files(v)
        elif isinstance(o, list):
            for v in o:
                collect_files(v)
    collect_files(mot_refs)

    extra_groups = {}
    for nm, b in sorted(texts.items()):
        if not nm.endswith('.motion3'):
            continue
        rel = clean_rel('motions/' + nm + '.json')
        if rel in already_motion_files:
            continue
        write_ref(rel)
        already_motion_files.add(rel)
        short = nm[len(want_stem) + 1:] if want_stem and nm.startswith(want_stem + '_') else nm
        grp = short or nm
        extra_groups.setdefault(grp, []).append({'File': rel})
    for grp, entries in extra_groups.items():
        mot_refs.setdefault(grp, []).extend(entries)

    # Build flat motion index for model3 (group, index) pairs + descriptors.
    motions_out = []
    seen_label = set()
    for grp in sorted(mot_refs.keys()):
        entries = mot_refs[grp]
        if not isinstance(entries, list):
            continue
        for idx, entry in enumerate(entries):
            if not isinstance(entry, dict) or not entry.get('File'):
                continue
            f_rel = clean_rel(entry['File'])
            mbase = f_rel.rsplit('/', 1)[-1]
            # motion label: strip zero-width and group prefixes for readability
            lbl_src = mbase
            if lbl_src.endswith('.motion3.json'):
                lbl_src = lbl_src[:-13]
            if lbl_src.startswith(want_stem + '_'):
                lbl_src = lbl_src[len(want_stem) + 1:]
            if lbl_src.startswith('live2d_c') and '_' in lbl_src:
                lbl_src = lbl_src.split('_', 1)[1]
            if lbl_src.startswith('cmn_'):
                lbl_src = lbl_src[4:]
            label = lbl_src or grp or f'motion_{len(motions_out)}'
            if label in seen_label:
                label = f'{label}_{len(motions_out)}'
            seen_label.add(label)
            motions_out.append({'label': label, 'group': grp, 'index': idx, 'file': f_rel})

    expr_list = fr.get('Expressions') or []
    for idx, entry in enumerate(expr_list):
        if not isinstance(entry, dict):
            continue
        nm = str(entry.get('Name') or '').strip()
        if '_fa_' in nm:
            short = nm.split('_fa_', 1)[1]
        else:
            short = nm[len(want_stem) + 1:] if want_stem and nm.startswith(want_stem + '_') else nm
            if '_exp_' in short:
                short = short.split('_exp_', 1)[1]
            for pre in ('exp_', 'fa_'):
                if short.startswith(pre):
                    short = short[len(pre):]
        expressions_out.append({'name': nm, 'label': short or nm or f'exp{idx + 1}', 'index': idx})

    model_out_name = m3_name if m3_name.endswith('.json') else m3_name + '.json'
    m3['SiprjMotions'] = motions_out
    m3['SiprjExpressions'] = expressions_out
    write_bytes(out_dir / model_out_name, json.dumps(m3, ensure_ascii=False).encode('utf-8'))
    write_bytes(complete, json.dumps({'ok': True, 'modelFile': model_out_name, 'motions': motions_out, 'expressions': expressions_out}, ensure_ascii=False).encode('utf-8'))
    return {
        'key': item['key'],
        'ok': True,
        'file': rel_base + model_out_name,
        'motions': motions_out,
        'expressions': expressions_out,
    }


def handle(req):
    op = req.get('op')
    if op == 'export_batch':
        items = req.get('items') or []
        # Group items by identical bundle file list so group bundles are loaded once.
        groups = OrderedDict()
        for it in items:
            key = tuple(sorted(it.get('bundleFiles') or []))
            groups.setdefault(key, []).append(it)
        results = []
        for key, group_items in groups.items():
            try:
                env = load_env(list(key))
            except Exception as e:
                for it in group_items:
                    results.append({'key': it['key'], 'ok': False, 'error': f'bundle load failed: {e}'})
                continue
            for it in group_items:
                try:
                    kind = it.get('kind')
                    if kind == 'image':
                        r = export_image(it, env)
                    elif kind == 'audio':
                        r = export_audio(it, env)
                    elif kind == 'l2d':
                        r = export_l2d(it, env)
                    else:
                        raise ValueError(f'unknown kind: {kind}')
                    results.append(r)
                except Exception as e:
                    results.append({'key': it['key'], 'ok': False, 'error': str(e)})
        # Preserve input order for callers.
        order = {it['key']: i for i, it in enumerate(items)}
        results.sort(key=lambda r: order.get(r['key'], 0))
        return {'results': results}
    raise ValueError(f'unknown op: {op}')


def serve():
    out = sys.stdout
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        rid = None
        try:
            req = json.loads(line)
            rid = req.get('id')
            res = handle(req)
            out.write(json.dumps({'id': rid, 'ok': True, 'result': res}, ensure_ascii=False) + '\n')
        except Exception as e:
            out.write(json.dumps({'id': rid, 'ok': False, 'error': str(e)}, ensure_ascii=False) + '\n')
        out.flush()


if __name__ == '__main__':
    getattr(sys.stdin, 'reconfigure', lambda **kw: None)(encoding='utf-8')
    getattr(sys.stdout, 'reconfigure', lambda **kw: None)(encoding='utf-8')
    if len(sys.argv) > 1 and sys.argv[1] == 'serve':
        serve()
    else:
        req = json.loads(sys.stdin.read())
        print(json.dumps(handle(req), ensure_ascii=False))
