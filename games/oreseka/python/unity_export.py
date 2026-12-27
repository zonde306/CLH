"""OreSeka (Unity 2022.3, Addressables, standard UnityFS bundles, unencrypted) asset worker.

Commands (JSON-lines over stdin/stdout in `serve` mode, or `once '<json>'`):
  catalogData  { configAb, storyAb, sharedAb, jaAb, out }
  spine        { ab, outDir, which: 'main'|'alt' }
  audio        { ab, outDir, targets?: [{match, outName}], extractAll?: bool }
  image        { ab, outDir, sprites?: string[], names?: string[] }
"""
import contextlib
import io
import json
import os
import re
import struct
import sys
import time
import traceback
from collections import OrderedDict

import UnityPy
import UnityPy.config as unity_config

unity_config.FALLBACK_UNITY_VERSION = '2022.3.0f1'

MAX_ENV_CACHE = 6
_ENV_CACHE = OrderedDict()
KANA_RE = re.compile(r'[぀-ヿ]')
STORY_RE = re.compile(r'Character(\d+)_pose(\d+)')


def read_bytes(p: str) -> bytes:
    with open(p, 'rb') as f:
        return f.read()


def atomic_replace(tmp: str, p: str) -> None:
    for attempt in range(6):
        try:
            os.replace(tmp, p)
            return
        except PermissionError:
            if attempt == 5:
                raise
            time.sleep(0.2 * (attempt + 1))


def write_bytes(p: str, data: bytes) -> None:
    os.makedirs(os.path.dirname(os.path.abspath(p)), exist_ok=True)
    tmp = p + '.tmp.%d.%d' % (os.getpid(), time.time_ns())
    with open(tmp, 'wb') as f:
        f.write(data)
    atomic_replace(tmp, p)


def write_json_text(p: str, obj) -> None:
    os.makedirs(os.path.dirname(os.path.abspath(p)), exist_ok=True)
    tmp = p + '.tmp.%d.%d' % (os.getpid(), time.time_ns())
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(obj, f, ensure_ascii=False, separators=(',', ':'), default=json_default)
    atomic_replace(tmp, p)


def safe_name(s: str) -> str:
    s = ''.join(c if (c.isalnum() or c in '._-') else '_' for c in str(s))
    return s.lstrip('.') or 'asset'


def safe_rel(s: str) -> str:
    parts = [safe_name(p) for p in str(s).replace('\\', '/').split('/') if p and p not in ('.', '..')]
    return '/'.join(parts) or 'asset'


def json_default(o):
    if isinstance(o, (bytes, bytearray)):
        return o.decode('utf-8', 'replace')
    return str(o)


def load_env(path: str):
    key = os.path.abspath(path)
    mtime = os.path.getmtime(key)
    size = os.path.getsize(key)
    ck = (key, size, int(mtime))
    ent = _ENV_CACHE.get(ck)
    if ent is not None:
        _ENV_CACHE.move_to_end(ck)
        return ent
    raw = read_bytes(key)
    pos = raw.find(b'UnityFS')
    if pos < 0:
        raise ValueError('not a Unity bundle (missing UnityFS): ' + key)
    env = UnityPy.load(raw[pos:])
    _ENV_CACHE[ck] = env
    while len(_ENV_CACHE) > MAX_ENV_CACHE:
        _ENV_CACHE.popitem(last=False)
    return env


def text_asset_bytes(o) -> bytes:
    rd = o.get_raw_data()
    nlen = struct.unpack_from('<i', rd, 0)[0]
    p = (4 + nlen + 3) & ~3
    slen = struct.unpack_from('<i', rd, p)[0]
    if slen < 0 or p + 4 + slen > len(rd):
        tt = o.read_typetree()
        s = tt.get('m_Script', '')
        return s.encode('utf-8', 'surrogateescape') if isinstance(s, str) else bytes(s)
    return rd[p + 4:p + 4 + slen]


def step_text(st):
    for k in ('DialogContext', 'InterludeContext'):
        v = st.get(k)
        if v and str(v).strip():
            return str(v).strip()
    parts = []
    for k in ('DialogContext_1', 'DialogContext_2', 'DialogContext_3'):
        v = st.get(k)
        if v and str(v).strip():
            parts.append(str(v).strip())
    if parts:
        return '\n'.join(parts)
    for k in ('BuildingBubbleLeftContext', 'BuildingBubbleRightContext'):
        v = st.get(k)
        if v and str(v).strip():
            return str(v).strip()
    return ''


