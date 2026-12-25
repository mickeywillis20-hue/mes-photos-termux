#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""mes photos : classe tes photos du telephone, sans jamais les modifier.

le script :
  1. scanne les dossiers de photos du telephone (lecture seule) et ecrit un index json
  2. lance un petit serveur web local (127.0.0.1) avec une page en francais
  3. enregistre les etiquettes (personnes, categories, mots) dans etiquettes.json
     a cote de l'index, jamais dans le dossier des photos

usage :
  python photos.py                 (scan + serveur sur http://127.0.0.1:8080)
  python photos.py --port 8081
  python photos.py --scan-only     (scan seulement, puis sort)
  python photos.py --full-scan     (relit tous les dossiers, meme ceux qui n'ont pas change)
  python photos.py --roots /sdcard/DCIM --roots /sdcard/Pictures
  python photos.py --data-dir ~/mes-photos

le scan est fait automatiquement au demarrage du serveur. il est leger : seuls les
nouveaux dossiers et les dossiers dont la date de modification a change sont relus,
les autres sont repris du dernier index.

le dossier des donnees contient : index.json, etiquettes.json (+ etiquettes.json.bak), vignettes/

le script a besoin de page.html et app.js dans le meme dossier que photos.py
(la page web et son script). le depot git contient les trois fichiers.
"""

import argparse
import hashlib
import json
import mimetypes
import os
import re
import shutil
import stat as stat_mod
import subprocess
import sys
import threading
import time
import urllib.parse
import uuid
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

APP_NAME = "mes-photos-termux"
VERSION = 1

DEFAULT_ROOTS = [
    "/sdcard/DCIM",
    "/sdcard/Pictures",
    "/sdcard/Download",
    "/sdcard/WhatsApp/Media/WhatsApp Images",
    "/sdcard/Android/media/com.whatsapp/WhatsApp/Media/WhatsApp Images",
    "/sdcard/Android/media/com.whatsapp.w4b/WhatsApp Business/Media/WhatsApp Images",
    "/sdcard/Telegram",
    "/sdcard/Android/media/org.telegram.messenger/Telegram",
    "/sdcard/Snapchat",
    "/sdcard/Android/media/com.snapchat.android/Snapchat",
]

IMAGE_EXTS = {
    ".jpg", ".jpeg", ".jpe", ".png", ".webp", ".gif", ".bmp",
    ".heic", ".heif", ".avif", ".tif", ".tiff",
}

SKIP_DIRS = {
    ".thumbnails", "thumbnails", ".trash", ".trashed", "cache", ".cache",
    ".pending", ".nomedia_dir", "tmp",
}

EXIF_MAX_BYTES = 128 * 1024
THUMB_SIZE = 400
EXIF_RE = re.compile(r"^(\d{4})[:\-](\d{2})[:\-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})")

try:
    from PIL import Image, ImageOps  # type: ignore
except Exception:  # pillow est optionnel
    Image = None
    ImageOps = None


# ---------------------------------------------------------------------------
# petits outils
# ---------------------------------------------------------------------------

def now_iso():
    return datetime.now().strftime("%Y-%m-%dT%H:%M:%S")


def iso_from_ts(ts):
    try:
        return datetime.fromtimestamp(ts).strftime("%Y-%m-%dT%H:%M:%S")
    except (OverflowError, OSError, ValueError):
        return "1970-01-01T00:00:00"


def is_image_name(name):
    return os.path.splitext(name)[1].lower() in IMAGE_EXTS


def photo_id(path):
    return hashlib.sha1(os.fsencode(path)).hexdigest()[:16]


def folder_label(root, dirpath):
    """nom lisible du dossier, par exemple DCIM/Camera ou WhatsApp Images."""
    root = root.rstrip(os.sep) or os.sep
    parent = os.path.dirname(root) or os.sep
    try:
        rel = os.path.relpath(dirpath, parent)
    except ValueError:
        rel = os.path.basename(dirpath)
    if rel.startswith(".."):
        rel = os.path.basename(dirpath)
    rel = rel.replace(os.sep, "/")
    return rel or os.path.basename(dirpath) or "photos"


def new_id(prefix):
    return prefix + "_" + uuid.uuid4().hex[:10]


# ---------------------------------------------------------------------------
# date de prise de vue : lecture legere de l'exif jpeg, sans pillow
# ---------------------------------------------------------------------------

def parse_exif_datetime_string(value):
    if not value:
        return None
    m = EXIF_RE.match(value.strip())
    if not m:
        return None
    year, month, day, hour, minute, sec = (int(x) for x in m.groups())
    if not (1980 <= year <= 2100 and 1 <= month <= 12 and 1 <= day <= 31):
        return None
    if hour > 23 or minute > 59 or sec > 60:
        return None
    return "%04d-%02d-%02dT%02d:%02d:%02d" % (year, month, day, hour, minute, sec)


def tiff_datetime(t):
    """t : contenu tiff (apres le bloc Exif\\0\\0). renvoie une date iso ou None."""
    if len(t) < 8:
        return None
    bo = t[0:2]
    if bo == b"II":
        endian = "little"
    elif bo == b"MM":
        endian = "big"
    else:
        return None
    if int.from_bytes(t[2:4], endian) != 42:
        return None

    def u16(off):
        return int.from_bytes(t[off:off + 2], endian)

    def u32(off):
        return int.from_bytes(t[off:off + 4], endian)

    def read_ifd(off):
        entries = {}
        if off <= 0 or off + 2 > len(t):
            return entries
        count = u16(off)
        if count > 512:
            return entries
        for k in range(count):
            p = off + 2 + k * 12
            if p + 12 > len(t):
                break
            tag = u16(p)
            typ = u16(p + 2)
            cnt = u32(p + 4)
            if tag not in entries:
                entries[tag] = (typ, cnt, t[p + 8:p + 12])
        return entries

    def ascii_value(entry):
        typ, cnt, raw = entry
        if typ != 2 or cnt <= 0 or cnt > 64:
            return None
        if cnt <= 4:
            data = raw[:cnt]
        else:
            off = int.from_bytes(raw, endian)
            if off + cnt > len(t):
                return None
            data = t[off:off + cnt]
        return data.split(b"\x00")[0].decode("ascii", "ignore").strip()

    try:
        ifd0 = read_ifd(u32(4))
        candidates = []
        if 0x8769 in ifd0:
            exif_ifd = read_ifd(int.from_bytes(ifd0[0x8769][2], endian))
            for tag in (0x9003, 0x9004):  # DateTimeOriginal, DateTimeDigitized
                if tag in exif_ifd:
                    v = ascii_value(exif_ifd[tag])
                    if v:
                        candidates.append(v)
        if 0x0132 in ifd0:  # DateTime (modification)
            v = ascii_value(ifd0[0x0132])
            if v:
                candidates.append(v)
        for v in candidates:
            d = parse_exif_datetime_string(v)
            if d:
                return d
    except Exception:
        return None
    return None


def exif_date_from_bytes(b):
    if len(b) < 4 or b[0:2] != b"\xff\xd8":
        return None
    i = 2
    n = len(b)
    try:
        while i + 4 <= n:
            if b[i] != 0xFF:
                break
            while i < n and b[i] == 0xFF:
                i += 1
            if i >= n:
                break
            marker = b[i]
            i += 1
            if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:
                continue
            if marker == 0xD9 or marker == 0xDA:
                break
            if i + 2 > n:
                break
            seglen = int.from_bytes(b[i:i + 2], "big")
            if seglen < 2:
                break
            data_start = i + 2
            data_end = i + seglen
            if marker == 0xE1 and b[data_start:data_start + 6] == b"Exif\x00\x00":
                return tiff_datetime(b[data_start + 6:data_end])
            i = data_end
    except Exception:
        return None
    return None


def read_exif_date(path):
    try:
        with open(path, "rb") as f:
            head = f.read(EXIF_MAX_BYTES)
    except OSError:
        return None
    return exif_date_from_bytes(head)


# ---------------------------------------------------------------------------
# scan des photos (lecture seule)
# ---------------------------------------------------------------------------

def thumb_path(thumbs_dir, pid):
    return os.path.join(thumbs_dir, pid + ".jpg")


def scan_photos(roots, data_dir, old_photos, old_dirs=None, full=False, verbose=True):
    """parcourt les dossiers et renvoie (photos, dirs, stats). ne touche jamais aux fichiers.

    scan leger : un dossier dont la date de modification n'a pas change depuis le dernier
    scan est repris tel quel, sans relire ses fichiers. full=True relit tous les dossiers.
    """
    data_abs = os.path.abspath(data_dir)
    thumbs_dir = os.path.join(data_abs, "vignettes")
    old_dirs = old_dirs if isinstance(old_dirs, dict) else {}
    force_all = bool(full)  # nom distinct : plus bas, 'full' designe le chemin complet d'un fichier
    found = {}
    dirs_state = {}
    stats = {"files": 0, "images": 0, "new": 0, "exif": 0, "skipped_roots": [], "errors": 0,
             "dirs_scanned": 0, "dirs_reused": 0}
    started = time.time()
    last_print = 0.0

    # anciennes photos rangees par dossier, pour reprendre un dossier inchange
    old_by_dir = {}
    if isinstance(old_photos, dict):
        for pid, info in old_photos.items():
            if isinstance(info, dict) and isinstance(info.get("path"), str):
                old_by_dir.setdefault(os.path.dirname(info["path"]), []).append(pid)

    def progress(force=False):
        nonlocal last_print
        if not verbose:
            return
        t = time.time()
        if force or t - last_print > 0.4:
            last_print = t
            line = "\rscan : %d fichiers vus, %d photos trouvees (%d nouvelles, %d avec date exif)" % (
                stats["files"], stats["images"], stats["new"], stats["exif"])
            sys.stdout.write(line[:110].ljust(110))
            sys.stdout.flush()

    for root in roots:
        root = os.path.abspath(root)
        if not os.path.isdir(root):
            stats["skipped_roots"].append(root)
            continue
        for dirpath, dirnames, filenames in os.walk(root, onerror=lambda e: None):
            keep = []
            for d in dirnames:
                if d.startswith("."):
                    continue
                if d.lower() in SKIP_DIRS:
                    continue
                if os.path.abspath(os.path.join(dirpath, d)) == data_abs:
                    continue
                keep.append(d)
            dirnames[:] = keep
            try:
                dir_mtime = os.stat(dirpath).st_mtime_ns
            except OSError:
                dir_mtime = None
            dirs_state[dirpath] = dir_mtime
            planned = old_by_dir.get(dirpath, [])
            reuse = (not force_all and dir_mtime is not None and old_dirs.get(dirpath) == dir_mtime
                     and isinstance(old_photos, dict)
                     and all(isinstance(old_photos.get(pid), dict) and old_photos[pid].get("date") for pid in planned))
            if reuse:
                # dossier inchange : on reprend ses photos sans relire les fichiers
                stats["dirs_reused"] += 1
                label = folder_label(root, dirpath)
                for pid in planned:
                    if pid in found:
                        continue
                    old = old_photos[pid]
                    name = old.get("name") or os.path.basename(old["path"])
                    entry = dict(old)
                    entry["name"] = name
                    entry["path"] = os.path.join(dirpath, name)
                    entry["folder"] = label
                    found[pid] = entry
                    stats["files"] += 1
                    stats["images"] += 1
                progress()
                continue
            stats["dirs_scanned"] += 1
            for fn in filenames:
                if fn.startswith("."):
                    continue
                if not is_image_name(fn):
                    continue
                stats["files"] += 1
                full = os.path.join(dirpath, fn)
                try:
                    st = os.stat(full)
                except OSError:
                    stats["errors"] += 1
                    continue
                if not stat_mod.S_ISREG(st.st_mode) or st.st_size < 256:
                    continue
                pid = photo_id(full)
                if pid in found:
                    continue
                old = old_photos.get(pid) if isinstance(old_photos, dict) else None
                mtime = int(st.st_mtime)
                folder = folder_label(root, dirpath)
                added = old.get("added") if old and old.get("added") else now_iso()
                if old and old.get("size") == st.st_size and old.get("mtime") == mtime and old.get("date"):
                    date = old["date"]
                    source = old.get("source") or "fichier"
                else:
                    date = read_exif_date(full)
                    source = "exif"
                    if not date:
                        date = iso_from_ts(st.st_mtime)
                        source = "fichier"
                    else:
                        stats["exif"] += 1
                    if old:
                        # la photo a change : on efface sa vieille vignette
                        try:
                            os.remove(thumb_path(thumbs_dir, pid))
                        except OSError:
                            pass
                if not old:
                    stats["new"] += 1
                found[pid] = {
                    "path": full,
                    "name": fn,
                    "folder": folder,
                    "date": date,
                    "source": source,
                    "size": st.st_size,
                    "mtime": mtime,
                    "added": added,
                }
                stats["images"] += 1
                progress()
    progress(True)
    if verbose:
        sys.stdout.write("\n")
        sys.stdout.flush()
    stats["seconds"] = round(time.time() - started, 1)
    return found, dirs_state, stats


# ---------------------------------------------------------------------------
# fichiers de donnees : index.json et etiquettes.json
# ---------------------------------------------------------------------------

def read_json_file(path):
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def write_json_atomic(path, data, backup=False):
    tmp = path + ".tmp%d" % threading.get_ident()
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
        f.flush()
        try:
            os.fsync(f.fileno())
        except OSError:
            pass
    if backup and os.path.isfile(path):
        try:
            shutil.copyfile(path, path + ".bak")
        except OSError:
            pass
    os.replace(tmp, path)


def empty_labels():
    return {
        "app": APP_NAME,
        "version": VERSION,
        "updated_at": now_iso(),
        "people": [],
        "categories": [],
        "photos": {},
    }


def clean_labels(data):
    """verifie et nettoie les etiquettes venant du navigateur ou d'une sauvegarde."""
    if not isinstance(data, dict):
        raise ValueError("format inattendu")

    def text(v, limit):
        if v is None:
            return ""
        return str(v).strip()[:limit]

    people = []
    people_ids = set()
    for p in data.get("people") or []:
        if not isinstance(p, dict):
            continue
        name = text(p.get("name"), 40)
        if not name:
            continue
        pid = text(p.get("id"), 32) or new_id("p")
        if not re.match(r"^[A-Za-z0-9_\-]+$", pid):
            pid = new_id("p")
        if pid in people_ids:
            continue
        genre = p.get("genre") if p.get("genre") in ("fille", "garcon") else ""
        people_ids.add(pid)
        people.append({"id": pid, "name": name, "genre": genre})

    categories = []
    cat_ids = set()
    for c in data.get("categories") or []:
        if not isinstance(c, dict):
            continue
        name = text(c.get("name"), 40)
        if not name:
            continue
        cid = text(c.get("id"), 32) or new_id("c")
        if not re.match(r"^[A-Za-z0-9_\-]+$", cid):
            cid = new_id("c")
        if cid in cat_ids:
            continue
        cat_ids.add(cid)
        categories.append({"id": cid, "name": name})

    raw_photos = data.get("photos")
    if not isinstance(raw_photos, dict):
        raw_photos = data.get("etiquettes") if isinstance(data.get("etiquettes"), dict) else {}
    photos = {}
    for key, lab in raw_photos.items():
        if not isinstance(lab, dict):
            continue
        pid = text(key, 32)
        if not pid or not re.match(r"^[A-Za-z0-9_\-]+$", pid):
            continue
        ppl = []
        for x in lab.get("people") or []:
            x = str(x)
            if x in people_ids and x not in ppl:
                ppl.append(x)
        cats = []
        for x in lab.get("categories") or []:
            x = str(x)
            if x in cat_ids and x not in cats:
                cats.append(x)
        tags = []
        seen = set()
        for t in lab.get("tags") or []:
            t = text(t, 30)
            if t and t.lower() not in seen:
                seen.add(t.lower())
                tags.append(t)
        if ppl or cats or tags:
            photos[pid] = {"people": ppl, "categories": cats, "tags": tags[:20]}
    return {
        "app": APP_NAME,
        "version": VERSION,
        "updated_at": now_iso(),
        "people": people,
        "categories": categories,
        "photos": photos,
    }


def load_labels(path):
    for cand in (path, path + ".bak"):
        try:
            raw = read_json_file(cand)
            labels = clean_labels(raw)
            if cand != path:
                print("les etiquettes avaient un souci : la copie de secours etiquettes.json.bak est utilisee.")
            return labels
        except FileNotFoundError:
            continue
        except Exception as e:
            print("attention : %s est illisible (%s)" % (cand, e))
            continue
    return empty_labels()


def load_index(path):
    """renvoie (photos, dirs). dirs = date de modification de chaque dossier au dernier scan."""
    try:
        raw = read_json_file(path)
        photos = raw.get("photos") if isinstance(raw, dict) else None
        dirs = raw.get("dirs") if isinstance(raw, dict) else None
        clean_dirs = {}
        if isinstance(dirs, dict):
            for k, v in dirs.items():
                if isinstance(k, str) and isinstance(v, int):
                    clean_dirs[k] = v
        if isinstance(photos, dict):
            return photos, clean_dirs
    except FileNotFoundError:
        pass
    except Exception as e:
        print("attention : index.json est illisible (%s), il sera reconstruit par le scan." % e)
    return {}, {}


# ---------------------------------------------------------------------------
# vignettes (pillow si present, sinon l'image d'origine est servie)
# ---------------------------------------------------------------------------

def make_thumb(src, dest):
    if Image is None:
        return False
    tmp = dest + ".tmp%d" % threading.get_ident()
    try:
        with Image.open(src) as im:
            im = ImageOps.exif_transpose(im)
            if im.mode in ("RGBA", "LA", "P"):
                im = im.convert("RGB")
            elif im.mode not in ("RGB", "L"):
                im = im.convert("RGB")
            im.thumbnail((THUMB_SIZE, THUMB_SIZE))
            im.save(tmp, "JPEG", quality=72, optimize=True)
        os.replace(tmp, dest)
        return True
    except Exception:
        try:
            os.remove(tmp)
        except OSError:
            pass
        return False


# ---------------------------------------------------------------------------
# etat partage par le serveur
# ---------------------------------------------------------------------------

STATE = {
    "photos": {},
    "labels": empty_labels(),
    "lock": threading.Lock(),
    "index_path": "",
    "labels_path": "",
    "data_dir": "",
    "thumbs_dir": "",
}

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
ASSETS = {"page": b"", "js": b""}
FAVICON = (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">'
    '<rect width="64" height="64" rx="14" fill="#b9d8fb"/>'
    '<text x="32" y="45" font-size="34" text-anchor="middle">\U0001f4f7</text></svg>'
).encode("utf-8")


def state_payload():
    with STATE["lock"]:
        labels = STATE["labels"]
        payload = {
            "ok": True,
            "app": APP_NAME,
            "photos": [
                {
                    "i": pid,
                    "d": p.get("date") or "",
                    "a": p.get("added") or "",
                    "f": p.get("folder") or "",
                    "n": p.get("name") or "",
                    "s": p.get("size") or 0,
                }
                for pid, p in STATE["photos"].items()
            ],
            "people": labels.get("people", []),
            "categories": labels.get("categories", []),
            "labels": labels.get("photos", {}),
        }
    return payload


def build_export():
    with STATE["lock"]:
        labels = STATE["labels"]
        photos_meta = [
            {
                "id": pid,
                "chemin": p.get("path"),
                "date": p.get("date"),
                "dossier": p.get("folder"),
            }
            for pid, p in sorted(STATE["photos"].items(), key=lambda kv: kv[1].get("date") or "")
        ]
        return {
            "app": APP_NAME,
            "kind": "sauvegarde",
            "version": VERSION,
            "exported_at": now_iso(),
            "people": labels.get("people", []),
            "categories": labels.get("categories", []),
            "etiquettes": labels.get("photos", {}),
            "photos": photos_meta,
        }


def save_labels_file(labels):
    write_json_atomic(STATE["labels_path"], labels, backup=True)
    with STATE["lock"]:
        STATE["labels"] = labels


# ---------------------------------------------------------------------------
# serveur http local
# ---------------------------------------------------------------------------

class Handler(BaseHTTPRequestHandler):
    server_version = "MesPhotos/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        return

    def log_error(self, fmt, *args):
        return

    # --- reponses ---

    def send_bytes(self, body, ctype, status=200, extra=None):
        try:
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            if extra:
                for k, v in extra.items():
                    self.send_header(k, v)
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    def send_json(self, obj, status=200, extra=None):
        body = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.send_bytes(body, "application/json; charset=utf-8", status, extra)

    def send_text(self, text, status=404):
        self.send_bytes(text.encode("utf-8"), "text/plain; charset=utf-8", status)

    def stream_file(self, path, ctype=None, cache=False):
        try:
            st = os.stat(path)
            f = open(path, "rb")
        except OSError:
            self.send_text("image introuvable", 404)
            return
        with f:
            try:
                ctype = ctype or mimetypes.guess_type(path)[0] or "application/octet-stream"
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(st.st_size))
                self.send_header("Cache-Control", "private, max-age=3600" if cache else "no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.end_headers()
                while True:
                    chunk = f.read(64 * 1024)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass

    # --- get ---

    def do_GET(self):
        try:
            path = urllib.parse.urlsplit(self.path).path
            if path in ("/", "/index.html"):
                self.send_bytes(ASSETS["page"], "text/html; charset=utf-8")
                return
            if path == "/app.js":
                self.send_bytes(ASSETS["js"], "application/javascript; charset=utf-8")
                return
            if path == "/favicon.ico":
                self.send_bytes(FAVICON, "image/svg+xml", 200, {"Cache-Control": "max-age=86400"})
                return
            if path == "/api/state":
                self.send_json(state_payload())
                return
            if path == "/api/export":
                data = build_export()
                name = "mes-photos-sauvegarde-%s.json" % datetime.now().strftime("%Y%m%d-%H%M")
                self.send_json(data, 200, {"Content-Disposition": 'attachment; filename="%s"' % name})
                return
            if path.startswith("/api/thumb/"):
                pid = urllib.parse.unquote(path[len("/api/thumb/"):])
                self.handle_thumb(pid)
                return
            if path.startswith("/api/photo/"):
                pid = urllib.parse.unquote(path[len("/api/photo/"):])
                info = STATE["photos"].get(pid)
                if not info:
                    self.send_text("photo inconnue dans l'index", 404)
                    return
                self.stream_file(info["path"])
                return
            self.send_text("page introuvable", 404)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        except Exception as e:
            print("erreur serveur :", e)
            try:
                self.send_json({"ok": False, "error": "erreur du serveur"}, 500)
            except Exception:
                pass

    def handle_thumb(self, pid):
        info = STATE["photos"].get(pid)
        if not info:
            self.send_text("photo inconnue dans l'index", 404)
            return
        src = info["path"]
        if not os.path.isfile(src):
            self.send_text("photo introuvable sur le telephone", 404)
            return
        if Image is None:
            # pas de pillow : on sert l'image d'origine, sans la copier
            self.stream_file(src, cache=True)
            return
        dest = thumb_path(STATE["thumbs_dir"], pid)
        if not os.path.isfile(dest):
            if not make_thumb(src, dest):
                self.stream_file(src, cache=True)
                return
        self.stream_file(dest, ctype="image/jpeg", cache=True)

    # --- post ---

    def read_body(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length < 0 or length > 20 * 1024 * 1024:
            raise ValueError("fichier trop volumineux")
        if length == 0:
            return b""
        return self.rfile.read(length)

    def do_POST(self):
        try:
            path = urllib.parse.urlsplit(self.path).path
            if path not in ("/api/labels", "/api/import"):
                self.send_json({"ok": False, "error": "adresse inconnue"}, 404)
                return
            try:
                raw = self.read_body()
                data = json.loads(raw.decode("utf-8")) if raw else None
            except Exception:
                self.send_json({"ok": False, "error": "fichier json illisible"}, 400)
                return
            try:
                if path == "/api/labels":
                    labels = clean_labels(data)
                else:
                    if not isinstance(data, dict) or not isinstance(data.get("people"), list) or not isinstance(data.get("categories"), list):
                        raise ValueError("ce fichier n'est pas une sauvegarde de mes photos")
                    labels = clean_labels(data)
            except ValueError as e:
                self.send_json({"ok": False, "error": str(e)}, 400)
                return
            try:
                save_labels_file(labels)
            except OSError as e:
                self.send_json({"ok": False, "error": "ecriture impossible : %s" % e}, 500)
                return
            self.send_json({"ok": True})
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        except Exception as e:
            print("erreur serveur :", e)
            try:
                self.send_json({"ok": False, "error": "erreur du serveur"}, 500)
            except Exception:
                pass


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


# ---------------------------------------------------------------------------
# page web (page.html et app.js, servis depuis le dossier du script, sans ressource externe)
# ---------------------------------------------------------------------------



# ---------------------------------------------------------------------------
# programme principal
# ---------------------------------------------------------------------------

def build_arg_parser():
    p = argparse.ArgumentParser(
        prog="photos.py",
        description="mes photos : scanne les photos du telephone, les classe avec des etiquettes et les montre dans une page web locale. lecture seule sur la galerie.",
    )
    p.add_argument("--port", type=int, default=8080, help="port du serveur local (defaut : 8080)")
    p.add_argument("--host", default="127.0.0.1", help="adresse d'ecoute (defaut : 127.0.0.1)")
    p.add_argument("--roots", action="append", default=None, help="dossier de photos a scanner (repetable). par defaut : DCIM, Pictures, Download, WhatsApp, Telegram, Snapchat")
    p.add_argument("--data-dir", default=os.path.expanduser("~/mes-photos"), help="dossier des donnees : index.json, etiquettes.json, vignettes/ (defaut : ~/mes-photos)")
    p.add_argument("--scan-only", action="store_true", help="scanne et met l'index a jour, puis s'arrete sans lancer le serveur")
    p.add_argument("--full-scan", action="store_true", help="relit tous les dossiers, meme ceux qui n'ont pas change depuis le dernier scan")
    p.add_argument("--no-open", action="store_true", help="ne pas essayer d'ouvrir le navigateur de termux")
    return p


def load_assets():
    page_path = os.path.join(BASE_DIR, "page.html")
    js_path = os.path.join(BASE_DIR, "app.js")
    try:
        with open(page_path, "rb") as f:
            page = f.read()
        with open(js_path, "rb") as f:
            js = f.read()
    except OSError as e:
        print("fichier de page introuvable (%s)." % e)
        print("mes photos a besoin des 3 fichiers ensemble : photos.py, page.html et app.js.")
        print("recupere le dossier complet, par exemple :")
        print("  pkg install git")
        print("  git clone https://github.com/mickeywillis20-hue/mes-photos-termux ~/mes-photos-termux")
        print("  python ~/mes-photos-termux/photos.py")
        return None
    return page, js


def main(argv=None):
    args = build_arg_parser().parse_args(argv)
    roots = args.roots if args.roots else DEFAULT_ROOTS
    data_dir = os.path.abspath(os.path.expanduser(args.data_dir))
    thumbs_dir = os.path.join(data_dir, "vignettes")
    index_path = os.path.join(data_dir, "index.json")
    labels_path = os.path.join(data_dir, "etiquettes.json")
    try:
        os.makedirs(thumbs_dir, exist_ok=True)
    except OSError as e:
        print("impossible de creer le dossier des donnees %s : %s" % (data_dir, e))
        return 1

    assets = load_assets()
    if assets is None:
        return 1
    ASSETS["page"], ASSETS["js"] = assets
    STATE.update({
        "index_path": index_path,
        "labels_path": labels_path,
        "data_dir": data_dir,
        "thumbs_dir": thumbs_dir,
    })

    print("mes photos")
    print("dossier des donnees : %s" % data_dir)
    print("  index : %s" % index_path)
    print("  etiquettes : %s" % labels_path)
    if Image is None:
        print("pillow n'est pas installe : les vignettes seront les images d'origine (plus lourdes).")
        print("  option : pip install pillow")
    else:
        print("pillow est installe : vignettes legeres activees.")

    old_photos, old_dirs = load_index(index_path)
    STATE["labels"] = load_labels(labels_path)
    STATE["labels_path"] = labels_path
    STATE["data_dir"] = data_dir
    STATE["thumbs_dir"] = thumbs_dir

    if args.scan_only:
        print("scan des images (lecture seule, rien n'est deplace ni supprime)...")
    else:
        print("scan automatique des images au demarrage (lecture seule, rien n'est deplace ni supprime)...")
    found, dirs_state, stats = scan_photos(roots, data_dir, old_photos, old_dirs, full=args.full_scan)
    print("scan termine en %s s : %d photos dans l'index (%d nouvelles)." % (stats["seconds"], stats["images"], stats["new"]))
    if args.full_scan:
        print("scan complet : %d dossier(s) relu(s)." % stats["dirs_scanned"])
    elif stats["dirs_reused"]:
        print("scan leger : %d dossier(s) relu(s), %d dossier(s) inchange(s) repris sans relire les photos." % (stats["dirs_scanned"], stats["dirs_reused"]))
    if stats["skipped_roots"]:
        print("dossiers absents sur ce telephone (normal s'ils n'existent pas) :")
        for r in stats["skipped_roots"]:
            print("  - %s" % r)
    gone = [pid for pid in old_photos if pid not in found]
    if gone:
        print("%d photo(s) disparue(s) du telephone : retirees de l'index, leurs etiquettes sont conservees." % len(gone))
    try:
        write_json_atomic(index_path, {"version": VERSION, "updated_at": now_iso(), "roots": roots, "dirs": dirs_state, "photos": found})
    except OSError as e:
        print("impossible d'ecrire l'index : %s" % e)
        return 1
    STATE["photos"] = found

    if args.scan_only:
        print("scan seulement : termine.")
        return 0

    url = "http://%s:%d" % (args.host, args.port)
    try:
        httpd = Server((args.host, args.port), Handler)
    except OSError as e:
        print("impossible d'ouvrir le port %d (%s)." % (args.port, e))
        print("essaie une autre adresse : python photos.py --port 8081")
        return 1

    print("")
    print("serveur pret : %s" % url)
    print("ouvre chrome sur le telephone et tape cette adresse.")
    print("pour arreter : ctrl+c")
    print("")

    opener = shutil.which("termux-open-url")
    if opener and not args.no_open:
        def _open():
            time.sleep(0.6)
            try:
                subprocess.Popen([opener, url], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            except Exception:
                pass
        threading.Thread(target=_open, daemon=True).start()

    try:
        httpd.serve_forever(poll_interval=0.3)
    except KeyboardInterrupt:
        print("")
        print("arret demande. tes etiquettes sont enregistrees dans %s" % labels_path)
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
