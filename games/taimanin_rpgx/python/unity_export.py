from pathlib import Path
#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""UnityFS asset exporter and catalog parser for Taimanin RPGX (taimanin_rpgx).

All resources on the game CDN are unencrypted Addressables bundles plus raw .ogg
voice files. This script talks JSON over stdin/stdout so Node can use it either
one-shot (`unity_export.py` with a single JSON document) or as a persistent
worker (`unity_export.py serve`, JSON Lines) for low-latency on-demand exports.
"""
import concurrent.futures
import hashlib
import json
import os
import re
import struct
import sys
import urllib.request

# Keep stdout strictly for protocol responses.
_REAL_STDOUT = sys.stdout


def respond(obj):
    _REAL_STDOUT.write(json.dumps(obj, ensure_ascii=False, separators=(',', ':')) + '\n')
    _REAL_STDOUT.flush()


def s(v):
    if isinstance(v, bytes):
        return v.decode('utf-8', 'replace')
    return v if isinstance(v, str) else ''


def norm_name(v):
    return re.sub(r'[\s\u3000]+', '', s(v) or '')


# ---------------------------------------------------------------------------
# Addressables 2.x binary catalog parser (magic 0x0DE38942)
# ---------------------------------------------------------------------------
class Catalog:
    def __init__(self, path):
        self.buf = Path(path).read_bytes()
        self.n = len(self.buf)
        if self.n < 32:
            raise ValueError('catalog file too small')
        h = struct.unpack_from('<8I', self.buf, 0)
        if h[0] != 0x0DE38942:
            raise ValueError('invalid catalog magic: %x' % h[0])
        self.keys_off = h[2]
        self.kcount = struct.unpack_from('<I', self.buf, self.keys_off - 4)[0] // 8
        self._sc = {}
        self._lc = {}

    def u32(self, o):
        return struct.unpack_from('<I', self.buf, o)[0]

    def auto_str(self, sid):
        off = sid & 0x3FFFFFFF
        if off < 4 or off + 4 > self.n:
            return ''
        ln = self.u32(off - 4)
        if ln > 100000 or off + ln > self.n:
            return ''
        if sid & 0x80000000:
            return self.buf[off:off + ln].decode('utf-16-le', 'replace')
        return self.buf[off:off + ln].decode('utf-8', 'replace')

    def rstr(self, sid, sep=0):
        if sid in (0xFFFFFFFF, 0):
            return ''
        k = (sid, sep)
        if k in self._sc:
            return self._sc[k]
        if sid & 0x40000000:
            parts = []
            nxt = sid
            cnt = 0
            while nxt != 0xFFFFFFFF and cnt < 50:
                o = nxt & 0x3FFFFFFF
                if o + 8 > self.n:
                    break
                so, nxt = struct.unpack_from('<II', self.buf, o)
                parts.append(self.auto_str(so))
                cnt += 1
            parts.reverse()
            val = (chr(sep) if sep else '').join(parts)
        else:
            val = self.auto_str(sid)
        if len(self._sc) < 600000:
            self._sc[k] = val
        return val

    def key_str(self, koff):
        _, oid = struct.unpack_from('<II', self.buf, koff)
        if oid == 0xFFFFFFFF or oid + 8 > self.n:
            return ''
        string_id = self.u32(oid)
        sep = struct.unpack_from('<H', self.buf, oid + 4)[0]
        return self.rstr(string_id, sep)

    def loc(self, lo):
        if lo in self._lc:
            return self._lc[lo]
        pk, iid, prov, dep, _dh, _ex, _ty = struct.unpack_from('<7I', self.buf, lo)
        res = (self.rstr(pk, ord('/')), self.rstr(iid, ord('/')), self.rstr(prov, ord('.')), dep)
        self._lc[lo] = res
        return res

    def loc_bundles(self, lo):
        burls = []
        try:
            _, iid, _, dep = self.loc(lo)
        except Exception:
            return burls
        if iid.endswith('.bundle'):
            burls.append(iid)
        if dep != 0xFFFFFFFF and 0 < dep < self.n:
            dc = self.u32(dep - 4) // 4
            if 0 < dc < 5000 and dep + dc * 4 <= self.n:
                for bo in struct.unpack_from('<%dI' % dc, self.buf, dep):
                    if bo < self.n - 28:
                        try:
                            biid = self.loc(bo)[1]
                            if biid.endswith('.bundle') and biid not in burls:
                                burls.append(biid)
                        except Exception:
                            pass
        return burls

    def iter_entries(self):
        for i in range(self.kcount):
            pos = self.keys_off + 8 * i
            if pos + 8 > self.n:
                break
            koff, lso = struct.unpack_from('<II', self.buf, pos)
            try:
                key = self.key_str(koff)
            except Exception:
                continue
            if not key or lso < 4 or lso > self.n:
                continue
            cnt = self.u32(lso - 4) // 4
            if cnt <= 0 or cnt > 2000 or lso + cnt * 4 > self.n:
                continue
            bset = []
            for lo in struct.unpack_from('<%dI' % cnt, self.buf, lso):
                for u in self.loc_bundles(lo):
                    u = u.replace('TargetServerType', 'LIVE')
                    if u.startswith('http') and u not in bset:
                        bset.append(u)
            if bset:
                yield key, bset


def first_bundle(urls_map, key):
    for u in urls_map.get(key, []):
        if u.endswith('.bundle'):
            return u
    return ''


def download(url, dest, validate_unityfs=False, timeout=180, force=False):
    Path(os.path.dirname(dest)).mkdir(parents=True, exist_ok=True)
    if not force and os.path.isfile(dest) and os.path.getsize(dest) > 1024:
        if not validate_unityfs:
            return dest
        try:
            with open(dest, 'rb') as f:
                if f.read(7) == b'UnityFS':
                    return dest
        except OSError:
            pass
    tmp = dest + '.part'
    last_err = None
    for attempt in range(3):
        try:
            req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0', 'Accept': '*/*'})
            with urllib.request.urlopen(req, timeout=timeout) as r, open(tmp, 'wb') as f:
                while True:
                    chunk = r.read(1024 * 256)
                    if not chunk:
                        break
                    f.write(chunk)
            if validate_unityfs:
                with open(tmp, 'rb') as f:
                    if f.read(7) != b'UnityFS':
                        raise ValueError('downloaded file is not UnityFS: ' + url)
            os.replace(tmp, dest)
            return dest
        except Exception as e:  # noqa: BLE001
            last_err = e
            try:
                if os.path.exists(tmp):
                    os.remove(tmp)
            except OSError:
                pass
    raise RuntimeError('download failed %s: %s' % (url, last_err))


# ---------------------------------------------------------------------------
# Unity GameObject / UISprite compositor
# ---------------------------------------------------------------------------
from PIL import Image  # noqa: E402

PIVOTS = {
    0: (0.0, 0.0), 1: (0.5, 0.0), 2: (1.0, 0.0),
    3: (0.0, 0.5), 4: (0.5, 0.5), 5: (1.0, 0.5),
    6: (0.0, 1.0), 7: (0.5, 1.0), 8: (1.0, 1.0),
}


class BundleTree:
    def __init__(self, path):
        import UnityPy
        env = UnityPy.load(path)
        self.gos, self.trs, self.mbs, self.sprites, self.clips, self.textures = {}, {}, {}, {}, {}, {}
        self.t_go, self.t_children, self.go_mbs = {}, {}, {}
        for o in env.objects:
            tname = o.type.name
            if tname == 'GameObject':
                self.gos[o.path_id] = o.read()
            elif tname == 'Transform':
                t = o.read()
                self.trs[o.path_id] = t
                self.t_go[o.path_id] = t.m_GameObject.m_PathID
                self.t_children[o.path_id] = [c.m_PathID for c in t.m_Children]
            elif tname == 'MonoBehaviour':
                try:
                    self.mbs[o.path_id] = o.read_typetree()
                except Exception:
                    pass
            elif tname == 'Sprite':
                self.sprites[o.path_id] = o.read()
            elif tname == 'AudioClip':
                self.clips[o.path_id] = o.read()
            elif tname == 'Texture2D':
                self.textures[o.path_id] = o.read()
        for _pid, d in self.mbs.items():
            go_pid = (d.get('m_GameObject') or {}).get('m_PathID', 0)
            self.go_mbs.setdefault(go_pid, []).append(d)
        self.roots = [tid for tid in self.trs if getattr(self.trs[tid].m_Father, 'm_PathID', 0) == 0]

    def name_of(self, tid):
        g = self.gos.get(self.t_go.get(tid))
        return g.m_Name if g else ''

    def find_target(self, name):
        name_l = name.lower()
        level = list(self.roots)
        for depth in range(24):
            nxt, matched = [], []
            for tid in level:
                if depth >= 1 and self.name_of(tid).lower() == name_l:
                    matched.append(tid)
                nxt.extend(self.t_children.get(tid, []))
            if matched:
                return matched[0]
            if not nxt:
                break
            level = nxt
        return None

    def variants(self):
        if hasattr(self, '_variants_memo'):
            return list(self._variants_memo)
        out = []
        for r in self.roots:
            for c in self.t_children.get(r, []):
                nm = self.name_of(c)
                if nm and nm not in out:
                    out.append(nm)
        self._variants_memo = list(out)
        return out

    def collect_sprites(self, target_tid, include_root_offset=False):
        parts = []

        def walk(tid, ox, oy, sx, sy, rel_depth):
            t = self.trs.get(tid)
            g = self.gos.get(self.t_go.get(tid))
            if t is None or g is None:
                return
            # Variant root is force-included even when inactive on prefab.
            if rel_depth > 0 and not getattr(g, 'm_IsActive', True):
                return
            lx = t.m_LocalPosition.x if (rel_depth > 0 or include_root_offset) else 0.0
            ly = t.m_LocalPosition.y if (rel_depth > 0 or include_root_offset) else 0.0
            wx, wy = ox + lx * sx, oy + ly * sy
            wsx = sx * (t.m_LocalScale.x or 1.0)
            wsy = sy * (t.m_LocalScale.y or 1.0)
            for d in self.go_mbs.get(self.t_go[tid], []):
                if 'mWidth' not in d or not (d.get('mSprite') or {}).get('m_PathID'):
                    continue
                w, h = d.get('mWidth') or 0, d.get('mHeight') or 0
                spid = d['mSprite']['m_PathID']
                if w <= 0 or h <= 0 or spid not in self.sprites:
                    continue
                px, py = PIVOTS.get(d.get('mPivot', 4), (0.5, 0.5))
                alpha = (d.get('mColor') or {}).get('a', 1.0)
                if isinstance(alpha, (int, float)) and alpha > 1.0:
                    alpha = alpha / 255.0
                w_out, h_out = w * wsx, h * wsy
                parts.append({
                    'left': wx - px * w_out,
                    'top': -wy - py * h_out,
                    'w': w_out,
                    'h': h_out,
                    'depth': d.get('mDepth', 0) if isinstance(d.get('mDepth', 0), int) else 0,
                    'spid': spid,
                    'alpha': float(alpha),
                })
            for c in self.t_children.get(tid, []):
                walk(c, wx, wy, wsx, wsy, rel_depth + 1)

        walk(target_tid, 0.0, 0.0, 1.0, 1.0, 0)
        parts.sort(key=lambda p: p['depth'])
        return parts

    def sprite_img(self, spid):
        return self.sprites[spid].image.convert('RGBA')

    def render_sprite(self, name, out_path):
        stem = os.path.splitext(os.path.basename(name or ''))[0].lower()

        def save_img(img):
            Path(os.path.dirname(out_path)).mkdir(parents=True, exist_ok=True)
            img.convert('RGBA').save(out_path, format='PNG')
            return {'width': img.size[0], 'height': img.size[1]}

        # 1. Exact Sprite then Texture2D name match (strip .png path if given).
        if stem:
            for sp in self.sprites.values():
                if (sp.m_Name or '').lower() == stem:
                    return save_img(sp.image)
            for tx in self.textures.values():
                if (tx.m_Name or '').lower() == stem:
                    return save_img(tx.image)
        # 2. Case-insensitive exact against full name for sprites.
        for sp in self.sprites.values():
            if name and (sp.m_Name or '').lower() == name.lower():
                return save_img(sp.image)
        # 3. Prefix match (e.g. EV base name -> variant sprite/texture).
        if stem and len(stem) >= 4:
            cands = [sp.image for sp in self.sprites.values() if (sp.m_Name or '').lower().startswith(stem)]
            cands += [tx.image for tx in self.textures.values() if (tx.m_Name or '').lower().startswith(stem)]
            if cands:
                cands.sort(key=lambda im: im.size[0] * im.size[1], reverse=True)
                return save_img(cands[0])
        # 4. Small standalone bundles (single texture/sprite): pick largest image.
        pool = [sp.image for sp in self.sprites.values()] + [tx.image for tx in self.textures.values()]
        if len(pool) == 1 or (not stem and pool):
            pool.sort(key=lambda im: im.size[0] * im.size[1], reverse=True)
            return save_img(pool[0])
        raise ValueError('Sprite/Texture2D not found: ' + str(name))

    def _self_contained_parts(self, tid):
        # Variant GameObject subtree with its own localPosition (relative to its parent/root).
        parts = self.collect_sprites(tid, include_root_offset=True)
        # Overlay-only variants (small face/expression patches without a body sprite) need
        # the root's base body sprite composited underneath them.
        max_dim = max((max(p['w'], p['h']) for p in parts), default=0)
        if max_dim < 250:
            cur = tid
            root_tid = tid
            for _ in range(32):
                t = self.trs.get(cur)
                f = getattr(t.m_Father, 'm_PathID', 0) if t is not None else 0
                if not f or f not in self.trs:
                    break
                cur = f
                root_tid = cur
            best_base, best_area = None, 0
            for c in self.t_children.get(root_tid, []):
                if c == tid:
                    continue
                cp = self.collect_sprites(c, include_root_offset=True)
                area = sum(p['w'] * p['h'] for p in cp)
                if area > best_area:
                    best_base, best_area = cp, area
            if best_base:
                parts = best_base + parts
        return parts

    def render_variant(self, name, out_path, allow_fallback=True):
        tid = self.find_target(name) if name else None
        parts = self._self_contained_parts(tid) if tid is not None else []
        used_fallback = False
        if not parts and allow_fallback:
            # Exact Sprite name first when bundle is a plain sprite bundle.
            exact = [spid for spid, sp in self.sprites.items() if name and sp.m_Name.lower() == name.lower()]
            variants = self.variants()
            # Prefer the 'a' variant (base pose) or first non-empty variant subtree.
            ordered = sorted(variants, key=lambda v: (0 if v.lower().endswith('a') else 1, v))
            for cand in ordered:
                tid2 = self.find_target(cand)
                p2 = self._self_contained_parts(tid2) if tid2 is not None else []
                if p2:
                    tid, parts, used_fallback = tid2, p2, True
                    break
            if not parts and exact:
                Path(os.path.dirname(out_path)).mkdir(parents=True, exist_ok=True)
                img = self.sprites[exact[0]].image.convert('RGBA')
                img.save(out_path, format='PNG')
                return {'width': img.size[0], 'height': img.size[1], 'parts': 1, 'fallback': False}
        if not parts:
            return self.render_sprite(name, out_path)
        parts = sorted(parts, key=lambda p: p['depth'])
        min_l = min(p['left'] for p in parts)
        min_t = min(p['top'] for p in parts)
        max_r = max(p['left'] + p['w'] for p in parts)
        max_b = max(p['top'] + p['h'] for p in parts)
        W = max(1, int(round(max_r - min_l)))
        H = max(1, int(round(max_b - min_t)))
        canvas = Image.new('RGBA', (W, H), (0, 0, 0, 0))
        cache = {}
        for p in parts:
            if p['spid'] not in cache:
                cache[p['spid']] = self.sprite_img(p['spid'])
            img = cache[p['spid']]
            tw, th = max(1, int(round(p['w']))), max(1, int(round(p['h'])))
            if img.size != (tw, th):
                img = img.resize((tw, th), Image.Resampling.LANCZOS)
            if p['alpha'] < 0.999:
                a = img.getchannel('A').point(lambda v, k=p['alpha']: int(v * k))
                img = img.copy()
                img.putalpha(a)
            canvas.alpha_composite(img, (int(round(p['left'] - min_l)), int(round(p['top'] - min_t))))
        bbox = canvas.getbbox()
        if bbox:
            canvas = canvas.crop(bbox)
        Path(os.path.dirname(out_path)).mkdir(parents=True, exist_ok=True)
        canvas.save(out_path, format='PNG')
        return {'width': canvas.size[0], 'height': canvas.size[1], 'parts': len(parts), 'fallback': used_fallback}

    def extract_audio(self, name, out_path, single_ok=True):
        target_l = (name or '').lower()
        chosen = None
        for c in self.clips.values():
            if (c.m_Name or '').lower() == target_l:
                chosen = c
                break
        if chosen is None and single_ok and len(self.clips) == 1:
            chosen = next(iter(self.clips.values()))
        if chosen is None:
            # case-insensitive prefix fallback (e.g. se047 -> se047_01)
            for c in self.clips.values():
                if (c.m_Name or '').lower().startswith(target_l + '_'):
                    chosen = c
                    break
        if chosen is None:
            raise ValueError('AudioClip not found: ' + str(name))
        samples = chosen.samples
        if not samples:
            raise ValueError('AudioClip has no samples: ' + str(name))
        fname, data = next(iter(samples.items()))
        Path(os.path.dirname(out_path)).mkdir(parents=True, exist_ok=True)
        Path(out_path).write_bytes(data)
        return {'clip': chosen.m_Name, 'bytes': len(data), 'ext': os.path.splitext(fname)[1] or '.m4a'}


class TreeCache:
    def __init__(self, max_items=6):
        self.max_items = max_items
        self.items = {}

    def get(self, path):
        if path in self.items:
            return self.items.pop(path)
        bt = BundleTree(path)
        self.items[path] = bt
        while len(self.items) > self.max_items:
            self.items.pop(next(iter(self.items)))
        return bt


TREE_CACHE = TreeCache(6)


def do_media(item):
    op = item['op']
    out = item['out']
    if os.path.isfile(out) and os.path.getsize(out) > 0 and not item.get('force'):
        if op == 'audio':
            return {'out': out, 'cached': True}
        with Image.open(out) as im:
            res = {'out': out, 'width': im.size[0], 'height': im.size[1], 'cached': True}
        if op == 'actor':
            res['variants'] = TREE_CACHE.get(item['bundle']).variants()
        return res
    bt = TREE_CACHE.get(item['bundle'])
    if op in ('actor', 'ev'):
        res = bt.render_variant(item['name'], out, allow_fallback=item.get('allowFallback', True))
        if op == 'actor':
            res['variants'] = bt.variants()
        res['out'] = out
        return res
    if op in ('bg', 'sprite'):
        res = bt.render_sprite(item.get('name', ''), out)
        res['out'] = out
        return res
    if op == 'audio':
        res = bt.extract_audio(item.get('name', ''), out, item.get('singleOk', True))
        res['out'] = out
        return res
    raise ValueError('unknown media op: ' + str(op))


# ---------------------------------------------------------------------------
# Full catalog + master tables build
# ---------------------------------------------------------------------------
CATALOG_BASE = 'https://dntgnyxcho2sk.cloudfront.net/asset_bundles/WebGL/LIVE/'


def build_catalog(req):
    import msgpack
    import UnityPy

    cache_dir = req['cacheDir']
    local_cats = req.get('localCatalogs') or {}
    cat_urls = req.get('catalogUrls') or {
        k: CATALOG_BASE + f for k, f in [
            ('rpgx', 'catalog_rpgx.bin'),
            ('basicimage', 'catalog_basicimage.bin'),
            ('r18image', 'catalog_r18image.bin'),
            ('table', 'catalog_table.bin'),
        ]
    }

    def get_cat(key):
        if local_cats.get(key) and os.path.isfile(local_cats[key]):
            return local_cats[key]
        dest = os.path.join(cache_dir, 'catalogs', key + '.bin')
        return download(cat_urls[key], dest, timeout=300)

    cat_paths = {k: get_cat(k) for k in ('rpgx', 'basicimage', 'r18image', 'table')}

    urls = {}
    for key in ('rpgx', 'basicimage', 'r18image', 'table'):
        c = Catalog(cat_paths[key])
        for k, bset in c.iter_entries():
            if k.startswith('Adv/') or k.startswith('Image/Chr/') or k.startswith('Table/'):
                urls[k] = bset

    adv_map = {
        'chrFolders': {}, 'chrFoldersR18': {},
        'evFolders': {}, 'evFoldersR18': {},
        'evExact': {}, 'bgs': {}, 'bgms': {},
        'images': {}, 'seBundle': '', 'scenNormal': '', 'scenR18': '', 'tableBundle': '',
    }

    se_url_counts = {}
    for k, us in urls.items():
        if k.startswith('Adv/Se/') and k.endswith('.ogg'):
            for u in us:
                if u.endswith('.bundle'):
                    se_url_counts[u] = se_url_counts.get(u, 0) + 1
    if se_url_counts:
        adv_map['seBundle'] = max(se_url_counts.items(), key=lambda kv: kv[1])[0]

    for k, us in urls.items():
        parts = k.split('/')
        u = next((x for x in us if x.endswith('.bundle')), '')
        if not u:
            continue
        if k.startswith('Adv/Chr/') and len(parts) == 4:
            folder = parts[2].lower()
            if k.endswith('.prefab') or folder not in adv_map['chrFolders']:
                adv_map['chrFolders'][folder] = u
        elif k.startswith('Adv/Chr_r18/') and len(parts) == 4:
            folder = parts[2].lower()
            if k.endswith('.prefab') or folder not in adv_map['chrFoldersR18']:
                adv_map['chrFoldersR18'][folder] = u
        elif k.startswith('Adv/Ev/') and len(parts) == 3 and k.endswith('.png'):
            stem = parts[2][:-4].lower()
            adv_map['evExact'][stem] = u
        elif k.startswith('Adv/Ev/') and len(parts) == 4 and (k.endswith('.prefab') or k.endswith('.png')):
            folder = parts[2].lower()
            if k.endswith('.prefab') or folder not in adv_map['evFolders']:
                adv_map['evFolders'][folder] = u
        elif k.startswith('Adv/Ev_r18/') and len(parts) == 4 and (k.endswith('.prefab') or k.endswith('.png')):
            folder = parts[2].lower()
            if k.endswith('.prefab') or folder not in adv_map['evFoldersR18']:
                adv_map['evFoldersR18'][folder] = u
        elif k.startswith('Adv/Bg/') and len(parts) == 3 and k.endswith('.png'):
            adv_map['bgs'][parts[2][:-4].lower()] = u
        elif k.startswith('Adv/Bgm/') and len(parts) == 3 and k.endswith('.ogg'):
            adv_map['bgms'][parts[2][:-4].lower()] = u
        elif k.startswith('Image/Chr/L/') or k.startswith('Image/Chr/S/') or k.startswith('Image/Chr/Bt/'):
            adv_map['images'][k] = u

    adv_map['tableBundle'] = first_bundle(urls, 'Table/GameUnit.bytes')
    r18_keys = sorted(k for k in urls if k.startswith('Adv/Scenario_r18/') and k.endswith('.txt'))
    if r18_keys:
        adv_map['scenR18'] = first_bundle(urls, r18_keys[0])
    if not adv_map['scenNormal']:
        for k, us in urls.items():
            for u in us:
                if 'adv_assets_all_' in u:
                    adv_map['scenNormal'] = u
                    break
            if adv_map['scenNormal']:
                break

    local_bundles = req.get('localBundles') or {}
    bundle_jobs = []
    if adv_map['tableBundle']:
        bundle_jobs.append(('table', adv_map['tableBundle'], local_bundles.get('table')))
    if adv_map['scenNormal']:
        bundle_jobs.append(('scenNormal', adv_map['scenNormal'], local_bundles.get('scenNormal')))
    if adv_map['scenR18']:
        bundle_jobs.append(('scenR18', adv_map['scenR18'], local_bundles.get('scenR18')))
    bundle_files = {}

    def fetch_one(job):
        kind, u, local = job
        if local and os.path.isfile(local):
            return kind, local
        dest = os.path.join(cache_dir, 'bundles', hashlib.sha256(u.encode()).hexdigest()[:24] + '.bundle')
        return kind, download(u, dest, validate_unityfs=True, timeout=300)

    with concurrent.futures.ThreadPoolExecutor(3) as ex:
        for kind, p in ex.map(fetch_one, bundle_jobs):
            bundle_files[kind] = p

    # Extract scenario scripts to disk (dedup by m_Name, prefer more PAUSEs).
    scripts_dir = os.path.join(cache_dir, 'scripts')
    Path(scripts_dir).mkdir(parents=True, exist_ok=True)
    script_paths = {}
    script_counts = {}

    def harvest(bundle_path):
        env = UnityPy.load(bundle_path)
        for o in env.objects:
            if o.type.name != 'TextAsset':
                continue
            d = o.read()
            raw = d.m_Script
            text = raw.encode('utf-8', 'surrogateescape').decode('utf-8', 'replace') if isinstance(raw, str) else bytes(raw).decode('utf-8', 'replace')
            if '<PAUSE>' not in text or '<NAME_PLATE>' not in text:
                continue
            nm = d.m_Name
            if not re.match(r'^[A-Za-z0-9_]+$', nm):
                continue
            cnt = text.count('<PAUSE>')
            if nm in script_counts and script_counts[nm] >= cnt:
                continue
            safe = re.sub(r'[^A-Za-z0-9_]', '_', nm) + '.txt'
            p = os.path.join(scripts_dir, safe)
            Path(p).write_text(text, encoding='utf-8', newline='\n')
            script_paths[nm] = p
            script_counts[nm] = cnt

    if 'scenNormal' in bundle_files:
        harvest(bundle_files['scenNormal'])
    if 'scenR18' in bundle_files:
        harvest(bundle_files['scenR18'])

    # Parse master tables.
    table_texts = {}
    env = UnityPy.load(bundle_files['table'])
    for o in env.objects:
        if o.type.name == 'TextAsset':
            d = o.read()
            raw = d.m_Script
            table_texts[d.m_Name] = raw.encode('utf-8', 'surrogateescape') if isinstance(raw, str) else bytes(raw)

    sobj = msgpack.unpackb(table_texts['String'], raw=True)
    jp = {}
    for r in (sobj[0] if isinstance(sobj, list) and sobj and isinstance(sobj[0], list) else sobj):
        if isinstance(r, list) and len(r) > 2 and isinstance(r[0], bytes):
            jp[s(r[0])] = s(r[2])

    def tr(v):
        val = s(v)
        if not val:
            return ''
        if val in jp:
            return jp[val]
        return val

    unit_t = msgpack.unpackb(table_texts['GameUnit'], raw=True)
    etc_t = msgpack.unpackb(table_texts['GameEtc'], raw=True)

    groups = {}  # normName -> dict

    def get_group(nm):
        key = norm_name(nm)
        if not key:
            return None
        if key not in groups:
            groups[key] = {
                'key': key, 'name': s(nm).strip(), 'artists': [], 'cv': '',
                'titles': [], 'profile': '', 'uniBases': [], 'uniCodes': [],
                'cCodes': [], 'minNum': 999999,
            }
        return groups[key]

    uni_full_to_key = {}
    uni_base_to_key = {}

    for r in unit_t[18]:
        if not isinstance(r, list) or len(r) < 4:
            continue
        uni_code = s(r[0])
        name = tr(r[3])
        if not uni_code or not name:
            continue
        g = get_group(name)
        if not g:
            continue
        base = uni_code.split('_')[0]
        num = r[1] if isinstance(r[1], int) else 999999
        g['minNum'] = min(g['minNum'], num)
        if base not in g['uniBases']:
            g['uniBases'].append(base)
        if uni_code not in g['uniCodes']:
            g['uniCodes'].append(uni_code)
        uni_full_to_key[uni_code] = g['key']
        if base not in uni_base_to_key:
            uni_base_to_key[base] = g['key']

    for r in unit_t[21]:
        if not isinstance(r, list) or len(r) < 4:
            continue
        uni_code = s(r[0])
        key = uni_full_to_key.get(uni_code) or uni_base_to_key.get(uni_code.split('_')[0])
        if not key:
            continue
        g = groups[key]
        artist, cv, bio = tr(r[2]), tr(r[3]), tr(r[1])
        if artist and artist not in g['artists']:
            g['artists'].append(artist)
        if cv and not g['cv']:
            g['cv'] = cv
        if bio and not g['profile']:
            g['profile'] = bio

    ccode_to_key = {}
    kar_to_ckey = {}
    for r in etc_t[0]:
        if not isinstance(r, list) or len(r) < 9:
            continue
        ccode = s(r[0])
        nm = tr(r[2])
        g = get_group(nm)
        if not g:
            continue
        key = g['key']
        ccode_to_key[ccode] = key
        if ccode not in g['cCodes']:
            g['cCodes'].append(ccode)
        title, artist, cv = tr(r[1]), tr(r[5]), tr(r[6])
        if title and title not in g['titles']:
            g['titles'].append(title)
        if artist and artist not in g['artists']:
            g['artists'].append(artist)
        if cv and not g['cv']:
            g['cv'] = cv
        for idx in (7, 8):
            kn = s(r[idx])
            if kn.startswith('kar_'):
                kar_to_ckey[kn] = key

    for r in etc_t[2]:
        if not isinstance(r, list) or len(r) < 4:
            continue
        ccode, kn = s(r[1]), s(r[2])
        if ccode in ccode_to_key and kn:
            kar_to_ckey[kn] = ccode_to_key[ccode]

    ordered = sorted(groups.values(), key=lambda g: (g['minNum'], g['key']))
    key_to_id = {}
    characters = []
    for idx, g in enumerate(ordered, 1):
        cid = 'ch%d' % idx
        key_to_id[g['key']] = cid
        g['id'] = cid
        characters.append({
            'id': cid,
            'key': g['key'],
            'name': g['name'],
            'artists': g['artists'],
            'cv': g['cv'],
            'titles': g['titles'][:6],
            'profile': g['profile'],
            'uniBases': sorted(g['uniBases']),
            'uniCodes': sorted(g['uniCodes']),
            'cCodes': sorted(g['cCodes']),
        })

    name_to_char_id = {}
    for g in characters:
        name_to_char_id[g['key']] = g['id']

    script_db = {}
    script_names_set = set(script_paths.keys())

    def ensure_entry(nm):
        if nm not in script_db:
            script_db[nm] = {'charIds': [], 'category': '', 'categoryLabel': '', 'title': '', 'repEv': '', 'adult': False}
        return script_db[nm]

    def add_cid(entry, cid):
        if cid and cid not in entry['charIds']:
            entry['charIds'].append(cid)

    for r in unit_t[27]:
        if not isinstance(r, list) or len(r) < 3:
            continue
        ucode = s(r[1])
        cid = (key_to_id.get(uni_full_to_key.get(ucode, '')) or
               key_to_id.get(uni_base_to_key.get(ucode.split('_')[0], '')))
        for v in r[2:]:
            nm = s(v)
            if nm in script_names_set and nm != ucode:
                e = ensure_entry(nm)
                add_cid(e, cid)
                e['adult'] = True
                e['category'] = 'recall'
                e['categoryLabel'] = '回想场景'

    for kn, ckey in kar_to_ckey.items():
        cid = key_to_id.get(ckey)
        e = ensure_entry(kn)
        add_cid(e, cid)
        e['adult'] = True
        e['category'] = 'recall'
        e['categoryLabel'] = '回想场景'

    for r in etc_t[2]:
        if not isinstance(r, list) or len(r) < 4:
            continue
        kn = s(r[2])
        if kn in script_db:
            script_db[kn]['repEv'] = s(r[3])

    etc15_count = 0
    for r in etc_t[15]:
        if not isinstance(r, list) or len(r) < 7:
            continue
        nm = s(r[6])
        if nm not in script_names_set:
            continue
        cat = r[2]
        title = tr(r[5])
        e = ensure_entry(nm)
        if e['category'] == 'recall':
            continue
        if cat in (1, 6):
            e['category'], e['categoryLabel'] = 'char', '角色剧情'
        elif cat == 2:
            e['category'], e['categoryLabel'] = 'event', '活动剧情'
        else:
            e['category'], e['categoryLabel'] = 'other', '特别剧情'
        e['title'] = ('%s（%s）' % (title, nm)) if title else nm
        etc15_count += 1

    scripts = sorted(
        [{'name': nm, 'file': p} for nm, p in script_paths.items()],
        key=lambda x: x['name'],
    )
    return {
        'advMap': adv_map,
        'characters': characters,
        'scriptDb': script_db,
        'nameToCharId': name_to_char_id,
        'scripts': scripts,
        'stats': {
            'characters': len(characters),
            'scripts': len(scripts),
            'etc15Matched': etc15_count,
            'chrFolders': len(adv_map['chrFolders']),
            'chrFoldersR18': len(adv_map['chrFoldersR18']),
            'evFolders': len(adv_map['evFolders']),
            'evFoldersR18': len(adv_map['evFoldersR18']),
            'bgs': len(adv_map['bgs']),
            'bgms': len(adv_map['bgms']),
            'images': len(adv_map['images']),
        },
    }


def handle(req):
    cmd = req.get('command')
    if cmd == 'catalog':
        return build_catalog(req)
    if cmd in ('media', 'actor', 'ev', 'bg', 'sprite', 'audio'):
        item = dict(req)
        item.pop('command', None)
        if cmd != 'media':
            item.setdefault('op', cmd)
        return do_media(item)
    if cmd == 'batch':
        results = []
        for it in req.get('items', []):
            try:
                results.append({'ok': True, 'result': do_media(it)})
            except Exception as e:  # noqa: BLE001
                results.append({'ok': False, 'error': str(e), 'key': it.get('key')})
        return {'results': results}
    raise ValueError('unknown command: ' + str(cmd))


def main():
    args = sys.argv[1:]
    if args and args[0] == 'serve':
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                req = json.loads(line)
                rid = req.get('id')
                try:
                    out = handle(req)
                    respond({'id': rid, 'ok': True, 'result': out})
                except Exception as e:  # noqa: BLE001
                    respond({'id': rid, 'ok': False, 'error': str(e)})
            except Exception as e:  # noqa: BLE001
                respond({'id': None, 'ok': False, 'error': 'protocol: ' + str(e)})
        return
    raw = sys.stdin.read()
    try:
        req = json.loads(raw) if raw.strip() else {}
        respond(handle(req))
    except Exception as e:
        sys.stderr.write(str(e) + '\n')
        sys.exit(1)


if __name__ == '__main__':
    main()
