"""Read decrypted Unity bundles for Monster Musume TDX. No game code is executed."""
import hashlib
import io
import json
import pathlib
import re
import sys

import UnityPy  # type: ignore


def save(root, relative, data):
    target = (root / relative).resolve()
    if not target.is_relative_to(root.resolve()):
        raise ValueError('Unsafe export path')
    target.parent.mkdir(parents=True, exist_ok=True)
    if not target.exists() or target.read_bytes() != data:
        temporary = target.with_suffix(target.suffix + '.tmp')
        temporary.write_bytes(data)
        temporary.replace(target)
    return relative


def raw_bytes(value):
    if isinstance(value, str):
        return value.encode('utf8', 'surrogateescape')
    return value


def clean(value):
    if value is None:
        return ''
    return str(value).strip()


def stem_of(file_name):
    return pathlib.PurePosixPath(clean(file_name).replace('\\', '/')).stem


def texture_bundle(texture_type, file_name):
    stem = stem_of(file_name)
    if texture_type == 'Bg':
        return 'Bg/' + stem
    if texture_type == 'Event':
        return 'scn_res/' + stem
    return 'Sprite/' + stem


def sound_bundle(sound_type, file_name):
    stem = stem_of(file_name)
    if sound_type == 'Bgm':
        return 'Bgm/' + stem
    if sound_type == 'Ambience':
        return 'Ambience/' + stem
    return 'Se/' + stem


def character_bundle(file_name):
    stem = stem_of(file_name)
    return 'Pose/' + stem if stem else ''


def read_config(path):
    env = UnityPy.load(str(path))
    characters = []
    textures = {}
    sounds = {}
    for obj in env.objects:
        if obj.type.name != 'MonoBehaviour':
            continue
        try:
            data = obj.read_typetree()
        except Exception:
            continue
        for sheet in data.get('settingList') or []:
            if not isinstance(sheet, dict):
                continue
            kind = clean(sheet.get('name', '')).rsplit(':', 1)[-1]
            rows = sheet.get('rows') or []
            if kind == 'Character':
                for row in rows:
                    if not isinstance(row, dict) or row.get('isCommentOut'):
                        continue
                    strings = row.get('strings') or []
                    if len(strings) < 12:
                        continue
                    label = clean(strings[1])
                    file_name = clean(strings[11])
                    if not label or label == 'CharacterName' or not file_name:
                        continue
                    characters.append({
                        'label': label,
                        'nameText': clean(strings[3]),
                        'fileName': file_name,
                        'fileType': clean(strings[13]) if len(strings) > 13 else '',
                        'scale': clean(strings[9]) if len(strings) > 9 else '',
                        'stem': stem_of(file_name),
                        'bundle': character_bundle(file_name),
                    })
            elif kind == 'Texture':
                for row in rows:
                    if not isinstance(row, dict) or row.get('isCommentOut'):
                        continue
                    strings = row.get('strings') or []
                    if len(strings) < 4:
                        continue
                    label = clean(strings[1])
                    file_name = clean(strings[3])
                    if not label or label == 'Label' or not file_name:
                        continue
                    texture_type = clean(strings[2])
                    textures.setdefault(label, {
                        'label': label,
                        'type': texture_type,
                        'fileName': file_name,
                        'stem': stem_of(file_name),
                        'bundle': texture_bundle(texture_type, file_name),
                    })
            elif kind == 'Sound':
                for row in rows:
                    if not isinstance(row, dict) or row.get('isCommentOut'):
                        continue
                    strings = row.get('strings') or []
                    if len(strings) < 5:
                        continue
                    label = clean(strings[1])
                    file_name = clean(strings[4])
                    if not label or label == 'Label' or not file_name:
                        continue
                    sound_type = clean(strings[3])
                    sounds.setdefault(label, {
                        'label': label,
                        'title': clean(strings[2]),
                        'type': sound_type,
                        'fileName': file_name,
                        'stem': stem_of(file_name),
                        'bundle': sound_bundle(sound_type, file_name),
                    })
    return {
        'characters': characters,
        'textures': textures,
        'sounds': sounds,
        'characterByLabel': {item['label']: item for item in characters},
        'characterByName': {item['nameText']: item for item in characters if item.get('nameText')},
    }


def read_tables(path):
    env = UnityPy.load(path)
    tables = {}
    for obj in env.objects:
        if obj.type.name != 'MonoBehaviour':
            continue
        try:
            data = obj.read_typetree()
        except Exception:
            continue
        name, table = data.get('m_Name'), data.get('table')
        if isinstance(name, str) and isinstance(table, list):
            tables[name] = table
    return tables


