"""コンビ所R (conbinibishojor) Unity Addressables asset worker (unencrypted UnityFS).

Commands (JSON-lines over stdin/stdout in `serve` mode, or `once '<json>'`):
  spine   { ab, outDir, prefab?, initialSkinName?, extFiles?: {cabLower: path} }
  image   { ab, outDir, targets?: [{container, outName}], names?: string[], prefixes?: string[] }
  audio   { ab, outDir, targets?: [{match, outName}], extractAll?: bool }

Never uses env.container (some prefab externals can stall PPtr resolution); all container
lookups use AssetBundle.m_Container typetree + local m_PathID object map.
"""
import contextlib
import io
import json
import os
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


class NeedCabError(RuntimeError):
    def __init__(self, cab):
        self.cab = cab
        super().__init__('NEED_CAB:' + cab)


def read_bytes(p):
    with open(p, 'rb') as f:
        return f.read()


def atomic_replace(tmp, p):
    for attempt in range(6):
        try:
            os.replace(tmp, p)
            return
        except PermissionError:
            if attempt == 5:
                raise
            time.sleep(0.2 * (attempt + 1))


def write_bytes(p, data):
    os.makedirs(os.path.dirname(os.path.abspath(p)), exist_ok=True)
    tmp = p + '.tmp.%d.%d' % (os.getpid(), time.time_ns())
    with open(tmp, 'wb') as f:
        f.write(data)
    atomic_replace(tmp, p)


def save_png(img, path):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp = path + '.tmp.%d.%d.png' % (os.getpid(), time.time_ns())
    img.save(tmp, format='PNG')
    atomic_replace(tmp, path)


def safe_name(s):
    s = ''.join(c if (c.isalnum() or c in '._-') else '_' for c in str(s))
    return s.lstrip('.') or 'asset'


def load_env(path):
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


def text_asset_bytes(o):
    rd = o.get_raw_data()
    nlen = struct.unpack_from('<i', rd, 0)[0]
    p = (4 + nlen + 3) & ~3
    slen = struct.unpack_from('<i', rd, p)[0]
    if slen < 0 or p + 4 + slen > len(rd):
        tt = o.read_typetree()
        s = tt.get('m_Script', '')
        return s.encode('utf-8', 'surrogateescape') if isinstance(s, str) else bytes(s)
    return rd[p + 4:p + 4 + slen]


def bundle_container(env):
    ab_o = next((o for o in env.objects if o.type.name == 'AssetBundle'), None)
    if not ab_o:
        return []
    tt = ab_o.read_typetree()
    return tt.get('m_Container') or []


def component_ptr(c):
    return c.get('component', c) if isinstance(c, dict) else {}


def find_graphic_on_prefab(objs, root_pid):
    """BFS local GameObjects under root GameObject; return (graphic_ctt, root_go_tt)."""
    root_obj = objs.get(root_pid)
    if not root_obj or root_obj.type.name != 'GameObject':
        return None, None
    q = [root_pid]
    seen = set()
    while q:
        pid = q.pop(0)
        if pid in seen:
            continue
        seen.add(pid)
        ob = objs.get(pid)
        if not ob or ob.type.name != 'GameObject':
            continue
        gt = ob.read_typetree()
        for c in gt.get('m_Component', []):
            cp = component_ptr(c)
            if cp.get('m_FileID', 0) != 0:
                continue
            co = objs.get(cp.get('m_PathID'))
            if co and co.type.name == 'MonoBehaviour':
                ctt = co.read_typetree()
                if isinstance(ctt, dict) and 'skeletonDataAsset' in ctt and isinstance(ctt.get('skeletonDataAsset'), dict) and ctt['skeletonDataAsset'].get('m_PathID'):
                    return ctt, gt
        # Children via Transform/RectTransform m_Children
        for c in gt.get('m_Component', []):
            cp = component_ptr(c)
            co = objs.get(cp.get('m_PathID')) if cp.get('m_FileID', 0) == 0 else None
            if co and co.type.name in ('Transform', 'RectTransform'):
                for ch in co.read_typetree().get('m_Children', []):
                    cho = objs.get(ch.get('m_PathID'))
                    if cho and cho.type.name in ('Transform', 'RectTransform'):
                        gp = cho.read_typetree().get('m_GameObject', {})
                        if gp.get('m_FileID', 0) == 0:
                            q.append(gp.get('m_PathID'))
    return None, root_obj.read_typetree()


