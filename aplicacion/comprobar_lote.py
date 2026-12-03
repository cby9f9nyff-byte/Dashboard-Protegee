"""Verificación local del lote GENERAL_ONLY usando el coordinador instalado."""
import argparse
from hashlib import sha256
import sys
from datetime import timedelta, timezone
from pathlib import Path

from bridge.actualizar import parse_sql_stamp, sql_stamp


class BatchCheckError(ValueError):
    pass


def comprobar(root, config_path, lote):
    sys.path.insert(0, str(root.resolve() / "b05"))
    from integracion.coordinador import MAX_BYTES, build_snapshot, parse_json_bytes, read_json, validate_input
    from generar import canonical
    from motor import fecha as instant
    config = read_json(config_path)
    output = lote.resolve(strict=True)
    parent = (config_path.parent / config["OutputDirectory"]).resolve()
    if output.parent != parent or not output.name.startswith("lote-"):
        raise ValueError("DIRECTORIO")
    def read_hashed(name):
        with (output / name).open("rb") as stream:
            data = stream.read(MAX_BYTES + 1)
        return parse_json_bytes(data), sha256(data).hexdigest()

    a, a_hash = read_hashed("entrada-a.json")
    validate_input(a)
    b, b_hash = read_hashed("salida-b.json")
    # Este perfil del iniciador fija UTC-6 para el reloj confirmado del piloto.
    tz = timezone(timedelta(hours=-6))
    def sql(name):
        return parse_sql_stamp(config[name]).replace(tzinfo=tz)
    start, end = sql("FromSql"), sql("UntilSql")
    if start >= end or instant(a["as_of"]) != end - timedelta(microseconds=1):
        raise ValueError("CORTE")
    if a["synthetic"] is not False or a["coverage_zones"] or a["coverage_accounts"]:
        raise ValueError("PROCEDENCIA")
    receipt_path = output / "recibo-extraccion.json"
    has_receipt = receipt_path.is_file()
    legacy = b.get("historical_layer", {}).get("version") == "0.1.0-experimental"
    if has_receipt:
        receipt = read_json(receipt_path)
        expected_receipt = {
            "contract_id": "PROTEGE.SQL.RECIBO", "contract_version": "1.0.0",
            "extraction_id": a["id"][4:], "source": "PROTEGE_SQL", "synthetic": False,
            "time_field": "rec_tfechahora", "partition_policy": "GENERAL_ONLY",
            "partitions": ["p_recepcion"], "normalization_offset_minutes": -360,
            "from_sql": sql_stamp(config["FromSql"]), "until_sql": sql_stamp(config["UntilSql"]),
            "row_count": len(a["events"]), "input_sha256": a_hash, "snapshot_sha256": b_hash,
        }
        if (not a["id"].startswith("SQL-") or not a["id"][4:] or not isinstance(receipt, dict)
                or receipt.get("synthetic") is not False or type(receipt.get("row_count")) is not int
                or type(receipt.get("normalization_offset_minutes")) is not int or receipt != expected_receipt):
            raise BatchCheckError("El recibo de extracción no coincide con los archivos o con el perfil del piloto.")
    elif not a["events"]:
        raise BatchCheckError("Lote vacío sin recibo de extracción. No hay evidencia para verificar el campo temporal ni la fuente.")
    previous = None
    for event in a["events"]:
        flags = [flag for flag in event["quality_flags"] if flag.startswith("campo_temporal_declarado_")]
        if (event["source"] != "PROTEGE_SQL" or event["partition"] != "p_recepcion"
                or event["time_basis"] != "MARCA_NO_VERIFICADA"
                or flags != ["campo_temporal_declarado_rec_tfechahora"]
                or not start <= instant(event["recorded_at"]) < end):
            raise BatchCheckError("El origen, el campo temporal o la fecha de un evento difieren del perfil del piloto.")
        order = (instant(event["recorded_at"]), int(event["event_id"]))
        if previous is not None and order <= previous:
            raise BatchCheckError("La secuencia de eventos no conserva el orden de extracción.")
        previous = order
    if not has_receipt and not legacy:
        raise BatchCheckError("Falta recibo-extraccion.json. La verificación de un lote P3 requiere los tres archivos.")
    expected = build_snapshot(a, generated_at=b["generated_at"])
    if canonical(expected) != canonical(b):
        if legacy:
            raise BatchCheckError("B declara la versión anterior del motor. Use P2 para cotejar ese B o regenere B desde A con P3.")
        raise BatchCheckError("B difiere de la reconstrucción íntegra realizada a partir de A.")
    return len(a["events"])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--raiz", type=Path, required=True)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--lote", type=Path, required=True)
    args = parser.parse_args()
    try:
        total = comprobar(args.raiz, args.config.resolve(), args.lote)
    except BatchCheckError as error:
        sys.exit("LOTE_NO_VERIFICADO: " + str(error))
    except Exception:
        sys.exit("LOTE_NO_VERIFICADO: revise configuracion, procedencia, ventana y correspondencia A/B localmente.")
    print("AB_COHERENTES filas=" + str(total))
