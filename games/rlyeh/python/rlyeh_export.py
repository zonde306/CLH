#!/usr/bin/env python3
"""rlyehshoujotai_x catalog/story/asset exporter for CLH.

Commands (JSON on stdin, JSON on stdout):
  catalog  {masterData, masterUnit, configChapter}
  extract  {root, items:[{type:'image'|'spine'|'audio'|'story', source, ...}]}
"""
from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path

import UnityPy

stdin_reconfigure = getattr(sys.stdin, "reconfigure", None)
stdout_reconfigure = getattr(sys.stdout, "reconfigure", None)
if callable(stdin_reconfigure):
    stdin_reconfigure(encoding="utf-8")
if callable(stdout_reconfigure):
    stdout_reconfigure(encoding="utf-8")


def load_env(path: str):
    try:
        with open(path, "rb") as handle:
            return UnityPy.load(handle.read())
    except Exception as error:
        raise ValueError(f"无法读取 Unity 资源 {path}: {error}") from error


def dec_int(value):
    if hasattr(value, "hiddenValue") and hasattr(value, "currentCryptoKey"):
        if isinstance(value.hiddenValue, int):
            return (value.hiddenValue - value.currentCryptoKey) ^ value.currentCryptoKey
        return value.hiddenValue
    return value


def dec_str(value):
    if value is None:
        return ""
    if hasattr(value, "hiddenChars"):
        chars = list(value.hiddenChars or [])
        key = [int(c) for c in (getattr(value, "cryptoKey", None) or []) if int(c)]
        if key:
            chars = [c ^ key[i % len(key)] for i, c in enumerate(chars)]
        return "".join(chr(c) for c in chars if c)
    if isinstance(value, str):
        return value
    return str(value)


def table(env, name: str):
    for obj in env.objects:
        if obj.type.name != "MonoBehaviour":
            continue
        data = obj.read()
        if getattr(data, "m_Name", "") == name:
            return data
    return None


def all_mb(env):
    for obj in env.objects:
        if obj.type.name == "MonoBehaviour":
            yield obj.read()


def safe_rel(value: str) -> str:
    value = str(value).replace("\\", "/")
    parts = [part for part in value.split("/") if part and part not in (".", "..")]
    return "/".join(parts)


def write_bytes(path: Path, data: bytes):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_bytes(data)
    os.replace(tmp, path)


def write_json(path: Path, data):
    write_bytes(path, json.dumps(data, ensure_ascii=False, indent=2).encode("utf-8"))


def grid_rows(sheet):
    rows = []
    if not getattr(sheet, "rows", None):
        return rows
    for row in sheet.rows:
        rows.append(list(getattr(row, "strings", []) or []))
    return rows


def header_map(header):
    return {name.strip(): index for index, name in enumerate(header) if name and name.strip()}


def cell(row, index):
    return row[index].strip() if index < len(row) and row[index] is not None else ""


def clean_text(value: str) -> str:
    value = re.sub(r"<interval=[^>]*>", "", value or "", flags=re.I)
    value = re.sub(r"<br\s*/?>", "\n", value, flags=re.I)
    value = re.sub(r"</?(?:color|b|i|size|ruby|rt)[^>]*>", "", value, flags=re.I)
    return value.strip()


def config_sheets(config):
    for mb in all_mb(config):
        if getattr(mb, "m_Name", "") != "config.chapter":
            continue
        for sheet in getattr(mb, "settingList", []) or []:
            yield sheet


def read_config_tables(config):
    result = {}
    for sheet in config_sheets(config):
        name = str(getattr(sheet, "name", ""))
        for key in ("cfg_texture", "cfg_sound", "cfg_character", "cfg_param", "cfg_layer", "cfg_particle"):
            if key in name:
                result[key] = grid_rows(sheet)
                break
    return result


def read_records(env, name):
    mb = table(env, name)
    if mb is None:
        return []
    return list(getattr(mb, "records", []) or [])


def record_dict(record):
    return {key: value for key, value in vars(record).items() if key != "__node__"}


