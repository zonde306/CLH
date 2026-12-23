import sys, os, json, re

try:
    import UnityPy
except Exception as exc:
    print(json.dumps({'error': 'UnityPy 未安装：%s' % exc}, ensure_ascii=False))
    sys.exit(1)


def text_bytes(asset):
    raw = getattr(asset, 'm_Script', None)
    if raw is None:
        raw = getattr(asset, 'script', b'')
    if isinstance(raw, str):
        raw = raw.encode('utf-8', 'surrogateescape')
    return bytes(raw)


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
    items = []
    for obj in env.objects:
        items.append((obj, obj.type.name))
    return items


def handle_manifest(request):
    source = request.get('source')
    items = load_objects(source)
    for obj, kind in items:
        if kind != 'AssetBundleManifest':
            continue
        data = obj.read()
        names = [[int(i), str(n)] for i, n in data.AssetBundleNames]
        infos = []
        for i, info in data.AssetBundleInfos:
            h = info.AssetBundleHash
            raw = ''.join('%02x' % getattr(h, 'bytes_%d_' % k) for k in range(16))
            deps = [str(d) for d in (info.AssetBundleDependencies or [])]
            infos.append([int(i), raw, deps])
        return {'names': names, 'infos': infos}
    raise RuntimeError('AssetBundleManifest 不存在')


def handle_text(request):
    out = []
    for item in request.get('items', []):
        try:
            want = item.get('name')
            target = None
            for obj, kind in load_objects(item['source']):
                if kind != 'TextAsset':
                    continue
                if want and object_name(obj) != want:
                    continue
                target = obj
                break
            if target is None:
                raise RuntimeError('TextAsset 不存在')
            data = text_bytes(target.read())
            output = item['output']
            os.makedirs(os.path.dirname(output), exist_ok=True)
            with open(output, 'wb') as fh:
                fh.write(data)
            out.append({'id': item.get('id'), 'ok': True, 'size': len(data), 'file': output})
        except Exception as exc:
            out.append({'id': item.get('id'), 'ok': False, 'error': str(exc)})
    return {'items': out}


def handle_movie(request):
    return handle_text(request)



def _face_hole(base, fw, fh):
    """Find the transparent rectangular face hole inside a standing base image."""
    width, height = base.size
    if fw >= width or fh >= height:
        return None
    alpha = base.convert('RGBA').getchannel('A').tobytes()
    integral = [[0] * (width + 1) for _ in range(height + 1)]
    for y in range(height):
        prev = integral[y]
        current = integral[y + 1]
        row = 0
        offset = y * width
        for x in range(width):
            if alpha[offset + x] == 0:
                row += 1
            current[x + 1] = prev[x + 1] + row

    def count_transparent(x, y, w, h):
        return integral[y + h][x + w] - integral[y][x + w] - integral[y + h][x] + integral[y][x]

    def opaque_ratio(x, y, w, h):
        return 1.0 - count_transparent(x, y, w, h) / float(w * h)

    best = None
    best_score = 0.0
    full = fw * fh
    for y in range(1, height - fh):
        for x in range(1, width - fw):
            if count_transparent(x, y, fw, fh) != full:
                continue
            top = opaque_ratio(x, y - 1, fw, 1)
            if top < 0.12:
                continue
            score = (top + opaque_ratio(x, y + fh, fw, 1) + opaque_ratio(x - 1, y, 1, fh) + opaque_ratio(x + fw, y, 1, fh)) / 4.0
            if score > best_score:
                best_score = score
                best = (x, y)
    if best is None or best_score < 0.15:
        return None
    return {'x': best[0], 'y': best[1], 'w': fw, 'h': fh}


def _compose_faces(base, faces, layout, chosen):
    face = faces.get(chosen) or faces[min(faces)]
    patch = face.resize((layout['w'], layout['h'])) if face.size != (layout['w'], layout['h']) else face
    canvas = base.convert('RGBA').copy()
    canvas.alpha_composite(patch, (layout['x'], layout['y']))
    return canvas


