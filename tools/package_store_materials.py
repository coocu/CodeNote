"""Package the Desktop store folder for an authenticated CodeNote deployment."""
import argparse
import os
import tempfile
import unicodedata
from io import BytesIO
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

from cryptography.fernet import Fernet

ROOT = Path(__file__).resolve().parents[1]
KEY_FILE = Path.home() / "Library/Application Support/CodeNote/store-materials-key.txt"
BUNDLE = ROOT / "resources/store-materials.enc"


def packaging_key():
    KEY_FILE.parent.mkdir(parents=True, exist_ok=True)
    try:
        fd = os.open(KEY_FILE, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        return KEY_FILE.read_bytes().strip()
    key = Fernet.generate_key()
    with os.fdopen(fd, "wb") as output:
        output.write(key + b"\n")
    return key


def package(source):
    if not source.is_dir():
        raise ValueError("매장 자료 원본 폴더를 찾지 못했습니다.")
    packed = BytesIO()
    count = 0
    with ZipFile(packed, "w", ZIP_DEFLATED) as archive:
        for directory, dirs, files in os.walk(source):
            base = Path(directory)
            dirs[:] = sorted(d for d in dirs if not d.startswith(".") and not (base / d).is_symlink())
            for name in dirs + sorted(files):
                path = base / name
                if name.startswith(".") or path.is_symlink() or not (path.is_file() or path.is_dir()):
                    continue
                relative = unicodedata.normalize("NFC", path.relative_to(source).as_posix())
                archive.write(path, relative)
                if path.is_file():
                    count += 1
    data = Fernet(packaging_key()).encrypt(packed.getvalue())
    with tempfile.NamedTemporaryFile(dir=BUNDLE.parent, delete=False) as output:
        output.write(data)
    os.replace(output.name, BUNDLE)
    print(f"파일 {count}개 준비 완료")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=Path, nargs="?", default=Path.home() / "Desktop/매장 자료")
    package(parser.parse_args().source)