def command_catalog(request):
    master_data = load_env(request["masterData"])
    master_unit = load_env(request["masterUnit"])
    config = load_env(request["configChapter"])

    # Unit master objects are stored as individual MonoBehaviour objects.
    units = {}
    for mb in all_mb(master_unit):
        unit_id = dec_int(getattr(mb, "id", None))
        resource = dec_int(getattr(mb, "resource", 0))
        if not isinstance(resource, int) or resource < 10000 or resource >= 20000:
            continue
        name = dec_str(getattr(mb, "charaName", ""))
        kana = dec_str(getattr(mb, "kana", ""))
        units[resource] = {
            "unitId": unit_id if isinstance(unit_id, int) else 0,
            "resource": resource,
            "name": name,
            "kana": kana,
            "rarityId": dec_int(getattr(mb, "rarityId", 0)),
            "picture": dec_int(getattr(mb, "picture", 0)),
            "classId": dec_int(getattr(mb, "classId", 0)),
        }

    rarity = {}
    for row in read_records(master_data, "unit_rarity"):
        data = record_dict(row)
        rarity[int(data.get("id", 0))] = str(data.get("name", ""))

    skins = {}
    for row in read_records(master_data, "unit_skin_data"):
        data = record_dict(row)
        card = int(data.get("unitCardId", 0))
        skin_id = int(data.get("skinId", 0))
        skins.setdefault(card, []).append({
            "skinId": skin_id,
            "name": str(data.get("name", "")),
            "sortPriority": int(data.get("sortPriority", 0) or 0),
        })

    voice_rows = []
    for row in read_records(master_data, "sound_voice_data"):
        data = record_dict(row)
        if int(data.get("category", 0) or 0) != 1:
            continue
        file_id = int(data.get("fileId", 0) or 0)
        if file_id <= 0:
            continue
        voice_rows.append({
            "id": int(data.get("id", 0) or 0),
            "fileId": file_id,
            "title": str(data.get("title", "")),
        })

    tables = read_config_tables(config)

    # cfg_param: display name -> character resource (label like ch10001).
    speaker_map = {}
    param_rows = tables.get("cfg_param", [])
    if param_rows:
        header = param_rows[0]
        h = header_map(header)
        label_idx = h.get("Label", 1)
        value_idx = h.get("Value", 3)
        for row in param_rows[1:]:
            label = cell(row, label_idx)
            value = cell(row, value_idx)
            if not label or label.startswith("//"):
                continue
            match = re.match(r"^ch(\d{5})$", label)
            if match and value:
                speaker_map[value] = match.group(1)
    for resource, unit in units.items():
        if unit["name"]:
            speaker_map.setdefault(unit["name"], str(resource))
        if unit["kana"]:
            speaker_map.setdefault(unit["kana"], str(resource))

    # Backgrounds and event CGs from cfg_texture.
    backgrounds = []
    cgs = []
    texture_rows = tables.get("cfg_texture", [])
    if texture_rows:
        h = header_map(texture_rows[0])
        label_idx = h.get("Label", 1)
        type_idx = h.get("Type", 2)
        file_idx = h.get("FileName", 3)
        for row in texture_rows[1:]:
            label = cell(row, label_idx)
            kind = cell(row, type_idx)
            filename = cell(row, file_idx)
            if not label or cell(row, 0) == "//" or label.startswith("//") or not filename:
                continue
            base = filename.rsplit("/", 1)[-1]
            base = base.rsplit(".", 1)[0]
            if kind == "Bg":
                logical = f"AdvScene/Texture/Bg/{base}"
                backgrounds.append({
                    "id": base,
                    "label": label,
                    "logical": logical,
                    "file": f"images/backgrounds/{base}.png",
                })
            elif kind == "Event":
                logical = f"AdvScene/Texture/Event/{filename.rsplit('.', 1)[0]}"
                cgs.append({
                    "id": base,
                    "label": label,
                    "logical": logical,
                    "file": f"images/cg/{base}.png",
                })

    # BGM / SE from cfg_sound.
    audio = []
    sound_rows = tables.get("cfg_sound", [])
    if sound_rows:
        h = header_map(sound_rows[0])
        label_idx = h.get("Label", 1)
        title_idx = h.get("Title", 2)
        type_idx = h.get("Type", 3)
        file_idx = h.get("FileName", 4)
        for row in sound_rows[1:]:
            label = cell(row, label_idx)
            kind = cell(row, type_idx)
            filename = cell(row, file_idx)
            if not label or cell(row, 0) == "//" or label.startswith("//") or not filename or kind not in ("Bgm", "Se"):
                continue
            base = filename.rsplit("/", 1)[-1].rsplit(".", 1)[0]
            group = "BGM" if kind == "Bgm" else "SE"
            folder = "bgm" if kind == "Bgm" else "se"
            audio.append({
                "id": f"{group}_{base}",
                "label": label,
                "title": cell(row, title_idx),
                "group": group,
                "logical": f"AdvScene/Sound/{group}/{base}",
                "file": f"audio/{folder}/{base}.m4a",
            })

    # Story tables.
    story_tables = [
        ("story_data_main", "main", "主线"),
        ("story_data_unit", "unit", "角色"),
        ("story_data_event", "event", "活动"),
        ("story_data_special_quest", "special", "特别任务"),
        ("story_data_other", "other", "其他"),
        ("story_data_rogue", "rogue", "Rogue"),
        ("story_data_bom", "bom", "BOM"),
        ("story_data_text_novel", "text_novel", "文本小说"),
    ]
    stories = []
    for table_name, category, category_label in story_tables:
        for row in read_records(master_data, table_name):
            data = record_dict(row)
            scenario = str(data.get("scenario_name", "") or "").strip()
            if not scenario:
                continue
            title = str(data.get("title", "") or "").strip()
            chapter = str(data.get("chapter_name", "") or "").strip()
            source_id = data.get("id", scenario)
            story_id = f"{category}:{source_id}"
            r18 = int(data.get("r18", 0) or 0)
            always = int(data.get("always", 0) or 0)
            role = None
            if category == "unit":
                match = re.match(r"^(\d{5})", scenario)
                role = match.group(1) if match else None
                if role not in {str(u) for u in units}:
                    role = "event"
            elif category == "main":
                role = "main"
            else:
                role = "event"
            tags = []
            if r18:
                tags.append("成人")
            stories.append({
                "id": story_id,
                "sourceId": str(source_id),
                "scenario": scenario,
                "title": title or scenario,
                "chapter": chapter,
                "category": category,
                "categoryLabel": category_label,
                "role": role,
                "r18": r18,
                "always": always,
                "tags": tags,
                "logical": f"AdvScene/ScenarioExcel/{scenario}.book",
                "file": f"stories/{category}/{source_id}.json",
            })

    # Unit characters.
    characters = []
    story_by_role = {}
    for story in stories:
        story_by_role.setdefault(story["role"], []).append(story["id"])

    for resource in sorted(units):
        unit = units[resource]
        card_skins = skins.get(unit["unitId"], [])
        skin_ids = sorted({0, *(int(s["skinId"]) for s in card_skins)})
        skin_names = {int(s["skinId"]): str(s["name"]) for s in card_skins}
        portraits = []
        for skin_id in skin_ids:
            if skin_id != 0 and skin_id not in skin_names:
                continue
            label = "通常" if skin_id == 0 else (skin_names.get(skin_id) or f"皮肤 {skin_id}")
            portraits.append({
                "phase": f"skin{skin_id}",
                "label": label,
                "skin": skin_id,
                "kind": "spine",
                "logical": f"AdvScene/Texture/Character/chr_talks/talk_{resource}_{skin_id}/talk_{resource}_{skin_id}",
                "chLogical": f"Character/ch_{resource}/ch_{resource}_{skin_id}",
                "iconLogical": f"Character/ch_{resource}/icon_{resource}_{skin_id}",
                "thumbLogical": f"Character/ch_{resource}/thumbnail_{resource}_{skin_id}",
                "iconFile": f"images/icons/icon_{resource}_{skin_id}.png",
                "thumbFile": f"images/thumbs/thumbnail_{resource}_{skin_id}.png",
                "model": f"talk_{resource}_{skin_id}",
                "file": f"spine/talk_{resource}_{skin_id}/skeleton.skel",
                "motionModel": f"ch_{resource}_{skin_id}",
                "motionFile": f"spine/ch_{resource}_{skin_id}/skeleton.json",
                "motionAtlas": f"spine/ch_{resource}_{skin_id}/skeleton.atlas",
            })
        voices = []
        for voice in voice_rows:
            file_id = voice["fileId"]
            name = f"vo_general_{resource}_{file_id:03d}"
            voices.append({
                "id": f"voice_{resource}_{file_id:03d}",
                "label": voice["title"] or f"语音 {file_id}",
                "group": "角色语音",
                "logical": f"AdvScene/Sound/Voice/Character/ch_{resource}/General/{name}",
                "file": f"audio/voice/ch_{resource}/{name}.m4a",
            })
        characters.append({
            "id": str(resource),
            "name": unit["name"] or str(resource),
            "nameAliases": [unit["kana"]] if unit["kana"] else [],
            "kind": "unit",
            "base": str(resource),
            "rarityId": unit["rarityId"],
            "rarityLabel": rarity.get(unit["rarityId"], ""),
            "iconLogical": f"Character/ch_{resource}/icon_{resource}_0",
            "iconFile": f"images/icons/icon_{resource}_0.png",
            "thumbLogical": f"Character/ch_{resource}/thumbnail_{resource}_0",
            "thumbFile": f"images/thumbs/thumbnail_{resource}_0.png",
            "portraits": portraits,
            "voices": voices,
            "cg": [],
            "storyIds": story_by_role.get(str(resource), []),
        })

    # Pseudo roles: main, event, gallery, audio.
    main_stories = story_by_role.get("main", [])
    event_stories = story_by_role.get("event", [])
    characters.append({
        "id": "main", "name": "主线剧情", "nameAliases": [], "kind": "main", "base": "main",
        "rarityId": None, "rarityLabel": "", "iconLogical": "", "iconFile": "", "thumbLogical": "", "thumbFile": "",
        "portraits": [], "voices": [], "cg": [], "storyIds": main_stories,
    })
    characters.append({
        "id": "event", "name": "活动剧情", "nameAliases": [], "kind": "event", "base": "event",
        "rarityId": None, "rarityLabel": "", "iconLogical": "", "iconFile": "", "thumbLogical": "", "thumbFile": "",
        "portraits": [], "voices": [], "cg": [], "storyIds": event_stories,
    })
    characters.append({
        "id": "gallery", "name": "CG 鉴赏", "nameAliases": [], "kind": "gallery", "base": "gallery",
        "rarityId": None, "rarityLabel": "", "iconLogical": "", "iconFile": "", "thumbLogical": "", "thumbFile": "",
        "portraits": [], "voices": [], "cg": [cg["id"] for cg in cgs], "storyIds": [],
    })
    audio_voices = [
        {"id": item["id"], "label": item["title"] or item["label"], "group": item["group"], "logical": item["logical"], "file": item["file"]}
        for item in audio
    ]
    characters.append({
        "id": "audio", "name": "音乐与音效", "nameAliases": [], "kind": "audio", "base": "audio",
        "rarityId": None, "rarityLabel": "", "iconLogical": "", "iconFile": "", "thumbLogical": "", "thumbFile": "",
        "portraits": [], "voices": audio_voices, "cg": [], "storyIds": [],
    })

    # R18 / special stage Spine prefabs from cfg_character.
    stage_models = {}
    character_rows = tables.get("cfg_character", [])
    if character_rows:
        h = header_map(character_rows[0])
        name_idx = h.get("CharacterName", 1)
        name_text_idx = h.get("NameText", 3)
        file_idx = h.get("FileName", 11)
        file_type_idx = h.get("FileType", 13)
        for row in character_rows[1:]:
            name = cell(row, name_idx)
            filename = cell(row, file_idx)
            file_type = cell(row, file_type_idx)
            if not name or not filename or file_type != "Custom" or "R18_" not in name:
                continue
            if cell(row, 0) == "//" or name.startswith("//"):
                continue
            model = filename.rsplit("/", 1)[-1].rsplit(".", 1)[0]
            match = re.search(r"<param=ch(\d{5})>", cell(row, name_text_idx)) or re.search(r"r18_(\d{5})", model)
            stage_models[name] = {
                "name": name,
                "id": model,
                "label": name,
                "logical": f"AdvScene/Texture/Character/{filename.rsplit('.', 1)[0]}",
                "file": f"spine/{model}/skeleton.skel",
                "atlas": f"spine/{model}/skeleton.atlas",
                "character": match.group(1) if match else None,
            }

    # Attach CG list to gallery and stage models to their characters.
    for character in characters:
        if character["id"] == "gallery":
            character["cg"] = [cg["id"] for cg in cgs]
        character["stageModels"] = [
            model for model in stage_models.values() if model.get("character") == character["id"]
        ]

    return {
        "generated": None,
        "speakerMap": speaker_map,
        "stageModels": stage_models,
        "rarities": [{"id": k, "label": v} for k, v in sorted(rarity.items(), key=lambda kv: kv[1]) if k and k != 1853849455],
        "characters": characters,
        "stories": stories,
        "backgrounds": backgrounds,
        "cgs": cgs,
        "audio": audio,
    }


