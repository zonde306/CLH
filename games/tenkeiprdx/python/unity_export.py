#!/usr/bin/env python3
"""Local Unity bundle exporter for tenkeiprdx (portraits Spine, CG images, audio).

Zero network access: Node downloads CDN bundles into its cache and passes local
file paths here. Runs as a persistent NDJSON worker (`--serve`) or `--once`.

Protocol (stdout, one JSON line per request):
  -> {"id": 1, "op": "export_spine", "bundle": "/abs/x.bundle", "outDir": "/abs/out", "relDir": "media/spine/abc"}
  <- {"id": 1, "ok": true, "result": {...}}

Results are cached in `meta.json` inside `outDir` (re-requesting is instant).
"""
import json
import os
import re
import sys

_OUT = sys.stdout
sys.stdout = sys.stderr

import UnityPy  # noqa: E402

SAFE_NAME = re.compile(r'[^A-Za-z0-9_.-]+')
NUM_KEYS = ('xy:', 'size:', 'orig:', 'offset:')


def safe_name(name):
    s = SAFE_NAME.sub('_', str(name or 'asset')).strip('._')
    return s or 'asset'


def read_text_asset(obj):
    d = obj.read()
    raw = d.m_Script
    if isinstance(raw, str):
        b = raw.encode('utf-8', errors='surrogateescape')
    else:
        b = bytes(raw)
    return str(d.m_Name), b


def parse_size(line):
    # e.g. "size: 2048,2048"
    _, rest = line.split(':', 1)
    parts = rest.strip().split(',')
    return float(parts[0]), float(parts[1])


def fmt_pair(line, sx, sy):
    idx = line.index(':') + 1
    rest = line[idx:].strip()
    a, b = [float(x) for x in rest.split(',')[:2]]
    return f"{line[:idx]} {round(a * sx)}, {round(b * sy)}"


def prepare_atlas(text, textures):
    """Replace page filenames with exported PNG names and rescale page coords."""
    # Split into pages on non-indented *.png lines
    pages = []
    cur = []
    for raw_line in text.replace('\r\n', '\n').split('\n'):
        line = raw_line.rstrip()
        stripped = line.strip()
        is_page_header = bool(line) and not line.startswith((' ', '\t')) and stripped.lower().endswith(('.png', '.jpg', '.webp'))
        if is_page_header and any(k.startswith('size:') for k in cur[:3]):
            pages.append(cur)
            cur = []
        if line or cur:
            cur.append(line)
    if cur and any(k.startswith('size:') for k in cur[:3]):
        pages.append(cur)

    by_key = {}
    for t in textures:
        stem = os.path.splitext(t['name'].lower())[0]
        by_key[stem] = t

    out_pages = []
    out_textures = []
    for block in pages:
        page_name = block[0].strip()
        key = os.path.splitext(page_name.lower())[0]
        tex = by_key.get(key) or (textures[0] if textures else None)
        if tex is None:
            continue
        new_lines = [tex['fileName']]
        pw, ph = 0.0, 0.0
        for line in block[1:]:
            s = line.strip()
            if s.startswith('size:') and pw == 0.0 and not line.startswith(' '):
                pw, ph = parse_size(line)
                if tex['width'] and tex['height'] and pw and ph:
                    sx, sy = tex['width'] / pw, tex['height'] / ph
                    if abs(sx - 1) < 1e-6 and abs(sy - 1) < 1e-6:
                        new_lines.append(line)
                    else:
                        new_lines.append(f"size: {tex['width']},{tex['height']}")
                else:
                    new_lines.append(line)
                continue
            if not line.startswith(' ') and s.lower().endswith(('.png', '.jpg', '.webp')):
                # new page header encountered without blank separator
                break
            if s.startswith(NUM_KEYS) and pw and ph:
                sx, sy = tex['width'] / pw, tex['height'] / ph
                new_lines.append(fmt_pair(line, sx, sy))
            else:
                new_lines.append(line)
        out_pages.append('\n'.join(new_lines))
        out_textures.append(tex['fileName'])
    return '\n\n'.join(out_pages) + '\n', out_textures


def load_env(path):
    return UnityPy.load(os.path.abspath(path))


