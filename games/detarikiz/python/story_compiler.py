"""Runtime story compiler for detarikiz (shared pure logic with seed compiler).

Reads local downloaded script UnityFS bundles, decrypts TextAssets (AES-256-CBC + PKCS7),
and compiles compact stage/node JSON matching library/stories/*.json.
"""
import base64
import collections
import gzip
import hashlib
import json
import os
import re
import sys
import time

CHAR_NAME = {}
VALID_CHAR_IDS = set()
default_outfit = {}
default_face = {}
costume_names = {}
csets = {}
cs_by_id = collections.defaultdict(list)
script_bundles = {}            # rel -> {ta_name: text} (only bundles loaded in this process)
ta_index = {}                  # rel -> list of known TextAsset names
script_bundle_rels = set()     # all known csl/script/* bundle rels
bundle_keys_by_tail = collections.defaultdict(list)
_loaded_bundles = set()
_bundle_dir = ''
_text_cache_dir = ''
_SCRIPT_KEY = b'ywT%BrcZXp,,hN&jjj/K*INgXqmD1es+'
_SCRIPT_IV = b'u%10.7IHgI$U_C)|'

CAT_LABELS = {'character': '角色剧情', 'surprise': '惊喜剧情', 'main': '主线剧情', 'event': '活动剧情', 'other': '特别剧情'}


def resolve_costume_key(costume_id, suffix_candidates):
    sufs = cs_by_id.get(costume_id)
    if sufs:
        for cand in suffix_candidates:
            if cand is not None and str(cand) in sufs:
                return f'{costume_id}_{cand}'
        return f'{costume_id}_{sufs[0]}'
    for cand in suffix_candidates:
        if cand is not None and str(cand).isdigit():
            return f'{costume_id}_{cand}'
    return f'{costume_id}_1'


def slugify(sp):
    s = sp.lower().replace('/', '_')
    s = re.sub(r'[^a-z0-9]+', '-', s).strip('-')
    return s[:110] or 'story'


def dec_text_asset(raw: bytes) -> str:
    b = bytes(raw).rstrip(b'\x00').strip()
    # Script TextAssets are base64(AES-256-CBC(utf8 script)); try decrypt first.
    try:
        ct = base64.b64decode(b, validate=True)
        if len(ct) > 0 and len(ct) % 16 == 0:
            from Crypto.Cipher import AES
            pt = AES.new(_SCRIPT_KEY, AES.MODE_CBC, _SCRIPT_IV).decrypt(ct)
            pad = pt[-1]
            if 1 <= pad <= 16 and pt[-pad:] == bytes([pad]) * pad:
                txt = pt[:-pad].decode('utf-8')
                if '\n' in txt or '\r' in txt or txt.strip().startswith(('#', '$', '@', 'ch', 'msg', 'vo', 'fa')):
                    return txt
    except Exception:
        pass
    try:
        return b.decode('utf-8')
    except Exception:
        return ''


def md5hex(s: str) -> str:
    return hashlib.md5(s.encode('utf-8')).hexdigest()


def load_bundle_texts(rel: str) -> dict:
    rel = rel.lower()
    if rel in script_bundles:
        return script_bundles[rel]
    cache_file = os.path.join(_text_cache_dir, md5hex(rel) + '.json') if _text_cache_dir else ''
    if cache_file and os.path.isfile(cache_file):
        try:
            with open(cache_file, encoding='utf-8') as cf:
                data = json.load(cf)
            texts = data.get('texts') or {}
            script_bundles[rel] = texts
            ta_index[rel] = list(texts.keys())
            _loaded_bundles.add(rel)
            return texts
        except Exception:
            pass
    bp = os.path.join(_bundle_dir, md5hex(rel) + '.unity3d') if _bundle_dir else ''
    if not bp or not os.path.isfile(bp):
        return {}
    import UnityPy
    env = UnityPy.load(bp)
    texts = {}
    for obj in env.objects:
        if obj.type.name != 'TextAsset':
            continue
        try:
            d = obj.read()
            nm = str(getattr(d, 'm_Name', '') or '')
            raw_ms = d.m_Script
            raw = bytes(raw_ms if isinstance(raw_ms, (bytes, bytearray)) else str(raw_ms).encode('latin1', 'ignore'))
            txt = dec_text_asset(raw)
            if nm:
                texts[nm] = txt
        except Exception:
            continue
    script_bundles[rel] = texts
    ta_index[rel] = list(texts.keys())
    _loaded_bundles.add(rel)
    if cache_file and texts:
        try:
            os.makedirs(os.path.dirname(cache_file), exist_ok=True)
            tmp = cache_file + f'.{os.getpid()}.tmp'
            with open(tmp, 'w', encoding='utf-8') as f:
                json.dump({'rel': rel, 'texts': texts}, f, ensure_ascii=False, separators=(',', ':'))
            os.replace(tmp, cache_file)
        except Exception:
            pass
    return texts


def get_ta_case(tas: dict, name: str):
    if name in tas:
        return tas[name], name
    low = name.lower()
    for k, v in tas.items():
        if k.lower() == low:
            return v, k
    return None, None


def resolve_sp_candidates(sp: str):
    """Return ordered candidate (rel, ta_name_guess) list for a master scenario_path."""
    parts = sp.split('/')
    if len(parts) < 2:
        return []
    last = parts[-1]
    p0 = parts[0].lower()

    def mk_path(sub):
        sub_l = sub.lower()
        i = sub_l.rfind('/')
        return sub_l[:i + 1] + sub_l.replace('/', '_')

    rel_cands = []
    if len(parts) >= 3:
        if p0 in ('charastory', 'surprise', 'mainstory'):
            rel_cands.append(f'csl/script/{p0}/csl_script_{p0}_{parts[1].lower()}')
        elif p0 == 'event':
            sub = re.sub(r'[^a-z0-9]', '_', parts[1].lower())
            rel_cands.append(mk_path(f'Csl/Script/Event/{sub}'))
            rel_cands.append(f'csl/script/event/csl_script_event_{parts[1].lower()}')
        elif p0 == 'osawari':
            sub = re.sub(r'[^a-z0-9]', '_', parts[1].lower())
            rel_cands.append(f'csl/script/osawari/csl_script_osawari_{sub}')
            rel_cands.append(f'csl/script/osawari/csl_script_osawari_{parts[1].lower()}')
    tail_wants = []
    if len(parts) >= 2:
        tail_wants.append((p0, 'csl_script_' + p0 + '_' + parts[-2].lower()))
        tail_wants.append((p0, 'csl_script_' + p0 + '_' + re.sub(r'[^a-z0-9]', '_', parts[-2].lower())))
    for grp, tail in tail_wants:
        rel_cands.extend(bundle_keys_by_tail.get((grp, tail), []))
    for r in list(ta_index.keys()):
        if r not in rel_cands and r in script_bundle_rels:
            base = r.rsplit('/', 1)[-1]
            if base == 'csl_script_' + p0 + '_' + parts[-2].lower() or base == p0 + '_' + re.sub(r'[^a-z0-9]', '_', parts[-2].lower()):
                rel_cands.append(r)

    out = []
    seen = set()
    for r in rel_cands:
        r = r.lower()
        if r not in script_bundle_rels or r in seen:
            continue
        seen.add(r)
        tnames = ta_index.get(r)
        if tnames:
            for tn in tnames:
                if tn.lower() == last.lower():
                    out.append((r, tn))
                    break
            else:
                out.append((r, last))
        else:
            out.append((r, last))
    return out