def find_sda_in_env(objs, pid):
    o = objs.get(pid)
    if o and o.type.name == 'MonoBehaviour':
        tt = o.read_typetree()
        if 'skeletonJSON' in tt:
            return tt
    return None


def parse_atlas_pages(text):
    blocks = []
    cur = []
    for raw in text.splitlines():
        s = raw.strip()
        if not s:
            if cur:
                blocks.append(cur)
                cur = []
            continue
        cur.append(s)
    if cur:
        blocks.append(cur)
    out = []
    for blk in blocks:
        if not blk:
            continue
        first = blk[0]
        if ':' in first:
            continue
        name = first.strip()
        meta = {}
        for line in blk[1:]:
            if ':' in line:
                k, v = line.split(':', 1)
                meta[k.strip().lower()] = v.strip()
        out.append({'file': name, 'pma': meta.get('pma') == 'true'})
    if not out:
        # Fallback: any non-colon line immediately followed by size:
        lines = [x.strip() for x in text.splitlines()]
        for i, l in enumerate(lines[:-1]):
            if l and ':' not in l and lines[i + 1].lower().startswith('size'):
                out.append({'file': l, 'pma': False})
    return out


def sda_to_spine_files(sda_tt, ab_env, out_dir):
    objs = {o.path_id: o for o in ab_env.objects}
    sk_ptr = sda_tt.get('skeletonJSON') or {}
    sk_o = objs.get(sk_ptr.get('m_PathID'))
    if not sk_o:
        raise RuntimeError('SkeletonDataAsset 的 skeletonJSON 不在本地 bundle 中')
    sk_bytes = text_asset_bytes(sk_o)
    sk_name = sk_o.read_typetree().get('m_Name') or 'skeleton.skel'
    if not sk_name.lower().endswith('.skel'):
        sk_name += '.skel'
    stem = sk_name[:-5]

    atlas_bytes = None
    atlas_name = stem + '.atlas'
    tex_list = []
    for ap in sda_tt.get('atlasAssets') or []:
        ao = objs.get(ap.get('m_PathID')) if ap.get('m_FileID', 0) == 0 else None
        if not ao:
            continue
        att = ao.read_typetree()
        af_ptr = att.get('atlasFile') or {}
        af_o = objs.get(af_ptr.get('m_PathID'))
        if af_o and atlas_bytes is None:
            atlas_bytes = text_asset_bytes(af_o)
            an = af_o.read_typetree().get('m_Name') or atlas_name
            atlas_name = an if an.lower().endswith('.atlas') else an + '.atlas'
        for mp in att.get('materials') or []:
            mo = objs.get(mp.get('m_PathID')) if mp.get('m_FileID', 0) == 0 else None
            if not mo:
                continue
            mtt = mo.read_typetree()
            for k, v in mtt.get('m_SavedProperties', {}).get('m_TexEnvs', []):
                tp = v.get('m_Texture') if isinstance(v, dict) else None
                if tp and tp.get('m_FileID', 0) == 0:
                    to = objs.get(tp.get('m_PathID'))
                    if to and to.type.name == 'Texture2D' and to not in tex_list:
                        tex_list.append(to)

    if atlas_bytes is None:
        # Fallback: match .atlas TextAsset by stem
        for o in ab_env.objects:
            if o.type.name == 'TextAsset':
                tt = o.read_typetree()
                nm = tt.get('m_Name') or ''
                if nm.lower() == (stem + '.atlas').lower():
                    atlas_bytes = text_asset_bytes(o)
                    atlas_name = nm
                    break
    if atlas_bytes is None:
        raise RuntimeError('未找到匹配的 .atlas TextAsset')

    tex_by_name = {}
    for o in ab_env.objects:
        if o.type.name == 'Texture2D':
            nm = str(o.read_typetree().get('m_Name') or '')
            tex_by_name.setdefault(nm.lower(), o)

    atlas_text = atlas_bytes.decode('utf-8', 'replace')
    pages_info = parse_atlas_pages(atlas_text)
    pages_out = []
    used_files = set()
    for idx, p in enumerate(pages_info):
        pf = p['file']
        base = pf[:-4] if pf.lower().endswith('.png') else pf
        base = base.replace('/', '_').replace('\\', '_')
        to = tex_by_name.get(os.path.basename(base).lower())
        if to is None and idx < len(tex_list):
            to = tex_list[idx]
        if to is None and len(tex_list) == 1:
            to = tex_list[0]
        if to is None:
            continue
        img = to.read().image
        out_page_name = safe_name(base) + '.png'
        n = 1
        while out_page_name.lower() in used_files:
            out_page_name = safe_name(base) + ('_%d.png' % n)
            n += 1
        used_files.add(out_page_name.lower())
        save_png(img, os.path.join(out_dir, out_page_name))
        # 'name' must equal the page name inside .atlas for Spine's TextureAtlas lookup.
        atlas_page_key = pf.split('/')[-1] if '/' not in pf else pf
        pages_out.append({'name': pf, 'atlasName': atlas_page_key, 'file': out_page_name, 'w': img.width, 'h': img.height, 'pma': bool(p.get('pma'))})

    if not pages_out:
        raise RuntimeError('Spine 贴图页导出失败: ' + out_dir)

    skel_file = safe_name(sk_name)
    atlas_file = safe_name(atlas_name)
    write_bytes(os.path.join(out_dir, skel_file), sk_bytes)
    write_bytes(os.path.join(out_dir, atlas_file), atlas_bytes)
    return {
        'skelName': sk_name,
        'skel': skel_file,
        'atlas': atlas_file,
        'pages': pages_out,
    }


