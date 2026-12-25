# -*- coding: utf-8 -*-
"""UnityFS / ACB / USM asset export worker for TechCronoss (テクロノス)."""
import csv
import io
import json
import os
import shutil
import struct
import subprocess
import sys

import UnityPy
import UnityPy.config as _upy_config
from pathlib import Path

_upy_config.FALLBACK_UNITY_VERSION = '6000.0.62f1'

def _rb(p):
    try:
        return Path(p).read_bytes()
    except Exception:
        return b""


def _wb(p, data):
    try:
        Path(p).parent.mkdir(parents=True, exist_ok=True)
        with open(str(p), "wb") as f:
            f.write(data)
    except Exception:
        pass


def _rt(p):
    try:
        return Path(p).read_text(encoding="utf-8")
    except Exception:
        return ""


def _wt(p, txt):
    try:
        Path(p).parent.mkdir(parents=True, exist_ok=True)
        Path(p).write_text(txt, encoding="utf-8")
    except Exception:
        pass


def _mkdir(p):
    try:
        os.makedirs(p, exist_ok=True)
    except Exception:
        pass


SIZES = [1, 1, 2, 2, 4, 4, 8, 8, 4, 8, 4, 8, 16]


def parse_utf(buf):
    if len(buf) < 32 or buf[:4] != b'@UTF':
        raise ValueError('bad UTF')
    rows_at = struct.unpack_from('>H', buf, 10)[0] + 8
    strings_at = struct.unpack_from('>I', buf, 12)[0] + 8
    data_at = struct.unpack_from('>I', buf, 16)[0] + 8
    columns, width, count = struct.unpack_from('>HHI', buf, 24)

    def string(off):
        s = strings_at + off
        e = buf.index(0, s)
        return buf[s:e].decode('utf-8', 'replace')

    def val(t, off):
        if t == 10:
            return string(struct.unpack_from('>I', buf, off)[0])
        if t == 11:
            do, dl = struct.unpack_from('>II', buf, off)
            return buf[data_at + do:data_at + do + dl]
        if t == 8:
            return struct.unpack_from('>f', buf, off)[0]
        if t == 9:
            return struct.unpack_from('>d', buf, off)[0]
        if t == 12:
            return bytes(buf[off:off + 16])
        if t == 6:
            return struct.unpack_from('>Q', buf, off)[0]
        if t == 7:
            return struct.unpack_from('>q', buf, off)[0]
        sz = SIZES[t]
        return int.from_bytes(buf[off:off + sz], 'big', signed=bool(t % 2))

    schema, cursor, row_off = [], 32, 0
    for _ in range(columns):
        flag = buf[cursor] >> 4
        t = buf[cursor] & 15
        name = string(struct.unpack_from('>I', buf, cursor + 1)[0])
        cursor += 5
        off, const = None, None
        if flag & 2:
            const = val(t, cursor)
            cursor += SIZES[t]
        elif flag & 4:
            off = row_off
            row_off += SIZES[t]
        schema.append((name, t, off, const))
    rows = []
    for r in range(count):
        base = rows_at + r * width
        row = {}
        for name, t, off, const in schema:
            row[name] = const if off is None else val(t, base + off)
        rows.append(row)
    return string(struct.unpack_from('>I', buf, 20)[0]), rows


def parse_awb(awb):
    if awb[:4] != b'AFS2':
        raise ValueError('bad AWB')
    offset_size = awb[5]
    id_size = struct.unpack_from('<H', awb, 6)[0]
    cnt = struct.unpack_from('<I', awb, 8)[0]
    aln = struct.unpack_from('<H', awb, 12)[0] or 1
    o0 = 16 + cnt * id_size
    fmt = '<I' if offset_size == 4 else '<H'
    clips = []
    for i in range(cnt):
        st = (struct.unpack_from(fmt, awb, o0 + i * offset_size)[0] + aln - 1) // aln * aln
        en_raw = struct.unpack_from(fmt, awb, o0 + (i + 1) * offset_size)[0]
        en = (en_raw + aln - 1) // aln * aln if en_raw < len(awb) else en_raw
        data = awb[st:en]
        if not data:
            continue
        ext = 'm4a' if data[4:8] == b'ftyp' else ('ogg' if data[:4] == b'OggS' else ('wav' if data[:4] == b'RIFF' else 'bin'))
        wid = int.from_bytes(awb[16 + i * id_size:16 + (i + 1) * id_size], 'little')
        clips.append({'waveId': wid, 'data': data, 'extension': ext})
    return clips


