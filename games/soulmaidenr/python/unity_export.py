"""Self-contained UnityFS exporter for SoulMaiden R (soulmaidenr).

Runs as a persistent JSON-lines worker (`serve`) or a single JSON request on stdin.
All asset paths passed in are already-downloaded local .ab files. Exports:
- Live2D (Cubism 4): model.moc3, texture_XX.png, *.motion3.json, model.model3.json, _done.json
- Spine 4.1: .skel, .atlas, page PNGs, _done.json
- Static images: Texture2D -> PNG (alpha) / JPG (opaque)
- Audio: AudioClip samples -> .m4a
"""
import contextlib
import io
import json
import math
import os
import pathlib
import re
import struct
import sys
import time
import traceback
import zlib

import UnityPy  # type: ignore
from UnityPy.classes.PPtr import PPtr  # type: ignore

def atomic_write(file_path, data):
    path = pathlib.Path(file_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + f".tmp-{os.getpid()}-{time.time_ns()}")
    with open(tmp, "wb") as f:
        f.write(data)
    last = None
    for _ in range(20):
        try:
            os.replace(tmp, path)
            return str(path)
        except PermissionError as e:
            last = e
            time.sleep(0.05)
    try:
        os.unlink(tmp)
    except OSError:
        pass
    raise last or RuntimeError("atomic_write failed: " + str(path))


def safe_name(name):
    s = re.sub(r'[\\/:*?"<>|\x00-\x1f]+', "_", str(name)).strip().strip(".")
    return s[:120] or "motion"


# ---------------------------------------------------------------- Live2D motion3

def streamed_curves(words, count):
    raw = struct.pack('<' + 'I' * len(words), *words)
    offset = 0
    curves = [[] for _ in range(count)]
    while offset < len(raw):
        if offset + 8 > len(raw):
            raise ValueError('Incomplete streamed animation frame')
        time_val, keys = struct.unpack_from('<fi', raw, offset)
        offset += 8
        if keys < 0 or keys > count or offset + keys * 20 > len(raw):
            raise ValueError('Invalid streamed animation keys')
        for _ in range(keys):
            index, *coefficients = struct.unpack_from('<i4f', raw, offset)
            offset += 20
            if index < 0 or index >= count or not all(math.isfinite(v) for v in coefficients):
                raise ValueError('Invalid streamed animation curve')
            t = 0.0 if time_val < 0 else (time_val if math.isfinite(time_val) and time_val <= 1e20 else None)
            if t is not None:
                curves[index].append((t, coefficients))
    return curves


def playback_curve(keys, rate, target):
    if target != 'Parameter' or not math.isfinite(rate) or rate <= 0:
        return keys
    sampled = [key for index, key in enumerate(keys) if index == len(keys) - 1 or key[0] != keys[index + 1][0]]
    if len(sampled) < 9 or any(any(c[:3]) for _, c in sampled):
        return keys
    values = [c[3] for _, c in sampled]
    if len(set(values)) < 8:
        return keys
    span = max(values) - min(values)
    dense = [abs((after[0] - before[0]) * rate - 1) < .05 for before, after in zip(sampled, sampled[1:])]
    if sum(dense) < .8 * len(dense) or any(abs(b - a) > span * .25 for a, b in zip(values, values[1:])):
        return keys
    result = []
    for index, (t, coefficients) in enumerate(sampled):
        if index < len(dense) and dense[index]:
            duration = sampled[index + 1][0] - t
            if duration > 0:
                coefficients = [0.0, 0.0, (values[index + 1] - values[index]) / duration, values[index]]
        result.append((t, coefficients))
    return result