def cmd_catalog_data(req):
    ja = {}
    id_to_key = {}
    sh_env = load_env(req['sharedAb'])
    for o in sh_env.objects:
        if o.type.name != 'MonoBehaviour':
            continue
        tt = o.read_typetree()
        for e in tt.get('m_Entries') or []:
            if isinstance(e, dict) and 'm_Id' in e and 'm_Key' in e:
                id_to_key[int(e['m_Id'])] = str(e['m_Key'])
    ja_env = load_env(req['jaAb'])
    for o in ja_env.objects:
        if o.type.name != 'MonoBehaviour':
            continue
        tt = o.read_typetree()
        for e in tt.get('m_TableData') or []:
            if not isinstance(e, dict):
                continue
            loc = e.get('m_Localized')
            if not loc:
                continue
            key = id_to_key.get(int(e.get('m_Id', -1)))
            if key:
                ja[key] = str(loc)

    cfg_env = load_env(req['configAb'])
    tc = b''
    sc = b''
    for o in cfg_env.objects:
        if o.type.name != 'TextAsset':
            continue
        nm = o.read_typetree().get('m_Name')
        if nm == 'character_tbcharacter':
            tc = text_asset_bytes(o)
        elif nm == 'character_tbcharacterskin':
            sc = text_asset_bytes(o)

    char_order = []
    for m in re.finditer(rb'CharacterName_(\d{6})', tc):
        cid = int(m.group(1))
        if cid not in char_order:
            char_order.append(cid)

    skin_rows = []
    for m in re.finditer(rb'Character(\d\d)_illustration\.prefab', sc):
        cnum = int(m.group(1))
        tail = sc[m.end():m.end() + 44]
        romaji = ''
        for j in range(min(12, len(tail))):
            ln = tail[j]
            cand = tail[j + 1:j + 1 + ln]
            if 2 <= ln <= 25 and re.match(rb'^[A-Za-z][A-Za-z0-9_]*$', cand) and b'CharacterCutIn' in tail[j + 1 + ln:j + 1 + ln + 40]:
                romaji = cand.decode('ascii')
                break
        skin_rows.append({'cnum': cnum, 'romaji': romaji})

    chars = []
    seen_c = set()
    seen_id = set()
    for i, cid in enumerate(char_order):
        if cid == 203031 or cid in seen_id:
            continue
        if i >= len(skin_rows):
            continue
        sk = skin_rows[i]
        cnum = sk['cnum']
        if cnum in seen_c:
            continue
        seen_c.add(cnum)
        seen_id.add(cid)
        chars.append({
            'charId': cid,
            'cnum': cnum,
            'romaji': sk['romaji'],
            'name': ja.get('CharacterName_%d' % cid, 'C%02d' % cnum),
            'lore': ja.get('CharacterBgStory_%d' % cid, ''),
        })
    chars.sort(key=lambda c: c['cnum'])

    st_env = load_env(req['storyAb'])
    story_list = None
    for o in st_env.objects:
        if o.type.name == 'MonoBehaviour':
            tt = o.read_typetree()
            if 'StoryList' in tt and isinstance(tt['StoryList'], list):
                story_list = tt['StoryList']
                break
    stories = []
    unmatched_names = {}
    for item in story_list or []:
        sid = int(item['StoryID'])
        if sid in (10010011, 2030310221):
            continue
        datas = (item.get('Data') or {}).get('storyTimeLineDatas') or []
        steps = []
        kana_hits = 0
        for st in datas:
            if not isinstance(st, dict):
                continue
            txt = step_text(st)
            if KANA_RE.search(txt):
                kana_hits += 1
            r18 = []
            sd_cnum = 0
            for k in (1, 2, 3):
                sp = str(st.get('SpinePath_%d' % k) or '')
                m = STORY_RE.search(sp)
                if m:
                    cnum = int(m.group(1))
                    pose = int(m.group(2))
                    pm = re.search(r'/([^/]+)\.prefab$', sp)
                    prefab = pm.group(1) if pm else ''
                    variant = 2 if prefab.endswith('_02') else 1
                    key = (cnum, pose, variant)
                    if not any((x['cnum'], x['pose'], x['variant']) == key for x in r18) and len(r18) < 2:
                        r18.append({
                            'cnum': cnum,
                            'pose': pose,
                            'variant': variant,
                            'anim': str(st.get('SpineAnimName_%d' % k) or ''),
                            'loop': st.get('SpineAnimLoop_%d' % k, 1) != 0,
                        })
                if not sd_cnum and 'CharacterSD' in sp:
                    sm = re.search(r'Character(\d+)', sp)
                    if sm:
                        sd_cnum = int(sm.group(1))
            if not sd_cnum:
                for k in (1, 2, 3):
                    av = str(st.get('ActorAvatarPath_%d' % k) or '')
                    am = re.search(r'CardQHead_C(\d+)_', av)
                    if am:
                        sd_cnum = int(am.group(1))
                        break
            nm = str(st.get('Name') or '').strip()
            if nm:
                unmatched_names[nm] = unmatched_names.get(nm, 0) + 1
            steps.append({
                'name': nm,
                'text': txt,
                'bgm': str(st.get('BGM') or '').strip(),
                'voice': str(st.get('Voice') or '').strip(),
                'moan': str(st.get('Audio') or '').strip(),
                'moanLoop': st.get('AudioLoop', 1) != 0,
                'r18': r18,
                'hintCnum': sd_cnum,
            })
        if kana_hits == 0 or not steps:
            continue
        cat = 'r18' if sid > 1000000 else 'main'
        title = ja.get('StoryName_%d' % sid) or (('H ストーリー #%d' % sid) if cat == 'r18' else ('メインストーリー #%d' % sid))
        stories.append({
            'storyId': sid,
            'category': cat,
            'title': title,
            'startIndex': (item.get('Data') or {}).get('startIndex', 1),
            'steps': steps,
        })
    stories.sort(key=lambda s: s['storyId'])
    out = {
        'characters': chars,
        'stories': stories,
        'ja': ja,
        'speakerCounts': unmatched_names,
    }
    write_json_text(req['out'], out)
    return {'characters': len(chars), 'stories': len(stories), 'jaKeys': len(ja), 'out': req['out']}


