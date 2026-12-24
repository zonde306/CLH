import json
import os
import re
import sys
import xml.etree.ElementTree as ET

import numpy as np
import UnityPy
from PIL import Image

FACE_MAP = {
    "通常": "1",
    "笑顔": "2",
    "怒り": "3",
    "悲しみ": "4",
    "焦り": "5",
    "特殊1": "6",
    "特殊2": "7",
    "特殊3": "8",
    "特殊4": "9",
    "特殊5": "10",
}

SCREEN_EFFECTS = [
    "未指定", "溶暗_白幕", "溶明_白幕", "溶暗_黒幕", "溶明_黒幕", "フラッシュ", "フラッシュ2回",
    "画面シェイク", "速い画面揺れ", "光エフェクト", "回想ON", "回想OFF", "グレースケールON", "グレースケールOFF",
]

DIALOG_KEYS = [
    ("next_id", "n"),
    ("text", "t"),
    ("name", "nm"),
    ("hero_group_id", "hg"),
    ("pic_face", "f"),
    ("pic_pos", "p"),
    ("voice", "v"),
    ("voice_pack", "vp"),
    ("background", "bg"),
    ("bgm", "bgm"),
    ("pic_action", "act"),
    ("screen_effect", "sc"),
]


def safe_name(value, fallback="item"):
    text = str(value or "").strip()
    text = re.sub(r"[\\/:*?\"<>|\x00-\x1f]+", "_", text)
    text = text.strip(". ")[:120]
    return text or fallback


def text_of(asset):
    script = asset.m_Script
    if isinstance(script, bytes):
        return script.decode("utf-8-sig", errors="replace")
    return str(script or "").lstrip("\ufeff")


def xml_rows(text, tag):
    rows = []
    try:
        root = ET.fromstring(text)
    except Exception:
        return rows
    for elem in root:
        if elem.tag != tag:
            continue
        attrs = elem.attrib
        if "id" not in attrs and tag in ("herobook", "favor", "cg_pic", "reviewstory"):
            continue
        if tag == "skin_setting" and not (attrs.get("group_id") or "").strip():
            continue
        row = {}
        for key, value in attrs.items():
            if value is None:
                continue
            cleaned = value.strip() if key in ("id", "hero_id", "group_id", "next_id", "dialog_id") else value
            if cleaned != "":
                row[key] = cleaned
        rows.append(row)
    return rows


def write_json_file(path, data):
    parent = os.path.dirname(path)
    try:
        os.makedirs(parent, exist_ok=True)
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8", newline="\n") as handle:
            json.dump(data, handle, ensure_ascii=False, separators=(",", ":"))
        os.replace(tmp, path)
    except OSError as error:
        raise RuntimeError("write json failed (%s): %s" % (path, error)) from error


def face_index(raw, fallback="1"):
    text = str(raw or "").strip()
    if not text:
        return fallback
    if text in FACE_MAP:
        return FACE_MAP[text]
    if text.isdigit() and 1 <= int(text) <= 10:
        return str(int(text))
    return fallback


def pos_index(raw):
    text = str(raw or "").strip()
    if text in ("左", "1"):
        return -1
    if text in ("右", "3"):
        return 1
    return 0


def clean_text(value):
    text = str(value or "")
    text = re.sub(r"<br\s*/?>", "\n", text, flags=re.I)
    text = re.sub(r"<[^>]+>", "", text)
    text = text.replace("\\n", "\n").replace("\r\n", "\n").replace("\r", "\n")
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def speaker_name(raw):
    name = str(raw or "").strip()
    if name in ("-", "－", "―", "—", "――", "ー", "なし"):
        return ""
    return name


def effect_name(raw):
    text = str(raw or "").strip()
    if not text or text in ("0", "未指定"):
        return ""
    if text.isdigit():
        idx = int(text)
        return SCREEN_EFFECTS[idx] if 1 <= idx < len(SCREEN_EFFECTS) else ""
    return text


