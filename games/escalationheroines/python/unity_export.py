import os
import json
import re
import sys

try:
    import UnityPy
except Exception as exc:
    print(json.dumps({'error': 'UnityPy 未安装：%s' % exc}, ensure_ascii=False))
    sys.exit(1)


def object_name(obj):
    try:
        name = obj.peek_name()
        if name is not None:
            return str(name or '')
    except Exception:
        pass
    try:
        return str(obj.read().m_Name or '')
    except Exception:
        return ''


def load_objects(source):
    env = UnityPy.load(source)
    return [(obj, obj.type.name) for obj in env.objects]


def sprite_image(sprite_obj):
    sprite = sprite_obj.read()
    try:
        texture = sprite.m_RD.texture.read()
        if texture is not None:
            return texture.image
    except Exception:
        pass
    return sprite.image


def safe(value, fallback='item'):
    text = re.sub(r'[^0-9A-Za-z_.-]+', '_', str(value or '')).strip('._')
    return text or fallback


def write_rel(root, relative, data):
    target = os.path.abspath(os.path.join(root, relative))
    base = os.path.abspath(root)
    if not (target == base or target.startswith(base + os.sep)):
        raise RuntimeError('无效输出路径')
    try:
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with open(target, 'wb') as fh:
            fh.write(data)
    except OSError as exc:
        raise RuntimeError('写入失败：%s' % exc) from exc
    return relative.replace('\\', '/')


def handle_scripts(request):
    out_dir = request['outDir']
    try:
        os.makedirs(out_dir, exist_ok=True)
    except OSError as exc:
        raise RuntimeError('无法创建输出目录：%s' % exc) from exc
    bundles = []
    for item in request.get('files', []):
        name = item['name']
        scripts = []
        try:
            for obj, kind in load_objects(item['file']):
                if kind != 'TextAsset':
                    continue
                asset = obj.read()
                raw = getattr(asset, 'm_Script', None)
                if raw is None:
                    raw = getattr(asset, 'script', b'')
                if isinstance(raw, str):
                    raw = raw.encode('utf-8', 'surrogateescape')
                try:
                    data = json.loads(bytes(raw).decode('utf-8-sig'))
                except Exception:
                    continue
                if isinstance(data, dict) and isinstance(data.get('Methods'), list):
                    scripts.append({'name': object_name(obj) or data.get('FileName') or name, 'data': data})
            target = os.path.join(out_dir, safe(name) + '.json')
            try:
                os.makedirs(os.path.dirname(target), exist_ok=True)
                with open(target, 'w', encoding='utf-8') as fh:
                    json.dump({'bundle': name, 'scripts': scripts}, fh, ensure_ascii=False)
            except OSError as exc:
                raise RuntimeError('无法写入剧本缓存：%s' % exc) from exc
            bundles.append({'name': name, 'count': len(scripts)})
        except Exception as exc:
            bundles.append({'name': name, 'count': 0, 'error': str(exc)})
    return {'ok': True, 'bundles': bundles}