def cmd_spine(req):
    env = load_env(req['ab'])
    out_dir = req['outDir']
    os.makedirs(out_dir, exist_ok=True)
    objs = {o.path_id: o for o in env.objects}
    sf = next(iter({o.assets_file for o in env.objects}))
    ext_paths = [getattr(e, 'path', '') for e in sf.externals]
    ext_files = {str(k).lower(): v for k, v in (req.get('extFiles') or {}).items()}

    prefab = req.get('prefab') or ''
    prefab_base = (prefab.split('/')[-1] if prefab else '').lower()
    if prefab_base.endswith('.prefab'):
        prefab_base = prefab_base[:-7]
    initial_skin = req.get('initialSkinName') or ''
    starting_anim = ''
    sda_tt = None
    sda_owner_env = env

    # 1. Try locating exact prefab in m_Container (local asset)
    prefab_candidates = []
    if prefab_base:
        for k, v in bundle_container(env):
            a = v.get('asset', {}) if isinstance(v, dict) else {}
            if a.get('m_FileID', 0) != 0:
                continue
            bn = os.path.basename(str(k)).lower()
            if bn == prefab_base + '.prefab' or str(k).lower().endswith('/' + prefab_base + '.prefab'):
                prefab_candidates.append(a.get('m_PathID'))
        # Prefer exact prefab base match, and non-UI/non-clone when prefab doesn't specify _UI? Keep order.
    for pid in prefab_candidates:
        gctt, _gott = find_graphic_on_prefab(objs, pid)
        if not gctt:
            continue
        sptr = gctt['skeletonDataAsset']
        fid = sptr.get('m_FileID', 0)
        spid = sptr.get('m_PathID')
        if fid == 0:
            cand = find_sda_in_env(objs, spid)
            if cand:
                sda_tt = cand
                sda_owner_env = env
        else:
            cab = ext_paths[fid - 1].split('/')[-1].lower() if 0 < fid <= len(ext_paths) else ''
            epath = ext_files.get(cab)
            if not epath or not os.path.exists(epath):
                raise NeedCabError(cab)
            eenv = load_env(epath)
            eobjs = {o.path_id: o for o in eenv.objects}
            cand = find_sda_in_env(eobjs, spid)
            if not cand:
                for o in eenv.objects:
                    if o.type.name == 'MonoBehaviour':
                        t = o.read_typetree()
                        if 'skeletonJSON' in t:
                            cand = t
                            break
            if cand:
                sda_tt = cand
                sda_owner_env = eenv
        if sda_tt:
            initial_skin = initial_skin or (gctt.get('initialSkinName') or '')
            starting_anim = gctt.get('startingAnimation') or ''
            break

    # 2. Fallback: first local SkeletonDataAsset in ab bundle
    if sda_tt is None:
        for o in env.objects:
            if o.type.name == 'MonoBehaviour':
                t = o.read_typetree()
                if isinstance(t, dict) and 'skeletonJSON' in t and t.get('skeletonJSON', {}).get('m_PathID'):
                    sda_tt = t
                    sda_owner_env = env
                    break
    if sda_tt is None:
        raise RuntimeError('bundle 中未找到 SkeletonDataAsset: ' + req['ab'])

    out = sda_to_spine_files(sda_tt, sda_owner_env, out_dir)
    out['initialSkinName'] = initial_skin or ''
    out['startingAnimation'] = starting_anim or 'normal_idle'
    out['prefabUsed'] = prefab_base
    return out


