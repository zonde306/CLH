"""UnityPy asset extractor for renkakouki.

Protocol:
- stdin JSON (one-shot): {"op": "jobs", "jobs": [...]} or a single job {"op": "images"|"audio"|"text"|"list", ...}
- `serve` argument: newline-delimited JSON {id, ...req} on stdin -> {"id":..., "ok":true, "result":...} on stdout.

Job shapes:
- {"op":"images", "bundle": abs_path, "items":[{"name": tex_name, "out": abs_png_or_jpg}]}
- {"op":"audio",  "bundle": abs_path, "items":[{"name": clip_name, "out": abs_path_without_ext_or_m4a}]}
  -> writes using actual sample extension (returns actual path in `out`); default extension .m4a
- {"op":"text",   "bundle": abs_path, "name": optional_asset_name, "out": abs_bytes_path}
- {"op":"list",   "bundle": abs_path, "type": optional_type_filter}
"""
import json
import os
import sys

import UnityPy


def atomic_write(path, data):
    try:
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        tmp = path + '.tmp.%d' % os.getpid()
        with open(tmp, 'wb') as f:
            f.write(data)
        os.replace(tmp, path)
    except OSError as e:
        raise RuntimeError('atomic write failed: %s' % e)


def norm_name(name):
    return str(name or '').strip()


def text_asset_bytes(obj):
    d = obj.read()
    s = getattr(d, 'm_Script', None)
    if s is not None:
        if isinstance(s, str):
            return s.encode('utf-8', 'surrogateescape')
        return bytes(s)
    s2 = getattr(d, 'script', None)
    if s2 is not None:
        if isinstance(s2, str):
            return s2.encode('utf-8', 'surrogateescape')
        return bytes(s2)
    raise RuntimeError('TextAsset has no script payload')


def handle_images(bundle, items):
    env = UnityPy.load(bundle)
    texs = {}
    for obj in env.objects:
        if obj.type.name != 'Texture2D':
            continue
        d = obj.read()
        key = norm_name(d.m_Name)
        texs.setdefault(key, d)
        texs.setdefault(key.lower(), d)
    results = []
    for it in items:
        name = norm_name(it['name'])
        out = it['out']
        d = texs.get(name) or texs.get(name.lower())
        if d is None:
            results.append({'name': name, 'ok': False, 'out': out, 'error': 'texture not found'})
            continue
        try:
            img = d.image
            lower_out = out.lower()
            os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
            atomic_out = '%s.tmp.%d' % (out, os.getpid())
            if lower_out.endswith('.jpg') or lower_out.endswith('.jpeg'):
                img.convert('RGB').save(atomic_out, 'JPEG', quality=92)
            else:
                img.save(atomic_out, 'PNG', compress_level=3)
            os.replace(atomic_out, out)
            results.append({'name': name, 'ok': True, 'out': out})
        except Exception as e:
            results.append({'name': name, 'ok': False, 'out': out, 'error': str(e)})
    return {'results': results}


def handle_audio(bundle, items):
    env = UnityPy.load(bundle)
    clips = {}
    for obj in env.objects:
        if obj.type.name != 'AudioClip':
            continue
        d = obj.read()
        key = norm_name(d.m_Name)
        clips.setdefault(key, d)
        clips.setdefault(key.lower(), d)
    results = []
    for it in items:
        name = norm_name(it['name'])
        out = it['out']
        base_out, _ext = os.path.splitext(out)
        d = clips.get(name) or clips.get(name.lower())
        if d is None:
            results.append({'name': name, 'ok': False, 'out': out, 'error': 'clip not found'})
            continue
        try:
            samples = d.samples
            if not samples:
                results.append({'name': name, 'ok': False, 'out': out, 'error': 'no audio samples'})
                continue
            first_key = next(iter(samples.keys()))
            ext = os.path.splitext(str(first_key))[1].lower() or '.m4a'
            actual_out = base_out + ext
            data = bytes(samples[first_key])
            atomic_write(actual_out, data)
            results.append({'name': name, 'ok': True, 'out': actual_out})
        except Exception as e:
            results.append({'name': name, 'ok': False, 'out': out, 'error': str(e)})
    return {'results': results}


def handle_text(req):
    env = UnityPy.load(req['bundle'])
    want = norm_name(req.get('name') or '')
    chosen = None
    for obj in env.objects:
        if obj.type.name != 'TextAsset':
            continue
        if not want or norm_name(obj.read().m_Name) == want:
            chosen = obj
            break
    if chosen is None:
        return {'ok': False, 'out': req.get('out'), 'error': 'text asset not found'}
    data = text_asset_bytes(chosen)
    atomic_write(req['out'], data)
    return {'ok': True, 'out': req['out'], 'size': len(data)}


def handle_list(req):
    env = UnityPy.load(req['bundle'])
    want_type = req.get('type') or ''
    out = []
    for obj in env.objects:
        if want_type and obj.type.name != want_type:
            continue
        try:
            out.append({'type': obj.type.name, 'name': norm_name(obj.read().m_Name)})
        except Exception:
            out.append({'type': obj.type.name, 'name': ''})
    return {'items': out}


def dispatch(req):
    op = req.get('op')
    if op == 'images':
        return handle_images(req['bundle'], req.get('items') or [])
    if op == 'audio':
        return handle_audio(req['bundle'], req.get('items') or [])
    if op == 'text':
        return handle_text(req)
    if op == 'list':
        return handle_list(req)
    if op == 'jobs':
        out = []
        for job in req.get('jobs') or []:
            try:
                out.append({'ok': True, 'result': dispatch(job)})
            except Exception as e:
                out.append({'ok': False, 'error': str(e)})
        return {'jobs': out}
    raise RuntimeError('unknown op: %s' % op)


def main():
    if len(sys.argv) > 1 and sys.argv[1] == 'serve':
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                req = json.loads(line)
                rid = req.get('id')
                try:
                    res = dispatch(req)
                    msg = {'id': rid, 'ok': True, 'result': res}
                except Exception as e:
                    msg = {'id': rid, 'ok': False, 'error': str(e)}
                sys.stdout.write(json.dumps(msg, ensure_ascii=False) + '\n')
                sys.stdout.flush()
            except Exception as e:
                sys.stdout.write(json.dumps({'id': None, 'ok': False, 'error': str(e)}) + '\n')
                sys.stdout.flush()
        return
    try:
        raw = sys.stdin.read()
        req = json.loads(raw or '{}')
    except Exception as e:
        sys.stdout.write(json.dumps({'ok': False, 'error': str(e)}))
        return
    try:
        res = dispatch(req)
        sys.stdout.write(json.dumps({'ok': True, 'result': res}, ensure_ascii=False))
    except Exception as e:
        sys.stdout.write(json.dumps({'ok': False, 'error': str(e)}, ensure_ascii=False))


if __name__ == '__main__':
    main()
