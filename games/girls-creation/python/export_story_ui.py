"""Extract UI sprite metadata and raw atlases; the browser cuts the frames."""
import hashlib
import io
import json
import pathlib
import sys
import UnityPy  # type: ignore
from UnityPy.export import SpriteHelper  # type: ignore
from UnityPy.enums import SpritePackingRotation  # type: ignore

SPRITES = {
    'message': 'MessageWindow', 'cgMessage': 'WhiteGradationFrame', 'cgLine': 'Line01Half', 'name': 'BaseName', 'next': 'DecoArrowBlack',
    'round': 'BtSM', 'roundOn': 'BtSMNormal', 'log': 'IconLog', 'auto': 'IconPlay',
    'autoOn': 'IconPlayOn', 'skip': 'IconSkip', 'hide': 'IconHide', 'settings': 'IconOption',
    'window': 'FrameMain', 'panel': 'TextFrame01', 'inset': 'BaseBeigeR8',
    'title': 'TitleM', 'titleLine': 'TitleDeco', 'chapter': 'titleBg',
    'button': 'BtMainWhite', 'buttonOn': 'BtMainYellow', 'reset': 'BtListGray',
    'line': 'Line01', 'check': 'IconCheckBox_off', 'checkOn': 'IconCheckBox_on',
    'artistFrame': 'UnitFrame_n', 'support3': 'SubCharaFrame_r',
    'support4': 'SubCharaFrame_sr', 'support5': 'SubCharaFrame_ssr',
}

ROTATIONS = {
    SpritePackingRotation.kSPRFlipHorizontal: 'flipH',
    SpritePackingRotation.kSPRFlipVertical: 'flipV',
    SpritePackingRotation.kSPRRotate180: 'rot180',
    SpritePackingRotation.kSPRRotate90: 'rot270',
}


def sprite_descriptor(sprite, save_atlas):
    """Describe Unity's trimmed sprite canvas so the browser can rebuild it."""
    data = sprite.m_RD
    if sprite.m_SpriteAtlas:
        atlas = sprite.m_SpriteAtlas.read()
        data = next(value for key, value in atlas.m_RenderDataMap if key == sprite.m_RenderDataKey)
    texture = SpriteHelper.get_image(sprite, data.texture, data.alphaTexture)
    file = save_atlas(texture)
    rect, scale = data.textureRect, data.downscaleMultiplier or 1
    left, top = round(rect.x * scale), round(rect.y * scale)
    right, bottom = round((rect.x + rect.width) * scale), round((rect.y + rect.height) * scale)
    settings = SpriteHelper.SpriteSettings(data.settingsRaw)
    rotation = ROTATIONS.get(settings.packingRotation, 'none') if settings.packed else 'none'
    width, height = round(sprite.m_Rect.width * scale), round(sprite.m_Rect.height * scale)
    if width <= 0 or height <= 0 or width * height > 4 * 1024 * 1024:
        raise ValueError('UI sprite exceeds size limit')
    output = [round(sprite.m_Rect.width), round(sprite.m_Rect.height)]
    border = sprite.m_Border
    return {'file': file, 'texture': [texture.width, texture.height],
            'rect': [left, top, right, bottom], 'rotation': rotation,
            'offset': [round(data.textureRectOffset.x * scale), round(data.textureRectOffset.y * scale)],
            'canvas': [width, height], 'target': output,
            'name': sprite.m_Name, 'width': output[0], 'height': output[1],
            'border': [border.w, border.z, border.y, border.x]}


def main():
    try:
        request = json.load(sys.stdin)
    except (ValueError, OSError) as error:
        raise SystemExit('界面导出请求无效：' + str(error)) from error
    root = pathlib.Path(request['output']).resolve()
    env = UnityPy.Environment()
    for item in request['assets']:
        env.load_file(item['input'])
    available = {o.peek_name(): o for o in env.objects if o.type.name == 'Sprite'}
    files = set()
    def save_atlas(image):
        stream = io.BytesIO()
        image.save(stream, format='PNG')
        content = stream.getvalue()
        file = 'story-ui/girls-creation/' + hashlib.sha256(content).hexdigest() + '.png'
        target = root / file
        target.parent.mkdir(parents=True, exist_ok=True)
        if not target.exists():
            target.write_bytes(content)
        files.add(file)
        return file
    sprites = {key: sprite_descriptor(available[name].read(), save_atlas) for key, name in SPRITES.items()}
    # Layout uses the original 1920 x 1080 stage. Graphics are cut in the browser;
    # only these measurements and semantic bindings are part of the code.
    theme = {'version': 2, 'width': 1920, 'height': 1080, 'sprites': sprites}
    file = 'story-ui/girls-creation/theme.json'
    (root / file).write_text(json.dumps(theme, ensure_ascii=False), encoding='utf8')
    print(json.dumps({'file': file, 'files': sorted(files | {file}), 'frames': {
        'artist': sprites['artistFrame'],
        'impression': {str(rarity): sprites['support' + str(rarity)] for rarity in (3, 4, 5)}}}))


if __name__ == '__main__':
    main()
