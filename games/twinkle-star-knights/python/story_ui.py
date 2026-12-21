"""Export original UI sprite metadata; the browser cuts and tints the frames."""
import hashlib
import io
import json
from UnityPy.export import SpriteHelper  # type: ignore
from UnityPy.enums import SpritePackingRotation  # type: ignore

SPRITES = {
    'message': 'message_bg', 'messageAdd': 'message_bg_add', 'fullMessage': 'message_bg_all',
    'name': 'name_bg', 'next': 'icon_click', 'nextAdd': 'icon_click_add',
    'auto': 'btn_adv_auto_off', 'autoOn': 'btn_adv_auto_on', 'speed': 'btn_adv_speed_off', 'speedOn': 'btn_adv_speed_on',
    'menu': 'btn_adv_menu', 'menuOn': 'btn_adv_menu_close', 'menuBg': 'adv_btn_bg',
    'log': 'btn_adv_log', 'hide': 'btn_adv_hidden', 'settings': 'btn_adv_setting', 'skip': 'btn_adv_skip',
    'reset': 'btn_adv_reset', 'mute': 'btn_adv_mute', 'voice': 'btn_adv_voice', 'voiceOn': 'btn_adv_voice_on',
    'window': 'adv_modal_window', 'logRow': 'common_base', 'choice': 'btn_select_01', 'choiceOn': 'btn_select_02',
    'modal': 'modal_window', 'panel': 'window_inner_A', 'close': 'btn_close', 'button': 'btn_common', 'confirm': 'btn_enter', 'selected': 'btn_select',
    'tabLeft': 'btn_tab_l_off', 'tabLeftOn': 'btn_tab_l_on', 'tabRight': 'btn_tab_r_off', 'tabRightOn': 'btn_tab_r_on',
    'minus': 'btn_minus_s', 'plus': 'btn_add_s', 'sound': 'btn_mute_off', 'soundOff': 'btn_mute_on', 'help': 'btn_help', 'slider': 'btn_slider',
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
    if width <= 0 or height <= 0 or width * height > 32 * 1024 * 1024:
        raise ValueError('Sprite dimensions exceed limit')
    output = [round(sprite.m_Rect.width), round(sprite.m_Rect.height)]
    border = sprite.m_Border
    borders = [border.w, border.z, border.y, border.x]
    top_border, right_border, bottom_border, left_border = map(round, borders)
    effective = [output[0] + (1 if left_border + right_border == output[0] else 0),
                 output[1] + (1 if top_border + bottom_border == output[1] else 0)]
    return {'file': file, 'texture': [texture.width, texture.height],
            'rect': [left, top, right, bottom], 'rotation': rotation,
            'offset': [round(data.textureRectOffset.x * scale), round(data.textureRectOffset.y * scale)],
            'canvas': [width, height], 'target': output,
            'stretchable': borders, 'name': sprite.m_Name,
            'width': effective[0], 'height': effective[1], 'border': borders}


def export_ui(env, root, save):
    available = {o.peek_name(): o for o in env.objects if o.type.name == 'Sprite'}
    files = set()
    def save_atlas(image):
        stream = io.BytesIO()
        image.save(stream, format='PNG')
        content = stream.getvalue()
        file = save(root, 'story-ui/' + hashlib.sha256(content).hexdigest() + '.png', content)
        files.add(file)
        return file
    sprites = {}
    for key, name in SPRITES.items():
        sprite = available[name].read()
        descriptor = sprite_descriptor(sprite, save_atlas)
        if key == 'logRow':
            # BackLogItem.Image in AdventureView: original vertex color.
            descriptor['tint'] = [77, 77, 141, 177]
        sprites[key] = descriptor
    # Measurements read from AdventureView / MessageWindow in the native client.
    theme = {'version': 4, 'width': 1280, 'height': 720, 'sprites': sprites}
    file = save(root, 'story-ui/theme.json', json.dumps(theme, ensure_ascii=False).encode('utf8'))
    return {'file': file, 'files': sorted(files | {file})}