def walk_chain(start_id, index, max_steps=50000):
    cur = str(start_id or "").strip()
    visited = set()
    active = []
    cur_bg = ""
    cur_bgm = ""
    cur_pack = ""
    steps = []
    voice_refs = {}
    bgm_ids = set()
    bg_ids = set()
    cast = set()
    while cur and cur in index and cur not in visited and len(visited) < max_steps:
        visited.add(cur)
        row = index.get(cur) or {}
        nxt = str(row.get("n") or "").strip()
        act = str(row.get("act") or "").strip()
        if act == "立ち絵全消え":
            active = []

        bg_raw = str(row.get("bg") or "").strip()
        if bg_raw and bg_raw.lower() not in ("non", "none", "off") and bg_raw != cur_bg:
            cur_bg = bg_raw
            if cur_bg.lower().startswith("bg_") and active:
                active = []
            bg_ids.add(cur_bg)

        hg = str(row.get("hg") or "").strip()
        f_raw = str(row.get("f") or "").strip()
        if hg and hg.lower() not in ("non", "none"):
            pos_val = pos_index(row.get("p"))
            found = None
            for entry in active:
                if entry["code"] == hg:
                    found = entry
                    break
            face_str = face_index(f_raw, found["face"] if found else "1")
            if found is not None:
                found["face"] = face_str
                found["pos"] = pos_val
            else:
                active.append({"code": hg, "face": face_str, "pos": pos_val})
                if len(active) > 4:
                    active.pop(0)
            cast.add(hg)

        vp_raw = str(row.get("vp") or "").strip()
        if vp_raw:
            cur_pack = vp_raw
        voice_raw = str(row.get("v") or "").strip()
        if voice_raw and cur_pack:
            voice_refs.setdefault(cur_pack, [])
            if voice_raw not in voice_refs[cur_pack]:
                voice_refs[cur_pack].append(voice_raw)

        bgm_raw = str(row.get("bgm") or "").strip()
        if bgm_raw:
            if bgm_raw.lower() in ("non", "none", "stop", "off", "停止", "bgmoff"):
                cur_bgm = ""
            else:
                cur_bgm = bgm_raw
                bgm_ids.add(cur_bgm)

        text = clean_text(row.get("t"))
        if text:
            speaker = speaker_name(row.get("nm"))
            eff = effect_name(row.get("sc"))
            if act == "溶明溶暗" and not eff:
                eff = "溶明溶暗"
            stage = [
                {"code": e["code"], "face": e["face"], "pos": e["pos"]}
                for e in sorted(active, key=lambda item: item["pos"])
            ]
            step = {
                "speaker": speaker,
                "text": text,
                "stage": stage,
            }
            if cur_bg:
                step["background"] = cur_bg
            if cur_bgm:
                step["bgm"] = cur_bgm
            if voice_raw and cur_pack:
                step["voice"] = voice_raw
                step["voicePack"] = cur_pack
            if eff:
                step["effect"] = eff
            steps.append(step)
        cur = nxt

    complete = cur == "" or cur not in index
    return {
        "startId": str(start_id),
        "steps": steps,
        "dialogue": sum(1 for s in steps if s["speaker"]),
        "complete": complete,
        "truncated": len(visited) >= max_steps,
        "voiceRefs": voice_refs,
        "bgmIds": sorted(bgm_ids),
        "bgIds": sorted(bg_ids),
        "cast": sorted(cast),
    }


def read_json_file(path, fallback=None):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, ValueError):
        return fallback


