"""UnityPy bridge for Iris Mysteria! R asset bundles.

Reads one JSON request from stdin and writes one JSON response to stdout.
All paths in requests are absolute paths inside the project data directory.
"""
import io
import json
import os
import re
import sys

import UnityPy

AAC_KEYCODE = 62049655719861786


def parse_setting(text):
    result = {}
    for line in str(text or "").splitlines():
        match = re.match(r"^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([-0-9.]+)\s*,\s*([-0-9.]+)", line)
        if match:
            result[match.group(1)] = (float(match.group(2)), float(match.group(3)))
    return result


def decrypt_aac(data, keycode=AAC_KEYCODE):
    k0 = ((4 * (keycode & 0xFFF)) | 1) & 0xFFFF
    k1 = ((2 * ((keycode >> 12) & 0x1FFF)) | 1) & 0xFFFF
    k2 = ((4 * ((keycode >> 25) & 0x1FFF)) | 1) & 0xFFFF
    k3 = ((2 * ((keycode >> 38) & 0x3FFF)) | 1) & 0xFFFF
    key = (k0 ^ k1, k1 ^ k2, k2 ^ k3, (~k3) & 0xFFFF)
    seed0 = (~key[3]) & 0xFFFF
    seed1 = (seed0 ^ key[2]) & 0xFFFF
    seed2 = (seed1 ^ key[1]) & 0xFFFF
    seed3 = (seed2 ^ key[0]) & 0xFFFF
    xor_value = add_value = ((2 * seed0) | 1) & 0xFFFF
    mul_value = ((4 * seed2) | 1) & 0xFFFF
    output = bytearray(data)
    state = xor_value
    offset = 0
    while offset < len(output):
        next_mul = (4 * seed2) + (seed3 * (mul_value & 0xFFFC))
        next_add = (2 * seed0) + (seed1 * (add_value & 0xFFFE))
        mul_value = ((next_mul & 0xFFFD) | 1) & 0xFFFF
        add_value = ((next_add & 0xFFFF) | 1) & 0xFFFF
        count = min(len(output) - offset, 0x10000)
        for index in range(count):
            state = (state * mul_value + add_value) & 0xFFFF
            output[offset + index] ^= (state >> 8) & 0xFF
        offset += 0x10000
    return bytes(output)


def command_voices(request):
    import importlib

    cridecoder = importlib.import_module("cridecoder")

    done = []
    for item in request.get("items", []):
        try:
            with open(item["source"], "rb") as handle:
                acb = handle.read()
            wanted = set(item.get("names") or [])
            out_dir = item["outputDir"]
            os.makedirs(out_dir, exist_ok=True)
            entries = cridecoder.decode_acb_to_wav_bytes(acb, key=0)
            files = []
            for entry in entries:
                name = str(entry.get("name") or "")
                if not name or (wanted and name not in wanted):
                    continue
                data = entry.get("data") or b""
                extension = str(entry.get("extension") or "").lower()
                if extension == "m4a":
                    data = decrypt_aac(data)
                    extension = "m4a"
                elif extension not in ("m4a", "mp3", "ogg", "wav"):
                    continue
                file_name = "%s.%s" % (safe_name(name, "voice"), extension)
                with open(os.path.join(out_dir, file_name), "wb") as handle:
                    handle.write(data)
                files.append({"name": name, "file": file_name, "size": len(data)})
            done.append({"id": item.get("id"), "files": files})
        except Exception as error:  # noqa: BLE001 - report per-item failures
            done.append({"id": item.get("id"), "error": str(error)})
    return {"items": done}

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding="utf-8")


def safe_name(value, fallback="item"):
    text = re.sub(r"[^0-9A-Za-z_.-]+", "_", str(value or "")).strip("._")
    return text[:120] or fallback


def text_asset(path):
    env = UnityPy.load(path)
    for obj in env.objects:
        if obj.type.name == "TextAsset":
            data = obj.read()
            script = data.m_Script
            if isinstance(script, bytes):
                return script.decode("utf-8", errors="replace")
            return str(script)
    raise ValueError("TextAsset not found")


def command_catalog(request):
    env = UnityPy.load(request["source"])
    for obj in env.objects:
        if obj.type.name != "AssetBundleManifest":
            continue
        manifest = obj.read()
        index = {name: i for i, name in manifest.AssetBundleNames}
        infos = {i: info for i, info in manifest.AssetBundleInfos}
        bundles = {}
        for name, i in index.items():
            info = infos.get(i)
            if info is None:
                continue
            h = info.AssetBundleHash
            bundles[str(name)] = bytes(getattr(h, "bytes_%d_" % k) for k in range(16)).hex()
        return {"bundles": bundles}
    raise ValueError("AssetBundleManifest not found")


def command_scenario(request):
    done = []
    for item in request.get("items", []):
        try:
            source = item["source"]
            output = item["output"]
            text = text_asset(source)
            os.makedirs(os.path.dirname(output), exist_ok=True)
            with open(output, "w", encoding="utf-8", newline="\n") as handle:
                handle.write(text)
            done.append({"id": item.get("id"), "file": output, "length": len(text)})
        except Exception as error:  # noqa: BLE001 - report per-item failures
            done.append({"id": item.get("id"), "error": str(error)})
    return {"items": done}


