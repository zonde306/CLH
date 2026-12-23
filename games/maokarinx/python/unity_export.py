"""UnityPy bridge for Maokarinx (魔王カリンちゃんＲＰＧ).

Reads one JSON request from stdin and writes one JSON response to stdout.
Supports: master data CSV extraction, text, image, audio and Spine export.
"""
import io
import json
import os
import re
import sys

import UnityPy
from PIL import Image

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding="utf-8")


def safe_name(value, fallback="item"):
    text = re.sub(r"[^0-9A-Za-z_.-]+", "_", str(value or "")).strip("._")
    return text[:120] or fallback


def get_text_asset(env, preferred=None):
    fallback = None
    for obj in env.objects:
        if obj.type.name != "TextAsset":
            continue
        data = obj.read()
        name = str(getattr(data, "m_Name", "") or "")
        script = data.m_Script
        if isinstance(script, bytes):
            script = script.decode("utf-8", errors="replace")
        else:
            script = str(script)
        if preferred and name == preferred:
            return name, script
        if fallback is None:
            fallback = (name, script)
    if fallback is None:
        raise ValueError("TextAsset not found")
    return fallback


def command_master(request):
    env = UnityPy.load(request["source"])
    files = {}
    for obj in env.objects:
        if obj.type.name != "TextAsset":
            continue
        data = obj.read()
        name = str(getattr(data, "m_Name", "") or "")
        if not name:
            continue
        script = data.m_Script
        if isinstance(script, bytes):
            script = script.decode("utf-8", errors="replace")
        else:
            script = str(script)
        files[name] = script
    if not files:
        raise ValueError("master CSV not found")
    return {"files": files}


def command_text(request):
    done = []
    for item in request.get("items", []):
        try:
            env = UnityPy.load(item["source"])
            name, text = get_text_asset(env, item.get("name") or "script")
            output = item["output"]
            os.makedirs(os.path.dirname(output), exist_ok=True)
            with open(output, "w", encoding="utf-8", newline="\n") as handle:
                handle.write(text)
            done.append({"id": item.get("id"), "file": output, "length": len(text), "name": name})
        except Exception as error:  # noqa: BLE001
            done.append({"id": item.get("id"), "error": str(error)})
    return {"items": done}


def load_image(obj):
    data = obj.read()
    return data, data.image


def texture_names(env):
    result = {}
    for obj in env.objects:
        if obj.type.name not in ("Texture2D", "Sprite"):
            continue
        try:
            data = obj.read()
            name = str(getattr(data, "m_Name", "") or "")
            if name:
                result.setdefault(name, []).append((obj.type.name, obj))
        except Exception:  # noqa: BLE001
            continue
    return result


def command_image(request):
    done = []
    for item in request.get("items", []):
        try:
            env = UnityPy.load(item["source"])
            wanted = str(item.get("name") or "").replace("\\", "/").split("/")[-1]
            wanted_noext = re.sub(r"\.[^.]+$", "", wanted)
            kind = item.get("kind") or "image"
            output = item["output"]
            os.makedirs(os.path.dirname(output), exist_ok=True)
            image = None
            texture_names_map = texture_names(env)
            candidates = []
            if wanted_noext:
                candidates.extend(texture_names_map.get(wanted_noext, []))
                candidates.extend(texture_names_map.get(wanted, []))
            if not candidates:
                for name, entries in texture_names_map.items():
                    if wanted_noext and (name.startswith(wanted_noext) or name.lower() == wanted_noext.lower()):
                        candidates.extend(entries)
            if not candidates:
                for name, entries in texture_names_map.items():
                    candidates.extend(entries)
            # Prefer Texture2D over Sprite for direct raw images.
            candidates.sort(key=lambda entry: 0 if entry[0] == "Texture2D" else 1)
            for _, obj in candidates:
                try:
                    data = obj.read()
                    image = data.image
                    if image is not None:
                        break
                except Exception:  # noqa: BLE001
                    continue
            if image is None:
                raise ValueError("texture/sprite not found: %s" % wanted)
            if kind == "body":
                # Body prefab: composite first available face overlay onto the body.
                body = image.convert("RGBA")
                faces = sorted(name for name in texture_names_map if name.startswith("face_"))
                for face_name in faces:
                    entries = texture_names_map.get(face_name, [])
                    for _, face_obj in entries:
                        try:
                            face = face_obj.read().image.convert("RGBA")
                            if face.width < body.width:
                                x = int((body.width - face.width) / 2)
                                y = int(body.height * 0.12)
                                body.paste(face, (x, y), face)
                                break
                        except Exception:  # noqa: BLE001
                            continue
                    if faces:
                        break
                image = body
            image.save(output)
            done.append({"id": item.get("id"), "file": output, "width": image.width, "height": image.height})
        except Exception as error:  # noqa: BLE001
            done.append({"id": item.get("id"), "error": str(error)})
    return {"items": done}