def build_items_from_masters(masters: dict, extra_from_loaded=False):
    items = {}
    def add_item(sp, meta):
        if not sp or not isinstance(sp, str):
            return
        sp = sp.strip()
        if sp.startswith('/') or sp.startswith('Common') or len(sp) < 4:
            return
        items.setdefault(sp, []).append(meta)

    m4 = masters.get('character_episodes') or []
    m32 = masters.get('quests') or []
    m126 = masters.get('scenario_details') or []
    m73 = masters.get('event_quests') or []
    qg_list = masters.get('quest_groups') or []
    qg_map = {q['id']: q.get('name', '') for q in qg_list if isinstance(q, dict) and 'id' in q}

    for e in m4:
        if e.get('scenario_path'):
            add_item(e['scenario_path'], {'kind': 'chara', 'cid': e.get('character_id') or 0, 'type': e.get('type'), 'title': (e.get('title') or '').replace('\n', ' ').strip(), 'req': e.get('required_level'), 'video_id': e.get('video_id') or 0})
        if e.get('beginning_scenario_path'):
            add_item(e['beginning_scenario_path'], {'kind': 'chara', 'cid': e.get('character_id') or 0, 'type': e.get('type'), 'title': ((e.get('title') or '').replace('\n', ' ').strip() + '（前情）').strip(), 'req': e.get('required_level'), 'video_id': e.get('video_id') or 0})
    for q in m32:
        for k in ('before_scenario_path', 'after_scenario_path'):
            if q.get(k):
                gname = qg_map.get(q.get('quest_group_id')) or ''
                title = q.get('name') or f'任務 {q.get("id", "")}'
                add_item(q[k], {'kind': 'main', 'qgroup': q.get('quest_group_id'), 'title': title, 'cid': 0, 'type': 10, 'groupLabel': gname})
    for s in m126:
        if s.get('scenario_path'):
            add_item(s['scenario_path'], {'kind': 'scenario', 'group': s.get('group_id'), 'title': s.get('name', ''), 'cid': 0, 'type': 20, 'groupLabel': s.get('name', '')})
    for q in m73:
        if not isinstance(q, dict):
            continue
        for k in ('before_scenario_path', 'after_scenario_path'):
            if q.get(k):
                add_item(q[k], {'kind': 'event', 'qgroup': q.get('quest_group_id'), 'title': q.get('name') or f'イベント任務 {q.get("id", "")}', 'cid': 0, 'type': 21, 'groupLabel': qg_map.get(q.get('quest_group_id'), '')})

    # Also enumerate TextAssets inside loaded character/surprise/mainstory script bundles
    # so unreferenced mainstory chapters / surprise scenes / newly released events are not missed.
    for rel in sorted(list(script_bundles.keys())):
        tas = script_bundles[rel]
        if rel.startswith('csl/script/surprise/'):
            mc = re.search(r'character(\d+)', rel)
            cid = int(mc.group(1)) if mc else 0
            for tn in tas:
                if tn.lower().startswith('surprise'):
                    add_item(f"Surprise/Character{cid}/{tn}", {'kind': 'surprise_ta', 'cid': cid, 'title': f'サプライズ {tn.replace("_", " ")}'})
        elif rel.startswith('csl/script/mainstory/'):
            ch = re.search(r'chapter(\d+)', rel)
            cnum = ch.group(1) if ch else ''
            for tn in tas:
                if tn.lower().startswith('main'):
                    add_item(f'MainStory/Chapter{cnum}/{tn}' if cnum else f'MainStory/Main/{tn}', {'kind': 'main_ta', 'cid': 0, 'title': f'メインストーリー {tn}'})
    return items


def extract_home_voices_for_characters(char_ids, bundle_dir=None):
    """Extract home voice keys for given char IDs from already-loaded home bundles."""
    out = {}
    for cid in char_ids:
        cid = int(cid)
        rel = f'csl/script/home/csl_script_home_character{cid}'
        tas = load_bundle_texts(rel) if bundle_dir else {}
        if not tas:
            continue
        voices = []
        seen = set()
        for tnm, ttxt in tas.items():
            lines_h = ttxt.splitlines()
            for i_h, lh in enumerate(lines_h):
                ls = lh.strip().replace('\t', ' ')
                vkey = ''
                if ls.lower().startswith('vo ') and len(ls.split()) >= 2:
                    vkey = ls.split()[1]
                elif ls.lower().startswith('@chtalk'):
                    sp_l = ls.split()
                    if len(sp_l) >= 3:
                        vkey = sp_l[2]
                if vkey and voice_url_ok(vkey) and '$' not in vkey and vkey not in seen:
                    label = ''
                    for j_h in range(i_h + 1, min(i_h + 6, len(lines_h))):
                        nx = lines_h[j_h].strip()
                        if not nx:
                            continue
                        ft = nx.split()[0].lower()
                        if nx.startswith('@') or nx.startswith('#') or nx.startswith('$') or ft in CMD_FIRST or ft == 'name':
                            if ft == 'name' and len(nx.split()) > 1:
                                label = nx.split(None, 1)[1].strip() + '：'
                            continue
                        label += nx
                        break
                    seen.add(vkey)
                    voices.append({'tag': vkey, 'label': (label[:42] or vkey.split('/')[-1]), 'group': '角色语音', 'voiceKey': vkey})
                    if len(voices) >= 120:
                        break
            if len(voices) >= 120:
                break
        if voices:
            out[str(cid)] = voices
    return out

CMD_FIRST = {
    'ch', 'wait', 'euler', 'pos', 'camera', 'fov', 'msg', 'ui', 'rdraw', 'log', 'hide', 'bg', 'prefab', 'active',
    'sound', 'uniq', 'set', 'fa', 'vo', 'wset', 'timescale', 'scale', 'color', 'layer', 'volume', 'wtype', 'branch',
    'add', 'mo', 'eye', 'neck', 'head', 'body', 'skin', 'light', 'watereyes', 'springenable', 'segmentcorrection',
    'postprocess', 'screen', 'depth', 'click', 'costume', 'spine', 'parent', 'enable', 'reset', 'play', 'func',
    'setup', 'nf', 'remove', 'loading', 'bloom', 'wtype', 'shadow', 'render', 'cameraoff', 'material', 'animation',
    'loop', 'goto', 'return', 'end', 'start', 'exit', 'stop', 'crossfade', 'weight', 'blend',
}


def mk_cdn(p):
    p = p.lower()
    i = p.rfind('/')
    return (p[:i+1] + p.replace('/', '_')) if i >= 0 else p

# Pre-index script bundles by (group, key2_lower) and ta lower name for O(1) lookup

def resolve_sp(sp):
    parts = sp.split('/')
    last = parts[-1].lower()
    p0 = parts[0].lower()
    def mk_path(sub):
        sub_l = sub.lower()
        i = sub_l.rfind('/')
        return sub_l[:i+1] + sub_l.replace('/', '_')
    cands = []
    if len(parts) >= 3:
        if p0 in ('charastory', 'surprise', 'mainstory'):
            cands.append(f'csl/script/{p0}/csl_script_{p0}_{parts[1].lower()}')
        elif p0 == 'event':
            sub = re.sub(r'[^a-z0-9]', '_', parts[1].lower())
            cands.append(mk_path(f'Csl/Script/Event/{sub}'))
            cands.append(f'csl/script/event/csl_script_event_{parts[1].lower()}')
        elif p0 == 'osawari':
            sub = re.sub(r'[^a-z0-9]', '_', parts[1].lower())
            cands.append(f'csl/script/osawari/csl_script_osawari_{sub}')
            cands.append(f'csl/script/osawari/csl_script_osawari_{parts[1].lower()}')
    for r in cands:
        if r in script_bundles:
            m = {k.lower(): k for k in script_bundles[r]}
            if last in m: return r, m[last]
    # fallback scan by tail name
    tail_wants = []
    if len(parts) >= 2:
        tail_wants.append((p0, 'csl_script_' + p0 + '_' + parts[-2].lower()))
        tail_wants.append((p0, 'csl_script_' + p0 + '_' + re.sub(r'[^a-z0-9]', '_', parts[-2].lower())))
    for grp, tail in tail_wants:
        for r in bundle_keys_by_tail.get((grp, tail), []):
            m = {k.lower(): k for k in script_bundles[r]}
            if last in m: return r, m[last]
    return None, None

def voice_url_ok(key):
    return bool(key) and '$' not in key and '..' not in key and re.fullmatch(r'[A-Za-z0-9_./-]+', key) is not None

_WEB_MACROS: dict = {}
_MACRO_TAILS: dict = {}
_WEB_MACROS_LOADED = False
INLINE_CSETS_NEW: dict = {}


def load_web_macros():
    global _WEB_MACROS, _WEB_MACROS_LOADED
    if _WEB_MACROS_LOADED:
        return _WEB_MACROS
    _WEB_MACROS_LOADED = True
    raw = None
    env_p = os.environ.get('DTK_WEB_MACROS')
    if env_p and os.path.isfile(env_p):
        try:
            raw = json.load(open(env_p, encoding='utf-8'))
        except Exception:
            raw = None
    if raw is None:
        seed_gz = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'seed_data', 'webcommon_macros.json.gz')
        if os.path.isfile(seed_gz):
            try:
                raw = json.loads(gzip.decompress(open(seed_gz, 'rb').read()).decode('utf-8'))
            except Exception:
                raw = None
    out = {}
    if isinstance(raw, dict):
        for k, v in raw.items():
            if isinstance(v, str):
                kk = '/'.join(seg.lstrip('@') for seg in str(k).lower().strip().lstrip('/').split('/'))
                out[kk] = v
    _WEB_MACROS = out
    _MACRO_TAILS.clear()
    for kk in out.keys():
        _MACRO_TAILS.setdefault(kk.split('/')[-1], []).append(kk)
    return _WEB_MACROS


