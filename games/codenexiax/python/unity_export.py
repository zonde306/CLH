# -*- coding: utf-8 -*-
"""Codenexia X UnityFS 解包 worker：Spine 4.2、静态图 PNG、AAC 音频 m4a、CSV/I2 数据表。"""
import io
import json
import os
import re
import sys
from pathlib import Path

import UnityPy

SAFE_RE = re.compile(r'[^0-9A-Za-z_.-]+')


def safe_name(name):
    s = SAFE_RE.sub('_', str(name or '').strip()).strip('._')
    return s or 'unnamed'


def to_bytes(v):
    if isinstance(v, (bytes, bytearray, memoryview)):
        return bytes(v)
    return str(v or '').encode('utf-8', 'surrogateescape')


def mkdir(p):
    os.makedirs(p, exist_ok=True)


_TMP_COUNTER = 0


def _replace_with_retry(tmp, target):
    import time
    last_err = None
    for _ in range(10):
        try:
            os.replace(tmp, target)
            return
        except PermissionError as e:
            last_err = e
            time.sleep(0.05)
    raise last_err or RuntimeError('os.replace failed')


def write_bytes(p, data):
    global _TMP_COUNTER
    _TMP_COUNTER += 1
    tmp = str(p) + '.tmp' + str(os.getpid()) + '.' + str(_TMP_COUNTER)
    try:
        Path(p).parent.mkdir(parents=True, exist_ok=True)
        with open(tmp, 'wb') as f:
            f.write(data)
        _replace_with_retry(tmp, str(p))
    except OSError as e:
        try:
            if os.path.exists(tmp):
                os.remove(tmp)
        except OSError:
            pass
        raise RuntimeError('写文件失败 ' + str(p) + ': ' + str(e))


def write_text(p, text):
    global _TMP_COUNTER
    _TMP_COUNTER += 1
    tmp = str(p) + '.tmp' + str(os.getpid()) + '.' + str(_TMP_COUNTER)
    try:
        Path(p).parent.mkdir(parents=True, exist_ok=True)
        with open(tmp, 'w', encoding='utf-8', newline='\n') as f:
            f.write(text)
        _replace_with_retry(tmp, str(p))
    except OSError as e:
        try:
            if os.path.exists(tmp):
                os.remove(tmp)
        except OSError:
            pass
        raise RuntimeError('写文本失败 ' + str(p) + ': ' + str(e))


def atlas_page_names(text):
    lines = text.replace('\r\n', '\n').replace('\r', '\n').split('\n')
    pages = []
    for i, line in enumerate(lines):
        if not line.strip() or line.startswith(' ') or line.startswith('\t'):
            continue
        nxt = lines[i + 1].strip() if i + 1 < len(lines) else ''
        if nxt.startswith('size:'):
            pages.append(line.strip())
    return pages


def load_objects(bundle):
    env = UnityPy.load(bundle)
    return env.objects