def motion3(data, targets, allow_partial=False):
    muscle = data.get('m_MuscleClip', {})
    clip = muscle.get('m_Clip', {}).get('data', {})
    streamed = clip.get('m_StreamedClip', {})
    dense = clip.get('m_DenseClip', {})
    constants = clip.get('m_ConstantClip', {}).get('data', [])
    bindings = data.get('m_ClipBindingConstant', {}).get('genericBindings', [])
    duration = muscle.get('m_StopTime', 0) - muscle.get('m_StartTime', 0)
    if not math.isfinite(duration) or duration <= 0 or duration > 600:
        raise ValueError('Invalid Cubism animation duration')
    stream_count = streamed.get('curveCount', 0)
    dense_count = dense.get('m_CurveCount', 0)
    if len(bindings) != stream_count + dense_count + len(constants) or len(bindings) > 2000:
        raise ValueError('Unsupported animation binding layout')
    curves = streamed_curves(streamed.get('data', []), stream_count)
    times = sorted(set([0.0, duration] + [min(duration, index / 30) for index in range(math.ceil(duration * 30))]
                       + [t for curve in curves for t, _ in curve if 0 <= t <= duration]))
    if len(times) * len(bindings) > 4000000:
        raise ValueError('Animation exceeds sample limit')
    output = []
    for index, binding in enumerate(bindings):
        target = targets.get(binding['path'])
        if target is None or target[0] == 'ModelOpacity' or binding.get('typeID') != 114 or binding.get('isPPtrCurve'):
            continue
        expected = zlib.crc32(b'Value' if target[0] == 'Parameter' else b'Opacity')
        if binding.get('attribute') != expected:
            continue
        if index < stream_count:
            keys = playback_curve(curves[index], data.get('m_SampleRate', 30), target[0])
            if not keys:
                raise ValueError('Streamed parameter has no keys')
            key_times = [t for t, _ in keys]
            def sample(t):
                at = max(0, __import__('bisect').bisect_right(key_times, t) - 1)
                start, coefficients = keys[at]
                delta = max(0.0, t - start)
                a, b, c, d = coefficients
                return ((a * delta + b) * delta + c) * delta + d
        elif index < stream_count + dense_count:
            channel = index - stream_count
            values = dense.get('m_SampleArray', [])
            frames, rate = dense.get('m_FrameCount', 0), dense.get('m_SampleRate', 0)
            if frames <= 0 or rate <= 0 or len(values) != frames * dense_count:
                raise ValueError('Invalid dense Cubism curve')
            def sample(t):
                frame = max(0, min(frames - 1, (t - dense.get('m_BeginTime', 0)) * rate))
                first = int(frame)
                a = values[first * dense_count + channel]
                b = values[min(first + 1, frames - 1) * dense_count + channel]
                return a + (b - a) * (frame - first)
        else:
            constant = constants[index - stream_count - dense_count]
            def sample(t):
                return constant
        values = [sample(t) for t in times]
        if not all(math.isfinite(v) for v in values):
            raise ValueError('Non-finite Cubism parameter')
        segments = [times[0], values[0]]
        for t, v in zip(times[1:], values[1:]):
            segments.extend([0, t, v])
        output.append({'Target': target[0], 'Id': target[1], 'Segments': segments})
    eligible = len(bindings) - sum(targets.get(binding['path'], (None,))[0] == 'ModelOpacity' for binding in bindings)
    if not output or not allow_partial and len(output) < eligible * 0.9:
        raise ValueError('Animation does not belong to this Cubism parameter rig')
    return {'Version': 3, 'Meta': {'Duration': duration, 'Fps': 30, 'Loop': bool(muscle.get('m_LoopTime')), 'FadeInTime': 0.0, 'FadeOutTime': 0.0,
            'AreBeziersRestricted': True, 'CurveCount': len(output), 'TotalSegmentCount': len(output) * (len(times) - 1),
            'TotalPointCount': len(output) * len(times), 'UserDataCount': 0, 'TotalUserDataSize': 0}, 'Curves': output, 'UserData': []}


# ---------------------------------------------------------------- Unity helpers

def ref(owner, value):
    return PPtr(m_FileID=value['m_FileID'], m_PathID=value['m_PathID'], assetsfile=owner.assets_file).deref()


def components(game):
    return [ref(game, value['component']) for value in game.parse_as_dict()['m_Component']]


def transform(game):
    return next(item for item in components(game) if item.type.name in ['Transform', 'RectTransform'])


def graph(root_game):
    result = []
    def walk(item, relative, depth=0):
        if depth > 64 or len(result) > 20000:
            raise ValueError('Prefab hierarchy exceeds limit')
        result.append((item, relative))
        tr = transform(item)
        for pointer in tr.parse_as_dict()['m_Children']:
            ct = ref(item, pointer)
            cg = ref(ct, ct.parse_as_dict()['m_GameObject'])
            name = cg.parse_as_dict()['m_Name']
            walk(cg, (relative + '/' + name) if relative else name, depth + 1)
    walk(root_game, '')
    return result