def handle_image(request):
    out = []
    for item in request.get('items', []):
        try:
            want = item.get('object')
            sprites = []
            textures = []
            for obj, kind in load_objects(item['source']):
                if kind == 'Sprite':
                    sprites.append(obj)
                elif kind == 'Texture2D':
                    textures.append(obj)
            chosen = None
            for obj in sprites:
                if want and object_name(obj) == want:
                    chosen = obj
                    break
            if chosen is None and sprites:
                chosen = sprites[0]
            if chosen is None:
                for obj in textures:
                    if want and object_name(obj) == want:
                        chosen = obj
                        break
            if chosen is None and textures:
                chosen = textures[0]
            if chosen is None:
                raise RuntimeError('没有可导出的图像对象')
            asset = chosen.read()
            image = asset.image
            if image.mode not in ('RGBA', 'RGB'):
                image = image.convert('RGBA')
            layout = None
            if item.get('faceDir'):
                faces = {}
                for obj in sprites:
                    match = re.search(r'_face(\d+)$', object_name(obj))
                    if not match:
                        continue
                    face_image = obj.read().image.convert('RGBA')
                    faces[int(match.group(1))] = face_image
                if faces:
                    first = faces[min(faces)]
                    hole = _face_hole(image, first.size[0], first.size[1])
                    if hole:
                        layout = dict(hole, width=image.size[0], height=image.size[1], faces=sorted(faces))
                        image = _compose_faces(image, faces, layout, int(item.get('face') or min(faces)))
                    face_dir = item['faceDir']
                    os.makedirs(face_dir, exist_ok=True)
                    prefix = item.get('facePrefix') or 'face'
                    for number, face_image in faces.items():
                        face_image.save(os.path.join(face_dir, '%s_face%04d.png' % (prefix, number)))
                    if layout:
                        meta = item.get('faceMeta') or os.path.join(face_dir, '%s.json' % prefix)
                        os.makedirs(os.path.dirname(meta), exist_ok=True)
                        with open(meta, 'w', encoding='utf-8') as fh:
                            json.dump(layout, fh, ensure_ascii=False)
            output = item['output']
            os.makedirs(os.path.dirname(output), exist_ok=True)
            image.save(output)
            width, height = image.size
            entry = {'id': item.get('id'), 'ok': True, 'file': output, 'width': width, 'height': height}
            if layout:
                entry['faceLayout'] = layout
            out.append(entry)
        except Exception as exc:
            out.append({'id': item.get('id'), 'ok': False, 'error': str(exc)})
    return {'items': out}


def handle_audio(request):
    out = []
    for item in request.get('items', []):
        try:
            want = item.get('clip')
            clips = []
            for obj, kind in load_objects(item['source']):
                if kind == 'AudioClip':
                    clips.append(obj)
            chosen = None
            for obj in clips:
                if want and object_name(obj) == want:
                    chosen = obj
                    break
            if chosen is None:
                # Some bundles only carry one clip; otherwise taking the first is still better than failing.
                chosen = clips[0] if clips else None
            if chosen is None:
                raise RuntimeError('AudioClip 不存在')
            asset = chosen.read()
            samples = asset.samples
            if not samples:
                raise RuntimeError('AudioClip 没有音频数据')
            key = list(samples.keys())[0]
            ext = os.path.splitext(key)[1] or '.m4a'
            data = samples[key]
            base = item['output']
            output = base if base.lower().endswith(ext.lower()) else base + ext
            os.makedirs(os.path.dirname(output), exist_ok=True)
            with open(output, 'wb') as fh:
                fh.write(data)
            out.append({'id': item.get('id'), 'ok': True, 'file': output, 'ext': ext, 'size': len(data)})
        except Exception as exc:
            out.append({'id': item.get('id'), 'ok': False, 'error': str(exc)})
    return {'items': out}


def main():
    try:
        request = json.loads(sys.stdin.read() or '{}')
        command = request.get('command')
        handlers = {
            'manifest': handle_manifest,
            'text': handle_text,
            'movie': handle_movie,
            'image': handle_image,
            'audio': handle_audio,
        }
        if command not in handlers:
            raise RuntimeError('未知命令：%s' % command)
        result = handlers[command](request)
        print(json.dumps(result, ensure_ascii=False))
    except Exception as exc:
        print(json.dumps({'error': str(exc)}, ensure_ascii=False))


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        print(json.dumps({'error': str(exc)}, ensure_ascii=False))
        sys.exit(1)
