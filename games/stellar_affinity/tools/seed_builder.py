# -*- coding: utf-8 -*-
"""Build Stellar Affinity library/index.json, stories/*.json, metadata/*.json and seed/catalog.json.gz.

Usage:
  python -X utf8 tools/seed_builder.py --cache <cacheDir> --out <gameDir> [--materialize <dataRoot>]
"""
from __future__ import annotations

import argparse
import base64
import collections
import gzip
import io
import json
import re
import sys
from pathlib import Path
from typing import Any

import UnityPy

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from lparse import LReader, eval_table, to_py  # noqa: E402
from luatable import parse_lua_file  # noqa: E402

TAG_RE = re.compile(r'<[^>]+>')


def strip_tags(s: Any) -> str:
    return TAG_RE.sub('', str(s or '')).strip()


def as_dict(v: Any) -> dict[str, Any]:
    return v if isinstance(v, dict) else {}


def load_cg_map(cache: Path) -> dict[str, str]:
    try:
        return json.loads((cache / 'cg-map.json').read_text(encoding='utf-8'))
    except Exception:
        return {}


def write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + '.tmp')
    tmp.write_text(json.dumps(data, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    tmp.replace(path)


def load_table_from_bundle(bundle_path: Path) -> dict[Any, Any]:
    env = UnityPy.load(str(bundle_path))
    for o in env.objects:
        if o.type.name == 'TextAsset':
            raw = o.read().m_Script
            b = bytes(raw) if not isinstance(raw, str) else raw.encode('utf-8', 'surrogateescape')
            t = eval_table(LReader(b).func())
            return to_py(t)
    raise RuntimeError(f'Bundle 中未找到 TextAsset: {bundle_path}')


def num(v: Any, default: float = 0.0) -> float:
    try:
        if v is None or v == '':
            return default
        return float(v)
    except (TypeError, ValueError):
        return default


def build_voice_maps(audio_bundle: Path) -> tuple[dict[str, list[str]], dict[str, list[str]]]:
    env = UnityPy.load(str(audio_bundle))
    voices: dict[str, list[str]] = {}
    se: dict[str, list[str]] = {}
    for o in env.objects:
        if o.type.name != 'MonoBehaviour':
            continue
        tt = o.read_typetree()
        bundle_names = [str(b) for b in (tt.get('bundleNames') or [])]
        for item in tt.get('content') or []:
            asset_name = str(item.get('m_AssetName') or '')
            idx = int(item.get('m_IndexBundle') or 0)
            if idx < 0 or idx >= len(bundle_names):
                continue
            bn = bundle_names[idx]
            full = bn if bn.startswith('audio/') else f'audio/{bn}'
            parts = asset_name.split('/')
            clip = parts[-1]
            if not clip:
                continue
            sub = parts[1] if len(parts) > 2 else ''
            if sub == 'sound' or sub.startswith('sound_'):
                se.setdefault(clip, [])
                if full not in se[clip]:
                    se[clip].append(full)
            elif sub.startswith('voice'):
                voices.setdefault(clip, [])
                if full not in voices[clip]:
                    voices[clip].append(full)
    return voices, se


def extract_icon_data_uris(icon_bundle: Path, icon_ids: list[str]) -> dict[str, str]:
    env = UnityPy.load(str(icon_bundle))
    textures: dict[str, Any] = {}
    sprites: dict[str, Any] = {}
    for o in env.objects:
        if o.type.name == 'Texture2D':
            d = o.read()
            textures[str(d.m_Name)] = d
        elif o.type.name == 'Sprite':
            d = o.read()
            sprites[str(d.m_Name)] = d
    out: dict[str, str] = {}
    for icon_id in icon_ids:
        obj = textures.get(icon_id) or sprites.get(icon_id)
        if obj is None:
            continue
        buf = io.BytesIO()
        obj.image.convert('RGBA').save(buf, format='PNG')
        out[icon_id] = 'data:image/png;base64,' + base64.b64encode(buf.getvalue()).decode('ascii')
    return out


def compact_c(slot_num: int, row: dict[str, Any]) -> dict[str, Any] | None:
    p = f'Char{slot_num}'
    sp = row.get(p + 'Spine')
    if not sp:
        return None
    sc = row.get(p + 'Scale') or {}
    d: dict[str, Any] = {'id': str(sp)}
    if row.get(p + 'Face'):
        d['face'] = str(row[p + 'Face'])
    if row.get(p + 'Animation'):
        d['anim'] = str(row[p + 'Animation'])
    if row.get(p + 'X') is not None:
        d['x'] = num(row.get(p + 'X'))
    if row.get(p + 'Y') is not None:
        d['y'] = num(row.get(p + 'Y'))
    sx = sc.get('x') if isinstance(sc, dict) else None
    sy = sc.get('y') if isinstance(sc, dict) else None
    if sx is not None:
        d['sx'] = num(sx, 110)
    if sy is not None:
        d['sy'] = num(sy, 110)
    if row.get(p + 'Light') is not None:
        d['light'] = num(row.get(p + 'Light'), 100)
    return d


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument('--cache', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--materialize', default='')
    args = ap.parse_args()

    cache = Path(args.cache)
    out = Path(args.out)
    probes = json.loads((cache / 'probes.json').read_text(encoding='utf-8'))
    available_spine = set(probes.get('availableSpine') or [])
    available_cg = set(probes.get('availableCg') or [])
    available_videos = set(probes.get('availableVideos') or [])

    print('[seed] 解析 Lua 5.3 编译表…', flush=True)
    tables = {
        'dialogue': 'db_dialoguequery.ab',
        'hplayer': 'db_hplayerquery.ab',
        'chapter': 'db_chapterquery.ab',
        'chaptermission': 'db_chaptermissionquery.ab',
        'textindex': 'db_textindexquery.ab',
        'album': 'db_sweetdatingalbumquery.ab',
    }
    t = {k: load_table_from_bundle(cache / fname) for k, fname in tables.items()}
    print(f"[seed] dialogue={len(t['dialogue'])} album={len(t['album'])}", flush=True)

    ja_dial = parse_lua_file(str(cache / 'ja_dialoguequery.lua'))
    ja_hp = parse_lua_file(str(cache / 'ja_hplayerquery.lua'))
    ja_ch = parse_lua_file(str(cache / 'ja_chapterquery.lua'))
    ja_ti = parse_lua_file(str(cache / 'ja_textindexquery.lua')) if (cache / 'ja_textindexquery.lua').exists() else {}

    spk_votes: dict[str, collections.Counter] = collections.defaultdict(collections.Counter)
    text_votes: dict[str, collections.Counter] = collections.defaultdict(collections.Counter)
    for r in t['dialogue'].values():
        if not isinstance(r, dict):
            continue
        jid = r.get('ID')
        ja = ja_dial.get(jid)
        if not isinstance(ja, dict):
            continue
        zh_spk = r.get('Speaker')
        ja_spk = ja.get('Speaker')
        if zh_spk and ja_spk:
            spk_votes[str(zh_spk)][str(ja_spk)] += 1
        zh_txt = r.get('Text')
        ja_txt = ja.get('Text')
        if zh_txt and ja_txt:
            text_votes[str(zh_txt)][str(ja_txt)] += 1
    spk_map = {k: v.most_common(1)[0][0] for k, v in spk_votes.items()}
    zh_to_ja_text = {k: v.most_common(1)[0][0] for k, v in text_votes.items()}

    # Voice map from bundleinfo
    voices_map, se_map = build_voice_maps(cache / 'audio_bundleinfo.ab')
    print(f'[seed] voice clips mapped={len(voices_map)} se mapped={len(se_map)}', flush=True)

    # Characters
    char_rows: list[dict[str, Any]] = []
    seen_portraits: set[str] = set()
    for v in sorted(t['hplayer'].values(), key=lambda r: int(r.get('ID') or 0) if isinstance(r, dict) else 0):
        if isinstance(v, dict) and isinstance(v.get('ID'), int) and 1 <= v['ID'] <= 26 and v.get('Portrait'):
            pid = str(v['Portrait'])
            if pid in seen_portraits:
                continue
            seen_portraits.add(pid)
            char_rows.append(v)
    char_rows.sort(key=lambda r: int(str(r['Portrait'])[1:4]))
    chars_by_idx: dict[int, dict[str, Any]] = {int(str(c['Portrait'])[1:4]): c for c in char_rows}
    chars_by_portrait: dict[str, dict[str, Any]] = {str(c['Portrait']): c for c in char_rows}
    char_ids = [str(c['Portrait']) for c in char_rows]

    char_ja: dict[str, dict[str, str]] = {}
    for cid, c in chars_by_portrait.items():
        hid = c['ID']
        ja_row = as_dict(ja_hp.get(hid))
        char_ja[cid] = {
            'name': str(ja_row.get('Name') or c.get('Name') or cid),
            'nameZh': str(c.get('Name') or ''),
            'info': str(ja_row.get('Information') or c.get('Information') or ''),
            'infoZh': str(c.get('Information') or ''),
        }

    # Chapter titles via chaptermission.ID -> chapterquery row with same ID
    ch_by_id = {int(v['ID']): v for v in t['chapter'].values() if isinstance(v, dict) and isinstance(v.get('ID'), int)}
    group_to_chapter: dict[int, dict[str, Any]] = {}
    for v in t['chaptermission'].values():
        if not isinstance(v, dict):
            continue
        did = v.get('DialogueID')
        mid = v.get('ID')
        if isinstance(did, int) and isinstance(mid, int) and did > 0:
            ch_row = as_dict(ch_by_id.get(mid))
            if ch_row:
                ja_row = as_dict(ja_ch.get(mid))
                group_to_chapter[did] = {
                    'title': strip_tags(ja_row.get('Name') or ch_row.get('Name') or f'第 {mid} 话'),
                    'titleZh': strip_tags(ch_row.get('Name')),
                    'info': str(ja_row.get('Info') or ch_row.get('Info') or ''),
                    'title1': str(ja_row.get('Title1') or ch_row.get('Title1') or ''),
                }

    # Album rows and textindex titles
    album_rows = [v for v in t['album'].values() if isinstance(v, dict) and v.get('Video')]
    text_titles = {
        int(k): str(v.get('Text') or '') for k, v in t['textindex'].items()
        if isinstance(v, dict) and v.get('ID') is not None and v.get('Text')
    }
    album_titles: dict[str, str] = {}
    for r in album_rows:
        vid = str(r['Video'])
        name_id = int(r.get('Name') or 0)
        ja_title = as_dict(ja_ti.get(name_id))
        title = str(ja_title.get('Text') or text_titles.get(name_id) or '')
        if vid not in album_titles or title:
            album_titles.setdefault(vid, title)

    # Organize story groups
    groups: list[tuple[int, list[dict[str, Any]]]] = []
    for k, v in t['dialogue'].items():
        if not isinstance(v, dict):
            continue
        try:
            gi = int(float(k))
        except (TypeError, ValueError):
            continue
        if gi == 0:
            continue
        rows = [r for r in v.values() if isinstance(r, dict)]
        rows.sort(key=lambda r: (num(r.get('Order'), 1e9), num(r.get('ID'), 0)))
        groups.append((gi, rows))
    groups.sort(key=lambda kv: kv[0])

    index_stories: list[dict[str, Any]] = []
    stories_files: dict[str, Any] = {}
    char_story_ids: dict[str, list[str]] = {cid: [] for cid in char_ids}
    other_story_ids: list[str] = []
    main_story_ids: list[str] = []
    char_album_cgs: dict[str, list[dict[str, Any]]] = {cid: [] for cid in char_ids}
    char_extra_cgs: dict[str, list[dict[str, Any]]] = {cid: [] for cid in char_ids}
    char_motions: dict[str, list[dict[str, Any]]] = {cid: [] for cid in char_ids}
    char_voices: dict[str, list[dict[str, Any]]] = {cid: [] for cid in char_ids}
    char_seq: dict[str, int] = collections.Counter()
    seen_video_per_char: dict[str, set[str]] = {cid: set() for cid in char_ids}

    # Album motions & static CGs per character (CharID matches hplayerquery ID)
    for r in sorted(album_rows, key=lambda x: int(x.get('ID') or 0)):
        ch_obj = next((c for c in char_rows if int(c['ID']) == int(r.get('CharID') or -1)), None)
        if not ch_obj:
            continue
        cid = str(ch_obj['Portrait'])
        vid = str(r['Video'])
        title = album_titles.get(vid) or vid
        if vid in available_videos and vid not in seen_video_per_char[cid]:
            seen_video_per_char[cid].add(vid)
            char_motions[cid].append({
                'file': f'media/video/{vid}.mp4',
                'u': vid,
                'video': vid,
                'kind': 'video',
                'label': title,
                'animations': [],
                'downloaded': False,
            })
        if vid in available_cg:
            char_album_cgs[cid].append({
                'file': f'media/cg/{vid}.png',
                'u': vid,
                'label': title,
                'downloaded': False,
            })

    total_lines = 0
    ja_text_hits = 0
    voice_line_count = 0
    adult_groups = 0

    for gi, rows in groups:
        cat = 'main'
        char_owner: str | None = None
        if 20000000 <= gi < 30000000:
            cat = 'bond'
            idx = (gi - 20000000) // 10000
            ch_obj = chars_by_idx.get(idx)
            char_owner = str(ch_obj['Portrait']) if ch_obj else None
        elif 30000000 <= gi < 40000000:
            cat = 'daily'
            idx = (gi - 30000000) // 10000
            ch_obj = chars_by_idx.get(idx)
            char_owner = str(ch_obj['Portrait']) if ch_obj else None
        elif 40000000 <= gi < 50000000:
            cat = 'event'
            char_owner = None

        videos = sorted({str(r['Video']) for r in rows if r.get('Video')})
        has_video = bool(videos)
        is_adult = has_video
        char_counts: collections.Counter = collections.Counter()
        lines_out: list[dict[str, Any]] = []
        first_ja_text = ''

        for r in rows:
            total_lines += 1
            sp_val = r.get('Char1Spine')
            if sp_val and str(sp_val) in char_ids:
                char_counts[str(sp_val)] += 1
            lid = r.get('ID')
            ja_row = as_dict(ja_dial.get(lid))
            zh_text = str(r.get('Text') or '').strip()
            ja_text_raw = ja_row.get('Text')
            text = str(ja_text_raw) if isinstance(ja_text_raw, str) and ja_text_raw else ''
            if text:
                ja_text_hits += 1
                if not first_ja_text and not (r.get('Char1Spine') is None and text.startswith('（') is False and len(text) < 4):
                    first_ja_text = text
            elif not ja_row:
                text = zh_text
            zh_spk = str(r.get('Speaker') or '').strip()
            speaker = str(ja_row.get('Speaker') or '') if ja_row.get('Speaker') else (spk_map.get(zh_spk, zh_spk) if zh_spk else '')

            line: dict[str, Any] = {'order': int(num(r.get('Order'), 0))}
            if speaker:
                line['speaker'] = speaker
            if text:
                line['text'] = text
            if zh_text and zh_text != text:
                line['zh'] = zh_text
            if zh_spk and zh_spk != speaker:
                line['speakerZh'] = zh_spk
            if r.get('Voice'):
                line['voice'] = str(r['Voice'])
                voice_line_count += 1
            if r.get('Sound'):
                line['sound'] = str(r['Sound'])
            if r.get('Music'):
                line['music'] = str(r['Music'])
            if r.get('Background'):
                line['bg'] = str(r['Background'])
            if r.get('Video'):
                line['video'] = str(r['Video'])
            c1 = compact_c(1, r)
            c2 = compact_c(2, r)
            if c1:
                line['c1'] = c1
            if c2:
                line['c2'] = c2
            if r.get('CutScene'):
                line['cutscene'] = str(r['CutScene'])
            br = r.get('Branches')
            if isinstance(br, dict) and br:
                brs = []
                ja_br_raw = ja_row.get('Branches') if isinstance(ja_row, dict) else None
                ja_br_map: dict[str, dict[str, Any]] = {}
                if isinstance(ja_br_raw, dict):
                    for jk, jv in ja_br_raw.items():
                        if isinstance(jv, dict):
                            ja_br_map[str(jk)] = jv
                for bk in sorted(br.keys(), key=lambda x: str(x)):
                    item = br[bk]
                    if not isinstance(item, dict):
                        continue
                    label_zh = str(item.get('Text') or '').strip()
                    target = item.get('Order')
                    ja_br = ja_br_map.get(str(bk)) or next(
                        (v for v in ja_br_map.values() if v.get('Order') == target), None
                    )
                    ja_label = str(ja_br.get('Text') or '').strip() if ja_br else ''
                    label = ja_label or zh_to_ja_text.get(label_zh, label_zh)
                    brs.append({
                        'label': label or f'选择 {bk}',
                        'labelZh': label_zh if label and label != label_zh else '',
                        'order': int(num(target, line['order'])),
                    })
                if brs:
                    line['branches'] = brs
            if r.get('NextOrder') is not None:
                line['next'] = int(num(r.get('NextOrder')))
            lines_out.append(line)

        sid = f'g{gi}'
        order_list = [l['order'] for l in lines_out]
        if len(order_list) != len(set(order_list)):
            # Ensure unique order numbers for order-index lookup
            for i, l in enumerate(lines_out):
                if order_list.count(l['order']) > 1:
                    l['order'] = l['order'] * 100000 + i

        spk_ids = [cid for cid, _ in char_counts.most_common(4)]
        speaker_names = []
        if char_owner and char_owner in char_ja:
            speaker_names.append(char_ja[char_owner]['name'])

        if cat == 'main':
            ch_meta = group_to_chapter.get(gi)
            if ch_meta:
                title = ch_meta['title'] or f'主线 {gi}'
            else:
                title = f'序章・序幕 {gi % 100:02d}' if gi < 10010000 else f'主线剧情 {gi}'
            category_label = '主线剧情'
            main_story_ids.append(sid)
        elif cat == 'bond':
            char_seq[char_owner or 'x'] += 1
            seq = char_seq[char_owner or 'x']
            owner_name = char_ja.get(char_owner or '', {}).get('name', '')
            kind_word = '成人回想' if is_adult else '羁绊回想'
            title = f'{owner_name}｜{kind_word} {seq:02d}'
            category_label = '羁绊回想' if not is_adult else '羁绊・成人回想'
            if char_owner:
                char_story_ids[char_owner].append(sid)
            else:
                other_story_ids.append(sid)
        elif cat == 'daily':
            char_seq[char_owner or 'x'] += 1
            seq = char_seq[char_owner or 'x']
            owner_name = char_ja.get(char_owner or '', {}).get('name', '')
            title = f'{owner_name}｜日常好感 {seq:02d}'
            category_label = '日常好感'
            if char_owner:
                char_story_ids[char_owner].append(sid)
            else:
                other_story_ids.append(sid)
        else:
            cat_label_gi = gi % 1000000
            snippet = first_ja_text.replace('\n', ' ')[:22]
            title = f'特别剧情 {cat_label_gi // 10000}-{cat_label_gi % 10000:04d}｜{snippet}' if snippet else f'特别剧情 {gi}'
            category_label = '活动剧情'
            other_story_ids.append(sid)

        tags = [category_label]
        if is_adult:
            tags.append('R18')
            adult_groups += 1

        story_meta = {
            'id': sid,
            'group': gi,
            'title': title,
            'character': char_owner or ('main' if cat == 'main' else 'other'),
            'characters': spk_ids or ([char_owner] if char_owner else []),
            'category': cat,
            'categoryLabel': category_label,
            'adult': is_adult,
            'tags': tags,
            'file': f'stories/{sid}.json',
            'downloaded': True,
            'complete': True,
            'builtIn': True,
            'lineCount': len(lines_out),
            'dialogue': len(lines_out),
            'voiceTotal': sum(1 for l in lines_out if l.get('voice')),
        }
        index_stories.append(story_meta)
        stories_files[sid] = {
            'id': sid,
            'title': title,
            'group': gi,
            'category': cat,
            'adult': is_adult,
            'lines': lines_out,
        }

        # Attach extra videos and background CGs to character pages
        if cat != 'main':
            for c_target in spk_ids[:2]:
                for vid in videos:
                    if vid in available_videos and vid not in seen_video_per_char[c_target] and vid.split('_')[0] == c_target:
                        seen_video_per_char[c_target].add(vid)
                        char_motions[c_target].append({
                            'file': f'media/video/{vid}.mp4',
                            'u': vid, 'video': vid, 'kind': 'video',
                            'label': album_titles.get(vid) or vid, 'animations': [], 'downloaded': False,
                        })
            for c_target in spk_ids:
                for line in lines_out:
                    bg = line.get('bg')
                    if bg and bg.startswith('h') and bg not in {i['u'] for i in char_album_cgs[c_target]}:
                        if bg in available_cg and not any(i['u'] == bg for i in char_extra_cgs[c_target]):
                            char_extra_cgs[c_target].append({'file': f'media/cg/{bg}.png', 'u': bg, 'label': bg, 'downloaded': False})

        # Sample voice audition buttons per character (up to 180 distinct clips per char)
        for line in lines_out:
            v = line.get('voice')
            if v and char_owner and char_owner in char_voices:
                arr = char_voices[char_owner]
                if len(arr) < 180 and not any(item['u'] == v for item in arr):
                    txt = (line.get('text') or '')[:32]
                    arr.append({
                        'file': f'media/audio/{v}.m4a',
                        'u': v,
                        'label': txt or v,
                        'group': title,
                        'downloaded': False,
                    })

    # Build character entries
    skeletons: list[dict[str, Any]] = []
    characters: list[dict[str, Any]] = []

    for c in char_rows:
        cid = str(c['Portrait'])
        ja = char_ja[cid]
        portrait_slots: list[dict[str, Any]] = []
        has_spine = cid in available_spine
        if has_spine:
            portrait_slots.append({'phase': 'stand', 'label': '动态立绘', 'model': f'sp-{cid}-stand', 'spine': cid})
            portrait_slots.append({'phase': 'touch', 'label': '互动动作', 'model': f'sp-{cid}-touch', 'spine': cid})
            skeletons.append({
                'id': f'sp-{cid}-stand', 'kind': 'portrait', 'spineId': cid,
                'file': f'media/spine/{cid}/skeleton.skel', 'defaultAnimation': 'stand01',
                'animations': ['stand01', 'touch01'],
            })
            skeletons.append({
                'id': f'sp-{cid}-touch', 'kind': 'portrait', 'spineId': cid,
                'file': f'media/spine/{cid}/skeleton.skel', 'defaultAnimation': 'touch01',
                'animations': ['touch01', 'stand01'],
            })
        thumb_id = str(c.get('Thumbnail') or '')
        portrait_slots.append({
            'phase': 'card', 'label': '卡面立绘' if has_spine else '角色立绘',
            'file': f'media/thumbs/{thumb_id}.png',
        })
        cg_list = char_album_cgs[cid] + [x for x in char_extra_cgs[cid] if x['u'] not in {i['u'] for i in char_album_cgs[cid]}]
        if not has_spine and cg_list:
            portrait_slots.insert(1, {'phase': 'cg', 'label': '静态 CG 立绘', 'file': cg_list[0]['file']})
            portrait_slots.insert(1, {'phase': 'cg-alt', 'label': '剧情 CG', 'file': f'media/cg/{cid}_cg02.png' if f'{cid}_cg02' in available_cg else cg_list[0]['file']})

        story_ids = char_story_ids[cid]
        motions = char_motions[cid]
        icon_id = str(c.get('Icon') or '')
        characters.append({
            'id': cid,
            'name': ja['name'],
            'nameZh': ja['nameZh'],
            'subtitle': ja['nameZh'] if ja['nameZh'] != ja['name'] else ja['name'],
            'description': ja['info'],
            'descriptionZh': ja['infoZh'],
            'icon': f'media/icons/{icon_id}.png',
            'iconId': icon_id,
            'thumbId': thumb_id,
            'portraits': portrait_slots,
            'cg': cg_list,
            'motions': motions,
            'voices': char_voices[cid],
            'stories': story_ids,
            'storyIds': story_ids,
            'storyAvailable': len(story_ids) > 0,
            'cgAvailable': True,
            'voiceAvailable': True,
            'collected': False,
            'hasDynamicCg': len(motions) > 0,
            'rarity': int(c.get('Quality') or 0),
            'order': int(str(c['Portrait'])[1:4]),
            'featuresNote': '' if has_spine else '官方当前版本尚未发布该角色的 Spine 立绘与语音包，已提供卡面立绘、CG 与剧情文本。',
        })

    # Collection cards for main & event stories
    characters.append({
        'id': 'main',
        'name': '主线剧情合集',
        'nameZh': '主线剧情',
        'subtitle': 'メインストーリー（全話・未解锁全量）',
        'description': f'收录全部主线剧情共 {len(main_story_ids)} 组（含序章与官方日文翻译），点击任意一篇即可直接观赏完整演出。',
        'icon': characters[0]['icon'] if characters else '',
        'iconId': characters[0]['iconId'] if characters else '',
        'portraits': [],
        'cg': [],
        'motions': [],
        'voices': [],
        'stories': main_story_ids,
        'storyIds': main_story_ids,
        'storyAvailable': True,
        'cgAvailable': False,
        'voiceAvailable': False,
        'collected': False,
        'isCollection': True,
    })
    other_cg_names = sorted(available_cg - {item['u'] for c in characters for item in c['cg']})[:60]
    other_cg = [{'file': f'media/cg/{u}.png', 'u': u, 'label': u, 'downloaded': False} for u in other_cg_names if u.startswith('bg') == False][:40]
    characters.append({
        'id': 'other',
        'name': '活动与特别剧情',
        'nameZh': '活动与特别剧情',
        'subtitle': 'イベント・スペシャルストーリー',
        'description': f'收录活动剧情、节日特别篇等共 {len(other_story_ids)} 组完整剧本。',
        'icon': characters[1]['icon'] if len(characters) > 1 else '',
        'iconId': characters[1]['iconId'] if len(characters) > 1 else '',
        'portraits': [],
        'cg': other_cg,
        'motions': [],
        'voices': [],
        'stories': other_story_ids,
        'storyIds': other_story_ids,
        'storyAvailable': True,
        'cgAvailable': True,
        'voiceAvailable': False,
        'collected': False,
        'isCollection': True,
    })

    library = {
        'version': 1,
        'characters': characters,
        'stories': index_stories,
        'skeletons': skeletons,
        'images': [],
        'audio': [],
        'stats': {
            'characters': len(characters),
            'stories': len(index_stories),
            'lines': total_lines,
            'adultGroups': adult_groups,
            'spineCharacters': len(available_spine),
            'videos': len(available_videos),
        },
    }

    icon_ids = sorted({str(c.get('Icon')) for c in char_rows if c.get('Icon')})
    icons_map = extract_icon_data_uris(cache / 'icon_item_i80.ab', icon_ids)
    icons_files = {f'media/icons/{k}.png': v for k, v in icons_map.items()}
    icons_payload = {'icons': icons_map, 'files': icons_files}

    print('[seed] 写出 index / stories / metadata / seed 包…', flush=True)
    files: dict[str, Any] = {
        'metadata/voice-map.json': {'voices': voices_map, 'se': se_map},
        'metadata/icons-data.json': icons_payload,
        'metadata/cg-map.json': load_cg_map(cache),
        'metadata/character-jp.json': {cid: char_ja[cid] for cid in char_ids},
        'library/index.json': library,
    }
    for sid, data in stories_files.items():
        files[f'library/stories/{sid}.json'] = data

    # Write working files for inspection / materialization
    write_json(out / 'build' / 'index.json', library)
    seed_payload = {'version': 1, 'game': 'stellar_affinity', 'files': files}
    raw = json.dumps(seed_payload, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    compressed = gzip.compress(raw, compresslevel=9, mtime=0)
    seed_dir = out / 'seed'
    seed_dir.mkdir(parents=True, exist_ok=True)
    (seed_dir / 'catalog.json.gz').write_bytes(compressed)

    # Also write library/index.json & stories for convenience if requested to materialize
    if args.materialize:
        mroot = Path(args.materialize) / 'stellar_affinity'
        for rel, data in files.items():
            write_json(mroot / rel, data)
        (mroot / 'project.json').write_text(
            json.dumps({'version': 1, 'id': 'stellar_affinity', 'adapter': 'stellar_affinity', 'name': '星欲コネクト'}, ensure_ascii=False),
            encoding='utf-8',
        )

    summary = {
        'rawSeedMB': round(len(raw) / 1048576, 2),
        'gzSeedMB': round(len(compressed) / 1048576, 2),
        'characters': len(characters),
        'spineCharacters': len(available_spine),
        'stories': len(index_stories),
        'mainStories': len(main_story_ids),
        'otherStories': len(other_story_ids),
        'totalLines': total_lines,
        'jaTextLines': ja_text_hits,
        'voiceLines': voice_line_count,
        'adultGroups': adult_groups,
        'videosAvailable': len(available_videos),
        'cgAvailable': len(available_cg),
        'iconsInSeed': len(icons_map),
        'voiceMapped': len(voices_map),
    }
    (out / 'build' / 'seed-summary.json').write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding='utf-8')
    print('[seed] SUMMARY', json.dumps(summary, ensure_ascii=False), flush=True)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
