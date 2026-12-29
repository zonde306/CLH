#!/usr/bin/env python3
"""Dokyusei Awai (同級生 あわい) anonymous asset download / decrypt / export pipeline.

Emits one JSON progress object per line on the real stdout; all library chatter is
redirected to stderr. Usable standalone or spawned by Node collect.ts.
"""
import argparse
import concurrent.futures
import contextlib
import io
import json
import multiprocessing
import os
import re
import shutil
import sys
import threading
import time
import urllib.parse
import urllib.request
import warnings
from Crypto.Cipher import AES

warnings.filterwarnings('ignore')
sys.dont_write_bytecode = True

_real_stdout = sys.stdout.buffer
sys.stdout = sys.stderr

AES_KEY = b'&<lRrrN9/m372K.}'
LOCAL_SEED_DIR = r'C:\Users\zonre\AppData\Local\Temp\dokyusei_inv'
_print_lock = threading.Lock()
_thread_local = threading.local()
_log_file_path = None
_err_log_path = None


def log_error(text):
    sys.stderr.write(str(text) + '\n')
    if _err_log_path:
        try:
            with open(_err_log_path, 'a', encoding='utf-8') as f:
                f.write(str(text) + '\n')
        except OSError:
            pass


def emit(obj):
    line = (json.dumps(obj, ensure_ascii=False, separators=(',', ':')) + '\n').encode('utf-8')
    with _print_lock:
        try:
            _real_stdout.write(line)
            _real_stdout.flush()
            if _log_file_path:
                with open(_log_file_path, 'a', encoding='utf-8') as lf:
                    lf.write(line.decode('utf-8'))
        except OSError:
            pass


def progress(phase, message, checked=None, targets=None):
    obj = {'type': 'progress', 'phase': phase, 'message': message}
    if checked is not None:
        obj['checked'] = checked
    if targets is not None:
        obj['targets'] = targets
    emit(obj)


def safe_name(s):
    return re.sub(r'[^a-zA-Z0-9_.-]+', '_', str(s))[:150]


def safe_int(val, default=0):
    try:
        return int(val)
    except (TypeError, ValueError):
        return default


def clean_row(row):
    return {k: v for k, v in row.items() if not k.startswith('Get')}


def read_json_file(path, fallback=None):
    try:
        if not os.path.isfile(path):
            return fallback
        with open(path, encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError) as exc:
        sys.stderr.write(f'read_json failed {path}: {exc}\n')
        return fallback


def write_json_atomic(path, data):
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = f'{path}.tmp-{os.getpid()}'
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(data, f, ensure_ascii=False, separators=(',', ':'), default=str)
        os.replace(tmp, path)
        return True
    except OSError as exc:
        sys.stderr.write(f'write_json failed {path}: {exc}\n')
        return False


def write_bytes_atomic(path, payload):
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = f'{path}.part-{os.getpid()}-{threading.get_ident()}'
        with open(tmp, 'wb') as f:
            f.write(payload)
        os.replace(tmp, path)
        return True
    except OSError as exc:
        sys.stderr.write(f'write_bytes failed {path}: {exc}\n')
        return False


def save_pil_image(img, path):
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = f'{path}.tmp-{os.getpid()}.webp'
        img.save(tmp, 'WEBP', quality=90, method=4)
        os.replace(tmp, path)
        return True
    except OSError as exc:
        sys.stderr.write(f'save image failed {path}: {exc}\n')
        return False


def copy_if_missing(src, dst):
    try:
        if os.path.isfile(src) and not os.path.isfile(dst):
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copyfile(src, dst)
    except OSError as exc:
        sys.stderr.write(f'copy failed {src}: {exc}\n')