def command_export(request):
    results = []
    for item in request.get("items", []):
        try:
            kind = item.get("kind")
            env = UnityPy.load(item["source"])
            out_dir = item["outputDir"]
            os.makedirs(out_dir, exist_ok=True)
            if kind == "icon":
                image = None
                for obj in env.objects:
                    if obj.type.name == "Sprite":
                        sprite = obj.read()
                        image = sprite.image
                        break
                if image is None:
                    for obj in env.objects:
                        if obj.type.name == "Texture2D":
                            image = obj.read().image
                            break
                if image is None:
                    raise ValueError("sprite/texture not found")
                file_name = "icon.png"
                image.save(os.path.join(out_dir, file_name))
                results.append({"id": item.get("id"), "file": file_name, "width": image.width, "height": image.height})
            elif kind == "tati":
                setting_text = ""
                sprite_images = {}
                for obj in env.objects:
                    if obj.type.name == "TextAsset":
                        data = obj.read()
                        if str(getattr(data, "m_Name", "") or "").lower() == "setting":
                            script = data.m_Script
                            setting_text = script.decode("utf-8", errors="replace") if isinstance(script, bytes) else str(script)
                    elif obj.type.name == "Sprite":
                        try:
                            data = obj.read()
                            name = str(data.m_Name or "sprite")
                            if name.lower() not in sprite_images:
                                sprite_images[name.lower()] = (name, data.image.convert("RGBA"))
                        except Exception:  # noqa: BLE001
                            continue
                setting = parse_setting(setting_text)
                sprites = []
                used = set()
                stand_entry = sprite_images.get("stand")
                for key, (name, image) in sprite_images.items():
                    try:
                        base = safe_name(name, "sprite")
                        candidate = base
                        count = 2
                        while candidate in used:
                            candidate = "%s_%d" % (base, count)
                            count += 1
                        used.add(candidate)
                        file_name = "tati-%s.png" % candidate
                        if key == "stand" or stand_entry is None:
                            image.save(os.path.join(out_dir, file_name))
                            sprites.append({"name": name, "file": file_name, "width": image.width, "height": image.height, "face": key != "stand"})
                            continue
                        stand_image = stand_entry[1]
                        composed = stand_image.copy()
                        face_pos = setting.get("face", (0.0, 0.0))
                        x = int(round(stand_image.width / 2 + face_pos[0] - image.width / 2))
                        y = int(round(stand_image.height / 2 - face_pos[1] - image.height / 2))
                        composed.paste(image, (x, y), image)
                        composed.save(os.path.join(out_dir, file_name))
                        sprites.append({
                            "name": name, "file": file_name, "width": composed.width, "height": composed.height,
                            "face": True, "overlayWidth": image.width, "overlayHeight": image.height, "offsetX": x, "offsetY": y
                        })
                    except Exception as error:  # noqa: BLE001
                        sprites.append({"name": name, "error": str(error)})
                results.append({"id": item.get("id"), "sprites": sprites, "setting": setting})
            elif kind == "background":
                image = None
                for obj in env.objects:
                    if obj.type.name == "Texture2D":
                        image = obj.read().image
                        break
                if image is None:
                    for obj in env.objects:
                        if obj.type.name == "Sprite":
                            image = obj.read().image
                            break
                if image is None:
                    raise ValueError("background texture not found")
                file_name = "%s.png" % safe_name(item.get("name") or item.get("id") or "background")
                image.save(os.path.join(out_dir, file_name))
                results.append({"id": item.get("id"), "file": file_name, "width": image.width, "height": image.height})
            elif kind == "cg":
                images = []
                used = set()
                for obj in env.objects:
                    if obj.type.name not in ("Texture2D", "Sprite"):
                        continue
                    try:
                        data = obj.read()
                        image = data.image
                        name = str(getattr(data, "m_Name", None) or item.get("id") or "cg")
                        base = safe_name(name, "cg")
                        candidate = base
                        count = 2
                        while candidate in used:
                            candidate = "%s_%d" % (base, count)
                            count += 1
                        used.add(candidate)
                        file_name = "cg-%s.png" % candidate
                        image.save(os.path.join(out_dir, file_name))
                        images.append({"name": name, "file": file_name, "width": image.width, "height": image.height})
                        break
                    except Exception as error:  # noqa: BLE001
                        images.append({"name": "cg", "error": str(error)})
                if not images:
                    raise ValueError("texture/sprite not found")
                results.append({"id": item.get("id"), "images": images})
            else:
                raise ValueError("unknown export kind: %s" % kind)
        except Exception as error:  # noqa: BLE001
            results.append({"id": item.get("id"), "error": str(error)})
    return {"items": results}


def main():
    raw = sys.stdin.read()
    try:
        request = json.loads(raw) if raw.strip() else {}
    except json.JSONDecodeError as error:
        raise ValueError("invalid JSON request: %s" % error) from error
    command = request.get("command")
    if command == "catalog":
        result = command_catalog(request)
    elif command == "scenario":
        result = command_scenario(request)
    elif command == "export":
        result = command_export(request)
    elif command == "voices":
        result = command_voices(request)
    else:
        raise ValueError("unknown command: %s" % command)
    sys.stdout.write(json.dumps(result, ensure_ascii=False, separators=(",", ":")))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:  # noqa: BLE001
        sys.stderr.write(str(error) + "\n")
        sys.exit(1)