def cmd_image(req):
    env = load_env(req['ab'])
    out_dir = req['outDir']
    os.makedirs(out_dir, exist_ok=True)
    objs = {o.path_id: o for o in env.objects}
    targets = req.get('targets') or []
    names = {str(x).lower() for x in (req.get('names') or [])}
    prefixes = [str(x).lower() for x in (req.get('prefixes') or [])]
    force = bool(req.get('force'))
    out = []
    missing = []
    matched_pids = set()

    def export_obj(o, out_name):
        fname = safe_name(out_name)
        if not fname.lower().endswith('.png'):
            fname += '.png'
        dest = os.path.join(out_dir, fname)
        if not force and os.path.exists(dest) and os.path.getsize(dest) > 1024:
            return {'file': fname, 'cached': True, 'size': os.path.getsize(dest), 'name': fname[:-4]}
        img = o.read().image
        save_png(img, dest)
        return {'file': fname, 'width': img.width, 'height': img.height, 'size': os.path.getsize(dest), 'name': fname[:-4]}

    if targets:
        cont_entries = []
        for k, v in bundle_container(env):
            a = v.get('asset', {}) if isinstance(v, dict) else {}
            if a.get('m_FileID', 0) == 0:
                cont_entries.append((str(k).lower().replace('\\', '/'), a.get('m_PathID')))
        for t in targets:
            nc = str(t.get('container') or '').lower().replace('\\', '/')
            base = os.path.basename(nc)
            found_pid = None
            for ck, pid in cont_entries:
                if ck == nc or ck.endswith('/' + nc) or os.path.basename(ck) == base:
                    found_pid = pid
                    break
            if found_pid is None:
                # stem fallback
                stem = os.path.splitext(base)[0]
                for ck, pid in cont_entries:
                    if os.path.splitext(os.path.basename(ck))[0] == stem:
                        found_pid = pid
                        break
            o = objs.get(found_pid) if found_pid is not None else None
            if o and o.type.name in ('Sprite', 'Texture2D'):
                r = export_obj(o, t.get('outName') or base)
                r['container'] = t.get('container')
                out.append(r)
                matched_pids.add(found_pid)
            else:
                missing.append(t.get('container'))
    else:
        for o in env.objects:
            if o.type.name not in ('Sprite', 'Texture2D'):
                continue
            nm = str(o.read_typetree().get('m_Name') or '').lower()
            if names and nm not in names and (os.path.splitext(nm)[0] not in names):
                continue
            if prefixes and not any(nm.startswith(p) for p in prefixes):
                continue
            if not names and not prefixes:
                continue
            r = export_obj(o, nm)
            out.append(r)
            matched_pids.add(o.path_id)
    return {'images': out, 'missing': missing}


def build_clip_index(env):
    objs_by_pid = {o.path_id: o for o in env.objects}
    cont_by_pid = {}
    for k, v in bundle_container(env):
        a = v.get('asset', {}) if isinstance(v, dict) else {}
        if a.get('m_FileID', 0) == 0 and a.get('m_PathID') in objs_by_pid:
            if objs_by_pid[a['m_PathID']].type.name == 'AudioClip':
                cont_by_pid[a['m_PathID']] = str(k)
    clips = []
    for o in env.objects:
        if o.type.name != 'AudioClip':
            continue
        nm = str(o.read_typetree().get('m_Name') or '')
        clips.append((o, nm, cont_by_pid.get(o.path_id, '')))
    return clips