def decrypt_crypted_bytes(raw):
    b = bytes(raw)
    if len(b) < 32:
        raise ValueError('cryptedBytes too short')
    pt = AES.new(AES_KEY, AES.MODE_CBC, b[:16]).decrypt(b[16:])
    pad = pt[-1]
    if 1 <= pad <= 16 and pt[-pad:] == bytes([pad]) * pad:
        pt = pt[:-pad]
    try:
        return json.loads(pt.rstrip(b'\x00').decode('utf-8'))
    except ValueError as exc:
        raise RuntimeError(f'decrypted payload is not JSON: {exc}') from exc


def load_unity_env(path_or_bytes):
    import UnityPy
    with contextlib.redirect_stdout(sys.stderr):
        if isinstance(path_or_bytes, (bytes, bytearray)):
            return UnityPy.load(io.BytesIO(bytes(path_or_bytes)))
        return UnityPy.load(path_or_bytes)


def get_opener(proxy):
    openers = getattr(_thread_local, 'openers', None)
    if openers is None:
        openers = {}
        _thread_local.openers = openers
    key = proxy or ''
    if key not in openers:
        if proxy:
            openers[key] = urllib.request.build_opener(
                urllib.request.ProxyHandler({'http': proxy, 'https': proxy}),
            )
        else:
            openers[key] = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    return openers[key]


def http_get(url, proxy, timeout=90):
    try:
        opener = get_opener(proxy)
        req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0'})
        with opener.open(req, timeout=timeout) as resp:
            return resp.read()
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError(f'HTTP fetch failed {url}: {exc}') from exc


class Downloader:
    def __init__(self, cache_dir, cdn_base, proxy, workers=28):
        self.cache_dir = cache_dir
        self.cdn_base = cdn_base
        self.proxy = proxy
        self.workers = workers
        try:
            os.makedirs(cache_dir, exist_ok=True)
        except OSError:
            pass

    def cache_path(self, bundle_base):
        return os.path.join(self.cache_dir, safe_name(bundle_base) + '.unity3d')

    def is_cached(self, bundle_base):
        p = self.cache_path(bundle_base)
        try:
            if os.path.isfile(p) and os.path.getsize(p) > 512:
                with open(p, 'rb') as f:
                    head = f.read(64)
                if b'UnityFS' in head:
                    return True
        except OSError:
            pass
        return False

    def candidates(self, bundle_base):
        clean = bundle_base[:-len('.unity3d')] if bundle_base.endswith('.unity3d') else bundle_base
        names = [clean]
        if ' ' in clean:
            names.append(clean.split(' ')[0])
        return [self.cdn_base + urllib.parse.quote(n) + '.unity3d' for n in names]

    def fetch_one(self, bundle_base):
        if self.is_cached(bundle_base):
            return self.cache_path(bundle_base), True
        target = self.cache_path(bundle_base)
        last_err = ''
        urls = self.candidates(bundle_base)
        for attempt in range(5):
            proxy = self.proxy if attempt < 3 else None
            for url in urls:
                try:
                    data = http_get(url, proxy, timeout=120)
                    if len(data) > 512 and b'UnityFS' in data[:64]:
                        if write_bytes_atomic(target, data):
                            return target, False
                        last_err = 'cache write failed'
                    else:
                        last_err = f'unexpected payload ({len(data)} bytes) from {url}'
                except Exception as exc:  # noqa: BLE001
                    last_err = f'{url}: {exc}'
            time.sleep(min(2.0, 0.4 * (attempt + 1)))
        raise RuntimeError(f'download failed for {bundle_base}: {last_err}')

    def fetch_many(self, bundle_bases, phase_label):
        unique = list(dict.fromkeys(b for b in bundle_bases if b))
        total = len(unique)
        cached_count = sum(1 for b in unique if self.is_cached(b))
        progress('download', f'{phase_label}：共 {total} 个资源包（本地已有 {cached_count} 个）', 0, total)
        if cached_count == total:
            progress('download', f'{phase_label}：已全部缓存 {total}/{total}', total, total)
            return {b: self.cache_path(b) for b in unique}

        mapping = {}
        lock = threading.Lock()
        done = 0
        downloaded = 0
        errors = []
        with concurrent.futures.ThreadPoolExecutor(max_workers=self.workers) as ex:
            futures = {ex.submit(self.fetch_one, b): b for b in unique}
            for fut in concurrent.futures.as_completed(futures):
                b = futures[fut]
                try:
                    p, from_cache = fut.result()
                    with lock:
                        mapping[b] = p
                        if not from_cache:
                            downloaded += 1
                except Exception as exc:  # noqa: BLE001
                    with lock:
                        errors.append(str(exc))
                with lock:
                    done += 1
                    if done % 40 == 0 or done == total:
                        progress('download', f'{phase_label}：{done}/{total}（新下载 {downloaded}，失败 {len(errors)}）', done, total)
        if errors:
            progress('warn', f'{phase_label} 部分下载失败（{len(errors)}）：{errors[0][:200]}')
        return mapping