def read_units(path):
    env = UnityPy.load(path)
    units = []
    for obj in env.objects:
        if obj.type.name != 'MonoBehaviour':
            continue
        try:
            data = obj.read_typetree()
        except Exception:
            continue
        if 'id' in data and 'resource' in data and 'type' in data:
            units.append(data)
    return units


def build_catalog(tables_path, units_path, config_path=None):
    tables = read_tables(tables_path)
    units = read_units(units_path)
    config = read_config(config_path) if config_path else {'characters': []}
    char_rows = config.get('characters') or []

    skins = {}
    for row in tables.get('unit_skin_data', []):
        try:
            skins.setdefault(int(row['unit_card_id']), []).append(row)
        except (KeyError, TypeError, ValueError):
            continue

    rarity = {}
    for row in tables.get('unit_rarity', []):
        try:
            rarity[int(row['id'])] = row.get('idName') or row.get('name') or ''
        except (KeyError, TypeError, ValueError):
            continue

    stories = {}
    for row in tables.get('story_data_unit', []):
        try:
            stories.setdefault(int(row['story_id']), []).append(row)
        except (KeyError, TypeError, ValueError):
            continue

    voice_titles = []
    for row in tables.get('sound_voice_data', []):
        try:
            title = clean(row.get('title'))
            if title:
                voice_titles.append({
                    'id': int(row.get('id', 0) or 0),
                    'fileId': int(row.get('file_id', 0) or 0),
                    'title': title,
                })
        except (TypeError, ValueError):
            continue

    roles = []
    for unit in units:
        try:
            if int(unit.get('type', 0)) != 1:
                continue
            uid = int(unit['id'])
            base = int(unit['resource'])
        except (KeyError, TypeError, ValueError):
            continue

        portraits = []
        seen = set()
        resource_labels = {}
        for row in sorted(skins.get(uid, []), key=lambda r: int(r.get('skin_id', 0) or 0)):
            try:
                resource = int(row['resource_id'])
            except (KeyError, TypeError, ValueError):
                continue
            if resource in seen:
                continue
            seen.add(resource)
            label = clean(row.get('name')) or ('icon ' + str(resource))
            resource_labels[resource] = label
            portraits.append({'resource': resource, 'label': label})
        if base not in seen:
            portraits.insert(0, {'resource': base, 'label': 'icon'})
            resource_labels.setdefault(base, 'base')

        resources = [base]
        for item in portraits:
            if item['resource'] not in resources:
                resources.append(item['resource'])
        resource_set = set(resources)
        name = clean(unit.get('charaName') or unit.get('nickname') or uid)
        aliases = []
        for value in (name, unit.get('kana'), unit.get('nickname')):
            text = clean(value)
            if text and text not in aliases:
                aliases.append(text)

        poses = []
        motions = []
        seen_poses = set()
        seen_motions = set()
        for row in char_rows:
            stem = row.get('stem') or ''
            if stem.startswith('pose_'):
                match = re.match(r'^pose_(\d+)_', stem)
                if not match or int(match.group(1)) not in resource_set:
                    continue
                if stem in seen_poses:
                    continue
                seen_poses.add(stem)
                resource = int(match.group(1))
                poses.append({
                    'resource': resource,
                    'stem': stem,
                    'bundle': 'Pose/' + stem,
                    'label': resource_labels.get(resource) or row.get('label') or 'pose',
                })
            elif stem.startswith('r18_'):
                match = re.match(r'^r18_(\d+)_', stem)
                if not match or int(match.group(1)) not in resource_set:
                    continue
                name_text = row.get('nameText') or ''
                if name_text != name and name_text not in aliases:
                    continue
                if stem in seen_motions:
                    continue
                seen_motions.add(stem)
                motions.append({
                    'resource': int(match.group(1)),
                    'stem': stem,
                    'bundle': 'Pose/' + stem,
                    'label': row.get('label') or 'motion',
                })

        role_stories = []
        for row in sorted(stories.get(uid, []), key=lambda r: int(r.get('id', 0) or 0)):
            scenario = clean(row.get('scenario_name'))
            if not scenario:
                continue
            title = clean(row.get('title'))
            chapter = clean(row.get('chapter_name'))
            role_stories.append({
                'id': str(row.get('id')),
                'title': title or chapter or scenario,
                'chapterName': chapter,
                'scenarioName': scenario,
                'adult': bool(row.get('r18')),
                'order': int(row.get('id', 0) or 0),
            })

        rarity_id = int(unit.get('rarityId', 0) or 0)
        roles.append({
            'id': str(uid),
            'name': name,
            'nameAliases': aliases,
            'rarityId': rarity_id,
            'rarityLabel': rarity.get(rarity_id, ''),
            'resources': resources,
            'portraits': portraits,
            'poses': poses,
            'motions': motions,
            'stories': role_stories,
        })

    roles.sort(key=lambda role: int(role['id']))
    return {'roles': roles, 'voiceTitles': voice_titles}