def acb_audio(b):
    _, rows = parse_utf(b)
    h = rows[0]

    def tbl(k):
        v = h.get(k)
        if not isinstance(v, (bytes, bytearray)) or not len(v):
            return []
        return parse_utf(v)[1]

    names = tbl('CueNameTable')
    cues = tbl('CueTable')
    synths = tbl('SynthTable')
    waves = tbl('WaveformTable')
    seqs = tbl('SequenceTable')
    blocks = tbl('BlockTable')
    bseqs = tbl('BlockSequenceTable')
    tracks = tbl('TrackTable')
    events = tbl('TrackEventTable')

    def track_waves(owner, seen):
        if not owner:
            return []
        refs = owner.get('TrackIndex')
        nt = owner.get('NumTracks', 0)
        if not isinstance(refs, (bytes, bytearray)) or len(refs) < nt * 2:
            return []
        vals = []
        for i in range(nt):
            ti = struct.unpack_from('>H', refs, i * 2)[0]
            if ti >= len(tracks):
                continue
            ei = tracks[ti].get('EventIndex', 0)
            if ei >= len(events):
                continue
            cmd = events[ei].get('Command')
            if not isinstance(cmd, (bytes, bytearray)):
                continue
            at = 0
            while at + 3 <= len(cmd):
                code = struct.unpack_from('>H', cmd, at)[0]
                ln = cmd[at + 2]
                at += 3
                if at + ln > len(cmd):
                    break
                if code in (2000, 2003) and ln >= 4:
                    vals.extend(resolve(struct.unpack_from('>H', cmd, at)[0], struct.unpack_from('>H', cmd, at + 2)[0], seen))
                at += ln
        return vals

    def resolve(t, idx, seen):
        key = (t, idx)
        if key in seen or len(seen) > 32:
            return []
        seen = seen | {key}
        if t == 1:
            return [idx]
        if t == 2:
            if idx >= len(synths):
                return []
            refs = synths[idx].get('ReferenceItems')
            if not isinstance(refs, (bytes, bytearray)):
                return []
            vals = []
            for i in range(0, len(refs) // 4 * 4, 4):
                vals.extend(resolve(struct.unpack_from('>H', refs, i)[0], struct.unpack_from('>H', refs, i + 2)[0], seen))
            return vals
        if t == 3:
            return track_waves(seqs[idx] if idx < len(seqs) else None, seen)
        if t == 8:
            s = bseqs[idx] if idx < len(bseqs) else None
            vals = track_waves(s, seen)
            refs = s.get('BlockIndex') if s else None
            if s is not None and isinstance(refs, (bytes, bytearray)):
                for i in range(min(s.get('NumBlocks', 0), len(refs) // 2)):
                    bi = struct.unpack_from('>H', refs, i * 2)[0]
                    vals.extend(track_waves(blocks[bi] if bi < len(blocks) else None, seen))
            return vals
        return []

    mapping = {}
    for n in names:
        ci = n.get('CueIndex')
        if ci is None or ci >= len(cues):
            continue
        cue = cues[ci]
        for wi in resolve(cue.get('ReferenceType'), cue.get('ReferenceIndex'), set()):
            if wi >= len(waves):
                continue
            w = waves[wi]
            wid = w.get('StreamAwbId') if w.get('Streaming') else w.get('MemoryAwbId')
            code = n.get('CueName')
            if wid is not None and isinstance(code, str):
                mapping[wid] = code

    bank = h.get('AwbFile')
    if not isinstance(bank, (bytes, bytearray)) or not len(bank):
        return h.get('Name'), []
    out = []
    for c in parse_awb(bank):
        out.append({'code': mapping.get(c['waveId'], 'wave_' + str(c['waveId'])), 'data': c['data'], 'extension': c['extension']})
    return h.get('Name'), out


def find_acb_in_file(file_path):
    raw = _rb(file_path)[:16]
    blobs = []
    if raw[:4] == b'@UTF':
        blobs.append(_rb(file_path))
    elif raw[:7] == b'UnityFS':
        env = UnityPy.load(file_path)
        for o in env.objects:
            if o.type.name == 'TextAsset':
                b = to_bytes(o.read().m_Script)
                if b[:4] == b'@UTF':
                    blobs.append(b)
    return blobs


def acb_header_name(b):
    try:
        _, rows = parse_utf(b)
        return rows[0].get('Name') or ''
    except Exception:
        return ''


def handle_acb_bank(payload):
    bank_name = payload['bankName']
    out_dir = payload['outDir']
    cues = payload.get('cues') or []
    cue_set = set(cues)
    _mkdir(out_dir)
    map_path = os.path.join(out_dir, '_map.json')
    cmap = {}
    if os.path.isfile(map_path):
        try:
            cmap = json.loads(_rt(map_path)) or {}
            if not cue_set or all(c in cmap and os.path.isfile(os.path.join(out_dir, cmap[c])) for c in cue_set):
                return {'found': True, 'map': cmap}
        except Exception:
            cmap = {}
    for file_path in payload.get('files', []):
        if not os.path.isfile(file_path):
            continue
        for blob in find_acb_in_file(file_path):
            name = acb_header_name(blob)
            if name != bank_name:
                continue
            _, clips = acb_audio(blob)
            for c in clips:
                code = str(c['code'])
                if cue_set and code not in cue_set:
                    continue
                safe = ''.join(ch if (ch.isalnum() or ch in '_-') else '_' for ch in code)
                fname = f'{safe}.{c["extension"]}'
                _wb(os.path.join(out_dir, fname), c['data'])
                cmap[code] = fname
            tmp = map_path + '.tmp'
            _wt(tmp, json.dumps(cmap))
            os.replace(tmp, map_path)
            if (not cue_set or all(c in cmap and os.path.isfile(os.path.join(out_dir, cmap[c])) for c in cue_set)):
                return {'found': True, 'map': cmap, 'bankName': name}
    return {'found': False, 'map': cmap}


def handle_cri_resolve(payload):
    banks = {}
    for file_path in payload.get('files', []):
        if not os.path.isfile(file_path):
            continue
        try:
            env = UnityPy.load(file_path)
        except Exception:
            continue
        for o in env.objects:
            if o.type.name != 'MonoBehaviour':
                continue
            try:
                d = o.read_typetree()
            except Exception:
                continue
            nm = d.get('m_Name')
            if not nm:
                continue
            refs = (d.get('references') or {}).get('RefIds') or []
            for r in refs:
                dd = r.get('data') or {}
                bund = dd.get('_bundleName')
                if bund and len(str(bund)) == 32:
                    banks[nm] = str(bund)
    return {'banks': banks}


def to_bytes(v):
    if isinstance(v, (bytes, bytearray)):
        return bytes(v)
    return v.encode('utf-8', 'surrogateescape')


def _stem(nm):
    s = str(nm)
    if s.endswith('.bytes'):
        s = s[:-6]
    if s.endswith('.skel'):
        s = s[:-5]
    if s.endswith('.atlas'):
        s = s[:-6]
    return s


def handle_spine(payload):
    bundle = payload['bundle']
    out_dir = payload['outDir']
    want = str(payload.get('skelName') or '')
    _mkdir(out_dir)
    done_file = os.path.join(out_dir, '_done.json')
    if os.path.isfile(done_file):
        try:
            done = json.loads(_rt(done_file))
            if done.get('skel') and done.get('atlas') and (not want or done.get('skelName') == want):
                if os.path.isfile(os.path.join(out_dir, done['skel'])) and os.path.isfile(os.path.join(out_dir, done['atlas'])):
                    return done
        except Exception:
            pass
    try:
        env = UnityPy.load(bundle)
    except Exception as e:
        raise RuntimeError(str(e))
    skel_assets = []
    atlas_assets = []
    textures = []
    for o in env.objects:
        try:
            if o.type.name == 'TextAsset':
                d = o.read()
                raw = to_bytes(d.m_Script)
                nm = str(d.m_Name)
                txt = raw[:200].decode('utf-8', 'ignore')
                if nm.endswith('.atlas') or ('size:' in txt and '.png' in txt and 'format:' in txt):
                    atlas_assets.append((nm, raw.decode('utf-8', 'replace')))
                elif nm.endswith('.skel') or (b'4.2' in raw[:80] and len(raw) > 500):
                    skel_assets.append((nm, raw))
            elif o.type.name == 'Texture2D':
                textures.append(o.read())
        except Exception:
            continue
    skel_name, skel_raw = None, None
    if want:
        for nm, raw in skel_assets:
            if _stem(nm) == want or _stem(nm).endswith('/' + want):
                skel_name, skel_raw = _stem(nm).split('/')[-1], raw
                break
        if not skel_name:
            return {'skel': None, 'atlas': None, 'skelName': None, 'notMatch': True}
    elif skel_assets:
        skel_name, skel_raw = _stem(skel_assets[0][0]).split('/')[-1], skel_assets[0][1]
    else:
        raise RuntimeError(f'Spine .skel not found in {bundle}')
    atlas_text = None
    for nm, txt in atlas_assets:
        if _stem(nm).split('/')[-1] == skel_name:
            atlas_text = txt
            break
    if atlas_text is None and atlas_assets:
        atlas_text = atlas_assets[0][1]
    if not atlas_text:
        raise RuntimeError(f'Spine atlas not found in {bundle}')
    # clear stale files from any previous wrong-bundle attempt
    for old in Path(out_dir).glob('*'):
        try:
            if old.is_file() and old.name != '_done.json':
                old.unlink()
        except OSError:
            pass
    _wb(os.path.join(out_dir, skel_name + '.skel'), skel_raw)
    _wt(os.path.join(out_dir, skel_name + '.atlas'), atlas_text)
    for tex in textures:
        try:
            tex.image.save(os.path.join(out_dir, str(tex.m_Name) + '.png'))
        except Exception:
            pass
    res = {'skel': skel_name + '.skel', 'atlas': skel_name + '.atlas', 'skelName': skel_name}
    _wt(done_file, json.dumps(res))
    return res


def handle_image(payload):
    bundle = payload['bundle']
    out_dir = payload['outDir']
    names = payload.get('names') or []
    _mkdir(out_dir)
    try:
        env = UnityPy.load(bundle)
    except Exception as e:
        raise RuntimeError(str(e))
    texs = []
    for o in env.objects:
        if o.type.name == 'Texture2D':
            try:
                texs.append(o.read())
            except Exception:
                pass
    if not texs:
        raise RuntimeError('bundle 内没有 Texture2D')
    chosen = None
    for want in names:
        for t in texs:
            if str(t.m_Name) == want:
                chosen = t
                break
        if chosen:
            break
    if chosen is None and names and payload.get('allowFallback'):
        def _area(t):
            try:
                return int(t.m_Width) * int(t.m_Height)
            except Exception:
                return 0
        chosen = max(texs, key=_area)
    if chosen is None:
        return {'fileName': None, 'notMatch': True}
    safe = ''.join(ch if (ch.isalnum() or ch in '_-') else '_' for ch in str(chosen.m_Name))
    out_path = os.path.join(out_dir, safe + '.png')
    if not os.path.isfile(out_path):
        try:
            chosen.image.save(out_path)
        except Exception as e:
            raise RuntimeError(str(e))
    return {'name': str(chosen.m_Name), 'fileName': safe + '.png', 'width': int(chosen.m_Width), 'height': int(chosen.m_Height)}


def handle_usm_map(payload):
    out = {}
    for fp in payload.get('files') or []:
        if not os.path.isfile(fp):
            continue
        try:
            env = UnityPy.load(fp)
        except Exception:
            continue
        for o in env.objects:
            if o.type.name != 'MonoBehaviour':
                continue
            try:
                d = o.read_typetree()
            except Exception:
                continue
            nm = str(d.get('m_Name') or '')
            refs = d.get('references') or {}
            refids = refs.get('RefIds') or []
            for r in refids:
                data = (r or {}).get('data') or {}
                bname = data.get('_bundleName')
                if nm and isinstance(bname, str) and len(bname) == 32 and nm not in out:
                    out[nm] = bname
    return {'map': out}


def handle_usm(payload):
    usm_path = payload['file']
    out_path = payload['outPath']
    poster_path = payload.get('posterPath')
    if os.path.isfile(out_path) and os.path.getsize(out_path) > 1024:
        res = {'fileName': os.path.basename(out_path), 'posterName': os.path.basename(poster_path) if poster_path and os.path.isfile(poster_path) else None}
        return res
    data = _rb(usm_path)
    parts = []
    pos = 0
    while pos + 16 <= len(data):
        tag = data[pos:pos + 4]
        size = struct.unpack_from('>I', data, pos + 4)[0] + 8
        if size < 16 or pos + size > len(data):
            break
        hdr = data[pos + 9] + 8
        pad = struct.unpack_from('>H', data, pos + 10)[0]
        if tag == b'@SFV' and data[pos + 15] == 0:
            parts.append(data[pos + hdr:pos + size - pad])
        pos += size
    if not parts:
        raise RuntimeError('USM 内未找到视频帧 @SFV')
    ivf_path = out_path + '.ivf'
    _mkdir(os.path.dirname(out_path))
    _wb(ivf_path, b''.join(parts))
    ffmpeg = shutil.which('ffmpeg') or 'ffmpeg'
    try:
        import importlib
        ffmpeg = importlib.import_module('imageio_ffmpeg').get_ffmpeg_exe() or ffmpeg
    except Exception:
        pass
    cmd = [ffmpeg, '-y', '-i', ivf_path, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '23', '-preset', 'veryfast', '-movflags', '+faststart', '-an', out_path]
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=180)
    try:
        os.remove(ivf_path)
    except OSError:
        pass
    if proc.returncode != 0 or not os.path.isfile(out_path):
        raise RuntimeError('ffmpeg USM 转码失败: ' + proc.stderr.decode('utf-8', 'replace')[-300:])
    p_name = None
    if poster_path:
        p_name = os.path.basename(poster_path)
        subprocess.run([ffmpeg, '-y', '-ss', '1', '-i', out_path, '-frames:v', '1', '-q:v', '3', poster_path],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
        if not os.path.isfile(poster_path):
            p_name = None
    return {'fileName': os.path.basename(out_path), 'posterName': p_name}


def handle_scripts(payload):
    scripts = {}
    for item in payload.get('items', []):
        fp, key = item['file'], item['key']
        if not os.path.isfile(fp):
            continue
        try:
            env = UnityPy.load(fp)
        except Exception:
            continue
        for o in env.objects:
            if o.type.name == 'TextAsset':
                txt = to_bytes(o.read().m_Script).decode('utf-8', 'replace')
                if len(txt) > 20:
                    scripts[key] = txt
                    break
    return {'scripts': scripts}


def parse_sound_csv_text(txt):
    rows = {}
    if not txt.startswith('\ufeffタグ名') and not txt.startswith('タグ名'):
        return rows
    try:
        for r in csv.reader(io.StringIO(txt)):
            if not r or r[0] == 'タグ名' or len(r) < 5:
                continue
            tag = r[0].strip()
            if tag and r[3].strip() and r[4].strip():
                rows[tag] = {
                    'type': r[1].strip(), 'sheet': r[2].strip(), 'cue': r[3].strip(),
                    'path': r[4].strip(), 'comment': (r[6].strip() if len(r) > 6 else r[5].strip()),
                }
    except Exception:
        pass
    return rows


def handle_sound_csv(payload):
    out_rows = {}
    for item in payload.get('items', []):
        fp = item['file']
        if not os.path.isfile(fp):
            continue
        try:
            env = UnityPy.load(fp)
        except Exception:
            continue
        for o in env.objects:
            if o.type.name == 'TextAsset':
                try:
                    txt = to_bytes(o.read().m_Script).decode('utf-8-sig', 'replace')
                except Exception:
                    continue
                if txt.lstrip('\ufeff').startswith('タグ名'):
                    for k, v in parse_sound_csv_text(txt).items():
                        if k not in out_rows:
                            out_rows[k] = v
    return {'rows': out_rows}


def dispatch(payload):
    op = payload.get('op')
    if op == 'acb-bank':
        return handle_acb_bank(payload)
    if op == 'spine':
        return handle_spine(payload)
    if op == 'image':
        return handle_image(payload)
    if op == 'usm':
        return handle_usm(payload)
    if op == 'scripts':
        return handle_scripts(payload)
    if op == 'sound-csv':
        return handle_sound_csv(payload)
    if op == 'cri-resolve':
        return handle_cri_resolve(payload)
    if op == 'usm-map':
        return handle_usm_map(payload)
    raise ValueError('unknown op: ' + str(op))


def main():
    if len(sys.argv) > 1 and sys.argv[1] == 'serve':
        out = sys.stdout
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                req = json.loads(line)
                rid = req.get('id')
                res = dispatch(req)
                out.write(json.dumps({'id': rid, 'ok': True, 'result': res}, ensure_ascii=False) + '\n')
            except Exception as e:
                try:
                    rid = json.loads(line).get('id')
                except Exception:
                    rid = None
                out.write(json.dumps({'id': rid, 'ok': False, 'error': str(e)}, ensure_ascii=False) + '\n')
            out.flush()
        return
    try:
        req = json.loads(sys.stdin.read())
        print(json.dumps(dispatch(req), ensure_ascii=False))
    except Exception as e:
        print(json.dumps({'error': str(e)}))
        sys.exit(1)


if __name__ == '__main__':
    main()