def command_audio(request):
    done = []
    for item in request.get("items", []):
        try:
            env = UnityPy.load(item["source"])
            wanted = str(item.get("name") or "").replace("\\", "/").split("/")[-1]
            wanted_noext = re.sub(r"\.[^.]+$", "", wanted)
            clips = []
            for obj in env.objects:
                if obj.type.name != "AudioClip":
                    continue
                try:
                    data = obj.read()
                    name = str(getattr(data, "m_Name", "") or "")
                    clips.append((name, data))
                except Exception:  # noqa: BLE001
                    continue
            if not clips:
                raise ValueError("AudioClip not found")
            chosen = None
            if wanted_noext:
                chosen = next((pair for pair in clips if pair[0] == wanted_noext), None)
            if chosen is None:
                chosen = clips[0]
            name, clip = chosen
            samples = clip.samples
            if not samples:
                raise ValueError("AudioClip has no samples")
            sample_name, payload = next(iter(samples.items()))
            extension = os.path.splitext(str(sample_name))[1].lstrip(".").lower() or "m4a"
            if extension not in ("m4a", "mp3", "ogg", "wav"):
                extension = "m4a"
            output = item.get("output")
            if not output:
                output = os.path.join(item["outputDir"], "%s.%s" % (safe_name(item.get("fileBase") or name or wanted_noext or "audio"), extension))
            os.makedirs(os.path.dirname(output), exist_ok=True)
            with open(output, "wb") as handle:
                handle.write(payload)
            done.append({"id": item.get("id"), "file": output, "name": name, "ext": extension, "size": len(payload)})
        except Exception as error:  # noqa: BLE001
            done.append({"id": item.get("id"), "error": str(error)})
    return {"items": done}



def command_spine(request):
    done = []
    for item in request.get("items", []):
        try:
            env = UnityPy.load(item["source"])
            texts = {}
            textures = {}
            for obj in env.objects:
                if obj.type.name == "TextAsset":
                    data = obj.read()
                    name = str(getattr(data, "m_Name", "") or "")
                    script = data.m_Script
                    if isinstance(script, bytes):
                        script = script.decode("utf-8", errors="replace")
                    texts[name] = str(script)
                elif obj.type.name == "Texture2D":
                    data = obj.read()
                    name = str(getattr(data, "m_Name", "") or "")
                    if name:
                        textures.setdefault(name, obj)
            skeleton_name = item.get("skeletonName") or "animation"
            atlas_name = item.get("atlasName") or "animation.atlas"
            skeleton_text = texts.get(skeleton_name)
            atlas_text = texts.get(atlas_name)
            if skeleton_text is None:
                skeleton_text = next((value for name, value in texts.items() if name == skeleton_name or name.startswith("animation") and not name.endswith(".atlas")), None)
            if atlas_text is None:
                atlas_text = next((value for name, value in texts.items() if name == atlas_name or name.endswith(".atlas")), None)
            if skeleton_text is None or atlas_text is None:
                raise ValueError("Spine skeleton or atlas TextAsset not found")
            skeleton = json.loads(skeleton_text)
            animations = list((skeleton.get("animations") or {}).keys())
            version = str((skeleton.get("skeleton") or {}).get("spine") or "")
            lines = atlas_text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
            pages = []
            for index, line in enumerate(lines[:-1]):
                value = line.strip()
                if re.search(r"\.(?:png|webp|jpg|jpeg)$", value, re.I) and lines[index + 1].strip().lower().startswith("size:"):
                    size_match = re.match(r"size:\s*(\d+)\s*,\s*(\d+)", lines[index + 1].strip(), re.I)
                    declared = (int(size_match.group(1)), int(size_match.group(2))) if size_match else None
                    pages.append((value, declared))
            if not pages:
                pages = [("animation.png", None)] if "animation" in textures else []
            output_dir = item["outputDir"]
            os.makedirs(output_dir, exist_ok=True)
            skeleton_file = os.path.join(output_dir, "skeleton.json")
            atlas_file = os.path.join(output_dir, "skeleton.atlas")
            with open(skeleton_file, "w", encoding="utf-8", newline="\n") as handle:
                handle.write(skeleton_text)
            with open(atlas_file, "w", encoding="utf-8", newline="\n") as handle:
                handle.write(atlas_text.replace("\r\n", "\n"))
            texture_files = []
            for page, declared_size in pages:
                page_name = safe_name(page, "page.png")
                stem = re.sub(r"\.[^.]+$", "", page)
                texture_obj = textures.get(stem) or textures.get(page)
                if texture_obj is None:
                    lower = stem.lower()
                    texture_obj = next((obj for name, obj in textures.items() if name.lower() == lower or name.lower().startswith(lower)), None)
                if texture_obj is None and len(pages) == 1:
                    texture_obj = textures.get("animation")
                if texture_obj is None:
                    raise ValueError("Spine texture not found: %s" % page)
                image = texture_obj.read().image
                if image is None:
                    raise ValueError("Spine texture is empty: %s" % page)
                if declared_size and tuple(image.size) != declared_size:
                    resampling = getattr(Image, "Resampling", Image)
                    image = image.resize(declared_size, resampling.LANCZOS)
                target = os.path.join(output_dir, page_name)
                image.save(target)
                texture_files.append(target)
            done.append({
                "id": item.get("id"), "file": skeleton_file, "atlas": atlas_file,
                "textures": texture_files, "animations": animations, "version": version,
                "width": skeleton.get("skeleton", {}).get("width"), "height": skeleton.get("skeleton", {}).get("height")
            })
        except Exception as error:  # noqa: BLE001
            done.append({"id": item.get("id"), "error": str(error)})
    return {"items": done}

def main():
    raw = sys.stdin.read()
    try:
        request = json.loads(raw) if raw.strip() else {}
    except json.JSONDecodeError as error:
        raise ValueError("invalid JSON request: %s" % error) from error
    command = request.get("command")
    if command == "master":
        result = command_master(request)
    elif command == "text":
        result = command_text(request)
    elif command == "image":
        result = command_image(request)
    elif command == "audio":
        result = command_audio(request)
    elif command == "spine":
        result = command_spine(request)
    else:
        raise ValueError("unknown command: %s" % command)
    sys.stdout.write(json.dumps(result, ensure_ascii=False, separators=(",", ":")))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:  # noqa: BLE001
        sys.stderr.write(str(error) + "\n")
        sys.exit(1)