def export_spine(p):
    out_dir = os.path.abspath(p['outDir'])
    rel_dir = p['relDir'].strip('/')
    meta_path = os.path.join(out_dir, 'meta.json')
    if os.path.exists(meta_path):
        with open(meta_path, 'r', encoding='utf-8') as f:
            return json.load(f)
    os.makedirs(out_dir, exist_ok=True)
    env = load_env(p['bundle'])
    skel_bytes = None
    atlas_text = None
    textures = []
    for obj in env.objects:
        t = obj.type.name
        if t == 'TextAsset':
            name, data = read_text_asset(obj)
            low = name.lower()
            if low.endswith('.atlas') or (atlas_text is None and not low.endswith('.skel') and b'size:' in data[:300] and b'\x00' not in data[:100]):
                try:
                    atlas_text = data.decode('utf-8-sig')
                except UnicodeDecodeError:
                    atlas_text = data.decode('utf-8', errors='replace')
            elif skel_bytes is None and (low.endswith('.skel') or b'\x00' in data[:64]):
                skel_bytes = data
        elif t == 'Texture2D':
            d = obj.read()
            img = d.image
            fname = safe_name(d.m_Name) + '.png'
            img.save(os.path.join(out_dir, fname))
            textures.append({'name': str(d.m_Name), 'fileName': fname, 'width': img.width, 'height': img.height})

    if not skel_bytes or not atlas_text:
        raise RuntimeError(f'Spine bundle missing skel ({bool(skel_bytes)}) or atlas ({bool(atlas_text)})')
    skel_name = safe_name(p.get('modelName') or 'model') + '.skel'
    atlas_name = 'model.atlas'
    with open(os.path.join(out_dir, skel_name), 'wb') as f:
        f.write(skel_bytes)
    fixed_atlas, page_files = prepare_atlas(atlas_text, textures)
    with open(os.path.join(out_dir, atlas_name), 'w', encoding='utf-8', newline='\n') as f:
        f.write(fixed_atlas)

    rel_atlas = f'{rel_dir}/{atlas_name}'
    result = {
        'dir': rel_dir,
        'skel': f'{rel_dir}/{skel_name}',
        'atlas': rel_atlas,
        'textures': [f'{rel_dir}/{fn}' for fn in page_files],
        'pageCount': len(page_files),
        'textureCount': len(textures),
    }
    with open(meta_path, 'w', encoding='utf-8') as f:
        json.dump(result, f, ensure_ascii=False)
    return result


def export_image(p):
    out_dir = os.path.abspath(p['outDir'])
    rel_dir = p['relDir'].strip('/')
    meta_path = os.path.join(out_dir, 'meta.json')
    if os.path.exists(meta_path):
        with open(meta_path, 'r', encoding='utf-8') as f:
            return json.load(f)
    os.makedirs(out_dir, exist_ok=True)
    env = load_env(p['bundle'])
    best = None
    best_area = -1
    for obj in env.objects:
        if obj.type.name == 'Texture2D':
            d = obj.read()
            area = int(d.m_Width) * int(d.m_Height)
            if area > best_area:
                best_area = area
                best = d
    if best is None:
        raise RuntimeError('Bundle contains no Texture2D')
    img = best.image
    img.save(os.path.join(out_dir, 'image.png'))
    result = {'file': f'{rel_dir}/image.png', 'width': img.width, 'height': img.height}
    with open(meta_path, 'w', encoding='utf-8') as f:
        json.dump(result, f, ensure_ascii=False)
    return result


def audio_ext(data):
    if len(data) >= 12 and data[4:8] == b'ftyp':
        return '.m4a'
    if data[:4] == b'OggS':
        return '.ogg'
    if data[:4] == b'RIFF':
        return '.wav'
    return '.wav'


def export_audio(p):
    out_dir = os.path.abspath(p['outDir'])
    rel_dir = p['relDir'].strip('/')
    meta_path = os.path.join(out_dir, 'meta.json')
    if os.path.exists(meta_path):
        with open(meta_path, 'r', encoding='utf-8') as f:
            cached = json.load(f)
        clips_wanted = p.get('clips')
        if not clips_wanted or all(c in cached.get('clips', {}) for c in clips_wanted):
            return cached
    os.makedirs(out_dir, exist_ok=True)
    wanted = set(p['clips']) if p.get('clips') else None
    env = load_env(p['bundle'])
    clips = {}
    files = []
    for obj in env.objects:
        if obj.type.name != 'AudioClip':
            continue
        d = obj.read()
        name = str(d.m_Name)
        if wanted is not None and name not in wanted:
            continue
        samples = d.samples or {}
        if not samples:
            continue
        data = next(iter(samples.values()))
        if not isinstance(data, (bytes, bytearray)):
            continue
        fname = safe_name(name) + audio_ext(bytes(data))
        with open(os.path.join(out_dir, fname), 'wb') as f:
            f.write(data)
        rel = f'{rel_dir}/{fname}'
        clips[name] = rel
        files.append(rel)
        if p.get('firstOnly') and len(clips) >= 1:
            break
    result = {'clips': clips, 'files': files}
    if wanted is None:
        with open(meta_path, 'w', encoding='utf-8') as f:
            json.dump(result, f, ensure_ascii=False)
    return result


OPS = {
    'export_spine': export_spine,
    'export_image': export_image,
    'export_audio': export_audio,
}


def run_once(req):
    op = req.get('op')
    fn = OPS.get(op)
    if fn is None:
        raise RuntimeError(f'Unknown op: {op}')
    return fn(req)


def main():
    args = sys.argv[1:]
    if args and args[0] == '--once':
        req = json.loads(args[1])
        _OUT.write(json.dumps({'ok': True, 'result': run_once(req)}, ensure_ascii=False) + '\n')
        _OUT.flush()
        return
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception as e:  # noqa: BLE001
            _OUT.write(json.dumps({'id': None, 'ok': False, 'error': f'bad json: {e}'}) + '\n')
            _OUT.flush()
            continue
        rid = req.get('id')
        try:
            res = run_once(req)
            _OUT.write(json.dumps({'id': rid, 'ok': True, 'result': res}, ensure_ascii=False) + '\n')
        except Exception as e:  # noqa: BLE001
            _OUT.write(json.dumps({'id': rid, 'ok': False, 'error': f'{type(e).__name__}: {e}'}, ensure_ascii=False) + '\n')
        _OUT.flush()


if __name__ == '__main__':
    main()