def find_web_macro(name: str):
    wm = load_web_macros()
    n = '/'.join(seg.lstrip('@') for seg in str(name or '').lower().strip().lstrip('@/').split('/'))
    if not n:
        return None
    for cand in (n, 'common/' + n, 'init/' + n):
        if cand in wm:
            return cand
    last_seg = n.split('/')[-1]
    cands = [kk for kk in _MACRO_TAILS.get(last_seg, []) if kk == n or kk.endswith('/' + n)]
    if not cands:
        return None
    cands.sort(key=lambda k: (0 if k.startswith('common/') else 1, len(k)))
    return cands[0]


_VAR_RE = re.compile(r'\$(arg\d+|num\d+|value\d+|local\d+|defArg\d+|return|branch|adult)(?!\d)|\$state\([^)]*\)|\$object\([^)]*\)|\$name\([^)]*\)', re.I)
_SIMPLE_DOLLAR_RE = re.compile(r'\$([A-Za-z_]\w*)')


def sub_vars(s, env):
    if s is None:
        return ''
    text = str(s)
    if '$' not in text:
        return text

    def rep(m):
        tok = m.group(0)
        low = tok.lower()
        if low.startswith('$state('):
            if 'hero' in low:
                return str(env.get('__heroState', 0))
            return '0'
        if low.startswith('$object('):
            return '0'
        if low.startswith('$name('):
            return ''
        key = m.group(1)
        lk = key.lower()
        if lk == 'branch':
            return str(env.get('branch', 0))
        if lk == 'adult':
            return str(env.get('adult', 'true'))
        if lk in env:
            return str(env[lk])
        if key in env:
            return str(env[key])
        return ''

    text = _VAR_RE.sub(rep, text)
    text = _SIMPLE_DOLLAR_RE.sub(lambda m: str(env.get(m.group(1).lower(), env.get(m.group(1), m.group(0)))), text)
    return text


def resolve_key(t, env):
    s = sub_vars(t, env).strip().strip('"').strip("'")
    if not s:
        return None
    try:
        return int(s)
    except Exception:
        pass
    if re.fullmatch(r'-?\d+\.\d+', s):
        return float(s)
    if s.lower() in ('true', 'false'):
        return 1 if s.lower() == 'true' else 0
    if s.startswith('$'):
        return None
    return s


def cond_true(cond, env):
    if cond is None or str(cond).strip() == '':
        return True
    c = sub_vars(cond, env)

    def atom(t):
        t = t.strip().strip('()').strip()
        mm = re.match(r'^(.*?)\s*(==|!=|>=|<=|>|<)\s*(.+)$', t)
        if not mm:
            return t.lower() not in ('', '0', 'false', 'false', '$false')
        a_s, op, b_s = mm.group(1).strip(), mm.group(2), mm.group(3).strip()

        def norm_num_or_str(x):
            xl = x.lower()
            if xl in ('true', 'false'):
                return float(1 if xl == 'true' else 0)
            try:
                return float(x)
            except Exception:
                return x

        a_v = norm_num_or_str(a_s)
        b_v = norm_num_or_str(b_s)
        if op == '==':
            return a_v == b_v
        if op == '!=':
            return a_v != b_v
        if isinstance(a_v, float) and isinstance(b_v, float):
            fa, fb = float(a_v), float(b_v)
            if op == '>=': return fa >= fb
            if op == '<=': return fa <= fb
            if op == '>': return fa > fb
            if op == '<': return fa < fb
        return False

    for or_part in c.split('||'):
        if all(atom(p) for p in or_part.split('&&')):
            return True
    return False


def clean_motion_key(mv: str):
    if not mv:
        return ''
    mv = str(mv).strip().strip('"')
    if mv.lower().startswith('human/'):
        mv = mv[6:]
    if mv.lower().startswith('blueman/'):
        bn = mv.split('/')[-1]
        return ('BlueMan/' + bn) if re.fullmatch(r'[A-Za-z0-9_]+', bn or '') else ''
    if '/' in mv:
        mv = mv.split('/')[-1]
    if not re.fullmatch(r'[A-Za-z0-9_]+', mv or ''):
        return ''
    if mv in ('0', '-1'):
        return ''
    return mv


def clean_csl_text_line(l):
    s = l.strip()
    if s.lower() in ('hide', 'wait', 'msg', 'name'):
        return ''
    s = re.sub(r'[\s\t]+hide$', '', s, flags=re.I)
    return s.strip()


def parse_cset_pairs(tokens):
    # Returns dict of known fields from `cset i 999 neck 1,1,1 mind 3 tall 2 hair999 - face999 - body999_0_0 -`
    info: dict = {'neck': '', 'mind': 3, 'tall': 3, 'hair': '', 'face': '', 'body': ''}
    i = 0
    while i < len(tokens):
        t = tokens[i].strip()
        tl = t.lower()
        if tl in ('neck', 'mind', 'tall') and i + 1 < len(tokens):
            v = tokens[i + 1]
            info[tl] = v
            i += 2
            continue
        if tl.startswith('body') and '_' in tl:
            info['body'] = t.split('/')[0] if '/' in t else t
            if '/' in t:
                tail_tex = t.split('/', 1)[1]
                m_bt = re.match(r'^(body[^/]+)$', tail_tex, re.I)
                if m_bt:
                    info['bodyTex'] = m_bt.group(1)
            i += 1
            continue
        if tl.startswith('hair'):
            raw = t.split('/')[1] if '/' in t else t
            info['hair'] = re.sub(r'^hair', '', raw, flags=re.I)
            i += 1
            continue
        if tl.startswith('face'):
            raw = t.split('/')[1] if '/' in t else t
            info['face'] = re.sub(r'^face', '', raw, flags=re.I)
            i += 1
            continue
        i += 1
    return info


def register_inline_spec(spec):
    key = 'cset_' + md5hex(json.dumps(spec, sort_keys=True, ensure_ascii=False))[:16]
    csets[key] = spec
    INLINE_CSETS_NEW[key] = spec
    return key