def voice_info(path):
    text = clean(path)
    suffix = text.rsplit('_', 1)[-1] if '_' in text else ''
    if re.fullmatch(r'[A-Za-z0-9_]+/[A-Za-z0-9_/]+', text) and '..' not in text:
        bundle = 'Voice/' + text.replace('/', '_')
        return bundle, int(suffix) if re.fullmatch(r'\d{1,3}', suffix) else 0
    match = re.match(r'^ch_(\d+)/', text)
    if match and re.fullmatch(r'\d{3}', suffix):
        cid = match.group(1)
        bundle = 'Voice/ch_%s_General_Basic_%s_%s' % (cid, cid, suffix)
        return bundle, int(suffix)
    return '', 0


def parse_book(path, config_path=None, config=None):
    if config is None:
        if config_path:
            config = read_config(config_path)
        else:
            config = {'characterByLabel': {}, 'textures': {}, 'sounds': {}}
    env = UnityPy.load(str(path))
    rows = []
    for obj in env.objects:
        if obj.type.name != 'MonoBehaviour':
            continue
        try:
            data = obj.read_typetree()
        except Exception:
            continue
        grids = data.get('importGridList')
        if not isinstance(grids, list):
            continue
        for grid in grids:
            if isinstance(grid, dict):
                for row in grid.get('rows', []) or []:
                    rows.append(row)
        break

    steps = []
    bgm = []
    se = []
    backgrounds = []
    sprites = []
    voices = []
    poses = []
    dialogue = 0
    voice_total = 0

    def add_unique(items, value):
        if value and value not in items:
            items.append(value)

    for row in rows:
        if not isinstance(row, dict) or row.get('isCommentOut'):
            continue
        strings = row.get('strings') or []
        if not isinstance(strings, list) or len(strings) < 2:
            continue

        def arg(index):
            if index < len(strings):
                return clean(strings[index])
            return ''

        command = arg(1)
        if not command:
            text = arg(9)
            speaker = arg(2)
            expression = arg(3)
            layer = arg(4)
            info = config['characterByLabel'].get(speaker) if speaker else None
            if not text:
                # Utage uses text-less rows with a character label to drive the
                # character layer (for example R18 Spine animations: Wait/Fast/Finish).
                if info:
                    if expression == '<Off>':
                        steps.append({'op': 'characterOff', 'label': speaker})
                    else:
                        steps.append({
                            'op': 'character',
                            'label': speaker,
                            'pose': info['stem'],
                            'poseBundle': info['bundle'],
                            'expression': expression,
                            'layer': layer,
                        })
                        add_unique(poses, info['stem'])
                continue
            step = {
                'op': 'text',
                'text': text,
                'speaker': speaker,
                'expression': expression,
                'layer': layer,
            }
            if info:
                step['characterLabel'] = speaker
                step['pose'] = info['stem']
                step['poseBundle'] = info['bundle']
                add_unique(poses, info['stem'])
            voice = arg(11)
            if voice:
                step['voice'] = voice
                bundle, file_id = voice_info(voice)
                if bundle:
                    step['voiceBundle'] = bundle
                    step['voiceId'] = str(file_id)
                add_unique(voices, voice)
                voice_total += 1
            steps.append(step)
            dialogue += 1
            continue

        if command == 'Command':
            continue

        if command == 'Tween':
            label = arg(2)
            action = arg(3)
            params = arg(4)
            if label and action in ('ScaleTo', 'MoveTo'):
                steps.append({'op': 'characterTween', 'label': label, 'action': action, 'params': params})
            continue

        if command == 'Bgm':
            label = arg(2)
            if label:
                step = {'op': 'bgm', 'name': label}
                info = config['sounds'].get(label)
                if info:
                    step['bundle'] = info['bundle']
                add_unique(bgm, label)
                steps.append(step)
        elif command == 'StopBgm':
            steps.append({'op': 'stopBgm'})
        elif command in ('Bg', 'BgEvent'):
            label = arg(2)
            if label:
                step = {'op': 'bg', 'label': label}
                info = config['textures'].get(label)
                if info:
                    step['bundle'] = info['bundle']
                    step['kind'] = info['type']
                add_unique(backgrounds, label)
                steps.append(step)
        elif command in ('BgOff', 'BgEventOff'):
            steps.append({'op': 'bgClear'})
        elif command == 'Se':
            label = arg(2)
            if label:
                step = {'op': 'se', 'label': label}
                info = config['sounds'].get(label)
                if info:
                    step['bundle'] = info['bundle']
                add_unique(se, label)
                steps.append(step)
        elif command == 'StopSound':
            steps.append({'op': 'stopSound', 'target': arg(2)})
        elif command == 'Sprite':
            name = arg(2)
            label = arg(3)
            step = {
                'op': 'sprite',
                'name': name,
                'label': label,
                'layer': arg(4),
                'order': arg(5),
            }
            info = config['textures'].get(label)
            if info:
                step['bundle'] = info['bundle']
                step['kind'] = info['type']
            add_unique(sprites, label)
            steps.append(step)
        elif command == 'SpriteOff':
            steps.append({'op': 'spriteOff', 'name': arg(2)})
        elif command == 'CharacterOff':
            steps.append({'op': 'characterOff'})

    return {
        'steps': steps,
        'bgm': bgm,
        'se': se,
        'bg': backgrounds,
        'sprites': sprites,
        'poses': poses,
        'voices': voices,
        'dialogue': dialogue,
        'voiceTotal': voice_total,
    }