def handle_spine(payload):
    bundle = payload['bundle']
    out_dir = payload['outDir']
    mkdir(out_dir)
    done_file = os.path.join(out_dir, '_done.json')
    if os.path.isfile(done_file) and not payload.get('force'):
        try:
            with open(done_file, encoding='utf-8') as f:
                done = json.load(f)
            if done.get('skel') and done.get('atlas'):
                if os.path.isfile(os.path.join(out_dir, done['skel'])) and os.path.isfile(os.path.join(out_dir, done['atlas'])):
                    pages_ok = all(os.path.isfile(os.path.join(out_dir, p)) for p in done.get('pages', []))
                    if pages_ok:
                        return done
        except Exception:
            pass

    skels = []
    atlases = []
    textures = []
    for o in load_objects(bundle):
        try:
            t = o.type.name
            if t == 'TextAsset':
                d = o.read()
                raw = to_bytes(d.m_Script)
                nm = str(d.m_Name)
                head = raw[:300].decode('utf-8', 'ignore')
                if nm.endswith('.atlas') or ('size:' in head and 'bounds:' in head):
                    atlases.append((nm, raw.decode('utf-8', 'replace')))
                elif nm.endswith('.skel') or len(raw) > 500:
                    skels.append((nm, raw))
            elif t == 'Texture2D':
                textures.append(o.read())
        except Exception:
            continue

    if not skels or not atlases:
        raise RuntimeError('Spine bundle 缺少 .skel 或 .atlas: ' + str(bundle))

    skel_name = Path(str(skels[0][0])).stem
    skel_raw = skels[0][1]
    atlas_text = atlases[0][1]
    for nm, txt in atlases:
        if Path(str(nm)).stem == skel_name:
            atlas_text = txt
            break

    atlas_text = atlas_text.replace('\r\n', '\n').replace('\r', '\n')
    write_bytes(os.path.join(out_dir, skel_name + '.skel'), skel_raw)
    write_text(os.path.join(out_dir, skel_name + '.atlas'), atlas_text)

    tex_by_stem = {}
    largest_tex = None
    largest_area = 0
    for tex in textures:
        nm = str(tex.m_Name)
        tex_by_stem[Path(nm).stem] = tex
        try:
            area = int(tex.m_Width) * int(tex.m_Height)
        except Exception:
            area = 0
        if area > largest_area:
            largest_area = area
            largest_tex = tex

    pages = atlas_page_names(atlas_text)
    if not pages:
        pages = [skel_name + '.png']
    saved = set()
    for page in pages:
        stem = Path(page).stem
        tex = tex_by_stem.get(stem) or tex_by_stem.get(skel_name) or largest_tex
        if tex is None:
            raise RuntimeError('Spine bundle 缺少贴图: ' + str(bundle))
        img = tex.image
        img.save(os.path.join(out_dir, page))
        saved.add(page)

    res = {
        'skel': skel_name + '.skel',
        'atlas': skel_name + '.atlas',
        'skelName': skel_name,
        'pages': pages,
    }
    write_text(done_file, json.dumps(res, ensure_ascii=False))
    return res


def handle_image(payload):
    bundle = payload['bundle']
    out_dir = payload['outDir']
    names = [str(n) for n in (payload.get('names') or [])]
    mkdir(out_dir)
    textures = {}
    sprites = {}
    for o in load_objects(bundle):
        try:
            if o.type.name == 'Texture2D':
                t = o.read()
                textures[str(t.m_Name)] = t
            elif o.type.name == 'Sprite':
                s = o.read()
                sprites[str(s.m_Name)] = s
        except Exception:
            pass
    if not textures and not sprites:
        raise RuntimeError('包内无 Texture2D/Sprite: ' + str(bundle))

    out_names = payload.get('outNames') or {}
    targets = {}
    missing = []
    if names:
        for n in names:
            fname = safe_name(out_names.get(n, n)) + '.png'
            dest = os.path.join(out_dir, fname)
            tex = textures.get(n)
            if tex is not None:
                tex.image.save(dest)
                targets[n] = fname
                continue
            sp = sprites.get(n)
            if sp is not None:
                sp.image.save(dest)
                targets[n] = fname
                continue
            missing.append(n)
        if missing:
            raise RuntimeError('包内未找到指定贴图/Sprite: ' + ','.join(missing[:8]) + ' in ' + str(bundle))
    else:
        for name, t in textures.items():
            fname = safe_name(name) + '.png'
            t.image.save(os.path.join(out_dir, fname))
            targets[name] = fname
    return {'files': targets}


def audio_ext(name, data):
    if len(data) > 8 and data[4:8] == b'ftyp':
        return '.m4a'
    if data[:4] == b'OggS':
        return '.ogg'
    if data[:4] == b'RIFF':
        return '.wav'
    if data[:3] == b'ID3' or (len(data) > 2 and data[0] == 0xFF and (data[1] & 0xE0) == 0xE0):
        return '.mp3'
    if str(name).endswith(('.m4a', '.ogg', '.mp3', '.wav')):
        return '.' + str(name).rsplit('.', 1)[-1]
    return '.m4a'


def _export_clip(ac, out_dir):
    samples = ac.samples or {}
    for k, v in samples.items():
        data = bytes(v)
        if data:
            fname = safe_name(ac.m_Name) + audio_ext(k, data)
            write_bytes(os.path.join(out_dir, fname), data)
            return fname
    return None