def parse_book(source: str, meta: dict, speaker_map: dict, stage_models: dict | None = None):
    env = load_env(source)
    sheets = []
    for mb in all_mb(env):
        if hasattr(mb, "importGridList"):
            sheets.extend(list(getattr(mb, "importGridList", []) or []))

    steps = []
    stage = {}
    background = None
    cg = None
    bgm = None
    speakers = []
    refs = {"voices": [], "backgrounds": [], "cgs": [], "bgm": [], "se": [], "stageModels": []}

    def add_ref(kind, value):
        if value and value not in refs[kind]:
            refs[kind].append(value)

    for sheet in sheets:
        rows = grid_rows(sheet)
        if len(rows) < 2:
            continue
        h = header_map(rows[0])
        if "Command" not in h:
            continue
        c_cmd = h.get("Command", 1)
        c_arg1 = h.get("Arg1", 2)
        c_arg2 = h.get("Arg2", 3)
        c_arg3 = h.get("Arg3", 4)
        c_text = h.get("Text", 9)
        c_voice = h.get("Voice", 11)
        for row in rows[1:]:
            command = cell(row, c_cmd)
            arg1 = cell(row, c_arg1)
            arg2 = cell(row, c_arg2)
            arg3 = cell(row, c_arg3)
            text = clean_text(cell(row, c_text))
            voice = cell(row, c_voice)

            # Utage ADV: empty Command with Arg1/Arg2/Arg3 is a character staging row.
            is_stage_command = not command and arg1 and arg2 and arg3.startswith("layer_")
            if is_stage_command:
                slot = arg3
                stage[slot] = {"name": arg1, "expression": arg2, "slot": slot}
                if not text:
                    continue

            if command == "Bg":
                background = arg1 or None
                add_ref("backgrounds", background)
            elif command == "BgOff":
                background = None
            elif command == "BgEvent":
                cg = arg1 or None
                add_ref("cgs", cg)
            elif command == "BgEventOff":
                cg = None
            elif command == "Bgm":
                bgm = arg1 or None
                add_ref("bgm", bgm)
            elif command == "StopSound":
                if arg1.lower() == "bgm":
                    bgm = None
            elif command == "Se":
                add_ref("se", arg1 or None)
            elif command == "CharacterOff":
                if arg1:
                    for key in [k for k, v in stage.items() if v.get("name") == arg1]:
                        stage.pop(key, None)
                else:
                    stage.clear()

            if command and not text:
                continue
            if not text:
                continue

            speaker = arg1 if (not is_stage_command and arg1 and not arg3.startswith("layer_")) else None
            if is_stage_command:
                speaker = arg1
            # Command-less dialogue rows use Arg1 as speaker name; rows with a command
            # and text (rare) keep the command args out of the speaker field.
            if command and not is_stage_command:
                speaker = None
            speaker = speaker.strip() if isinstance(speaker, str) else None
            if speaker:
                if speaker not in speakers:
                    speakers.append(speaker)

            voice_logical = None
            if voice:
                voice_logical = voice if voice.startswith("AdvScene/") else f"AdvScene/Sound/Voice/{voice}"
                add_ref("voices", voice_logical)

            step = {
                "kind": "dialogue",
                "speaker": speaker,
                "speakerId": speaker_map.get(speaker) if speaker else None,
                "text": text,
                "expression": arg2 or None,
                "slot": arg3 if is_stage_command else None,
                "stage": [dict(v) for _, v in sorted(stage.items())],
                "background": background,
                "cg": cg,
                "bgm": bgm,
                "se": arg1 if command == "Se" else None,
                "voice": voice_logical,
                "voiceFile": None,
            }
            steps.append(step)

    # Resolve speaker IDs and stage models in stage snapshots too.
    stage_models = stage_models or {}
    for step in steps:
        for item in step.get("stage", []):
            name = item.get("name")
            speaker_id = speaker_map.get(name)
            item["speakerId"] = speaker_id
            stage_model = stage_models.get(name)
            if stage_model:
                item["model"] = stage_model.get("id")
                add_ref("stageModels", name)
            elif speaker_id:
                item["model"] = f"talk_{speaker_id}_0"
    return {
        "format": "rlyeh-story",
        "formatVersion": 1,
        "id": str(meta.get("id", "")),
        "scenario": meta.get("scenario"),
        "title": meta.get("title") or meta.get("scenario") or "",
        "chapter": meta.get("chapter", ""),
        "category": meta.get("category", ""),
        "categoryLabel": meta.get("categoryLabel", ""),
        "role": meta.get("role", ""),
        "r18": int(meta.get("r18", 0) or 0),
        "tags": meta.get("tags", []),
        "speakers": speakers,
        "steps": steps,
        "references": refs,
        "dialogue": sum(1 for step in steps if step.get("text")),
        "voiceTotal": len([step for step in steps if step.get("voice")]),
    }