def handle_stand(request):
    source = request['file']
    raw_id = str(request['rawId'])
    body_lower = str(request['bodyLower']).lower()
    root = request['libraryRoot']
    expected_prefix = ('stand_%s_%s_' % (raw_id, body_lower)).lower()
    sprites = {}
    texture_fallback = None
    base_info = None
    for obj, kind in load_objects(source):
        if kind == 'Sprite':
            name = object_name(obj)
            sprites[name] = obj
        elif kind == 'Texture2D' and texture_fallback is None:
            texture_fallback = obj
        elif kind == 'TextAsset':
            asset = obj.read()
            name = object_name(obj)
            if name.lower().endswith('_base_info') or 'base_info' in name.lower():
                raw = getattr(asset, 'm_Script', None)
                if raw is None:
                    raw = getattr(asset, 'script', b'')
                if isinstance(raw, str):
                    raw = raw.encode('utf-8', 'surrogateescape')
                try:
                    base_info = json.loads(bytes(raw).decode('utf-8-sig'))
                except Exception:
                    base_info = None
    base_obj = None
    for name, obj in sprites.items():
        if name.lower() == expected_prefix + 'base':
            base_obj = obj
            break
    if base_obj is None:
        for name, obj in sprites.items():
            if name.lower().endswith('_base') and name.lower().startswith(expected_prefix):
                base_obj = obj
                break
    if base_obj is None:
        raise RuntimeError('立绘基础图像不存在：%s' % expected_prefix)
    base_image = sprite_image(base_obj).convert('RGBA')
    width, height = base_image.size

    faces = {}
    for name, obj in sprites.items():
        lower = name.lower()
        if lower.startswith(expected_prefix) and not lower.endswith('_base'):
            face_image = sprite_image(obj).convert('RGBA')
            faces[lower] = face_image

    face_dir = os.path.join(root, 'faces')
    try:
        os.makedirs(face_dir, exist_ok=True)
    except OSError as exc:
        raise RuntimeError('无法创建立绘目录：%s' % exc) from exc
    face_files = {}
    for name, image in faces.items():
        relative = 'faces/%s.png' % safe(name)
        image.save(os.path.join(root, relative))
        face_files[name] = relative

    base_rel = 'portraits/base/%s_%s.png' % (safe(raw_id), body_lower)
    try:
        os.makedirs(os.path.dirname(os.path.join(root, base_rel)), exist_ok=True)
    except OSError as exc:
        raise RuntimeError('无法创建立绘目录：%s' % exc) from exc
    base_image.save(os.path.join(root, base_rel))
    portrait_rel = 'portraits/%s_%s.png' % (safe(raw_id), body_lower)

    layout = None
    image_group = (base_info or {}).get('ImageGroup') or {}
    if base_info and 'ExpressionCutRectLeft' in base_info:
        layout = {
            'x': int(base_info.get('ExpressionCutRectLeft') or 0),
            'y': int(base_info.get('ExpressionCutRectTop') or 0),
            'w': int(base_info.get('ExpressionCutRectWidth') or 0),
            'h': int(base_info.get('ExpressionCutRectHeight') or 0),
        }
    chosen_face = None
    for name in faces:
        if name.endswith('_8aee967b'):
            chosen_face = name
            break
    if chosen_face is None and image_group.get('ExpressionImages'):
        wanted = str(image_group['ExpressionImages'][0]).lower()
        if wanted in faces:
            chosen_face = wanted
    if chosen_face is None and faces:
        chosen_face = sorted(faces)[0]
    composite = base_image.copy()
    if chosen_face and layout and layout['w'] > 0 and layout['h'] > 0:
        patch = faces[chosen_face]
        if patch.size != (layout['w'], layout['h']):
            patch = patch.resize((layout['w'], layout['h']))
        composite.alpha_composite(patch, (layout['x'], layout['y']))
    elif chosen_face and not layout:
        patch = faces[chosen_face]
        # Fallback: place face over the head area if metadata lacks a cut rect.
        layout = {'x': max(0, (width - patch.size[0]) // 2), 'y': max(0, int(height * 0.08)), 'w': patch.size[0], 'h': patch.size[1]}
        composite.alpha_composite(patch, (layout['x'], layout['y']))
    composite.save(os.path.join(root, portrait_rel))
    return {
        'ok': True,
        'portraitFile': portrait_rel,
        'baseFile': base_rel,
        'faceFiles': face_files,
        'layout': layout,
        'width': width,
        'height': height,
        'faces': sorted(face_files.keys()),
    }


def handle_images(request):
    source = request['file']
    root = request['libraryRoot']
    sprites = []
    textures = []
    for obj, kind in load_objects(source):
        if kind == 'Sprite':
            sprites.append(obj)
        elif kind == 'Texture2D':
            textures.append(obj)
    lower_sprites = {object_name(obj).lower(): obj for obj in sprites}
    lower_textures = {object_name(obj).lower(): obj for obj in textures}
    out = []
    for item in request.get('items', []):
        try:
            want = str(item.get('object') or '')
            chosen = None
            if want:
                chosen = lower_sprites.get(want.lower())
                if chosen is None:
                    chosen = lower_textures.get(want.lower())
            if chosen is None and item.get('fallback', True):
                if sprites:
                    chosen = sprites[0]
                elif textures:
                    chosen = textures[0]
            if chosen is None:
                raise RuntimeError('图像对象不存在：%s' % want)
            image = sprite_image(chosen) if chosen.type.name == 'Sprite' else chosen.read().image
            if image.mode not in ('RGB', 'RGBA'):
                image = image.convert('RGBA')
            relative = item['out']
            target = os.path.abspath(os.path.join(root, relative))
            base = os.path.abspath(root)
            if not (target == base or target.startswith(base + os.sep)):
                raise RuntimeError('无效输出路径')
            os.makedirs(os.path.dirname(target), exist_ok=True)
            image.save(target)
            out.append({'ok': True, 'object': want, 'file': relative.replace('\\', '/'), 'width': image.size[0], 'height': image.size[1]})
        except Exception as exc:
            out.append({'ok': False, 'object': item.get('object'), 'out': item.get('out'), 'error': str(exc)})
    return {'ok': True, 'items': out}


def handle_audio(request):
    source = request['file']
    root = request['libraryRoot']
    directory = request.get('dir') or 'audio'
    single_name = request.get('singleName')
    clips = []
    for obj, kind in load_objects(source):
        if kind == 'AudioClip':
            clips.append(obj)
    out = []
    for index, obj in enumerate(clips):
        try:
            asset = obj.read()
            samples = asset.samples
            if not samples:
                continue
            key = list(samples.keys())[0]
            ext = os.path.splitext(key)[1] or '.m4a'
            data = samples[key]
            name = object_name(obj) or os.path.splitext(key)[0]
            if index == 0 and single_name:
                filename = safe(os.path.splitext(single_name)[0]) + ext
            else:
                filename = safe(name) + ext
            relative = '%s/%s' % (directory.strip('/'), filename)
            write_rel(root, relative, data)
            out.append({'name': name, 'file': relative, 'size': len(data)})
        except Exception as exc:
            out.append({'name': object_name(obj), 'error': str(exc)})
    if not out:
        raise RuntimeError('AudioClip 不存在')
    return {'ok': True, 'clips': out}


def main():
    try:
        request = json.loads(sys.stdin.read() or '{}')
        action = request.get('action')
        handlers = {
            'scripts_extract': handle_scripts,
            'stand': handle_stand,
            'images': handle_images,
            'audio': handle_audio,
        }
        if action not in handlers:
            raise RuntimeError('未知操作：%s' % action)
        print(json.dumps(handlers[action](request), ensure_ascii=False))
    except Exception as exc:
        print(json.dumps({'error': str(exc)}, ensure_ascii=False))


if __name__ == '__main__':
    main()