def command_tables(request):
    cache_dir = request["cacheDir"]
    env = UnityPy.load(request["source"])
    texts = {}
    for obj in env.objects:
        if obj.type.name != "TextAsset":
            continue
        data = obj.read()
        texts[str(data.m_Name or "")] = text_of(data)

    dialog_index = {}
    for name, text in texts.items():
        if not name.startswith("easy_dialog"):
            continue
        try:
            root = ET.fromstring(text)
        except Exception:
            continue
        for elem in root:
            attrs = elem.attrib
            row_id = (attrs.get("id") or "").strip()
            if not row_id:
                continue
            row = {}
            for src, dst in DIALOG_KEYS:
                value = attrs.get(src)
                if value:
                    if dst in ("hg", "n"):
                        value = value.strip()
                    if value:
                        row[dst] = value
            dialog_index[row_id] = row

    write_json_file(os.path.join(cache_dir, "dialog-index.json"), dialog_index)

    herobook = xml_rows(texts.get("herobook", ""), "herobook")
    favor = xml_rows(texts.get("favor", ""), "favor")
    cg_pic = xml_rows(texts.get("cg_pic", ""), "cg_pic")
    reviewstory = xml_rows(texts.get("reviewstory", ""), "reviewstory")
    skin_setting = xml_rows(texts.get("skin_setting", ""), "skin_setting")

    hero_names = {}
    hero_rows = xml_rows(texts.get("hero", ""), "hero")
    for row in hero_rows:
        gid = (row.get("group_id") or "").strip()
        nm = (row.get("name") or "").strip()
        if gid and nm and gid not in hero_names:
            hero_names[gid] = nm
    for row in herobook:
        gid = (row.get("id") or "").strip()
        nm = (row.get("name") or "").strip()
        if gid and nm:
            hero_names[gid] = nm

    tables = {
        "herobook": herobook,
        "favor": favor,
        "cg_pic": cg_pic,
        "reviewstory": reviewstory,
        "skin_setting": skin_setting,
    }
    write_json_file(os.path.join(cache_dir, "tables.json"), {"tables": tables, "hero_names": hero_names})

    herobook_ids = {(r.get("id") or "").strip() for r in herobook}
    role_chains = {}

    def add_role_chain(owner, chain_key, start_id, title, category, category_label, tags=None, cg_names=None):
        if not owner or str(start_id or "").strip() not in dialog_index:
            return False
        walked = walk_chain(start_id, dialog_index)
        if not walked["steps"]:
            return False
        entry = {
            "key": chain_key,
            "owner": owner,
            "startId": walked["startId"],
            "title": title,
            "category": category,
            "categoryLabel": category_label,
            "tags": tags or [category_label],
            "steps": walked["steps"],
            "dialogue": walked["dialogue"],
            "complete": walked["complete"],
            "voiceRefs": walked["voiceRefs"],
            "bgmIds": walked["bgmIds"],
            "bgIds": walked["bgIds"],
            "cast": walked["cast"],
        }
        if cg_names:
            entry["cgNames"] = cg_names
        bucket = role_chains.setdefault(owner, [])
        if any(item["key"] == chain_key for item in bucket):
            return True
        bucket.append(entry)
        return True

    cg_by_role = {}
    for row in cg_pic:
        page = (row.get("page") or "").strip()
        cid = (row.get("id") or "").strip()
        if page not in ("角色", "SKIN") or not cid:
            continue
        names = []
        for key, val in row.items():
            if key.startswith("cg_pic") and val and "/" in val:
                for part in val.split("/"):
                    part = part.strip()
                    if part:
                        names.append(part)
            elif key.startswith("cg_pic") and val and key[6:].isdigit() and int(key[6:]) <= 12:
                part = val.strip()
                if part.startswith("cg_"):
                    names.append(part)
        cg_by_role.setdefault(cid, [])
        for nm in names:
            if nm not in cg_by_role[cid]:
                cg_by_role[cid].append(nm)

    for row in favor:
        hero_id = (row.get("hero_id") or "").strip()
        if not hero_id or hero_id not in herobook_ids:
            continue
        cname = hero_names.get(hero_id, hero_id)
        for n in range(1, 11):
            start = (row.get("favor_dialog%d" % n) or "").strip()
            if start:
                add_role_chain(hero_id, "bond-%s-%d" % (hero_id, n), start, "%s 好感度 %d" % (cname, n), "bond", "好感度")
        for n in range(1, 4):
            start = (row.get("memory%d" % n) or "").strip()
            if start:
                cgs = []
                mcg = (row.get("memo_cg%d" % n) or "").strip()
                if mcg:
                    cgs = [x.strip() for x in mcg.split("/") if x.strip()]
                add_role_chain(
                    hero_id, "memory-%s-%d" % (hero_id, n), start, "%s 回忆 %d" % (cname, n),
                    "memory", "角色回忆", ["角色回忆"], cgs,
                )

    skins_attached = 0
    for row in skin_setting:
        group_id = (row.get("group_id") or "").strip()
        if not group_id:
            continue
        use_ids = [u.strip() for u in (row.get("use_hero_id") or "").split("/") if u.strip()]
        owner = next((u for u in use_ids if u in herobook_ids), use_ids[0] if use_ids else "")
        if not owner or owner not in herobook_ids:
            continue
        skin_name = (row.get("skin_name") or "皮肤").strip()
        added = False
        for n in (1, 2):
            start = (row.get("h_dialog%d" % n) or "").strip()
            if start:
                added |= add_role_chain(
                    owner, "skin-h-%s-%d" % (group_id, n), start, "%s H%d" % (skin_name, n),
                    "skin-h", "皮肤 H 剧情", ["皮肤剧情", skin_name],
                )
        for n in (1, 2, 3, 4):
            start = (row.get("favor_dialog%d" % n) or "").strip()
            title = (row.get("favor_title%d" % n) or "").strip() or ("%s 好感 %d" % (skin_name, n))
            if start:
                added |= add_role_chain(
                    owner, "skin-f-%s-%d" % (group_id, n), start, title,
                    "skin", "皮肤剧情", ["皮肤剧情", skin_name],
                )
        if added:
            skins_attached += 1

    for owner, chains in role_chains.items():
        chains.sort(key=lambda item: item["key"])
        write_json_file(os.path.join(cache_dir, "chains", "role_%s.json" % safe_name(owner)), {"owner": owner, "chains": chains})

    review = []
    seen_review = set()
    for row in reviewstory:
        start = (row.get("dialog_id") or "").strip()
        if not start or start in seen_review or start not in dialog_index:
            continue
        seen_review.add(start)
        rtype = (row.get("type") or "剧情").strip() or "剧情"
        chapter_name = (row.get("chapter_name") or "").strip()
        name = (row.get("name") or "").strip()
        title = " - ".join(x for x in (chapter_name, name) if x) or ("剧情 %s" % start)
        walked = walk_chain(start, dialog_index)
        if not walked["steps"]:
            continue
        review.append({
            "key": "review-%s" % start,
            "owner": "main",
            "startId": walked["startId"],
            "title": title,
            "category": rtype,
            "categoryLabel": rtype,
            "tags": [t for t in (rtype, chapter_name) if t][:2],
            "steps": walked["steps"],
            "dialogue": walked["dialogue"],
            "complete": walked["complete"],
            "voiceRefs": walked["voiceRefs"],
            "bgmIds": walked["bgmIds"],
            "bgIds": walked["bgIds"],
            "cast": walked["cast"],
        })
    shard_count = 8
    per_shard = max(1, (len(review) + shard_count - 1) // shard_count)
    for i in range(shard_count):
        write_json_file(os.path.join(cache_dir, "chains", "review_%d.json" % i), {
            "owner": "main", "chains": review[i * per_shard:(i + 1) * per_shard],
        })

    def summarize(chain):
        item = {k: v for k, v in chain.items() if k not in ("steps", "voiceRefs")}
        item["voicePacks"] = sorted(chain.get("voiceRefs") or {})
        return item

    write_json_file(os.path.join(cache_dir, "chains-summary.json"), {
        "roles": {owner: [summarize(c) for c in chains] for owner, chains in role_chains.items()},
        "review": [summarize(c) for c in review],
    })

    return {
        "dialogCount": len(dialog_index),
        "herobookCount": len(herobook),
        "favorCount": len(favor),
        "reviewstoryCount": len(reviewstory),
        "reviewBuilt": len(review),
        "rolesWithChains": len(role_chains),
        "roleChains": sum(len(v) for v in role_chains.values()),
        "skinsAttached": skins_attached,
    }


def ring_mask(shape, width=4, step=2):
    h, w = shape
    yy, xx = np.meshgrid(np.arange(h), np.arange(w), indexing="ij")
    mask = (
        (yy < width) | (yy >= h - width) | (xx < width) | (xx >= w - width)
    ) & ((yy % step) == 0) & ((xx % step) == 0)
    return mask


def corr_map(band, tmpl):
    h_b, w_b = band.shape
    h_t, w_t = tmpl.shape
    fh = 1 << (h_b + h_t - 2).bit_length()
    fw = 1 << (w_b + w_t - 1).bit_length()
    spec = (fh, fw)
    prod = np.fft.rfft2(band, s=spec) * np.conj(np.fft.rfft2(tmpl, s=spec))
    conv = np.fft.irfft2(prod, s=spec)
    return conv[:h_b - h_t + 1, :w_b - w_t + 1]


def ring_mse_map(body_rgb, face_rgb):
    h, w = face_rgb.shape[:2]
    mask = ring_mask((h, w), width=4, step=2).astype(np.float32)
    cnt = float(mask.sum()) or 1.0
    h, w = face_rgb.shape[:2]
    bh, bw = body_rgb.shape[:2]
    out = np.zeros((max(1, bh - h + 1), max(1, bw - w + 1)), dtype=np.float64)
    for c in range(3):
        bm = body_rgb[:, :, c]
        fc = np.where(mask > 0, face_rgb[:, :, c], 0.0)
        out += (corr_map(bm * bm, mask) - 2.0 * corr_map(bm, fc) + corr_map(np.ones_like(bm), fc * fc)) / cnt
    return out / 3.0


def local_ring_mse(body_rgb, face_rgb, cx, cy, radius=10, width=3, step=4):
    h, w = face_rgb.shape[:2]
    bh, bw = body_rgb.shape[:2]
    mask = ring_mask((h, w), width=width, step=step)
    ys, xs = np.nonzero(mask)
    pts = face_rgb[ys, xs]
    best_err = float("inf")
    best_xy = (max(0, min(bw - w, cx)), max(0, min(bh - h, cy)))
    for y in range(max(0, cy - radius), min(bh - h, cy + radius) + 1):
        for x in range(max(0, cx - radius), min(bw - w, cx + radius) + 1):
            sub = body_rgb[y:y + h, x:x + w][ys, xs]
            err = float(((sub - pts) ** 2).mean())
            if err < best_err:
                best_err = err
                best_xy = (x, y)
    return best_xy, best_err


def find_face_pos(body_rgb, face_rgb):
    bh, bw = body_rgb.shape[:2]
    fh, fw = face_rgb.shape[:2]
    if fh >= bh or fw >= bw:
        return max(0, (bw - fw) // 2), max(0, (bh - fh) // 5)
    mse = ring_mse_map(body_rgb, face_rgb)
    iy, ix = np.unravel_index(int(np.argmin(mse)), mse.shape)
    return int(ix), int(iy)


def command_portraits(request):
    results = []
    for item in request.get("items", []):
        try:
            env = UnityPy.load(item["source"])
            out_dir = item["outputDir"]
            body = None
            overlays = {}
            for obj in env.objects:
                if obj.type.name != "Sprite":
                    continue
                data = obj.read()
                name = str(data.m_Name or "").strip()
                if name.lower() == "body":
                    if body is None:
                        body = data.image.convert("RGBA")
                elif name.isdigit():
                    num = int(name)
                    if 2 <= num <= 99:
                        image = data.image.convert("RGBA")
                        if min(image.size) >= 8 and num not in overlays:
                            overlays[num] = image
            if body is None:
                raise ValueError("body sprite not found")
            try:
                os.makedirs(out_dir, exist_ok=True)
            except OSError as error:
                raise RuntimeError("mkdir failed: %s" % error) from error

            body_arr = np.asarray(body, dtype=np.float32)[:, :, :3]
            faces = {"1": "face-1.png"}
            positions = {}
            body.save(os.path.join(out_dir, "face-1.png"))

            face_nums = sorted(overlays)
            anchor = None
            for num in face_nums:
                image = overlays[num]
                face_arr = np.asarray(image, dtype=np.float32)[:, :, :3]
                if anchor is None:
                    px, py = find_face_pos(body_arr, face_arr)
                else:
                    (px, py), err = local_ring_mse(body_arr, face_arr, anchor[0], anchor[1], radius=10)
                    if err > 1500:
                        px, py = find_face_pos(body_arr, face_arr)
                positions[str(num)] = [px, py]
                if anchor is None:
                    anchor = (px, py)
                composed = body.copy()
                composed.alpha_composite(image, (px, py))
                fname = "face-%d.png" % num
                composed.save(os.path.join(out_dir, fname))
                faces[str(num)] = fname

            if anchor is not None and face_nums:
                fw, fh = overlays[face_nums[0]].size
                side = min(max(160, int(fw * 2.3)), body.width, body.height)
                cx = anchor[0] + fw // 2
                cy = anchor[1] + fh // 2
                ix = min(max(0, cx - side // 2), max(0, body.width - side))
                iy = min(max(0, cy - side // 2), max(0, body.height - side))
                icon = body.crop((ix, iy, ix + side, iy + side))
            else:
                side = min(body.width, body.height)
                icon = body.crop((0, 0, side, side))
            icon = icon.resize((256, 256), Image.Resampling.LANCZOS)
            icon.save(os.path.join(out_dir, "icon.png"))
            results.append({"id": item.get("id"), "faces": faces, "icon": "icon.png", "positions": positions})
        except Exception as error:  # noqa: BLE001
            results.append({"id": item.get("id"), "error": str(error)})
    return {"items": results}


def command_images(request):
    results = []
    for item in request.get("items", []):
        try:
            env = UnityPy.load(item["source"])
            out_dir = item["outputDir"]
            image = None
            best_area = 0
            for obj in env.objects:
                if obj.type.name != "Texture2D":
                    continue
                data = obj.read()
                if data.m_Width < 16 or data.m_Height < 16:
                    continue
                area = data.m_Width * data.m_Height
                if area > best_area:
                    best_area = area
                    image = data.image
            if image is None:
                for obj in env.objects:
                    if obj.type.name == "Sprite":
                        image = obj.read().image
                        if image.width >= 16:
                            break
            if image is None:
                raise ValueError("image texture not found")
            if image.mode != "RGB":
                rgba = image.convert("RGBA")
                bg = Image.new("RGB", rgba.size, color=0)
                bg.paste(rgba, mask=rgba.split()[3])
                image = bg
            try:
                os.makedirs(out_dir, exist_ok=True)
            except OSError as error:
                raise RuntimeError("mkdir failed: %s" % error) from error
            fname = "%s.jpg" % safe_name(item.get("name") or item.get("id"), "image")
            target = os.path.join(out_dir, fname)
            image.save(target, format="JPEG", quality=92)
            results.append({"id": item.get("id"), "file": fname, "width": image.width, "height": image.height})
        except Exception as error:  # noqa: BLE001
            results.append({"id": item.get("id"), "error": str(error)})
    return {"items": results}


def command_audio(request):
    results = []
    for item in request.get("items", []):
        try:
            env = UnityPy.load(item["source"])
            out_dir = item["outputDir"]
            clips_filter = item.get("clips")
            clips_set = set(clips_filter) if isinstance(clips_filter, list) else None
            try:
                os.makedirs(out_dir, exist_ok=True)
            except OSError as error:
                raise RuntimeError("mkdir failed: %s" % error) from error
            files = []
            seen = set()
            for obj in env.objects:
                if obj.type.name != "AudioClip":
                    continue
                data = obj.read()
                cname = str(data.m_Name or "").strip()
                if clips_set is not None and cname not in clips_set:
                    continue
                samples = data.samples or {}
                for key, raw in samples.items():
                    ext = os.path.splitext(str(key))[1] or ".m4a"
                    base = safe_name(cname, "audio")
                    fname = "%s%s" % (base, ext)
                    if fname in seen:
                        continue
                    seen.add(fname)
                    target = os.path.join(out_dir, fname)
                    if not os.path.exists(target):
                        try:
                            with open(target, "wb") as handle:
                                handle.write(raw)
                        except OSError as error:
                            raise RuntimeError("write audio failed: %s" % error) from error
                    files.append({"name": cname, "file": fname})
            results.append({"id": item.get("id"), "files": files})
        except Exception as error:  # noqa: BLE001
            results.append({"id": item.get("id"), "error": str(error)})
    return {"items": results}


def main():
    try:
        request = json.loads(sys.stdin.read() or "{}")
    except (ValueError, OSError) as error:
        raise RuntimeError("invalid JSON request: %s" % error) from error
    cmd = request.get("command")
    if cmd == "tables":
        out = command_tables(request)
    elif cmd == "portraits":
        out = command_portraits(request)
    elif cmd == "images":
        out = command_images(request)
    elif cmd == "audio":
        out = command_audio(request)
    else:
        raise RuntimeError("unknown command: %s" % cmd)
    sys.stdout.write(json.dumps(out, ensure_ascii=False))


if __name__ == "__main__":
    main()