def parse_atlas_pages(atlas_text: str):
    pages = []
    cur = []
    for line in atlas_text.splitlines():
        s = line.strip()
        if not s:
            if cur:
                pages.append(cur)
                cur = []
            continue
        cur.append(s)
    if cur:
        pages.append(cur)
    out = []
    for blk in pages:
        if not blk:
            continue
        # Spine 4.1 atlas page block starts with page file name (no ':'), followed by key: value lines
        first = blk[0]
        if ':' in first:
            continue
        name = first.strip()
        meta = {}
        for line in blk[1:]:
            if ':' in line:
                k, v = line.split(':', 1)
                meta[k.strip()] = v.strip()
        out.append({'file': name, 'pma': meta.get('pma') == 'true' or meta.get('format') == 'RGBA8888' and meta.get('pma') == 'true'})
    return out


def cmd_spine(req):
    env = load_env(req['ab'])
    out_dir = req['outDir']
    os.makedirs(out_dir, exist_ok=True)
    skels = []
    atlases = []
    tex_by_name = {}
    for o in env.objects:
        if o.type.name == 'TextAsset':
            tt = o.read_typetree()
            nm = tt.get('m_Name') or ''
            if nm.endswith('.skel'):
                skels.append((nm, text_asset_bytes(o)))
            elif nm.endswith('.atlas'):
                atlases.append((nm, text_asset_bytes(o)))
        elif o.type.name == 'Texture2D':
            nm = o.read_typetree().get('m_Name') or ''
            tex_by_name[nm.lower()] = o

    if not skels:
        raise RuntimeError('bundle 中未找到 .skel TextAsset: ' + req['ab'])
    skels.sort(key=lambda x: len(x[1]), reverse=True)
    which = req.get('which') or 'main'
    idx = 1 if (which == 'alt' and len(skels) > 1) else 0
    skel_name, skel_bytes = skels[idx]
    stem = skel_name[:-5]

    atlas_pick = None
    for nm, b in atlases:
        if nm == stem + '.atlas':
            atlas_pick = (nm, b)
            break
    if not atlas_pick:
        for nm, b in atlases:
            if nm.lower().startswith(stem.lower()[:10]):
                atlas_pick = (nm, b)
                break
    if not atlas_pick and atlases:
        atlases.sort(key=lambda x: len(x[1]), reverse=True)
        atlas_pick = atlases[0]
    if not atlas_pick:
        raise RuntimeError('bundle 中未找到 .atlas TextAsset: ' + req['ab'])

    atlas_name, atlas_bytes = atlas_pick
    skel_file = safe_name(skel_name)
    atlas_file = safe_name(atlas_name)
    write_bytes(os.path.join(out_dir, skel_file), skel_bytes)
    write_bytes(os.path.join(out_dir, atlas_file), atlas_bytes)

    pages_info = parse_atlas_pages(atlas_bytes.decode('utf-8', 'replace'))
    pages_out = []
    used_names = set()
    for p in pages_info:
        pf = p['file']
        base = pf[:-4] if pf.lower().endswith('.png') else pf
        o = tex_by_name.get(base.lower())
        if o is None:
            continue
        img = o.read().image
        # Atlas page name must match what .atlas references; strip directories if any
        out_page_name = safe_name(pf.replace('/', '_').replace('\\', '_'))
        if not out_page_name.lower().endswith('.png'):
            out_page_name += '.png'
        write_path = os.path.join(out_dir, out_page_name)
        tmp = write_path + '.tmp.%d.png' % os.getpid()
        img.save(tmp, format='PNG')
        os.replace(tmp, write_path)
        used_names.add(out_page_name)
        pages_out.append({'name': out_page_name, 'w': img.width, 'h': img.height, 'pma': p.get('pma', False)})

    return {
        'skelName': skel_name,
        'skel': skel_file,
        'atlas': atlas_file,
        'pages': pages_out,
        'skelCount': len(skels),
    }