def script_class(comp):
    d = comp.parse_as_dict()
    ptr = d.get('m_Script') or {}
    if not ptr.get('m_PathID'):
        return ''
    try:
        return ref(comp, ptr).parse_as_dict().get('m_ClassName', '')
    except Exception:
        return ''


def animator_states(nodes, components_fn, ref_fn):
    states = {}
    for game, _ in nodes:
        for component in components_fn(game):
            if component.type.name != 'Animator':
                continue
            value = component.parse_as_dict().get('m_Controller', {})
            if not value.get('m_PathID'):
                continue
            try:
                owner = ref_fn(component, value)
                data = owner.parse_as_dict()
                replacements = {}
                if owner.type.name == 'AnimatorOverrideController':
                    for item in data['m_Clips']:
                        if item['m_OverrideClip'].get('m_PathID'):
                            replacements[ref_fn(owner, item['m_OriginalClip']).peek_name()] = ref_fn(owner, item['m_OverrideClip'])
                    owner = ref_fn(owner, data['m_Controller'])
                    data = owner.parse_as_dict()
                names = dict(data['m_TOS'])
                clips = [ref_fn(owner, p) for p in data['m_AnimationClips']]
                clips = [replacements.get(c.peek_name(), c) for c in clips]
                controller = data['m_Controller']
                for order, layer in enumerate(controller['m_LayerArray']):
                    layer = layer['data']
                    machine = controller['m_StateMachineArray'][layer['m_StateMachineIndex']]['data']
                    constants = [entry['data'] for entry in machine['m_StateConstantArray']]
                    for index, st in enumerate(constants):
                        nodes_arr = [nd['data'] for tree in st['m_BlendTreeConstantArray'] for nd in tree['data']['m_NodeArray']]
                        leaf = next((nd for nd in nodes_arr if not nd.get('m_ChildIndices') and nd['m_ClipID'] < len(clips)), None)
                        sname = names.get(st['m_NameID'], str(index))
                        cname = clips[leaf['m_ClipID']].peek_name() if leaf else None
                        if sname not in states and cname:
                            states[sname] = cname
            except Exception:
                continue
    return states


def main_assets_file(env, main_path):
    base = os.path.basename(main_path).lower()
    stem = base[:-3] if base.endswith('.ab') else base
    stems = {stem}
    if stem.startswith('h_'):
        stems.add(stem[2:])
    assets_list = env.assets.values() if isinstance(env.assets, dict) else env.assets
    for af in assets_list:
        af_name = getattr(af, 'name', '') or getattr(af, 'path', '')
        if os.path.basename(str(af_name)).lower() == base:
            return af
    for o in env.objects:
        if o.type.name == 'AssetBundle':
            d = o.parse_as_dict()
            if str(d.get('m_Name', '')).lower() in stems or str(d.get('m_Name', '')).lower() == base:
                return o.assets_file
    # Fallback: first non-dependency serialized file
    return env.objects[0].assets_file if env.objects else None


# ---------------------------------------------------------------- Export ops