def extract_clip_to(o, out_dir, desired_name):
    d = o.read()
    samples = list(d.samples.items())
    if not samples:
        raise RuntimeError('AudioClip 无音频数据: ' + str(d.m_Name))
    sname, sbytes = samples[0]
    ext = os.path.splitext(sname)[1].lower() or '.m4a'
    root_nm = os.path.splitext(desired_name)[0]
    final_name = safe_name(root_nm) + ext
    out_path = os.path.join(out_dir, final_name)
    if os.path.exists(out_path) and os.path.getsize(out_path) == len(sbytes):
        return final_name, len(sbytes)
    write_bytes(out_path, sbytes)
    return final_name, len(sbytes)


def cmd_audio(req):
    env = load_env(req['ab'])
    out_dir = req['outDir']
    os.makedirs(out_dir, exist_ok=True)
    clips = build_clip_index(env)
    out = []
    missing = []
    targets = req.get('targets') or []
    if targets:
        for t in targets:
            ml = str(t.get('match') or '').lower()
            mstem = os.path.splitext(os.path.basename(ml))[0]
            found = None
            for o, nm, cpath in clips:
                cl = cpath.lower().replace('\\', '/')
                if cl == ml or (cl and cl.endswith('/' + ml.lstrip('/'))):
                    found = (o, nm, cpath)
                    break
            if not found:
                for o, nm, cpath in clips:
                    nml = nm.lower()
                    if nml == ml or os.path.splitext(nml)[0] == mstem:
                        found = (o, nm, cpath)
                        break
            if not found:
                missing.append(t.get('match'))
                continue
            fname, sz = extract_clip_to(found[0], out_dir, t.get('outName') or found[1])
            out.append({'match': t.get('match'), 'name': found[1], 'file': fname, 'size': sz})
    else:
        extract_all = bool(req.get('extractAll'))
        names = {str(x).lower() for x in (req.get('names') or [])}
        for o, nm, cpath in clips:
            if not extract_all and names and nm.lower() not in names and os.path.splitext(nm.lower())[0] not in names:
                continue
            fname, sz = extract_clip_to(o, out_dir, safe_name(nm))
            out.append({'name': nm, 'container': cpath, 'file': fname, 'size': sz})
    return {'clips': out, 'missing': missing, 'totalInBundle': len(clips)}


def handle(req):
    cmd = req.get('cmd')
    if cmd == 'ping':
        return {'ok': True}
    if cmd == 'spine':
        return cmd_spine(req)
    if cmd == 'image':
        return cmd_image(req)
    if cmd == 'audio':
        return cmd_audio(req)
    raise ValueError('unknown cmd: %s' % cmd)


def json_default(o):
    if isinstance(o, (bytes, bytearray)):
        return o.decode('utf-8', 'replace')
    return str(o)


def main():
    for stream in (sys.stdout, sys.stderr):
        reconf = getattr(stream, 'reconfigure', None)
        if reconf:
            reconf(encoding='utf-8', errors='replace')
    mode = sys.argv[1] if len(sys.argv) > 1 else 'serve'
    if mode == 'once':
        req = json.loads(sys.argv[2])
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                r = handle(req)
            res = {'ok': True, 'result': r}
        except NeedCabError as e:
            res = {'ok': False, 'needCab': e.cab, 'error': str(e)}
        except Exception as e:
            traceback.print_exc(file=sys.stderr)
            res = {'ok': False, 'error': '%s: %s' % (type(e).__name__, e)}
        sys.stdout.write(json.dumps(res, ensure_ascii=False, default=json_default) + '\n')
        sys.stdout.flush()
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
        except NeedCabError as e:
            resp = {'id': rid, 'ok': False, 'needCab': e.cab, 'error': str(e)}
        except Exception as e:
            traceback.print_exc(file=sys.stderr)
            resp = {'id': rid, 'ok': False, 'error': '%s: %s' % (type(e).__name__, e)}
        real_stdout.write(json.dumps(resp, ensure_ascii=False, separators=(',', ':'), default=json_default) + '\n')
        real_stdout.flush()


if __name__ == '__main__':
    main()