def extract_image(item, root: Path):
    env = load_env(item["source"])
    textures = []
    for obj in env.objects:
        if obj.type.name == "Texture2D":
            try:
                data = obj.read()
                textures.append(data)
            except Exception:
                continue
    if not textures:
        raise ValueError("bundle contains no Texture2D")
    target = Path(item["output"]).stem.lower()
    chosen = next((tex for tex in textures if str(getattr(tex, "m_Name", "")).lower() == target), None)
    if chosen is None:
        chosen = max(textures, key=lambda tex: (getattr(tex, "m_Width", 0) or 0) * (getattr(tex, "m_Height", 0) or 0))
    image = chosen.image
    if image is None:
        raise ValueError("Texture2D has no decodable image")
    output = root / "library" / safe_rel(item["output"])
    output.parent.mkdir(parents=True, exist_ok=True)
    if image.mode not in ("RGBA", "RGB"):
        image = image.convert("RGBA")
    image.save(output)
    return {"file": safe_rel(item["output"]), "width": image.width, "height": image.height}


def extract_spine(item, root: Path):
    env = load_env(item["source"])
    output_dir = safe_rel(item.get("outputDir") or f"spine/{item.get('name', 'skeleton')}")
    skel = None
    skel_ext = ".skel"
    atlas = None
    textures = []
    for obj in env.objects:
        if obj.type.name == "TextAsset":
            try:
                data = obj.read()
            except Exception:
                continue
            name = str(getattr(data, "m_Name", ""))
            raw = getattr(data, "m_Script", b"")
            if isinstance(raw, str):
                raw = raw.encode("utf-8", "surrogateescape")
            if name.lower().endswith(".atlas"):
                atlas = raw
            elif name.lower().endswith(".skel"):
                skel = raw
                skel_ext = ".skel"
            elif name.lower().endswith(".json") or (skel is None and raw.lstrip().startswith(b"{")):
                skel = raw
                skel_ext = ".json"
        elif obj.type.name == "Texture2D":
            try:
                textures.append(obj.read())
            except Exception:
                continue
    if skel is None or atlas is None:
        raise ValueError("Spine bundle missing .skel or .atlas TextAsset")
    base = root / "library" / output_dir
    base.mkdir(parents=True, exist_ok=True)
    write_bytes(base / f"skeleton{skel_ext}", skel)
    write_bytes(base / "skeleton.atlas", atlas)
    pages = []
    for tex in textures:
        image = tex.image
        if image is None:
            continue
        name = str(getattr(tex, "m_Name", "") or "texture")
        if not name.lower().endswith(".png"):
            name += ".png"
        if image.mode not in ("RGBA", "RGB"):
            image = image.convert("RGBA")
        image.save(base / name)
        pages.append(name)
    animations = []
    if skel_ext == ".json":
        try:
            payload = json.loads(skel.decode("utf-8"))
            names = list((payload.get("animations") or {}).keys())
            animations = (["wait"] if "wait" in names else []) + [name for name in names if name != "wait"]
        except Exception:
            animations = []
    return {"file": f"{output_dir}/skeleton{skel_ext}", "atlas": f"{output_dir}/skeleton.atlas", "textures": pages, "animations": animations}