def build_clip_index(env):
    pid_path = {}
    for k, ptr in env.container.items():
        pid = getattr(ptr, 'path_id', None)
        if pid is None:
            pid = getattr(ptr, 'm_PathID', None)
        if pid is not None:
            pid_path[int(pid)] = str(k)
    clips = []
    for o in env.objects:
        if o.type.name != 'AudioClip':
            continue
        tt = o.read_typetree()
        nm = str(tt.get('m_Name') or '')
        cpath = pid_path.get(int(o.path_id), '')
        clips.append((o, nm, cpath))
    return clips


def extract_clip_to(o, dest_no_ext_dir, desired_name, force=False):
    guess = os.path.join(dest_no_ext_dir, desired_name)
    if not force and os.path.exists(guess) and os.path.getsize(guess) > 1024:
        return desired_name, os.path.getsize(guess)
    d = o.read()
    samples = list(d.samples.items())
    if not samples:
        raise RuntimeError('AudioClip 无音频数据: ' + d.m_Name)
    sname, sbytes = samples[0]
    ext = os.path.splitext(sname)[1].lower() or '.m4a'
    if not desired_name.lower().endswith(ext):
        root_nm, cur_ext = os.path.splitext(desired_name)
        # keep m4a extension real; for sample .wav use real ext
        desired_name = (root_nm or desired_name) + ext
    out_path = os.path.join(dest_no_ext_dir, desired_name)
    if not force and os.path.exists(out_path) and os.path.getsize(out_path) > 1024:
        return desired_name, os.path.getsize(out_path)
    write_bytes(out_path, sbytes)
    return desired_name, len(sbytes)


def cmd_audio(req):
    env = load_env(req['ab'])
    out_dir = req['outDir']
    os.makedirs(out_dir, exist_ok=True)
    clips = build_clip_index(env)
    out = []
    missing = []
    targets = req.get('targets')
    if targets:
        for t in targets:
            match = str(t['match'])
            ml = match.lower()
            found = None
            for o, nm, cpath in clips:
                cl = cpath.lower()
                if cl == ml or (cl and cl.endswith('/' + ml.lstrip('/'))):
                    found = (o, nm, cpath)
                    break
            if not found:
                mstem = os.path.splitext(os.path.basename(ml))[0]
                for o, nm, cpath in clips:
                    if nm.lower() == ml or os.path.splitext(nm.lower())[0] == mstem:
                        found = (o, nm, cpath)
                        break
            if not found:
                missing.append(match)
                continue
            rel, sz = extract_clip_to(found[0], out_dir, safe_rel(t['outName']))
            out.append({'match': match, 'file': rel.replace('\\', '/'), 'size': sz, 'name': found[1]})
    else:
        want_names = set(str(x).lower() for x in (req.get('names') or []))
        prefix = str(req.get('prefix') or '').lower()
        contains = [str(x).lower() for x in (req.get('nameContains') or [])]
        for o, nm, cpath in clips:
            if want_names and nm.lower() not in want_names:
                continue
            if prefix and not nm.lower().startswith(prefix) and not cpath.lower().startswith(prefix):
                continue
            if contains and not any(sub in nm.lower() or sub in cpath.lower() for sub in contains):
                continue
            desired = safe_name(nm or 'clip') + '.m4a'
            rel, sz = extract_clip_to(o, out_dir, desired)
            out.append({'name': nm, 'container': cpath, 'file': rel.replace('\\', '/'), 'size': sz})
    return {'clips': out, 'missing': missing, 'totalInBundle': len(clips)}