def rescale_atlas(atlas, texture_sizes):
    out = []
    page = None
    scale = (1.0, 1.0)
    in_regions = False
    for line in atlas.splitlines():
        stripped = line.strip()
        if stripped.lower().endswith(('.png', '.jpg')):
            page = stripped
            scale = (1.0, 1.0)
            in_regions = False
            out.append(line)
            continue
        if page is None:
            out.append(line)
            continue
        if not in_regions:
            if not stripped:
                out.append(line)
                continue
            if not line[:1].isspace() and ':' in stripped:
                key, value = stripped.split(':', 1)
                if key.strip() == 'size':
                    try:
                        width, height = [int(float(x.strip())) for x in value.split(',')[:2]]
                    except ValueError:
                        width = height = 0
                    actual = texture_sizes.get(page)
                    if width > 0 and height > 0 and actual and actual[0] > 0 and actual[1] > 0 and actual != (width, height):
                        scale = (actual[0] / width, actual[1] / height)
                        out.append('size: %d,%d' % (actual[0], actual[1]))
                        continue
                out.append(line)
                continue
            if ':' not in stripped:
                in_regions = True
                out.append(line)
                continue
            out.append(line)
            continue
        if not stripped:
            in_regions = False
            page = None
            scale = (1.0, 1.0)
            out.append(line)
            continue
        if ':' in stripped:
            key, value = stripped.split(':', 1)
            if key.strip() in ('xy', 'size', 'orig', 'offset'):
                values = []
                for index, raw_value in enumerate(value.split(',')):
                    raw_value = raw_value.strip()
                    if not raw_value:
                        continue
                    factor = scale[0] if index % 2 == 0 else scale[1]
                    values.append(str(int(round(float(raw_value) * factor))))
                indent = line[:len(line) - len(line.lstrip())]
                out.append('%s%s: %s' % (indent, key.strip(), ', '.join(values)))
                continue
        out.append(line)
    return '\n'.join(out) + '\n'


def export_image(output, request):
    env = UnityPy.load(*request['files'])
    textures = []
    for obj in env.objects:
        if obj.type.name == 'Texture2D':
            textures.append(obj.read())
    if not textures:
        raise ValueError('Texture2D missing')
    preferred = [item for item in textures if not str(item.m_Name).endswith('_s')] or textures
    preferred.sort(key=lambda item: item.m_Width * item.m_Height, reverse=True)
    picture = preferred[0].image
    if picture is None:
        raise ValueError('Texture has no image')
    picture = picture.convert('RGBA')
    if picture.width * picture.height > 32 * 1024 * 1024:
        raise ValueError('Texture dimensions exceed limit')
    buffer = io.BytesIO()
    picture.save(buffer, format='PNG')
    data = buffer.getvalue()
    return {'image': {
        'file': save(output, 'images/' + hashlib.sha256(data).hexdigest() + '.png', data),
        'width': picture.width,
        'height': picture.height,
    }}


def export_audio(output, request):
    env = UnityPy.load(*request['files'])
    for obj in env.objects:
        if obj.type.name != 'AudioClip':
            continue
        clip = obj.read()
        samples = list(clip.samples.items())
        if not samples:
            raise ValueError('AudioClip has no samples')
        name, data = samples[0]
        suffix = pathlib.Path(name).suffix.lower()
        if suffix not in ('.wav', '.ogg', '.mp3', '.m4a', '.aac'):
            suffix = '.m4a'
        return {'audio': {
            'file': save(output, 'audio/' + hashlib.sha256(data).hexdigest() + suffix, data),
        }}
    raise ValueError('AudioClip missing')