def extract_audio(item, root: Path):
    env = load_env(item["source"])
    clip = None
    for obj in env.objects:
        if obj.type.name == "AudioClip":
            try:
                clip = obj.read()
                break
            except Exception:
                continue
    if clip is None:
        raise ValueError("bundle contains no AudioClip")
    samples = getattr(clip, "samples", None) or {}
    if not samples:
        raise ValueError("AudioClip has no samples")
    name, data = next(iter(samples.items()))
    output = safe_rel(item["output"])
    # Keep the real extension from the AudioClip sample name (.m4a).
    ext = os.path.splitext(name)[1] or os.path.splitext(output)[1] or ".m4a"
    if not output.lower().endswith(ext.lower()):
        output = os.path.splitext(output)[0] + ext
    target = root / "library" / output
    write_bytes(target, bytes(data))
    return {"file": output, "bytes": len(data)}


def extract_story(item, root: Path):
    meta = item.get("meta") or {}
    story = parse_book(item["source"], meta, item.get("speakerMap") or {}, item.get("stageModels") or {})
    output = safe_rel(item.get("output") or meta.get("file") or f"stories/{story['role']}/{story['id']}.json")
    target = root / "library" / output
    write_json(target, story)
    return {"file": output, "story": story, "references": story["references"]}


def command_extract(request):
    root = Path(request["root"])
    results = []
    for item in request.get("items", []):
        kind = item.get("type")
        if kind == "image":
            results.append(extract_image(item, root))
        elif kind == "spine":
            results.append(extract_spine(item, root))
        elif kind == "audio":
            results.append(extract_audio(item, root))
        elif kind == "story":
            results.append(extract_story(item, root))
        else:
            raise ValueError(f"unknown extract item type: {kind}")
    return {"items": results}


def main():
    try:
        request = json.load(sys.stdin)
    except Exception as error:
        raise ValueError(f"无法解析输入 JSON: {error}") from error
    command = request.get("command")
    if command == "catalog":
        print(json.dumps(command_catalog(request), ensure_ascii=False))
    elif command == "extract":
        print(json.dumps(command_extract(request), ensure_ascii=False))
    else:
        raise SystemExit(f"unknown command: {command}")


if __name__ == "__main__":
    main()