def bundle_base_of(name):
    return name[:-len('.unity3d')] if name.endswith('.unity3d') else name


def decrypt_master_task(args):
    ab_path, out_dir, table_names = args
    env = load_unity_env(ab_path)
    wanted = set(table_names)
    saved = {}
    for o in env.objects:
        if o.type.name != 'MonoBehaviour':
            continue
        try:
            tt = o.read_typetree()
        except Exception:  # noqa: BLE001
            continue
        raw = tt.get('cryptedBytes')
        if not raw:
            continue
        name = tt.get('m_Name') or ''
        if not name or name not in wanted:
            continue
        try:
            data = decrypt_crypted_bytes(raw)
            out_file = os.path.join(out_dir, name + '.json')
            if write_json_atomic(out_file, data):
                saved[name] = len(data)
        except Exception as exc:  # noqa: BLE001
            sys.stderr.write(f'master table decrypt failed {name}: {exc}\n')
    return saved


def decrypt_script_task(args):
    bundle_base, ab_path, out_dir = args
    out_file = os.path.join(out_dir, safe_name(bundle_base) + '.json')
    try:
        if os.path.isfile(out_file) and os.path.getsize(out_file) > 100 and os.path.getmtime(out_file) >= os.path.getmtime(ab_path):
            return bundle_base, out_file, True
        env = load_unity_env(ab_path)
        rows = None
        for o in env.objects:
            if o.type.name != 'MonoBehaviour':
                continue
            tt = o.read_typetree()
            if tt.get('cryptedBytes'):
                rows = decrypt_crypted_bytes(tt['cryptedBytes'])
                break
        if not isinstance(rows, list):
            return bundle_base, None, False
        cleaned = [clean_row(r) for r in rows]
        if write_json_atomic(out_file, cleaned):
            return bundle_base, out_file, True
        return bundle_base, None, False
    except Exception as exc:  # noqa: BLE001
        sys.stderr.write(f'script decrypt failed {bundle_base}: {exc}\n')
        return bundle_base, None, False


def export_image_task(args):
    asset_key, ab_path, rel_out, out_abs = args
    try:
        if os.path.isfile(out_abs) and os.path.getsize(out_abs) > 512:
            return (asset_key.lower(), {'file': rel_out, 'cached': True})
        env = load_unity_env(ab_path)
        best = None
        best_area = 0
        for o in env.objects:
            if o.type.name != 'Texture2D':
                continue
            try:
                img = o.read().image
                if img is None:
                    continue
                area = img.width * img.height
                if area > best_area:
                    best_area = area
                    best = img
            except Exception:  # noqa: BLE001
                continue
        if best is None:
            return (asset_key.lower(), None)
        if best.mode not in ('RGBA', 'RGB'):
            best = best.convert('RGBA')
        if best.mode == 'RGBA':
            try:
                extrema = best.getchannel('A').getextrema()
                if extrema[0] >= 255:
                    best = best.convert('RGB')
            except Exception:  # noqa: BLE001
                best = best.convert('RGB')
        if not save_pil_image(best, out_abs):
            return (asset_key.lower(), None)
        return (asset_key.lower(), {'file': rel_out, 'width': best.width, 'height': best.height})
    except Exception as exc:  # noqa: BLE001
        sys.stderr.write(f'image export failed {asset_key}: {exc}\n')
        return (asset_key.lower(), None)