def export_skeleton(output, request):
    env = UnityPy.load(*request['files'])
    texts = {}
    textures = {}
    for obj in env.objects:
        name = obj.peek_name()
        if obj.type.name == 'TextAsset':
            texts[name] = raw_bytes(obj.read().m_Script)
        elif obj.type.name == 'Texture2D':
            textures[name] = obj
    atlas_names = [name for name in texts if name.endswith('.atlas')]
    if not atlas_names:
        raise ValueError('Atlas missing')
    atlas_name = atlas_names[0]
    stem = atlas_name[:-6]
    skel_name = None
    for candidate in (stem + '.skel', stem + '.json', stem):
        if candidate in texts:
            skel_name = candidate
            break
    if skel_name is None:
        candidates = [name for name in texts if name != atlas_name]
        if len(candidates) == 1:
            skel_name = candidates[0]
    if skel_name is None:
        raise ValueError('Skeleton TextAsset missing')
    skeleton = texts[skel_name]
    is_json = skeleton.lstrip().startswith(b'{')
    extension = '.json' if is_json else '.skel'
    atlas = texts[atlas_name].decode('utf8')

    page_names = []
    for line in atlas.splitlines():
        stripped = line.strip()
        if stripped.lower().endswith(('.png', '.jpg')):
            page_names.append(stripped)
    if not page_names:
        raise ValueError('Atlas pages missing')

    sizes = {}
    for page in page_names:
        texture_name = pathlib.PurePosixPath(page).stem
        texture = textures.get(texture_name)
        if texture is None:
            raise ValueError('Texture page missing: ' + page)
        data = texture.read()
        sizes[page] = (int(data.m_Width), int(data.m_Height))
    atlas = rescale_atlas(atlas, sizes)

    folder = 'skeletons/' + stem
    skel_file = folder + '/' + stem + extension
    atlas_file = folder + '/' + stem + '.atlas'
    files = []

    for page in page_names:
        if any(part == '..' for part in pathlib.PurePosixPath(page).parts):
            raise ValueError('Invalid atlas page')
        texture = textures.get(pathlib.PurePosixPath(page).stem)
        if texture is None:
            raise ValueError('Texture page missing: ' + page)
        data = texture.read()
        image = data.image
        if image is None:
            raise ValueError('Texture has no image: ' + page)
        if image.width * image.height > 32 * 1024 * 1024:
            raise ValueError('Texture too large')
        target = (output / folder / page).resolve()
        if not target.is_relative_to(output.resolve()):
            raise ValueError('Unsafe export path')
        target.parent.mkdir(parents=True, exist_ok=True)
        image.save(target, format='PNG')
        files.append(folder + '/' + page)

    save(output, skel_file, skeleton)
    save(output, atlas_file, atlas.encode('utf8'))
    files.extend([skel_file, atlas_file])
    return {'model': {
        'file': skel_file,
        'atlas': atlas_file,
        'files': files,
        'format': 'json' if is_json else 'skel',
    }}


def export(request):
    output = pathlib.Path(request['output']).resolve()
    results = []
    for item in request.get('requests', []):
        try:
            if item['kind'] == 'image':
                result = export_image(output, item)
            elif item['kind'] == 'audio':
                result = export_audio(output, item)
            elif item['kind'] == 'skeleton':
                result = export_skeleton(output, item)
            else:
                raise ValueError('Unsupported export kind')
            results.append({'id': item['id'], **result})
        except Exception as error:
            results.append({'id': item['id'], 'error': str(error)})
    return results


def main(request):
    command = request.get('command')
    files = request.get('files')
    if command == 'config':
        return read_config(files[0])
    if command == 'catalog':
        return build_catalog(files['tables'], files['units'], files.get('config'))
    if command == 'book':
        return parse_book(files[0], files[1] if len(files) > 1 else None)
    if command == 'books':
        config = read_config(request['config']) if request.get('config') else None
        books = []
        for path in files:
            try:
                books.append({'book': parse_book(path, config=config)})
            except Exception as error:
                books.append({'error': str(error)})
        return {'books': books}
    if command == 'export':
        return export(request)
    raise ValueError('Unsupported command')


if __name__ == '__main__':
    try:
        payload = json.load(sys.stdin)
    except (json.JSONDecodeError, OSError) as error:
        raise ValueError('Failed to read request') from error
    print(json.dumps(main(payload), ensure_ascii=False, separators=(',', ':')))