def handle_audio(payload):
    bundle = payload['bundle']
    out_dir = payload['outDir']
    names = set(str(n) for n in (payload.get('names') or []))
    mkdir(out_dir)
    clips = []
    for o in load_objects(bundle):
        if o.type.name == 'AudioClip':
            try:
                clips.append(o.read())
            except Exception:
                pass
    if names:
        matched = [c for c in clips if str(c.m_Name) in names]
        if not matched and len(clips) == 1:
            matched = clips[:1]
    else:
        matched = clips
    files = {}
    for ac in matched:
        try:
            fname = _export_clip(ac, out_dir)
            if fname:
                files[str(ac.m_Name)] = fname
        except Exception:
            continue
    return {'files': files}


def handle_tables(payload):
    bundle = payload['bundle']
    cache_dir = payload['cacheDir']
    mkdir(cache_dir)
    csv_names = []
    i2_terms = None
    for o in load_objects(bundle):
        try:
            if o.type.name == 'TextAsset':
                d = o.read()
                nm = str(d.m_Name)
                raw = to_bytes(d.m_Script)
                if nm.endswith('.csv') or b'*' in raw[:120]:
                    stem = nm[:-4] if nm.endswith('.csv') else nm
                    write_bytes(os.path.join(cache_dir, stem + '.csv'), raw)
                    csv_names.append(stem)
            elif o.type.name == 'MonoBehaviour':
                d = o.read_typetree()
                src = (d or {}).get('mSource') or {}
                terms = src.get('mTerms')
                if isinstance(terms, list) and terms and isinstance(terms[0], dict) and 'Term' in terms[0]:
                    i2_terms = terms
        except Exception:
            continue

    ja_map = {}
    zh_map = {}
    en_map = {}
    for t in i2_terms or []:
        term = str(t.get('Term') or '')
        langs = t.get('Languages') or []
        if not term:
            continue
        en = str(langs[0]) if len(langs) > 0 and langs[0] else ''
        zh = str(langs[1]) if len(langs) > 1 and langs[1] else ''
        ja = str(langs[2]) if len(langs) > 2 and langs[2] else ''
        if ja:
            ja_map[term] = ja
        if zh:
            zh_map[term] = zh
        if en:
            en_map[term] = en
    write_text(os.path.join(cache_dir, 'i2-ja.json'), json.dumps(ja_map, ensure_ascii=False))
    write_text(os.path.join(cache_dir, 'i2-zh.json'), json.dumps(zh_map, ensure_ascii=False))
    write_text(os.path.join(cache_dir, 'i2-en.json'), json.dumps(en_map, ensure_ascii=False))
    return {'csvCount': len(csv_names), 'csvNames': sorted(csv_names), 'i2Count': len(ja_map)}


def dispatch(req):
    op = req.get('op')
    if op == 'spine':
        return handle_spine(req)
    if op == 'image':
        return handle_image(req)
    if op == 'audio':
        return handle_audio(req)
    if op == 'tables':
        return handle_tables(req)
    raise ValueError('unknown op: ' + str(op))


def _safe_dispatch(req):
    # UnityPy 部分错误日志会写 stdout；解包期间改向内存缓冲，避免污染 JSONL 协议流。
    saved = sys.stdout
    sys.stdout = io.StringIO()
    try:
        return dispatch(req)
    finally:
        sys.stdout = saved


def main():
    out = sys.stdout
    if len(sys.argv) > 1 and sys.argv[1] == 'serve':
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            rid = None
            try:
                req = json.loads(line)
                rid = req.get('id')
                res = _safe_dispatch(req)
                out.write(json.dumps({'id': rid, 'ok': True, 'result': res}, ensure_ascii=False) + '\n')
            except Exception as e:
                out.write(json.dumps({'id': rid, 'ok': False, 'error': str(e)}, ensure_ascii=False) + '\n')
            out.flush()
        return
    try:
        req = json.loads(sys.stdin.read())
        out.write(json.dumps({'ok': True, 'result': _safe_dispatch(req)}, ensure_ascii=False))
    except Exception as e:
        out.write(json.dumps({'ok': False, 'error': str(e)}, ensure_ascii=False))
        sys.exit(1)


if __name__ == '__main__':
    main()