def audio_ext(payload):
    if payload[:4] == b'RIFF':
        return '.wav'
    if payload[:4] == b'OggS':
        return '.ogg'
    if len(payload) > 8 and payload[4:8] == b'ftyp':
        return '.m4a'
    return '.wav'


def export_voice_bundle_task(args):
    voice_key, ab_path, lib_dir = args
    out_items = []
    try:
        env = load_unity_env(ab_path)
        out_dir = os.path.join(lib_dir, 'audio', 'voice')
        os.makedirs(out_dir, exist_ok=True)
        for o in env.objects:
            if o.type.name != 'AudioClip':
                continue
            try:
                samples = o.read().samples
            except Exception as exc:  # noqa: BLE001
                sys.stderr.write(f'voice samples failed {voice_key}: {exc}\n')
                continue
            for clip_name, payload in samples.items():
                if not payload:
                    continue
                stem = safe_name(os.path.splitext(clip_name)[0])
                fname = stem + audio_ext(payload)
                full = os.path.join(out_dir, fname)
                try:
                    if not (os.path.isfile(full) and os.path.getsize(full) == len(payload)):
                        if not write_bytes_atomic(full, payload):
                            continue
                except OSError:
                    continue
                out_items.append({'clip': stem, 'file': f'audio/voice/{fname}', 'bytes': len(payload)})
        seen = set()
        uniq = []
        for it in out_items:
            if it['file'] not in seen:
                seen.add(it['file'])
                uniq.append(it)
        return (voice_key, uniq)
    except Exception as exc:  # noqa: BLE001
        sys.stderr.write(f'voice export failed {voice_key}: {exc}\n')
        return (voice_key, [])


def export_base_audio(base_dir, lib_dir):
    result = {'bgm': {}, 'se': {}, 'voices': []}
    data_file = os.path.join(base_dir, 'data.unity3d')
    if not os.path.isfile(data_file):
        return result
    env = load_unity_env(data_file)
    bgm_dir = os.path.join(lib_dir, 'audio', 'bgm')
    se_dir = os.path.join(lib_dir, 'audio', 'se')
    vo_dir = os.path.join(lib_dir, 'audio', 'voice')
    for d in (bgm_dir, se_dir, vo_dir):
        try:
            os.makedirs(d, exist_ok=True)
        except OSError:
            pass
    for o in env.objects:
        if o.type.name != 'AudioClip':
            continue
        try:
            tt = o.read_typetree()
            name = tt.get('m_Name') or ''
            low = name.lower()
            samples = o.read().samples
        except Exception as exc:  # noqa: BLE001
            sys.stderr.write(f'base audio read failed: {exc}\n')
            continue
        for _, payload in samples.items():
            if not payload:
                continue
            ext = audio_ext(payload)
            fname = safe_name(low) + ext
            if low.startswith('bgm'):
                rel = f'audio/bgm/{fname}'
                full = os.path.join(bgm_dir, fname)
            elif low.startswith('vo'):
                rel = f'audio/voice/{fname}'
                full = os.path.join(vo_dir, fname)
            else:
                rel = f'audio/se/{fname}'
                full = os.path.join(se_dir, fname)
            try:
                if not os.path.isfile(full):
                    if not write_bytes_atomic(full, payload):
                        continue
            except OSError:
                continue
            if rel.startswith('audio/bgm/'):
                result['bgm'][low] = rel
            elif rel.startswith('audio/se/'):
                result['se'][low] = rel
            else:
                result['voices'].append({'clip': os.path.splitext(fname)[0], 'file': rel})
    return result


