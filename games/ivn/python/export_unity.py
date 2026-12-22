"""Read cataloged Unity objects without executing the client or playing media."""
import hashlib
import io
import json
import pathlib
import sys

import UnityPy  # type: ignore
from images import sprite_image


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


def raw(value):
    return value.encode('utf8', errors='surrogateescape') if isinstance(value, str) else bytes(value)


def is_value(value):
    return isinstance(value, dict) and 'value' in value and 'hasValue' in value


def unwrap(value, depth=0):
    if depth > 30:
        return '...'
    if is_value(value):
        return unwrap(value.get('value'), depth + 1)
    if isinstance(value, dict):
        if set(value.keys()) == {'name', 'value'}:
            return {'name': unwrap(value['name'], depth + 1), 'value': unwrap(value['value'], depth + 1)}
        return {key: unwrap(item, depth + 1) for key, item in value.items()
                if key not in ('playbackSpot', 'dynamicValue', 'lineHash', 'lineIndex')}
    if isinstance(value, list):
        return [unwrap(item, depth + 1) for item in value]
    return value


def resolve_text_parts(value, texts, depth=0):
    if depth > 40:
        return value
    if isinstance(value, dict):
        if isinstance(value.get('parts'), list):
            pieces = []
            for part in value['parts']:
                if not isinstance(part, dict):
                    pieces.append(str(part))
                    continue
                text = part.get('text')
                if text is None or text == '':
                    text = texts.get(str(part.get('id', '')), '')
                pieces.append(str(text or ''))
            return ''.join(pieces)
        return {key: resolve_text_parts(item, texts, depth + 1) for key, item in value.items()}
    if isinstance(value, list):
        return [resolve_text_parts(item, texts, depth + 1) for item in value]
    return value


def command_body(ref, texts=None):
    data = unwrap(ref.get('data') or {})
    data = resolve_text_parts(data, texts or {})
    condition = str(data.pop('ConditionalExpression', '') or '') if isinstance(data, dict) else ''
    if isinstance(data, dict):
        data.pop('Wait', None)
    return data, condition


def parse_script(obj):
    data = obj.parse_as_dict()
    references = {item['rid']: item for item in data.get('references', {}).get('RefIds', [])}
    text_map = data.get('textMap') or {}
    id_to_text = text_map.get('idToText') if isinstance(text_map, dict) else {}
    texts = {}
    if isinstance(id_to_text, dict):
        keys = id_to_text.get('keys') or []
        values = id_to_text.get('values') or []
        for index, key in enumerate(keys):
            if index < len(values):
                texts[str(key)] = str(values[index])
    lines = []
    for pointer in data.get('lines', []):
        item = references.get(pointer.get('rid'))
        if item is None:
            lines.append({'kind': 'empty'})
            continue
        name = item.get('type', {}).get('class', '')
        body = item.get('data') or {}
        if name == 'GenericTextScriptLine':
            commands = []
            for command in body.get('inlinedCommands', []):
                ref = references.get(command.get('rid'))
                if ref is None:
                    continue
                command_data, condition = command_body(ref, texts)
                command = {'type': ref.get('type', {}).get('class', ''), 'data': command_data}
                if condition:
                    command['condition'] = condition
                commands.append(command)
            lines.append({'kind': 'text', 'commands': commands})
        elif name == 'CommandScriptLine':
            ref = references.get((body.get('command') or {}).get('rid'))
            if ref is not None:
                command_data, condition = command_body(ref, texts)
                command = {'kind': 'command', 'type': ref.get('type', {}).get('class', ''), 'data': command_data}
                if condition:
                    command['condition'] = condition
                lines.append(command)
        elif name == 'LabelScriptLine':
            lines.append({'kind': 'label', 'label': body.get('labelText')})
        elif name == 'CommentScriptLine':
            lines.append({'kind': 'comment', 'text': body.get('commentText')})
        elif name == 'EmptyScriptLine':
            lines.append({'kind': 'empty'})
        else:
            lines.append({'kind': name, 'data': unwrap(body)})
    return {'name': data.get('m_Name'), 'lines': lines}


def image(root, obj):
    parsed = obj.parse_as_object()
    picture = sprite_image(parsed) if obj.type.name == 'Sprite' else parsed.image
    if picture.width * picture.height > 32 * 1024 * 1024:
        raise ValueError('Texture dimensions exceed limit')
    buffer = io.BytesIO()
    picture.save(buffer, format='PNG')
    data = buffer.getvalue()
    return {'file': save(root, 'images/' + hashlib.sha256(data).hexdigest() + '.png', data), 'width': picture.width, 'height': picture.height}


def match_container(env, item):
    type_name = str(item.get('type', '')).split('.')[-1]
    wanted = [type_name]
    if item.get('kind') == 'script':
        wanted = ['MonoBehaviour']
    matches = [value for name, value in env.container.items()
               if name.lower() == item['internalId'].lower() and value.type.name in wanted]
    if not matches:
        # Some Naninovel bundles store Japanese owner folders in a legacy
        # encoding that UnityPy decodes differently from the catalog string.
        basename = item['internalId'].rsplit('/', 1)[-1].lower()
        matches = [value for name, value in env.container.items()
                   if name.rsplit('/', 1)[-1].lower() == basename and value.type.name in wanted]
    return matches


def main(request):
    output = pathlib.Path(request['output']).resolve()
    if request['command'] != 'export':
        raise ValueError('Unsupported command')
    results, current_key, env = [], None, None
    for item in request['requests']:
        try:
            key = tuple(item['files'])
            if key != current_key:
                env, current_key = UnityPy.load(*key), key
            if env is None:
                raise ValueError('Game bundle is unavailable')
            matches = match_container(env, item)
            if len(matches) != 1:
                raise ValueError('Catalog object missing or ambiguous')
            obj = matches[0].deref() if hasattr(matches[0], 'deref') else matches[0]
            if item['kind'] == 'image':
                result = {'image': image(output, obj)}
            elif item['kind'] == 'audio':
                samples = list(obj.parse_as_object().samples.items())
                if len(samples) != 1:
                    raise ValueError('Expected one audio clip')
                name, data = samples[0]
                suffix = pathlib.Path(name).suffix.lower()
                if suffix not in ('.wav', '.ogg', '.mp3', '.m4a'):
                    raise ValueError('Unsupported audio format')
                result = {'audio': {'file': save(output, 'audio/' + hashlib.sha256(data).hexdigest() + suffix, data)}}
            elif item['kind'] == 'script':
                script = parse_script(obj)
                data = json.dumps(script, ensure_ascii=False, separators=(',', ':')).encode('utf8')
                result = {'script': save(output, 'scripts/' + hashlib.sha256(data).hexdigest() + '.json', data)}
            else:
                raise ValueError('Unsupported export kind')
            results.append({'id': item['id'], **result})
        except Exception as error:
            results.append({'id': item['id'], 'error': str(error)})
    return results


if __name__ == '__main__':
    try:
        request = json.load(sys.stdin)
    except (json.JSONDecodeError, OSError) as error:
        raise ValueError('Failed to read request') from error
    print(json.dumps(main(request), ensure_ascii=False))