def compile_script(rel, entry_name, meta, cid_hint):
    tas: dict = load_bundle_texts(rel) or {}
    lower_map = {k.lower(): k for k in tas}
    default_char_id = cid_hint or 0
    m_ch = re.search(r'character(\d+)$', rel)
    bundle_char_id = int(m_ch.group(1)) if m_ch else (cid_hint or 0)

    init_v: dict = {'adult': 'true'}
    if entry_name in tas:
        for line in tas[entry_name].splitlines():
            mm = re.match(r'^\s*\$(num\d+|value\d+)\s*=\s*(-?\d+)\s*$', line)
            if mm:
                init_v[mm.group(1)] = int(mm.group(2))

    used_costumes = set()
    used_motions = set()
    used_voices = set()
    stages = []
    stage_map = {}
    lines_out = []
    include_stack = []
    visited_end = set()
    DEFAULT_MOTION = 'm_standup_idle_1'
    slot_char = {}

    def new_state():
        return {
            'slots': {},
            'curSlot': 0,
            'ctx': 'other',
            'camSlot': 0,
            'cam': {'p': [-0.27, 1.43, 2.47], 'e': [0.0, 180.0, 0.0], 'f': 30.0},
            'bg': '',
            'bgv': True,
            'bgp': [0.0, 0.0, 0.0],
            'bge': [0.0, 0.0, 0.0],
            'room': '',
            'bgm': '',
            'male': {'v': False, 'm': '', 'ms': 1.0, 'p': [0.0, 0.0, 0.0], 'e': [0.0, 0.0, 0.0], 'tex': 3},
            'npcs': {},
            'uCur': 0,
            '_maleU': {},
            '_bgIdx': 0,
        }

    def get_slot(st, slot):
        k = str(slot)
        if k not in st['slots']:
            cid = slot_char.get(slot)
            if cid is None:
                cid = bundle_char_id if slot in (0, 1) else 0
                if not cid:
                    cid = default_char_id
            ck = (default_outfit.get(cid) or '') if cid else ''
            st['slots'][k] = {
                'id': cid, 'v': False, 'm': DEFAULT_MOTION, 'ms': 1.0, 'f': 'normal',
                'p': [0.0, 0.0, 0.0], 'e': [0.0, 0.0, 0.0], 'sc': 1.0, 'cos': ck, 'ho': False,
            }
            if ck:
                used_costumes.add(ck)
        return st['slots'][k]

    def mark_target_visible(st, visible):
        ctx = st.get('ctx', 'other')
        if ctx == 'bg':
            st['bgv'] = bool(visible)
        elif ctx == 'uniq':
            uc = st.get('uCur', 0)
            if st['_maleU'].get(uc, 'male') != 'other':
                st['male']['v'] = bool(visible)
                if visible and st['male'].get('m') == '':
                    st['male']['m'] = DEFAULT_MOTION
        elif ctx == 'ch':
            get_slot(st, st['curSlot'])['v'] = bool(visible)
        # camera / prefab / other contexts do not change character slot visibility

    def push_stage(st, line_obj):
        try:
            clean_st = {k: v for k, v in st.items() if not k.startswith('_') and k not in ('npcs', 'curSlot', 'ctx', 'camSlot', 'uCur')}
            for zk in ('bg', 'bgm', 'room'):
                if clean_st.get(zk) == '':
                    clean_st.pop(zk, None)
            if clean_st.get('bgp') in ([0.0, 0.0, 0.0], [0, 0, 0]):
                clean_st.pop('bgp', None)
            if clean_st.get('bge') in ([0.0, 0.0, 0.0], [0, 0, 0]):
                clean_st.pop('bge', None)
            if clean_st.get('bgv') is True:
                clean_st.pop('bgv', None)
            if isinstance(clean_st.get('slots'), dict):
                slots_c = {}
                for sk, slv in clean_st['slots'].items():
                    sc_d = {k: v for k, v in slv.items() if k != 'ho'}
                    if sc_d.get('p') in ([0.0, 0.0, 0.0], [0, 0, 0]):
                        sc_d.pop('p', None)
                    if sc_d.get('e') in ([0.0, 0.0, 0.0], [0, 0, 0]):
                        sc_d.pop('e', None)
                    if sc_d.get('sc') == 1.0:
                        sc_d.pop('sc', None)
                    if sc_d.get('ms') == 1.0:
                        sc_d.pop('ms', None)
                    slots_c[sk] = sc_d
                clean_st['slots'] = slots_c
            ml = clean_st.get('male')
            if isinstance(ml, dict) and not ml.get('v') and not ml.get('m') and ml.get('p') in ([0.0, 0.0, 0.0], [0, 0, 0]):
                clean_st.pop('male', None)
            sser = json.dumps(clean_st, ensure_ascii=False, separators=(',', ':'), sort_keys=True)
            idx = stage_map.get(sser)
            if idx is None:
                idx = len(stages)
                stages.append(json.loads(sser))
                stage_map[sser] = idx
            line_obj['st'] = idx
            lines_out.append(line_obj)
        except Exception:
            line_obj['st'] = 0
            lines_out.append(line_obj)

    def find_local_macro(raw_target):
        t = raw_target.strip()
        cands = [t, t.lstrip('/'), '/' + t.lstrip('/'), '@' + t.lstrip('@/'), t.lstrip('@')]
        bn = t.split('/')[-1].lstrip('@')
        cands.extend([bn, '@' + bn])
        for cn in cands:
            if cn in tas:
                return tas[cn], 'ta:' + cn
            lk = cn.lower()
            if lk in lower_map:
                kk = lower_map[lk]
                return tas[kk], 'ta:' + kk
        return None, None

    def apply_pos_euler_scale(cmd, nums, st):
        ctx = st['ctx']
        if cmd == 'scale' and nums:
            sc = nums[0] if len(nums) == 1 else max(0.1, min(5.0, (nums[0] + nums[1] + nums[2]) / 3.0))
            if ctx == 'ch':
                get_slot(st, st['curSlot'])['sc'] = round(sc, 4)
            return
        if len(nums) != 3:
            return
        if cmd == 'pos':
            pts = [round(x, 4) for x in nums]
            if ctx == 'camera':
                st['cam']['p'] = pts
            elif ctx == 'ch':
                get_slot(st, st['curSlot'])['p'] = pts
            elif ctx == 'bg' and st['_bgIdx'] == 0:
                st['bgp'] = pts
            elif ctx == 'uniq':
                uc = st.get('uCur', 0)
                if st['_maleU'].get(uc, 'male') != 'other':
                    st['male']['p'] = pts
        elif cmd == 'euler':
            rts = [round(x, 3) for x in nums]
            if ctx == 'camera':
                st['cam']['e'] = rts
            elif ctx == 'ch':
                get_slot(st, st['curSlot'])['e'] = rts
            elif ctx == 'bg' and st['_bgIdx'] == 0:
                st['bge'] = rts
            elif ctx == 'uniq':
                uc = st.get('uCur', 0)
                if st['_maleU'].get(uc, 'male') != 'other':
                    st['male']['e'] = rts

    def handle_costume(p, st, slot_char):
        if not p:
            return
        cid_v = resolve_key(p[0], env_global)
        suf_v = resolve_key(p[1], env_global) if len(p) > 1 else 1
        if cid_v is None:
            # retry substitution directly
            sv = sub_vars(p[0], env_global).strip()
            cid_v = int(sv) if sv.lstrip('-').isdigit() else None
        if not cid_v or not isinstance(cid_v, (int, float)) or cid_v < 100:
            return
        cid_num = int(cid_v)
        suf_int = int(suf_v) if isinstance(suf_v, (int, float)) or (isinstance(suf_v, str) and str(suf_v).isdigit()) else None
        sl = get_slot(st, st['curSlot'])
        face_suf = default_face.get(sl.get('id'), '')
        cands = [suf_v, sl.get('id'), face_suf, 1]
        ck = resolve_costume_key(cid_num, cands)
        sl['cos'] = ck
        used_costumes.add(ck)
        if sl.get('id') == 0 or not sl.get('id'):
            if suf_int is not None and suf_int in VALID_CHAR_IDS and f'{cid_num}_{suf_int}' in csets:
                sl['id'] = suf_int
                slot_char[st['curSlot']] = suf_int
            else:
                tail = ck.split('_')[-1]
                if tail.isdigit() and int(tail) in VALID_CHAR_IDS:
                    sl['id'] = int(tail)
                    slot_char[st['curSlot']] = int(tail)

    def run_lines(seq, st, slot_char, env, depth=0, max_steps=30000):
        nonlocal env_global
        prev_env = env_global
        env_global = env
        try:
            labels = {}
            for i, l in enumerate(seq):
                ls = l.strip()
                if ls.lower().startswith('#label '):
                    labels[ls.split(None, 1)[1].strip().lower()] = i
            label_visits = collections.Counter()
            macro_visits = collections.Counter()
            i = 0
            steps = 0
            total = len(seq)
            while i < total and steps < max_steps:
                steps += 1
                if depth > 14:
                    break
                raw = seq[i]
                ls = raw.strip()
                if not ls:
                    i += 1
                    continue

                # Structural #if blocks
                if ls.startswith('#if'):
                    depth_if = 1
                    j = i + 1
                    branches = []
                    cur_cond = ls[3:].strip()
                    cur_start = j
                    while j < total and depth_if > 0:
                        lj = seq[j].strip()
                        if lj.startswith('#if'):
                            depth_if += 1
                        elif lj.startswith('#endif'):
                            depth_if -= 1
                            if depth_if == 0:
                                branches.append((cur_cond, cur_start, j))
                                break
                        elif depth_if == 1 and (lj.startswith('#elif') or lj.startswith('#else')):
                            branches.append((cur_cond, cur_start, j))
                            cur_cond = None if lj.startswith('#else') else lj[5:].strip()
                            cur_start = j + 1
                        j += 1
                    end_i = j
                    pending = st.get('_pending_branch')
                    if pending is not None and len(pending['opts']) > 0:
                        st['_pending_branch'] = None
                        for bidx, opt_label in enumerate(pending['opts']):
                            env2 = dict(env)
                            env2['branch'] = bidx
                            chosen = None
                            else_b = None
                            for cond, s0, e0 in branches:
                                if cond is None:
                                    else_b = (s0, e0)
                                    continue
                                mm = re.match(r'^\$branch\s*==\s*(\d+)', cond.strip())
                                if mm and int(mm.group(1)) == bidx:
                                    chosen = (s0, e0)
                                    break
                            if chosen is None:
                                chosen = else_b
                            if chosen:
                                if bidx > 0:
                                    push_stage(st, {'s': '', 'c': 0, 't': f'【選択肢：{opt_label}】', 'v': ''})
                                run_lines(seq[chosen[0]:chosen[1]], st, slot_char, env2, depth + 1, max_steps=15000)
                    else:
                        chosen = None
                        else_b = None
                        for cond, s0, e0 in branches:
                            if cond is None:
                                else_b = (s0, e0)
                                continue
                            if cond_true(cond, env):
                                chosen = (s0, e0)
                                break
                        if chosen is None:
                            chosen = else_b
                        if chosen:
                            run_lines(seq[chosen[0]:chosen[1]], st, slot_char, env, depth + 1, max_steps=max(1000, max_steps - steps))
                    i = end_i + 1
                    continue

                if ls.startswith('#next') or ls.lower().startswith('goto ') or ls.lower().startswith('#goto '):
                    parts_g = ls.split()
                    if len(parts_g) > 1:
                        lbl = parts_g[1].strip().lower()
                        label_visits[lbl] += 1
                        if lbl in labels and label_visits[lbl] <= 1:
                            i = labels[lbl] + 1
                            continue
                    i += 1
                    continue

                if ls.startswith('#include'):
                    args = ls.replace('\t', ' ').split()
                    target = args[1] if len(args) > 1 else ''
                    tl = target.lower().strip('/')
                    if tl.startswith('init/') or target.startswith('$') and resolve_key(target, env) is None:
                        i += 1
                        continue
                    found, tag_key = find_local_macro(target)
                    if found is None and target:
                        mk = find_web_macro(target)
                        if mk:
                            found = load_web_macros()[mk]
                            tag_key = 'wm:' + mk
                    guard_key = tag_key or target
                    if found and guard_key not in include_stack and len(include_stack) < 8:
                        env2 = {k: v for k, v in env.items() if re.fullmatch(r'(num|value)\d+|__heroState|branch|adult', k)}
                        for ai, a in enumerate(args[2:16]):
                            sv = sub_vars(a, env).strip()
                            if sv != '':
                                env2[f'arg{ai}'] = sv
                        include_stack.append(guard_key)
                        run_lines(found.splitlines(), st, slot_char, env2, depth + 1, max_steps=8000)
                        include_stack.pop()
                    i += 1
                    continue

                if ls.startswith('#end ') and not ls.startswith('#end_start'):
                    target = sub_vars(ls.split(None, 1)[1].strip(), env)
                    tl = target.lower()
                    if tl not in visited_end and not target.startswith('Common') and not target.startswith('/Common'):
                        found_ta, tag_key = find_local_macro(target)
                        if found_ta:
                            visited_end.add(tl)
                            run_lines(found_ta.splitlines(), st, slot_char, dict(env), depth + 1, max_steps=20000)
                            visited_end.discard(tl)
                    i += 1
                    continue

                if ls.startswith('$'):
                    m = re.match(r'^\$(\w+)\s*=\s*(.+)$', ls)
                    if m:
                        vn_raw, rhs_raw = m.group(1), m.group(2).strip()
                        vn = vn_raw.lower()
                        is_def = vn.startswith('defarg') and vn[6:].isdigit()
                        target_vn = ('arg' + vn[6:]) if is_def else vn
                        rhs = sub_vars(rhs_raw, env).strip()
                        val = None
                        ma = re.match(r'^(-?\d+(?:\.\d+)?|\$\w+)\s*([+-])\s*(-?\d+(?:\.\d+)?)$', rhs_raw.strip())
                        if ma:
                            a = resolve_key(ma.group(1), env)
                            b = resolve_key(ma.group(3), env)
                            if isinstance(a, (int, float)) and isinstance(b, (int, float)):
                                val = a + b if ma.group(2) == '+' else a - b
                        if val is None:
                            if rhs.lower() in ('user_data', '$user_data'):
                                val = '-'
                            elif rhs_raw.strip().startswith('$state('):
                                val = int(env.get('__heroState', 0) if 'hero' in rhs_raw.lower() else 0)
                            elif re.fullmatch(r'-?\d+', rhs):
                                val = int(rhs)
                            else:
                                val = rhs.strip('"')
                        if is_def:
                            if target_vn not in env or env.get(target_vn) in (None, ''):
                                env[target_vn] = val
                        else:
                            env[target_vn] = val
                    i += 1
                    continue

                # Substitute variables into executable command lines (not plain JP dialogue)
                toks_raw = ls.replace('\t', ' ').split()
                cmd0 = toks_raw[0].lower()
                is_cmd_line = ls.startswith('@') or cmd0 in CMD_FIRST or cmd0 in ('-', 'reset', 'mo', 'cset', 'fade', 'remove', 'download', 'cache', 'isloading', 'lips', 'mscale', 'segment', 'all', 'init', 'name', 'msg', 'wtype', 'hlook', 'screen', 'light', 'ui', 'video')
                exec_line = sub_vars(ls, env).replace('\t', ' ').strip() if is_cmd_line else ls
                toks = exec_line.split()
                cmd = toks[0].lower()
                p = toks[1:]

                if cmd == 'branch':
                    opts = p if p else ['A', 'B']
                    st['_pending_branch'] = {'opts': opts}
                    i += 1
                    continue

                # Inline talk handlers (must read following dialogue lines in caller scope!)
                if ls.startswith('@'):
                    sp = exec_line.split()
                    acmd = sp[0].lower()
                    ap = sp[1:]

                    if acmd in ('@chtalk', '@chtalksoundoff', '@chtalkmono', '@chtalksoundoffmono', '@chttalk', '@spinetalk'):
                        slot_or_char = resolve_key(ap[0], env) if ap else None
                        raw_voice = ap[1] if len(ap) > 1 else ''
                        voice_key = sub_vars(raw_voice, env).strip()
                        if len(ap) == 1 and ap[0]:
                            # 1-arg form e.g. @ChTalkSoundOff 8 -> argument is character id
                            cand_cid = resolve_key(ap[0], env)
                            if isinstance(cand_cid, (int, float)) and int(cand_cid) in CHAR_NAME:
                                voice_key = ''
                                speaker_cid_1 = int(cand_cid)
                            else:
                                voice_key = voice_key if voice_url_ok(voice_key) else ''
                                speaker_cid_1 = None
                        else:
                            speaker_cid_1 = None
                        if not voice_url_ok(voice_key):
                            voice_key = ''
                        speaker_cid = 0
                        if acmd == '@spinetalk':
                            speaker_cid = int(slot_or_char) if isinstance(slot_or_char, (int, float)) and slot_or_char < 10000 else 0
                            found_slot = None
                            for sk, sv in st['slots'].items():
                                if sv.get('id') == speaker_cid:
                                    found_slot = int(sk)
                                    break
                            if found_slot is None and speaker_cid:
                                for s_try in range(4):
                                    if s_try not in slot_char or slot_char.get(s_try) == speaker_cid:
                                        slot_char[s_try] = speaker_cid
                                        st['curSlot'] = s_try
                                        sl = get_slot(st, s_try)
                                        sl['id'] = speaker_cid
                                        sl['v'] = True
                                        break
                            elif found_slot is not None:
                                st['curSlot'] = found_slot
                        elif speaker_cid_1 is not None:
                            speaker_cid = speaker_cid_1
                            found_slot = None
                            for sk, sv in st['slots'].items():
                                if sv.get('id') == speaker_cid:
                                    found_slot = int(sk)
                                    break
                            snum = found_slot if found_slot is not None else st.get('curSlot', 0)
                            st['curSlot'] = snum
                            slot_char[snum] = speaker_cid
                            sl = get_slot(st, snum)
                            sl['id'] = speaker_cid
                        else:
                            snum = int(slot_or_char) if isinstance(slot_or_char, (int, float)) else st['curSlot']
                            st['curSlot'] = snum
                            sl = get_slot(st, snum)
                            speaker_cid = sl.get('id') or slot_char.get(snum) or (bundle_char_id if snum in (0, 1) else 0) or default_char_id

                        txt_lines = []
                        local_name = None
                        local_clear = False
                        j = i + 1
                        while j < total:
                            nl = seq[j].strip()
                            if not nl:
                                break
                            toks_n = nl.replace('\t', ' ').split()
                            first_tok = toks_n[0].lower()
                            if first_tok == 'name':
                                if len(toks_n) > 1:
                                    local_name = sub_vars(' '.join(toks_n[1:]), env).replace('({0})', '').strip()
                                else:
                                    local_clear = True
                                j += 1
                                continue
                            if nl.startswith('@') or nl.startswith('#') or nl.startswith('$') or first_tok in CMD_FIRST or first_tok.startswith('- '):
                                break
                            cleaned = clean_csl_text_line(nl)
                            if cleaned:
                                txt_lines.append(cleaned)
                            j += 1
                        text = '\n'.join(txt_lines).strip()
                        if voice_key:
                            used_voices.add(voice_key)
                        if local_name is not None:
                            name = local_name
                        elif local_clear:
                            name = ''
                        else:
                            name = CHAR_NAME.get(speaker_cid, f'キャラ{speaker_cid}') if speaker_cid else ''
                        if text or voice_key:
                            push_stage(st, {'s': name, 'c': speaker_cid, 't': text, 'v': voice_key})
                        i = max(i + 1, j)
                        continue

                    if acmd == '@chheadoff':
                        get_slot(st, st['curSlot'])['ho'] = True
                        i += 1
                        continue
                    if acmd in ('@chheadon', '@chhead'):
                        get_slot(st, st['curSlot'])['ho'] = False
                        i += 1
                        continue
                    if acmd in ('@chidle', '@chmotionidle'):
                        sl = get_slot(st, st['curSlot'])
                        sl['m'] = DEFAULT_MOTION
                        i += 1
                        continue
                    # Generic macro expansion via official web common macros (or bundle local macro TAs)
                    found_m, mk_key = find_local_macro(sp[0])
                    macro_tag = mk_key
                    if found_m is None:
                        wmk = find_web_macro(sp[0])
                        if wmk:
                            found_m = load_web_macros()[wmk]
                            macro_tag = 'wm:' + wmk
                    if found_m and macro_tag not in include_stack and macro_visits[macro_tag] < 400:
                        env2 = {k: v for k, v in env.items() if re.fullmatch(r'(num|value)\d+|__heroState|branch|adult', k)}
                        for ai, a in enumerate(ap[:20]):
                            sv = sub_vars(a, env).strip()
                            env2[f'arg{ai}'] = sv
                        include_stack.append(macro_tag)
                        macro_visits[macro_tag] += 1
                        run_lines(found_m.splitlines(), st, slot_char, env2, depth + 1, max_steps=6000)
                        include_stack.pop()
                    i += 1
                    continue

                # --- Bare commands ---
                if cmd == 'ch':
                    s_num = resolve_key(p[0], env) if p else 0
                    try: s_num = int(s_num or 0)
                    except Exception: s_num = 0
                    st['curSlot'] = s_num
                    st['ctx'] = 'ch'
                    sl = get_slot(st, s_num)
                    if len(p) > 1:
                        # inline args e.g. `ch 0 visible false` or `ch 0 remove`
                        ri = 1
                        while ri < len(p):
                            rt = p[ri].lower()
                            if rt == 'visible' and ri + 1 < len(p):
                                sl['v'] = p[ri + 1].lower() not in ('false', '0', 'off')
                                ri += 2
                            elif rt == 'remove':
                                sl['v'] = False
                                ri += 1
                            else:
                                ri += 1
                    i += 1
                    continue

                if cmd == 'camera':
                    cn = resolve_key(p[0], env) if p else 0
                    try: cn = int(cn or 0)
                    except Exception: cn = 0
                    st['ctx'] = 'camera'
                    st['camSlot'] = cn
                    i += 1
                    continue

                if cmd == 'bg':
                    bgi = resolve_key(p[0], env) if p else 0
                    try: bgi = int(bgi or 0)
                    except Exception: bgi = 0
                    st['ctx'] = 'bg'
                    st['_bgIdx'] = bgi
                    if p and p[0].lower() in ('off', 'false', 'remove') and bgi == 0:
                        st['bgv'] = False
                    if len(p) > 1 and p[1].lower() == 'remove':
                        if bgi == 0:
                            st['room'] = ''
                            st['bg'] = ''
                    i += 1
                    continue

                if cmd == 'prefab':
                    st['ctx'] = 'prefab'
                    i += 1
                    continue

                if cmd == 'mscale':
                    if st['ctx'] == 'ch':
                        get_slot(st, st['curSlot'])['sc'] = 1.0
                    i += 1
                    continue

                if cmd == 'uniq':
                    ucur = resolve_key(p[0], env) if p else 0
                    try: ucur = int(ucur or 0)
                    except Exception: ucur = 0
                    st['ctx'] = 'uniq'
                    st['uCur'] = ucur
                    i += 1
                    continue

                if cmd == 'fov':
                    fov_v = resolve_key(p[0], env) if p else None
                    try: fv = float(fov_v) if fov_v is not None else None
                    except Exception: fv = None
                    if fv is not None and st['ctx'] == 'camera':
                        st['cam']['f'] = round(max(5.0, min(120.0, fv)), 2)
                    i += 1
                    continue

                if cmd in ('pos', 'euler', 'scale'):
                    nums = []
                    # pos may be given as `pos x,y,z` or `pos x y z`
                    joined = ','.join(p) if len(p) in (2, 3) and all(',' not in x for x in p) else (p[-1] if p else '')
                    if ',' in joined:
                        try: nums = [float(x) for x in joined.split(',') if x.strip() != '']
                        except Exception: nums = []
                    elif len(p) == 3:
                        try: nums = [float(x) for x in p]
                        except Exception: nums = []
                    apply_pos_euler_scale(cmd, nums, st)
                    i += 1
                    continue

                if cmd == 'visible':
                    v_on = not (p and p[0].lower() in ('false', '0', 'off'))
                    mark_target_visible(st, v_on)
                    i += 1
                    continue

                if cmd == 'fade':
                    # fade <dur> <alpha>: alpha > 0 means visible
                    f_on = True
                    if p:
                        try: f_on = float(p[-1]) > 0.01
                        except Exception: f_on = True
                    mark_target_visible(st, f_on)
                    i += 1
                    continue

                if cmd == 'remove':
                    if st['ctx'] == 'ch':
                        get_slot(st, st['curSlot'])['v'] = False
                    elif st['ctx'] == 'uniq':
                        uc = st.get('uCur', 0)
                        if st['_maleU'].get(uc, 'male') != 'other':
                            st['male']['v'] = False
                    elif st['ctx'] == 'bg' and st['_bgIdx'] == 0:
                        st['room'] = ''
                        st['bg'] = ''
                    i += 1
                    continue

                if cmd == 'set' and p:
                    if st['ctx'] == 'uniq':
                        mid = resolve_key(p[0], env)
                        uc = st.get('uCur', 0)
                        if mid is not None and str(mid).lstrip('-').isdigit() and int(mid) in (3, 1000):
                            st['_maleU'][uc] = 'male'
                            st['male']['v'] = True
                            # variant number + optional _Blue/_Tran1/_Tran2 suffix in tokens like `set 3 - 17_Blue`
                            tex_v = None
                            var_suf = ''
                            for extra in p[1:]:
                                raw_ev = sub_vars(extra, env).strip()
                                mm_var = re.match(r'^(\d+)(?:_(\w+))?$', raw_ev)
                                if mm_var:
                                    if tex_v is None:
                                        tex_v = int(mm_var.group(1))
                                        var_suf = mm_var.group(2) or ''
                                    elif mm_var.group(2):
                                        var_suf = mm_var.group(2)
                            if tex_v is not None and tex_v > 0:
                                st['male']['tex'] = tex_v
                                st['male']['prefab'] = f'bodyblue{tex_v}_0_0{var_suf}'
                        elif mid is not None and str(mid).lstrip('-').isdigit() and int(mid) != 0:
                            st['_maleU'][uc] = 'other'
                        i += 1
                        continue
                    if st['ctx'] == 'bg':
                        first_v = resolve_key(p[0], env)
                        if len(p) >= 2 and sub_vars(p[1], env).lower().startswith('/room/'):
                            st['room'] = ''
                            st['bg'] = sub_vars(p[1], env)
                            if st['_bgIdx'] == 0:
                                st['bgv'] = True
                        elif first_v is not None and str(first_v).lstrip('-').isdigit():
                            iv = int(first_v)
                            if iv != 0:
                                if st['_bgIdx'] == 0:
                                    st['room'] = f'room/room_room{iv}'
                                    st['bg'] = ''
                                    st['bgv'] = True
                    i += 1
                    continue

                if cmd == 'mo' and p:
                    mv_raw = sub_vars(p[0], env).strip()
                    mv = clean_motion_key(mv_raw)
                    # speed from `- speed X` handled separately; motion optional speed token
                    if mv:
                        used_motions.add(mv)
                        if st['ctx'] == 'uniq':
                            uc = st.get('uCur', 0)
                            if st['_maleU'].get(uc, 'male') != 'other':
                                st['_maleU'].setdefault(uc, 'male')
                                st['male']['m'] = mv
                        else:
                            get_slot(st, st['curSlot'])['m'] = mv
                    i += 1
                    continue

                if cmd == '-' and len(p) >= 2:
                    if p[0].lower() == 'speed':
                        try:
                            spv = float(p[1])
                            if st['ctx'] == 'uniq':
                                st['male']['ms'] = round(spv, 3)
                            else:
                                get_slot(st, st['curSlot'])['ms'] = round(spv, 3)
                        except Exception:
                            pass
                    i += 1
                    continue

                if cmd == 'reset':
                    # resets transition/speed, not the pose itself
                    if st['ctx'] == 'uniq':
                        st['male']['ms'] = 1.0
                    i += 1
                    continue

                if cmd == 'cset':
                    info = parse_cset_pairs(p)
                    sl = get_slot(st, st['curSlot'])
                    body_val = str(info.get('body') or '')
                    if 'bodyblue' in body_val.lower():
                        tex_src = str(info.get('bodyTex') or '')
                        m_bt = re.search(r'bodyblue(\d+)_', tex_src, re.I) or re.search(r'bodyblue(\d+)_', body_val, re.I)
                        tex_num = int(m_bt.group(1)) if m_bt else 3
                        bundle_stem = body_val if re.fullmatch(r'[A-Za-z0-9_]+', body_val) else 'bodyblue3_0_0'
                        prefab_nm = tex_src if re.fullmatch(r'[A-Za-z0-9_]+', tex_src) else f'bodyblue{tex_num}_0_0'
                        sl['cos'] = f'blue:{tex_num}:{bundle_stem}:{prefab_nm}'
                        sl['blue'] = True
                        used_motions.add(sl.get('m') or DEFAULT_MOTION)
                    elif body_val:
                        bp = body_val
                        bbase = re.sub(r'_\d+_\d+$', '', bp)
                        spec_c = {
                            'neck': info.get('neck') or '1,1,1',
                            'mind': info.get('mind') or 3,
                            'tall': info.get('tall') or 3,
                            'hair': info.get('hair') or str(sl.get('id') or '1'),
                            'face': info.get('face') or str(sl.get('id') or '1'),
                            'body': bp,
                            'tex': f'/Chara/Parts/Body/{bbase}_Texture/{bbase}_a_a_0_0',
                            'accs': [],
                        }
                        ck = register_inline_spec(spec_c)
                        sl['cos'] = ck
                        sl.pop('blue', None)
                        used_costumes.add(ck)
                    i += 1
                    continue

                if cmd == 'fa' and p:
                    fn = sub_vars(p[0], env).strip().lower()
                    if fn and '$' not in fn and re.fullmatch(r'[a-z0-9_]+', fn):
                        if st['ctx'] in ('ch', 'other'):
                            get_slot(st, st['curSlot'])['f'] = fn
                    i += 1
                    continue

                if cmd == 'costume':
                    if st['ctx'] == 'ch' or True:
                        handle_costume(p, st, slot_char)
                    i += 1
                    continue

                if cmd == 'sound' and len(p) >= 2:
                    if p[0].lower() == 'bgm':
                        bv = sub_vars(p[1], env).strip()
                        if bv and bv.lower() not in ('stop', 'off'):
                            st['bgm'] = bv
                    i += 1
                    continue

                if cmd == 'vo' and p:
                    vk = sub_vars(p[0], env).strip()
                    # peek following text lines for non-@chtalk scripts
                    txt_lines = []
                    j = i + 1
                    while j < total:
                        nl = seq[j].strip()
                        if not nl:
                            break
                        toks_n = nl.replace('\t', ' ').split()
                        ft = toks_n[0].lower()
                        if ft == 'name':
                            j += 1
                            continue
                        if nl.startswith('@') or nl.startswith('#') or nl.startswith('$') or ft in CMD_FIRST or ft.startswith('- '):
                            break
                        c = clean_csl_text_line(nl)
                        if c:
                            txt_lines.append(c)
                        j += 1
                    if voice_url_ok(vk):
                        used_voices.add(vk)
                        sl = get_slot(st, st['curSlot'])
                        scid = sl.get('id') or slot_char.get(st['curSlot']) or bundle_char_id
                        push_stage(st, {'s': CHAR_NAME.get(scid, ''), 'c': scid, 't': '\n'.join(txt_lines).strip(), 'v': vk})
                        i = max(i + 1, j)
                        continue
                    i += 1
                    continue

                i += 1
        finally:
            env_global = prev_env

    env_global = dict(init_v)
    st = new_state()
    run_lines(tas[entry_name].splitlines(), st, slot_char, dict(init_v))
    # Only include BlueMan maleMotions that exist or default; clean used_motions of c_idle_* synthetic names? Keep real ones.
    return lines_out, stages, sorted(used_costumes), sorted(used_motions), sorted(used_voices), st


