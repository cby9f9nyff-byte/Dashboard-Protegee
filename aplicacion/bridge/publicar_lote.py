"""Prepara salidas locales y revierte los reemplazos si falla una publicación.

El piloto publica su carpeta completa con un único renombre en el lanzador.
Para destinos independientes la unidad atómica del filesystem es cada archivo.
El recibo se publica al final y permite cotejar los bytes de la pareja A/B.
"""
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil


class PublicationError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def file_digest(path):
    digest = sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _sql_stamp(value):
    whole, _, fraction = value.partition(".")
    return whole + "." + fraction.ljust(6, "0")


def _receipt(batch, prepared):
    page = batch["pages"][0]
    return {
        "contract_id": "PROTEGE.SQL.RECIBO", "contract_version": "1.0.0",
        "extraction_id": page["extraction_id"], "source": page["source"],
        "synthetic": page["synthetic"], "time_field": page["time_field"],
        "partition_policy": page["partition_policy"], "partitions": page["partitions"],
        "from_sql": _sql_stamp(page["window"]["from_sql"]),
        "until_sql": _sql_stamp(page["window"]["until_sql"]),
        "normalization_offset_minutes": page["sql_clock"]["normalization_offset_minutes"],
        "row_count": len(batch["rows"]),
        "input_sha256": file_digest(prepared["A"] / "nuevo"),
        "snapshot_sha256": file_digest(prepared["B"] / "nuevo"),
    }


def _backup(path, directory):
    if path.is_symlink() or (path.exists() and not path.is_file()):
        raise PublicationError("BRIDGE_OUTPUT_PATH", "Cada salida requiere un archivo regular.")
    # El directorio reservado sólo es propiedad de este intento. Permite una
    # recuperación manual incluso si el proceso termina antes de su finally.
    (directory / "destino.json").write_text(json.dumps(path.name), encoding="utf-8")
    if path.exists():
        backup = directory / "anterior"
        try:
            os.link(path, backup)
        except OSError:
            shutil.copy2(path, backup)
    else:
        (directory / "sin-anterior").touch()


def publish_outputs(batch, a, b, output, snapshot_output=None, raw_output=None, receipt_output=None):
    from integracion.coordinador import JsonSizeError, write_json_limited

    paths = {"A": Path(output)}
    if raw_output is not None:
        paths["RAW"] = Path(raw_output)
    if snapshot_output is not None:
        paths["B"] = Path(snapshot_output)
        if (receipt_output is None and paths["A"].name == "entrada-a.json" and paths["B"].name == "salida-b.json"
                and paths["A"].parent.resolve() == paths["B"].parent.resolve()):
            receipt_output = paths["B"].with_name("recibo-extraccion.json")
    if receipt_output is not None:
        if "B" not in paths:
            raise PublicationError("BRIDGE_OUTPUT_PATH", "El recibo requiere las dos salidas A y B.")
        paths["recibo"] = Path(receipt_output)
    paths = {key: path.parent.resolve() / path.name for key, path in paths.items()}
    unique = set(paths.values())
    if (len(unique) != len(paths) or any(unique.intersection(path.parents) for path in unique)
            or any(part.startswith(".protege-txn-") for path in unique for part in path.parts)):
        raise PublicationError("BRIDGE_OUTPUT_PATH", "Las rutas de salida deben ser archivos distintos e independientes.")

    values = {"A": a, "B": b, "RAW": {"contract_id": "PROTEGE.SQL.RAW.AUDIT", "pages": batch["pages"]}}
    write_errors = {"A": "BRIDGE_WRITE_A", "B": "BRIDGE_WRITE_B", "RAW": "BRIDGE_WRITE_RAW", "recibo": "BRIDGE_WRITE_B"}
    prepared = {}
    committed = []
    keep_backups = False
    code = "BRIDGE_OUTPUT_PATH"
    try:
        for key, path in sorted(paths.items(), key=lambda item: item[1]):
            path.parent.mkdir(parents=True, exist_ok=True)
            suffix = sha256(os.fsencode(os.path.normcase(path.name))).hexdigest()[:24]
            directory = path.parent / (".protege-txn-" + suffix)
            try:
                directory.mkdir(mode=0o700)
            except FileExistsError:
                raise PublicationError(code, "Destino reservado. Compruebe el intento activo o interrumpido y su copia anterior.") from None
            prepared[key] = directory
            _backup(path, directory)
        for key, path in paths.items():
            code = write_errors[key]
            value = _receipt(batch, prepared) if key == "recibo" else values[key]
            with (prepared[key] / "nuevo").open("xb") as stream:
                os.chmod(stream.name, 0o600)
                write_json_limited(value, stream)
                stream.flush()
                os.fsync(stream.fileno())
        for key, path in paths.items():
            code = write_errors[key]
            committed.append(key)
            os.replace(prepared[key] / "nuevo", path)
    except BaseException as error:
        try:
            for key in reversed(committed):
                if (prepared[key] / "nuevo").exists():
                    continue
                previous = prepared[key] / "anterior"
                if previous.is_file():
                    os.replace(previous, paths[key])
                else:
                    paths[key].unlink()
        except OSError:
            keep_backups = True
            raise PublicationError(code, "Publicación interrumpida. Revise las copias en .protege-txn-* antes de reintentar.") from None
        if isinstance(error, JsonSizeError):
            raise PublicationError("BRIDGE_OUTPUT_LIMIT", "El resultado supera 10 MiB. Reduzca la ventana SQL del lote.") from None
        if isinstance(error, OSError):
            raise PublicationError(code, "Error al preparar o escribir el lote. Revise rutas, espacio disponible y permisos.") from None
        raise
    finally:
        if not keep_backups:
            for directory in prepared.values():
                shutil.rmtree(directory)