def export_l2d(req):
    files = req['files']
    main_file = req.get('mainFile') or files[0]
    out_dir = pathlib.Path(req['outDir'])
    marker = out_dir / '_done.json'
    if marker.exists() and (out_dir / 'model.model3.json').exists() and not req.get('force'):
        return json.loads(marker.read_text(encoding='utf-8'))
    out_dir.mkdir(parents=True, exist_ok=True)
    env = UnityPy.load(*files)
    main_af = main_assets_file(env, main_file)

    roots = []
    main_asset = (req.get('mainAsset') or '').lower()
    for key, val in env.container.items():
        if not key.lower().endswith('.prefab'):
            continue
        if main_asset and os.path.basename(key).lower() != main_asset:
            continue
        reader = val.deref() if hasattr(val, 'deref') else val
        if getattr(reader, 'type', None) is None or reader.type.name != 'GameObject':
            continue
        r_af = getattr(reader, 'assets_file', None)
        if main_af is not None and r_af is not main_af:
            continue
        roots.append(reader)
    if not roots and not main_asset:
        for key, val in env.container.items():
            if not key.lower().endswith('.prefab'):
                continue
            reader = val.deref() if hasattr(val, 'deref') else val
            if getattr(reader, 'type', None) is None or reader.type.name != 'GameObject':
                continue
            if main_af is not None and getattr(reader, 'assets_file', None) is not main_af:
                continue
            roots.append(reader)
    if not roots:
        for o in env.objects:
            if o.type.name == 'GameObject' and (main_af is None or o.assets_file is main_af):
                try:
                    if transform(o).parse_as_dict()['m_Father']['m_PathID'] == 0:
                        roots.append(o)
                except Exception:
                    pass
    if not roots:
        # Last resort: any GameObject whose transform has a CubismModel descendant
        for o in env.objects:
            if o.type.name == 'GameObject':
                try:
                    if transform(o).parse_as_dict()['m_Father']['m_PathID'] == 0:
                        roots.append(o)
                        break
                except Exception:
                    pass
    if not roots:
        raise RuntimeError('Live2D prefab root GameObject not found')
    root_go = roots[0]
    nodes = graph(root_go)
    targets, textures = {}, {}
    moc = None
    for item, relative in nodes:
        for component in components(item):
            if component.type.name != 'MonoBehaviour':
                continue
            data = component.parse_as_dict()
            if data.get('_moc', {}).get('m_PathID'):
                source = ref(component, data['_moc']).parse_as_dict()
                moc = bytes(source['_bytes'])
            if data.get('_mainTexture', {}).get('m_PathID'):
                texture = ref(component, data['_mainTexture'])
                textures[texture.peek_name()] = texture
            if 'Value' in data or 'Opacity' in data:
                kind = script_class(component)
                if kind in ('CubismParameter', 'CubismPart', 'CubismRenderController'):
                    target = 'Parameter' if kind == 'CubismParameter' else 'PartOpacity' if kind == 'CubismPart' else 'ModelOpacity'
                    identifier = item.peek_name() if target != 'ModelOpacity' else 'ModelOpacity'
                    parts = relative.split('/') if relative else []
                    for start in range(len(parts)):
                        targets[zlib.crc32('/'.join(parts[start:]).encode())] = (target, identifier)
                    # Also register root-name-prefixed paths used by some rigs.
                    root_name = root_go.peek_name()
                    alt_parts = [root_name] + parts
                    for start in range(len(alt_parts)):
                        targets.setdefault(zlib.crc32('/'.join(alt_parts[start:]).encode()), (target, identifier))
    if not moc or not moc.startswith(b'MOC3') or not textures:
        raise RuntimeError('Incomplete Live2D model (moc/textures missing)')

    atomic_write(out_dir / 'model.moc3', moc)
    tex_names = []
    for index, (tname, tobj) in enumerate(sorted(textures.items(), key=lambda kv: kv[0])):
        img = tobj.parse_as_object().image
        buf = io.BytesIO()
        img.save(buf, format='PNG')
        fn = f'texture_{index:02d}.png'
        # Prefer original texture_00 style index when sequential.
        m = re.fullmatch(r'texture_(\d+)', tname)
        if m:
            fn = f'texture_{int(m.group(1)):02d}.png'
        atomic_write(out_dir / fn, buf.getvalue())
        tex_names.append(fn)
    def tex_num(s):
        m = re.search(r'(\d+)', s)
        try:
            return int(m.group(1)) if m else 0
        except ValueError:
            return 0
    tex_names.sort(key=tex_num)

    state_to_clip = {}
    try:
        state_to_clip = animator_states(nodes, components, ref)
    except Exception:
        pass

    motions = {}
    used_files = {}
    clip_file = {}
    for o in env.objects:
        if o.type.name != 'AnimationClip':
            continue
        data = o.parse_as_dict()
        name = data.get('m_Name')
        if not name or name in clip_file:
            continue
        try:
            parsed = motion3(data, targets, allow_partial=True)
        except Exception:
            continue
        fn = safe_name(name) + '.motion3.json'
        if fn in used_files and used_files[fn] != name:
            fn = safe_name(name) + '_' + zlib.crc32(name.encode('utf-8')).to_bytes(4, 'big').hex()[:6] + '.motion3.json'
        used_files[fn] = name
        atomic_write(out_dir / fn, json.dumps(parsed, ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode('utf-8'))
        clip_file[name] = fn

    def add_motion_group(group, file_fn):
        motions[group] = [{'File': file_fn, 'FadeInTime': 0.0, 'FadeOutTime': 0.0}]

    for cname, fn in sorted(clip_file.items()):
        add_motion_group(cname, fn)
    for sname, cname in state_to_clip.items():
        if sname not in motions and cname in clip_file:
            add_motion_group(sname, clip_file[cname])
    if 'idle' not in motions and clip_file:
        # Fallback idle alias -> first motion
        first_fn = next(iter(clip_file.values()))
        add_motion_group('idle', first_fn)

    model3 = {'Version': 3, 'FileReferences': {'Moc': 'model.moc3', 'Textures': tex_names, 'Motions': motions}}
    atomic_write(out_dir / 'model.model3.json', json.dumps(model3, ensure_ascii=False, indent=2).encode('utf-8'))
    motion_list = [{'label': g, 'group': g, 'index': 0} for g in sorted(motions.keys())]
    animations = sorted({m['label'] for m in motion_list})
    result = {'kind': 'l2d', 'model3': 'model.model3.json', 'animations': animations, 'motions': motion_list, 'rootName': root_go.peek_name()}
    atomic_write(marker, json.dumps(result, ensure_ascii=False).encode('utf-8'))
    return result


def export_spine(req):
    files = req['files']
    main_file = req.get('mainFile') or files[0]
    out_dir = pathlib.Path(req['outDir'])
    marker = out_dir / '_done.json'
    if marker.exists() and not req.get('force'):
        try:
            cached = json.loads(marker.read_text(encoding='utf-8'))
            if (out_dir / cached['skel']).exists() and (out_dir / cached['atlas']).exists():
                return cached
        except Exception:
            pass
    out_dir.mkdir(parents=True, exist_ok=True)
    env = UnityPy.load(*files)
    main_af = main_assets_file(env, main_file)
    skel_raw = None; skel_name = None
    atlas_raw = None; atlas_name = None
    textures = {}
    for o in env.objects:
        if o.type.name == 'TextAsset' and (main_af is None or o.assets_file is main_af):
            d = o.read()
            nm = d.m_Name
            raw = d.m_Script.encode('utf-8', 'surrogateescape') if isinstance(d.m_Script, str) else bytes(d.m_Script)
            if nm.lower().endswith('.skel') or nm.lower().endswith('.skel.bytes'):
                if skel_raw is None or nm.lower().endswith('.skel'):
                    skel_raw = raw
                    skel_name = nm[:-5] + '.skel' if nm.lower().endswith('.skel') else nm[:-11] + '.skel'
            elif nm.lower().endswith('.atlas') or nm.lower().endswith('.atlas.txt'):
                if atlas_raw is None:
                    atlas_raw = raw
                    atlas_name = nm[:-10] + '.atlas' if nm.lower().endswith('.atlas.txt') else (nm if nm.lower().endswith('.atlas') else nm + '.atlas')
        elif o.type.name == 'Texture2D':
            try:
                tex = o.parse_as_object()
                textures.setdefault(tex.m_Name, tex)
            except Exception:
                pass
    if not skel_raw or not atlas_raw:
        # Search across dependency files too if main bundle didn't hold them
        for o in env.objects:
            if o.type.name == 'TextAsset':
                d = o.read()
                nm = d.m_Name
                raw = d.m_Script.encode('utf-8', 'surrogateescape') if isinstance(d.m_Script, str) else bytes(d.m_Script)
                if nm.lower().endswith('.skel') and skel_raw is None:
                    skel_raw = raw; skel_name = nm[:-5] + '.skel'
                elif (nm.lower().endswith('.atlas') or nm.lower().endswith('.atlas.txt')) and atlas_raw is None:
                    atlas_raw = raw; atlas_name = nm[:-10] + '.atlas' if nm.lower().endswith('.atlas.txt') else nm
    if not skel_raw or not atlas_raw or not skel_name or not atlas_name:
        raise RuntimeError('Spine .skel or .atlas TextAsset not found in bundle')

    atlas_text = atlas_raw.decode('utf-8', errors='replace')
    atomic_write(out_dir / skel_name, skel_raw)
    atomic_write(out_dir / atlas_name, atlas_raw)
    lines = atlas_text.splitlines()
    page_names = []
    pma_pages = set()
    cur_page = None
    for idx, line in enumerate(lines):
        stripped = line.strip()
        if not stripped:
            cur_page = None
            continue
        if re.search(r'\.(png|jpg|jpeg)$', stripped, re.I) and (idx + 1 < len(lines) and lines[idx + 1].strip().lower().startswith('size:')):
            cur_page = stripped
            page_names.append(stripped)
        elif cur_page and stripped.lower().startswith('pma:'):
            if 'true' in stripped.lower():
                pma_pages.add(cur_page)
    pages_out = []
    for pname in page_names:
        stem = pathlib.Path(pname).stem
        tex = textures.get(stem) or textures.get(stem.replace(' ', '_'))
        if not tex:
            # Fallback: normalized match
            low = stem.lower()
            tex = next((t for k, t in textures.items() if k.lower() == low), None)
        if not tex:
            raise RuntimeError('Spine atlas page texture not found: ' + pname)
        tex_obj = tex.parse_as_object() if hasattr(tex, 'parse_as_object') else tex
        img = tex_obj.image
        buf = io.BytesIO()
        img.save(buf, format='PNG')
        out_png_name = pathlib.Path(pname).name.rsplit('.', 1)[0] + '.png'
        atomic_write(out_dir / out_png_name, buf.getvalue())
        pages_out.append({'name': pname, 'file': out_png_name, 'pma': pname in pma_pages})
    result = {'kind': 'spine', 'skel': skel_name, 'atlas': atlas_name, 'pages': pages_out}
    atomic_write(marker, json.dumps(result, ensure_ascii=False).encode('utf-8'))
    return result


def export_image(req):
    out_file = pathlib.Path(req['outFile'])
    if out_file.exists() and out_file.stat().st_size > 0 and not req.get('force'):
        return {'filePath': str(out_file)}
    env = UnityPy.load(*req['files'])
    main_af = main_assets_file(env, req.get('mainFile') or req['files'][0])
    stem = (req.get('stem') or '').lower()
    candidates = []
    for o in env.objects:
        if o.type.name != 'Texture2D':
            continue
        if main_af is not None and o.assets_file is not main_af:
            continue
        tex = o.parse_as_object()
        candidates.append(tex)
    if not candidates:
        for o in env.objects:
            if o.type.name == 'Texture2D':
                candidates.append(o.parse_as_object())
    if not candidates:
        raise RuntimeError('Texture2D not found in bundle: ' + stem)
    tex = next((t for t in candidates if t.m_Name.lower() == stem), None) or max(candidates, key=lambda t: t.m_Width * t.m_Height)
    img = tex.image
    fmt = (req.get('format') or '').lower()
    if not fmt:
        has_alpha = img.mode in ('RGBA', 'LA') and img.getchannel('A').getextrema()[0] < 250
        fmt = 'png' if has_alpha else 'jpeg'
    buf = io.BytesIO()
    if fmt == 'jpeg' or fmt == 'jpg':
        img.convert('RGB').save(buf, format='JPEG', quality=93)
        if out_file.suffix.lower() == '.png':
            out_file = out_file.with_suffix('.jpg')
    else:
        img.save(buf, format='PNG')
    atomic_write(out_file, buf.getvalue())
    return {'filePath': str(out_file), 'width': img.width, 'height': img.height, 'name': tex.m_Name}


def export_audio(req):
    out_dir = pathlib.Path(req['outDir'])
    out_name = safe_name(req.get('outName') or 'audio')
    out_dir.mkdir(parents=True, exist_ok=True)
    if not req.get('force'):
        for ext in ('.m4a', '.ogg', '.wav'):
            cand = out_dir / (out_name + ext)
            if cand.exists() and cand.stat().st_size > 128:
                return {'filePath': str(cand), 'fileName': cand.name}
    env = UnityPy.load(*req['files'])
    clips = []
    for o in env.objects:
        if o.type.name == 'AudioClip':
            try:
                clips.append(o.read())
            except Exception:
                pass
    if not clips:
        raise RuntimeError('No AudioClip in bundle')
    want = (req.get('clipStem') or '').lower()
    clip = next((c for c in clips if (c.m_Name or '').lower() == want), None) or clips[0]
    samples = clip.samples
    if not samples:
        raise RuntimeError('AudioClip samples empty: ' + str(clip.m_Name))
    data = next(iter(samples.values()))
    raw = bytes(data)
    ext = '.m4a' if raw[4:8] == b'ftyp' else '.ogg' if raw[:4] == b'OggS' else '.wav' if raw[:4] == b'RIFF' else '.m4a'
    out_file = out_dir / (out_name + ext)
    atomic_write(out_file, raw)
    return {'filePath': str(out_file), 'fileName': out_file.name, 'clipName': clip.m_Name}


def export_icons(req):
    out_dir = pathlib.Path(req['outDir'])
    out_dir.mkdir(parents=True, exist_ok=True)
    written = {}
    wanted = [w for w in (req.get('icons') or []) if w.get('token') and w.get('key')]
    overwrite = bool(req.get('overwrite'))
    for f in req['files']:
        if not overwrite:
            wanted = [w for w in wanted if w['key'] not in written and not (out_dir / (safe_name(w['key']) + '.png')).exists()]
            if not wanted:
                break
        env = UnityPy.load(f)
        tex_objs = []
        sprite_defs = {}
        for o in env.objects:
            if o.type.name == 'Texture2D':
                tex_objs.append(o.parse_as_object())
            elif o.type.name == 'MonoBehaviour':
                d = o.parse_as_dict()
                for sp in d.get('mSprites', []) or []:
                    if isinstance(sp, dict) and 'name' in sp:
                        sprite_defs.setdefault(sp['name'].lower(), sp)
        if not tex_objs or not sprite_defs:
            continue
        atlas_tex = max(tex_objs, key=lambda t: t.m_Width * t.m_Height).image
        for item in list(wanted):
            sp = sprite_defs.get(str(item['token']).lower())
            if not sp:
                continue
            box = (sp['x'], sp['y'], sp['x'] + sp['width'], sp['y'] + sp['height'])
            crop = atlas_tex.crop(box)
            buf = io.BytesIO()
            crop.save(buf, format='PNG')
            fn = safe_name(item['key']) + '.png'
            atomic_write(out_dir / fn, buf.getvalue())
            written[item['key']] = fn
    return {'icons': written, 'count': len(written)}


def export_csvs(req):
    out_dir = pathlib.Path(req['outDir'])
    out_dir.mkdir(parents=True, exist_ok=True)
    written = []
    for f in req['files']:
        env = UnityPy.load(f)
        for o in env.objects:
            if o.type.name != 'TextAsset':
                continue
            d = o.read()
            nm = d.m_Name
            if not nm.lower().endswith('.csv'):
                nm = nm + '.csv'
            raw = d.m_Script.encode('utf-8', 'surrogateescape') if isinstance(d.m_Script, str) else bytes(d.m_Script)
            text = raw.decode('utf-8-sig', errors='replace')
            atomic_write(out_dir / pathlib.Path(nm).name, text.encode('utf-8'))
            written.append(nm)
    return {'files': sorted(set(written))}


OPS = {
    'l2d': export_l2d,
    'spine': export_spine,
    'image': export_image,
    'audio': export_audio,
    'icons': export_icons,
    'csv': export_csvs,
}


def handle_request(req):
    op = req.get('op') or req.get('kind')
    fn = OPS.get(op)
    if not fn:
        raise ValueError('Unknown export op: ' + str(op))
    buf_out, buf_err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(buf_out), contextlib.redirect_stderr(buf_err):
        result = fn(req)
    return result


def main():
    if len(sys.argv) > 1 and sys.argv[1] == 'serve':
        sys.stdout.write(json.dumps({'ready': True}) + '\n')
        sys.stdout.flush()
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            req_id = None
            try:
                req = json.loads(line)
                req_id = req.get('id') if isinstance(req, dict) else None
                res = handle_request(req)
                out = {'id': req_id, 'ok': True, 'result': res}
            except Exception as e:
                out = {'id': req_id, 'ok': False, 'error': str(e), 'trace': traceback.format_exc()[-1500:]}
            sys.stdout.write(json.dumps(out, ensure_ascii=False) + '\n')
            sys.stdout.flush()
    else:
        try:
            req = json.loads(sys.stdin.read() or '{}')
            result = handle_request(req)
            sys.stdout.write(json.dumps({'ok': True, 'result': result}, ensure_ascii=False))
        except Exception as e:
            sys.stdout.write(json.dumps({'ok': False, 'error': str(e)}, ensure_ascii=False))


if __name__ == '__main__':
    main()