def compile_one_story(sp, metas, rel, ta_name, existing_sp_to_sid, used_ids, masters, ucos_global):
    primary_cid = 0
    m_ch = [m for m in metas if m['kind'] == 'chara']
    m_main = [m for m in metas if m['kind'] in ('main', 'main_ta')]
    m_ev = [m for m in metas if m['kind'] in ('event', 'scenario', 'surprise_ta')]
    primary = (m_ch or m_main or m_ev or metas)[0]
    sp0 = sp.split('/')[0].lower()
    category = {'charastory': 'character', 'surprise': 'surprise', 'mainstory': 'main', 'event': 'event'}.get(sp0, 'other')
    primary_cid = primary.get('cid') or 0
    if not primary_cid and sp0 in ('charastory', 'surprise'):
        mm = re.search(r'Character(\d+)', sp, re.I)
        if mm:
            primary_cid = int(mm.group(1))
    cid_hint = int(primary_cid or 0)

    _raw_title = str(primary.get('title') or sp.split('/')[-1]).replace('({0}/ループ)', '（ループ）').replace('（{0}/ループ）', '（ループ）').replace('{0}', '').strip()
    title = re.sub(r'\s{2,}', ' ', _raw_title)
    req = primary.get('req')
    tags = []
    is_h = ('/h_scene' in sp.lower()) or ('hold' in str(ta_name).lower()) or ('h_scene' in str(ta_name).lower())
    if category == 'character':
        if is_h: tags.append('H场景')
        elif 'episode_ex' in sp.lower(): tags.append('EX剧情')
        elif 'asmr' in sp.lower(): tags.append('ASMR')
        else: tags.append('好感剧情')
        if req: tags.append(f'解锁Lv.{req}')
    elif category == 'surprise':
        tags.append('惊喜剧情')
    elif category == 'main':
        tags.append(primary.get('groupLabel') or '主线')
    elif category == 'event':
        tags.append('活动剧情')

    nodes, stages, ucos, umot, uvoice, final_st = compile_script(rel, ta_name, primary, cid_hint)
    if not nodes or (len(nodes) < 2 and not uvoice):
        return None
    cast_ids = set()
    if primary_cid: cast_ids.add(int(primary_cid))
    rooms = set()
    bgs_set = set()
    for s in stages:
        for k, sl in s.get('slots', {}).items():
            cid2 = sl.get('id') or 0
            if cid2: cast_ids.add(int(cid2))
        if s.get('room'): rooms.add(s['room'])
        if s.get('bg'): bgs_set.add(s['bg'])
    if is_h and '（H场景）' not in title:
        title = title + '（H场景）'
    if is_h and 'H场景' not in tags:
        if any(m.startswith('hold') or m.startswith('h_') for m in umot) or any('/h_' in v.lower() or v.startswith('H_scene') for v in uvoice):
            tags.insert(0, 'H场景')

    sid = existing_sp_to_sid.get(sp)
    if not sid:
        base_id = slugify(sp)
        sid = base_id
        n = 2
        while sid in used_ids:
            sid = f'{base_id}-{n}'
            n += 1
    used_ids.add(sid)

    voices = sorted(uvoice)
    vindex = {vk: i for i, vk in enumerate(voices)}
    bgs = sorted(bgs_set)
    bgm_list = sorted({str(stg.get('bgm')).strip() for stg in stages if stg.get('bgm') and str(stg.get('bgm')).strip().lower() not in ('stop', 'off', 'end', 'bg', 'none', '-')})
    compact_nodes = [[nd['s'], nd['c'], nd['t'], (vindex[nd['v']] if nd['v'] in vindex else -1), nd['st']] for nd in nodes]
    male_motions = sorted({s.get('male', {}).get('m') for s in stages if s.get('male', {}).get('m')})
    costumes_map = {k: csets[k] for k in ucos if k in csets and k.startswith('cset_')}
    for k in ucos:
        ucos_global.add(k)

    doc = {
        'version': 1, 'game': 'detarikiz', 'id': sid, 'title': title,
        'category': category, 'categoryLabel': CAT_LABELS.get(category, category),
        'scenarioPath': sp, 'character': str(primary_cid) if primary_cid else '',
        'characters': [str(x) for x in sorted(cast_ids)],
        'tags': tags, 'isAdult': 'H场景' in tags, 'unlockLevel': req or 0,
        'voices': voices, 'bgs': bgs, 'bgms': bgm_list, 'rooms': sorted(rooms),
        'maleMotions': male_motions, 'costumes': costumes_map,
        'stages': stages, 'nodes': compact_nodes,
    }
    meta_out = {
        'id': sid, 'title': title, 'category': category,
        'categoryLabel': CAT_LABELS.get(category, category), 'tags': tags,
        'dialogue': len(compact_nodes), 'voiceTotal': len(voices), 'voiceSaved': 0,
        'file': f'stories/{sid}.json', 'downloaded': True, 'complete': True, 'builtIn': True,
        'character': doc['character'], 'characters': doc['characters'], 'isAdult': doc['isAdult'],
        'unlockLevel': doc['unlockLevel'], 'scenarioPath': sp, 'language': 'ja',
    }
    return sid, doc, meta_out