def cmd_image(req):
    env = load_env(req['ab'])
    out_dir = req['outDir']
    os.makedirs(out_dir, exist_ok=True)
    sprites = set(str(x).lower() for x in (req.get('sprites') or []))
    names = set(str(x).lower() for x in (req.get('names') or []))
    force = bool(req.get('force'))
    seen = set()
    out = []
    for o in env.objects:
        tname = o.type.name
        if tname == 'Sprite' and (sprites or names):
            nm = str(o.read_typetree().get('m_Name') or '')
            if nm.lower() not in sprites and nm.lower() not in names:
                continue
        elif tname == 'Texture2D' and (names or req.get('prefixes')):
            nm = str(o.read_typetree().get('m_Name') or '')
            prefixes = [str(p).lower() for p in (req.get('prefixes') or [])]
            if nm.lower() not in names and not any(nm.lower().startswith(p) for p in prefixes):
                continue
        else:
            continue
        fname = safe_name(nm) + '.png'
        if fname in seen:
            continue
        seen.add(fname)
        final_path = os.path.join(out_dir, fname)
        if not force and os.path.exists(final_path) and os.path.getsize(final_path) > 1024:
            out.append({'name': nm, 'file': fname, 'size': os.path.getsize(final_path), 'cached': True})
            continue
        img = o.read().image
        buf = io.BytesIO()
        img.save(buf, format='PNG')
        write_bytes(final_path, buf.getvalue())
        out.append({'name': nm, 'file': fname, 'width': img.width, 'height': img.height})
    return {'images': out}


def cmd_list(req):
    env = load_env(req['ab'])
    want = str(req.get('type') or '')
    if req.get('container'):
        return {'paths': sorted(str(k) for k in env.container.keys()), 'names': [str(o.read_typetree().get('m_Name') or '') for o in env.objects if not want or o.type.name == want]}
    names = []
    for o in env.objects:
        if want and o.type.name != want:
            continue
        names.append(str(o.read_typetree().get('m_Name') or ''))
    return {'names': sorted(set(n for n in names if n))}


def handle(req):
    cmd = req.get('cmd')
    if cmd == 'ping':
        return {'ok': True}
    if cmd == 'list':
        return cmd_list(req)
        return {'ok': True, 'unitypy': getattr(UnityPy, '__version__', '?')}
    if cmd == 'catalogData':
        return cmd_catalog_data(req)
    if cmd == 'spine':
        return cmd_spine(req)
    if cmd == 'audio':
        return cmd_audio(req)
    if cmd == 'image':
        return cmd_image(req)
    raise ValueError('unknown cmd: %s' % cmd)


def main():
    if hasattr(sys.stdout, 'reconfigure'):
        getattr(sys.stdout, 'reconfigure')(encoding='utf-8', errors='replace')
    if hasattr(sys.stderr, 'reconfigure'):
        getattr(sys.stderr, 'reconfigure')(encoding='utf-8', errors='replace')
    mode = sys.argv[1] if len(sys.argv) > 1 else 'serve'
    if mode == 'once':
        req = json.loads(sys.argv[2])
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                r = handle(req)
            res = {'ok': True, 'result': r}
        except Exception as e:
            traceback.print_exc(file=sys.stderr)
            res = {'ok': False, 'error': '%s: %s' % (type(e).__name__, e)}
        print(json.dumps(res, ensure_ascii=False, default=json_default))
        sys.exit(0 if res['ok'] else 1)
    real_stdout = sys.stdout
    inp = sys.stdin
    while True:
        line = inp.readline()
        if not line:
            break
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception as e:
            real_stdout.write(json.dumps({'id': None, 'ok': False, 'error': 'bad json: %s' % e}) + '\n')
            real_stdout.flush()
            continue
        rid = req.get('id')
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                result = handle(req)
            resp = {'id': rid, 'ok': True, 'result': result}
        except Exception as e:
            traceback.print_exc(file=sys.stderr)
            resp = {'id': rid, 'ok': False, 'error': '%s: %s' % (type(e).__name__, e)}
        real_stdout.write(json.dumps(resp, ensure_ascii=False, separators=(',', ':'), default=json_default) + '\n')
        real_stdout.flush()


if __name__ == '__main__':
    main()