MASTER_TABLES = ['M_chara', 'M_card', 'M_scenario', 'M_chara_event', 'M_voice']


def run_pipeline(args):
    root = os.path.abspath(args.root)
    cache_dir = os.path.join(root, 'cache')
    bundle_dir = os.path.join(cache_dir, 'bundles')
    script_dir = os.path.join(cache_dir, 'scripts')
    master_dir = os.path.join(cache_dir, 'master')
    base_dir = os.path.join(cache_dir, 'base')
    lib_dir = os.path.join(root, 'library')
    for d in (cache_dir, bundle_dir, script_dir, master_dir, base_dir, os.path.join(lib_dir, 'images')):
        try:
            os.makedirs(d, exist_ok=True)
        except OSError:
            pass

    cdn_base = args.cdn_base or f'https://dokyusei-aw.cdn.dmmgames.com/WebGL/{args.resource}/'
    dl = Downloader(bundle_dir, cdn_base, args.proxy or None, workers=args.workers)

    if os.path.isdir(LOCAL_SEED_DIR):
        seeds = [
            (os.path.join(LOCAL_SEED_DIR, 'ab_master.unity3d'), os.path.join(bundle_dir, 'ab_master.unity3d')),
            (os.path.join(LOCAL_SEED_DIR, 'manifest_WebGL.bin'), os.path.join(cache_dir, 'manifest.bin')),
            (os.path.join(LOCAL_SEED_DIR, 'webdata', 'data.unity3d'), os.path.join(base_dir, 'data.unity3d')),
            (os.path.join(LOCAL_SEED_DIR, 'webdata', 'resources.resource'), os.path.join(base_dir, 'resources.resource')),
        ]
        for src, dst in seeds:
            copy_if_missing(src, dst)

    manifest_file = os.path.join(cache_dir, 'manifest.bin')
    if not os.path.isfile(manifest_file):
        progress('client', '下载 AssetBundle 清单…')
        raw_manifest = http_get(cdn_base + 'WebGL', args.proxy, timeout=60)
        if not write_bytes_atomic(manifest_file, raw_manifest):
            raise RuntimeError('manifest cache write failed')
    menv = load_unity_env(manifest_file)
    bundle_names = []
    for o in menv.objects:
        if o.type.name == 'AssetBundleManifest':
            tt = o.read_typetree()
            for entry in tt.get('AssetBundleNames', []):
                nm = entry[1] if isinstance(entry, (list, tuple)) else str(entry)
                bundle_names.append(nm)
            break
    manifest_bases = [bundle_base_of(n) for n in bundle_names]
    manifest_set = set(manifest_bases)
    write_json_atomic(os.path.join(cache_dir, 'manifest-bundles.json'), sorted(manifest_set))
    progress('catalog', f'清单解析完成：{len(manifest_set)} 个 AssetBundle', len(manifest_set), len(manifest_set))

    master_ok = dl.is_cached('ab_master') and os.path.isfile(os.path.join(bundle_dir, 'ab_master.unity3d'))
    if not master_ok:
        for cand in ('ab_master', 'master'):
            try:
                dl.fetch_one(cand)
                if cand != 'ab_master':
                    copy_if_missing(dl.cache_path(cand), os.path.join(bundle_dir, 'ab_master.unity3d'))
                master_ok = os.path.isfile(os.path.join(bundle_dir, 'ab_master.unity3d'))
                if master_ok:
                    break
            except Exception as exc:  # noqa: BLE001
                sys.stderr.write(f'master fetch candidate failed {cand}: {exc}\n')

    master_ab = os.path.join(bundle_dir, 'ab_master.unity3d')
    if master_ok and (args.force or not all(os.path.isfile(os.path.join(master_dir, t + '.json')) for t in MASTER_TABLES)):
        progress('indexing', '解密 master 数据表…')
        with multiprocessing.Pool(processes=1) as pool:
            saved_tables = pool.map(decrypt_master_task, [(master_ab, master_dir, MASTER_TABLES)])[0]
        progress('indexing', f'master 表解密完成：{saved_tables}', 1, 1)

    tables = {}
    for t in MASTER_TABLES:
        tables[t] = read_json_file(os.path.join(master_dir, t + '.json'), []) or []

    scenario_rows = tables.get('M_scenario', [])
    script_set = set()
    for r in scenario_rows:
        p = str(r.get('scenario_res_path') or '').strip()
        if p:
            script_set.add(p)
    for b in manifest_set:
        if b.endswith('_script'):
            script_set.add(b.split(' ')[0])
    script_bundles = sorted(script_set)
    progress('scripts', f'开始同步剧本包：{len(script_bundles)} 个…', 0, len(script_bundles))
    dl.fetch_many(script_bundles, '剧本包下载')

    progress('scripts', '并发解密全部剧本…', 0, len(script_bundles))
    tasks = [(b, dl.cache_path(b), script_dir) for b in script_bundles if dl.is_cached(b)]
    script_index = {}
    done = 0
    with multiprocessing.Pool(processes=args.export_workers) as pool:
        for b, out_file, ok in pool.imap_unordered(decrypt_script_task, tasks, chunksize=8):
            done += 1
            if ok and out_file:
                script_index[b] = {'file': os.path.relpath(out_file, root).replace('\\', '/'), 'size': os.path.getsize(out_file)}
            if done % 100 == 0 or done == len(tasks):
                progress('scripts', f'解密剧本 {done}/{len(tasks)}', done, len(tasks))
    write_json_atomic(os.path.join(cache_dir, 'scripts-index.json'), script_index)
    progress('scripts', f'剧本解密完成：{len(script_index)}/{len(script_bundles)}', len(script_index), len(script_bundles))

    asset_refs = set()
    for b in script_bundles:
        rows = read_json_file(os.path.join(script_dir, safe_name(b) + '.json'), []) or []
        for r in rows:
            lf = str(r.get('LOAD_FILE') or '').strip()
            if not lf or lf.upper() in ('NONE', 'NULL'):
                continue
            if lf.lower().startswith(('bg', 'h_stl', 'e_stl', 'anime', 'cutin')):
                asset_refs.add(lf.lower())

    image_bundles = set()
    for b in manifest_set:
        low = b.lower()
        if re.match(r'^bg\d+$', low):
            image_bundles.add(b)
        elif low.startswith(('h_stl_', 'e_stl_', 'anime_', 'cutin_')):
            image_bundles.add(b)
    for lf in asset_refs:
        if lf in manifest_set:
            image_bundles.add(lf)

    m_card = tables.get('M_card', [])
    char_ids_with_script = set()
    for b in script_bundles:
        m = re.fullmatch(r'chr(\d{5})_script', b)
        if m:
            char_ids_with_script.add(safe_int(m.group(1), -1))
    icons_by_char = {}
    for c in m_card:
        cid = c.get('m_chara_id')
        ip = str(c.get('icon_res_path') or '').strip().lower()
        if cid in char_ids_with_script and ip and ip in manifest_set:
            icons_by_char.setdefault(cid, []).append((safe_int(c.get('rarity'), 0), ip))
    for _cid, lst in icons_by_char.items():
        lst.sort(key=lambda x: x[0])
        image_bundles.add(lst[0][1])
    # Also include every distinct icon_res_path from M_card so all cards have avatars
    for c in m_card:
        ip = str(c.get('icon_res_path') or '').strip()
        if ip and ip.lower() in manifest_set:
            image_bundles.add(ip)

    dl.fetch_many(sorted(image_bundles), '立绘/CG/背景/头像资源包下载')

    voice_bundles = sorted({str(r.get('voice_res_path') or '').strip() for r in tables.get('M_voice', []) if r.get('voice_res_path')} | {b for b in manifest_set if re.match(r'^vo\d+_\d+$', b, re.I)})
    dl.fetch_many(voice_bundles, '角色语音包下载')

    image_jobs = []
    for b in sorted(image_bundles):
        if not dl.is_cached(b):
            continue
        rel = f'images/{safe_name(b)}.webp'
        image_jobs.append((b.lower(), dl.cache_path(b), rel, os.path.join(lib_dir, 'images', safe_name(b) + '.webp')))
    progress('cg', f'开始导出图片资源（WebP）共 {len(image_jobs)} 张…', 0, len(image_jobs))
    images_map = {}
    done = 0
    with multiprocessing.Pool(processes=args.export_workers) as pool:
        for key, info in pool.imap_unordered(export_image_task, image_jobs, chunksize=16):
            done += 1
            if info:
                images_map[key] = {'file': info['file']}
                if 'width' in info:
                    images_map[key]['width'] = info['width']
                    images_map[key]['height'] = info['height']
            if done % 200 == 0 or done == len(image_jobs):
                progress('cg', f'导出图片 {done}/{len(image_jobs)}', done, len(image_jobs))

    voice_jobs = [(vb, dl.cache_path(vb), lib_dir) for vb in voice_bundles if dl.is_cached(vb)]
    voice_map = {}
    done = 0
    with multiprocessing.Pool(processes=args.export_workers) as pool:
        for vb, items in pool.imap_unordered(export_voice_bundle_task, voice_jobs, chunksize=8):
            if items:
                voice_map[vb.lower()] = items
            done += 1
            if done % 50 == 0 or done == len(voice_jobs):
                progress('voices', f'导出角色语音 {done}/{len(voice_jobs)}', done, len(voice_jobs))

    progress('audio', '导出基础包 BGM 与音效…')
    base_audio = export_base_audio(base_dir, lib_dir)
    extra_voice_files = {v['file'] for items in voice_map.values() for v in items}
    extra_base_voices = []
    for v in base_audio['voices']:
        if v['file'] not in extra_voice_files:
            extra_voice_files.add(v['file'])
            extra_base_voices.append(v)

    media_index = {
        'images': images_map,
        'voices': voice_map,
        'extraVoices': extra_base_voices,
        'bgm': base_audio['bgm'],
        'se': base_audio['se'],
        'scriptIndex': script_index,
        'assetRefs': sorted(asset_refs),
    }
    write_json_atomic(os.path.join(cache_dir, 'exported-media.json'), media_index)

    summary = {
        'type': 'done',
        'phase': 'export-done',
        'scripts': len(script_index),
        'images': len(images_map),
        'voiceBundles': len(voice_map),
        'bgm': len(base_audio['bgm']),
        'se': len(base_audio['se']),
    }
    emit(summary)
    return summary


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--root', required=True)
    parser.add_argument('--proxy', default=os.environ.get('DOKYUSEI_PROXY', 'http://127.0.0.1:11080'))
    parser.add_argument('--resource', default='770')
    parser.add_argument('--cdn-base', default='')
    parser.add_argument('--workers', type=int, default=28)
    parser.add_argument('--export-workers', type=int, default=max(2, min(8, (os.cpu_count() or 4))))
    parser.add_argument('--force', action='store_true')
    parser.add_argument('--progress-log', default='')
    parser.add_argument('--stderr-log', default='')
    args = parser.parse_args()
    global _log_file_path, _err_log_path
    _log_file_path = args.progress_log or None
    _err_log_path = args.stderr_log or None
    try:
        run_pipeline(args)
    except Exception as exc:
        log_error(f'pipeline fatal: {exc}')
        emit({'type': 'error', 'message': str(exc)})
        raise


if __name__ == '__main__':
    main()