def write_atomic(file, obj):
    try:
        os.makedirs(os.path.dirname(file), exist_ok=True)
    except Exception:
        pass
    tmp = f'{file}.{os.getpid()}.tmp'
    try:
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(obj, f, ensure_ascii=False, separators=(',', ':'))
        os.replace(tmp, file)
    except Exception:
        try:
            if os.path.exists(tmp):
                os.remove(tmp)
        except Exception:
            pass
        raise


def write_progress(summary_path, done, total):
    try:
        pf = summary_path + '.progress'
        tmp = pf + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as fh:
            json.dump({'done': done, 'total': total}, fh)
        os.replace(tmp, pf)
    except Exception:
        pass

def run_job(job_file: str) -> dict:
    try:
        with open(job_file, encoding='utf-8') as jf:
            job = json.load(jf)
    except Exception as e:
        raise RuntimeError(f'无法读取任务文件 {job_file}: {e}')
    root = job['root']
    masters_path = job['mastersPath']
    try:
        masters = json.load(gzip.open(masters_path, 'rt', encoding='utf-8')) if masters_path.endswith('.gz') else json.load(open(masters_path, encoding='utf-8'))
    except Exception as e:
        raise RuntimeError(f'无法读取 masters 文件 {masters_path}: {e}')

    global _bundle_dir, _text_cache_dir, default_outfit, default_face, costume_names, csets, cs_by_id, CHAR_NAME, VALID_CHAR_IDS
    _bundle_dir = os.path.join(root, 'cache', 'bundles')
    _text_cache_dir = os.path.join(root, 'cache', 'script_text')
    try:
        os.makedirs(_text_cache_dir, exist_ok=True)
    except Exception as e:
        raise RuntimeError(f'无法创建缓存目录: {e}')

    chars_raw = masters.get('characters') or []
    CHAR_NAME = {int(c['id']): c.get('name', '') for c in chars_raw if c.get('id') is not None}
    VALID_CHAR_IDS = set(CHAR_NAME.keys())
    costume_names = {str(k): v for k, v in (masters.get('costume_names') or {}).items()}
    csets = dict(masters.get('csets') or {})
    csets.update(job.get('extraCsets') or {})
    cs_by_id = collections.defaultdict(list)
    for k in csets:
        parts = k.split('_', 1)
        if len(parts) == 2 and parts[0].isdigit():
            cs_by_id[int(parts[0])].append(parts[1])

    for k in list(ta_index.keys()):
        del ta_index[k]
    script_bundle_rels.clear()
    bundle_keys_by_tail.clear()
    script_bundles.clear()
    for rel in job.get('scriptBundleRels') or []:
        rel_l = rel.lower()
        script_bundle_rels.add(rel_l)
        parts = rel_l.split('/')
        if len(parts) >= 3:
            bundle_keys_by_tail[(parts[2], parts[-1])].append(rel_l)
    for rel, names in (job.get('taIndex') or {}).items():
        ta_index[rel.lower()] = list(names)
    # Also register locally cached script bundles that may be absent from old filelist
    bdir = os.path.join(root, 'cache', 'bundles')
    for rel_l in list(script_bundle_rels):
        if os.path.isfile(os.path.join(bdir, md5hex(rel_l) + '.unity3d')):
            # populate ta_index from cache/bundle only if we actually compile or need it
            pass

    # defaults per character (same rules as seed builder)
    default_outfit = {}
    default_face = {}
    for c in chars_raw:
        cid = int(c['id'])
        oc = c.get('default_costume_id') or c.get('home_costume_id') or 10000
        sufs = cs_by_id.get(oc, [])
        suf = str(cid) if str(cid) in sufs else ('1' if '1' in sufs else (sufs[0] if sufs else None))
        if suf is not None:
            k = f'{oc}_{suf}'
            default_outfit[cid] = k
            default_face[cid] = csets[k].get('face') or str(cid)
        else:
            default_outfit[cid] = f'{oc}_{cid}'
            default_face[cid] = str(cid)

    # Preload texts index for bundles already cached in script_text cache so resolve_sp is exact
    for rel in sorted(script_bundle_rels):
        if rel not in ta_index:
            cf = os.path.join(_text_cache_dir, md5hex(rel) + '.json')
            if os.path.isfile(cf):
                try:
                    with open(cf, encoding='utf-8') as cfh:
                        d = json.load(cfh)
                    ta_index[rel] = list((d.get('texts') or {}).keys())
                except Exception:
                    pass

    items = build_items_from_masters(masters)
    # Merge extra unreferenced items from locally cached bundles (cheap scan of small subset? load all cached script bundles)
    if job.get('includeCachedExtras', True):
        extra_rels = [r for r in sorted(script_bundle_rels) if os.path.isfile(os.path.join(bdir, md5hex(r) + '.unity3d'))]
        for r in extra_rels:
            load_bundle_texts(r)
        items_all = build_items_from_masters(masters)
        for sp, ms in items_all.items():
            if sp not in items:
                items[sp] = ms

    existing_sp_to_sid = job.get('existingSpToSid') or {}
    existing_sids = set(existing_sp_to_sid.values())
    used_ids = set(existing_sids)
    # When compiling an item that already has an id, remove from used_ids first then re-add (compile_one_story handles existing id)
    targets = job.get('targetScenarioPaths')  # None means all resolvable
    want_sps = [sp for sp in sorted(items.keys()) if (targets is None or sp in set(targets))]
    # Also compile unreferenced cached bundle items when targets is None (handled), or when includeCachedExtras & targets given -> only requested targets

    out_stories = os.path.join(root, 'library', 'stories')
    metas_out = []
    errors = []
    ucos_global = set()
    t0 = time.time()
    done = 0
    write_progress(job['summaryPath'], 0, len(want_sps))
    for sp in want_sps:
        metas = items[sp]
        cands = resolve_sp_candidates(sp)
        compiled = None
        tried_rels = set()
        for rel, ta_guess in cands:
            bp = os.path.join(bdir, md5hex(rel) + '.unity3d')
            if not os.path.isfile(bp):
                continue  # TS pre-downloads candidate bundles; skip not-downloaded here
            tas = load_bundle_texts(rel)
            if not tas:
                continue
            txt, real_name = get_ta_case(tas, ta_guess)
            if txt is None:
                continue
            if rel not in tried_rels or True:
                tried_rels.add(rel)
            try:
                res = compile_one_story(sp, metas, rel, real_name, existing_sp_to_sid, used_ids, masters, ucos_global)
                if res:
                    compiled = res
                    break
            except Exception as e:
                if len(errors) < 50:
                    errors.append(f'{sp} ({rel}::{real_name}): {e}')
        done += 1
        if compiled:
            sid, doc, meta_o = compiled
            write_atomic(os.path.join(out_stories, sid + '.json'), doc)
            metas_out.append(meta_o)
        if done % 20 == 0 or done == len(want_sps):
            write_progress(job['summaryPath'], done, len(want_sps))
        if done % 500 == 0:
            print(f'[story_compiler] {done}/{len(want_sps)} compiled, {time.time()-t0:.1f}s', file=sys.stderr, flush=True)

    # Extract home voices for requested character IDs if home bundles are present on disk
    home_voices = {}
    for cid in job.get('homeVoiceCharIds') or []:
        cid_i = int(cid)
        rel = f'csl/script/home/csl_script_home_character{cid_i}'
        if os.path.isfile(os.path.join(bdir, md5hex(rel) + '.unity3d')):
            tas = load_bundle_texts(rel)
            script_bundles[rel] = tas
        hv = extract_home_voices_for_characters([cid_i])
        if hv.get(str(cid_i)):
            home_voices[str(cid_i)] = hv[str(cid_i)]

    # scriptIndex for newly loaded bundles
    script_index_delta = {rel: ta_index[rel] for rel in _loaded_bundles if rel in ta_index}
    summary = {
        'ok': True, 'compiled': len(metas_out), 'elapsedSec': round(time.time() - t0, 2),
        'metas': metas_out, 'errors': errors, 'scriptIndexDelta': script_index_delta,
        'homeVoices': home_voices, 'usedCostumeKeys': sorted(ucos_global), 'inlineCsets': INLINE_CSETS_NEW,
    }
    out_summary = job['summaryPath']
    write_atomic(out_summary, summary)
    return {'ok': True, 'summaryPath': out_summary, 'compiled': len(metas_out)}
