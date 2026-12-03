"""Verifica huellas de los archivos entregados, sin modificar contenido."""
import hashlib
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parent
IGNORE = {"bin", "obj", "__pycache__", ".DS_Store"}
MANIFEST = "MANIFIESTO_SHA256.json"


def main():
    manifest = json.loads((ROOT / MANIFEST).read_text(encoding="utf-8"))
    expected = manifest["files"]
    errors = []
    for name, digest in expected.items():
        target = ROOT / name
        if target.is_symlink() or not target.resolve().is_relative_to(ROOT) or not target.is_file():
            errors.append({"path": name, "error": "AUSENTE_O_RUTA_NO_ADMITIDA"})
        elif hashlib.sha256(target.read_bytes()).hexdigest() != digest:
            errors.append({"path": name, "error": "HUELLA_DISTINTA"})

    actual = set()
    for path in ROOT.rglob("*"):
        relative = path.relative_to(ROOT)
        if path.is_file() and not IGNORE.intersection(relative.parts):
            actual.add(relative.as_posix())
    actual.discard(MANIFEST)
    for name in sorted(actual.difference(expected)):
        errors.append({"path": name, "error": "NO_MANIFESTADO"})
    print(json.dumps({"result": "INTEGRIDAD_FALLO" if errors else "INTEGRIDAD_OK",
                      "files": len(expected), "errors": errors}, ensure_ascii=False, indent=2))
    return bool(errors)


if __name__ == "__main__":
    sys.exit(main())
